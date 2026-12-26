package com.abinath.wifitalkie.wtengine.engine.android.console

import com.abinath.wifitalkie.wtengine.engine.core.console.LoginGuard
import com.abinath.wifitalkie.wtengine.engine.core.console.WsConnection
import com.abinath.wifitalkie.wtengine.engine.core.console.jsonString
import com.abinath.wifitalkie.wtengine.engine.core.files.BlobStore
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext

/**
 * The web console served by a phone (ADR-053): the laptop hub's page (hub/web) over HTTP and
 * HTTPS on the site Wi-Fi, the Kotlin twin of hub/src/http/server.ts. This class owns everything
 * about access: the PIN, the guess limit, sessions, same-origin checks, static files and the
 * event stream. Logged-in API calls go to [api] (the app's JS answers them from its services);
 * `/api/voice` goes to [voice]. Photos and files (ADR-069) go straight between the browser and
 * [files]; JS only sends the message that names them. Plain JVM, one thread per connection (a console has a handful).
 */
class ConsoleServer(
  private val assets: (path: String) -> ByteArray?,
  private val api: ApiHandler,
  private val voice: VoiceAttach?,
  private val log: (String) -> Unit,
  val pin: String = makePin(6),
  private val guard: LoginGuard = LoginGuard(),
  private val nowMs: () -> Long = System::currentTimeMillis,
  private val apiTimeoutMs: Long = 10_000L,
  private val files: BlobStore? = null
) {
  companion object {
    const val COOKIE = "wt_hub"
    const val SESSION_TTL_MS = 12L * 60 * 60 * 1000
    const val MAX_BODY_BYTES = 16 * 1024
    const val MAX_HEADER_BYTES = 16 * 1024
    const val MAX_CONNECTIONS = 32
    const val NOTIFY_COALESCE_MS = 250L
    const val SSE_PING_MS = 25_000L
    private const val FILE_PATH = "/api/file"
    private val random = SecureRandom()

    fun makePin(digits: Int): String = buildString { repeat(digits) { append(random.nextInt(10)) } }

    private val MIME = mapOf(
      "html" to "text/html; charset=utf-8",
      "js" to "text/javascript; charset=utf-8",
      "css" to "text/css; charset=utf-8",
      "svg" to "image/svg+xml"
    )

    private val STATUS = mapOf(
      101 to "Switching Protocols", 200 to "OK", 400 to "Bad Request", 401 to "Unauthorized",
      403 to "Forbidden", 404 to "Not Found", 409 to "Conflict", 429 to "Too Many Requests",
      500 to "Internal Server Error", 503 to "Service Unavailable", 504 to "Gateway Timeout"
    )
  }

  /** What [head] (the first bytes of a file) is, if a console shows it; anything else is only saved. */
  private fun imageType(head: ByteArray): String? {
    fun at(i: Int, text: String) =
      head.size >= i + text.length && String(head, i, text.length, Charsets.ISO_8859_1) == text
    return when {
      at(0, "\u00ff\u00d8\u00ff") -> "image/jpeg"
      at(0, "\u0089PNG\r\n\u001a\n") -> "image/png"
      at(0, "GIF8") -> "image/gif"
      at(0, "RIFF") && at(8, "WEBP") -> "image/webp"
      else -> null
    }
  }

  data class ApiRequest(val method: String, val path: String, val query: String, val body: String?)

  /** Answers a logged-in API call; `respond` must be called once (from any thread). */
  fun interface ApiHandler {
    fun handle(req: ApiRequest, respond: (status: Int, json: String) -> Unit)
  }

  /** Takes an opened voice socket; the server then reads it on the connection thread. */
  fun interface VoiceAttach {
    fun attach(ws: WsConnection)
  }

  private class Request(
    val method: String,
    val path: String,
    val query: String,
    val headers: Map<String, String>,
    val body: ByteArray?,
    val address: String?,
    val secure: Boolean
  ) {
    fun header(name: String): String? = headers[name.lowercase()]
  }

  /** Set once an HTTPS listener is up; the page points insecure visitors there for voice. */
  @Volatile var httpsPort: Int? = null
    private set

  private val sessions = ConcurrentHashMap<String, Long>()
  private val sse = ConcurrentHashMap.newKeySet<LinkedBlockingQueue<String>>()
  private val servers = mutableListOf<ServerSocket>()
  private val connections = AtomicInteger(0)
  private val pendingTopics = ConcurrentHashMap.newKeySet<String>()
  private val timer: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "wt-console-timer").apply { isDaemon = true }
  }
  @Volatile private var flushQueued = false
  @Volatile private var closed = false

  /** Listens on `port` (0 = any) on every interface; with `tls` as HTTPS. Returns the port. */
  fun listen(port: Int, tls: SSLContext? = null, bindAddress: InetAddress? = null): Int {
    val server = if (tls != null) tls.serverSocketFactory.createServerSocket() else ServerSocket()
    server.reuseAddress = true
    server.bind(InetSocketAddress(bindAddress, port))
    synchronized(servers) { servers.add(server) }
    if (tls != null) httpsPort = server.localPort
    Thread({ acceptLoop(server, tls != null) }, "wt-console-accept").apply {
      isDaemon = true
      start()
    }
    return server.localPort
  }

  fun close() {
    closed = true
    synchronized(servers) {
      for (s in servers) try { s.close() } catch (_: IOException) {}
      servers.clear()
    }
    for (q in sse) q.offer("")
    sse.clear()
    timer.shutdownNow()
    sessions.clear()
  }

  /** Tells open consoles that `topic` (state, chat, map, field) changed; coalesced over 250 ms. */
  fun notify(topic: String) {
    if (topic !in setOf("state", "chat", "map", "field") || closed) return
    pendingTopics.add(topic)
    if (flushQueued) return
    flushQueued = true
    timer.schedule({
      flushQueued = false
      val topics = pendingTopics.toList()
      pendingTopics.removeAll(topics.toSet())
      for (q in sse) for (t in topics) q.offer("event: $t\ndata: {}\n\n")
    }, NOTIFY_COALESCE_MS, TimeUnit.MILLISECONDS)
  }

  fun sessionCount(): Int = sessions.size

  private fun acceptLoop(server: ServerSocket, secure: Boolean) {
    while (!closed) {
      val socket = try {
        server.accept()
      } catch (_: IOException) {
        break
      }
      if (connections.incrementAndGet() > MAX_CONNECTIONS) {
        connections.decrementAndGet()
        try { socket.close() } catch (_: IOException) {}
        continue
      }
      Thread({
        try {
          serve(socket, secure)
        } catch (_: Exception) {
          // client went away or sent garbage
        } finally {
          connections.decrementAndGet()
          try { socket.close() } catch (_: IOException) {}
        }
      }, "wt-console-conn").apply {
        isDaemon = true
        start()
      }
    }
  }

  private fun serve(socket: Socket, secure: Boolean) {
    socket.soTimeout = 15_000
    val input = BufferedInputStream(socket.getInputStream())
    val out = socket.getOutputStream()
    val address = socket.inetAddress?.hostAddress
    val req = readRequest(input, address, secure) ?: return send(out, 400, "text/plain", "Bad request".toByteArray())
    if ((req.header("upgrade") ?: "").equals("websocket", ignoreCase = true)) {
      return upgrade(req, socket, input, out)
    }
    val base = mutableListOf("X-Content-Type-Options" to "nosniff", "Referrer-Policy" to "no-referrer")
    if (!req.path.startsWith("/api/")) return serveStatic(req, out, base)
    base.add("Cache-Control" to "no-store")
    if (req.method == "POST" && !sameOrigin(req)) return json(out, 403, err("Cross-site request refused"), base)
    if (req.path == "/api/login" && req.method == "POST") return login(req, out, base)
    if (req.path == "/api/session") {
      return json(out, 200, "{\"authed\":${authed(req)},\"httpsPort\":${httpsPort ?: "null"},\"kind\":\"phone\"}", base)
    }
    if (!authed(req)) return json(out, 401, err("Enter the console PIN shown on the phone"), base)
    if (req.path == "/api/logout" && req.method == "POST") {
      sessionId(req)?.let { sessions.remove(it) }
      base.add("Set-Cookie" to "$COOKIE=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict")
      return json(out, 200, "{\"ok\":true}", base)
    }
    if (req.path == "/api/events" && req.method == "GET") return events(socket, out)
    if (req.path == FILE_PATH && req.method == "GET") return sendFile(req, out, base)
    if (req.path == FILE_PATH && req.method == "POST") return takeFile(req, input, out, base)
    val routed = (req.method == "GET" && req.path in setOf("/api/state", "/api/map", "/api/chat", "/api/field")) ||
      (req.method == "POST" && req.path in setOf("/api/chat", "/api/field", "/api/file/get"))
    if (!routed) return json(out, 404, err("Not found"), base)
    var body: String? = null
    if (req.method == "POST") {
      if (!(req.header("content-type") ?: "").contains("application/json") || req.body == null) {
        return json(out, 400, err("Bad request body"), base)
      }
      body = String(req.body, Charsets.UTF_8)
    }
    ask(ApiRequest(req.method, req.path, req.query, body), out, base)
  }

  private fun ask(req: ApiRequest, out: OutputStream, base: List<Pair<String, String>>) {
    val latch = CountDownLatch(1)
    var status = 504
    var answer = err("The phone did not answer")
    api.handle(req) { s, j ->
      if (latch.count > 0L) {
        status = s
        answer = j
        latch.countDown()
      }
    }
    latch.await(apiTimeoutMs, TimeUnit.MILLISECONDS)
    json(out, status, answer, base)
  }

  /** A photo or file (ADR-069). It comes from a teammate, so a browser must never run it. */
  private fun sendFile(req: Request, out: OutputStream, base: List<Pair<String, String>>) {
    val hash = req.query.split('&').firstOrNull { it.startsWith("hash=") }?.substring(5) ?: ""
    val file: File? = files?.completeFile(hash)?.takeIf { it.isFile }
    if (file == null) return json(out, 404, err("That file is not on this phone."), base)
    file.inputStream().use { input ->
      val head = ByteArray(16)
      val n = maxOf(0, input.read(head))
      val image = imageType(head.copyOf(n))
      writeHead(
        out, 200, image ?: "application/octet-stream", file.length(),
        base + listOf(
          "Content-Security-Policy" to "default-src 'none'; sandbox",
          "Content-Disposition" to if (image == null) "attachment" else "inline"
        )
      )
      out.write(head, 0, n)
      input.copyTo(out)
    }
    out.flush()
  }

  /** Stores the body, then JS sends the message (`X-File-Meta` says to where and as what). */
  private fun takeFile(req: Request, input: InputStream, out: OutputStream, base: List<Pair<String, String>>) {
    val meta = req.header("x-file-meta")
    val length = req.header("content-length")?.toLongOrNull() ?: 0L
    if (files == null || meta == null || length <= 0 || length > BlobStore.MAX_BYTES) {
      return json(out, 400, err("File is empty or larger than 10 MB."), base)
    }
    val put = files.putStream(Exactly(input, length))
      ?: return json(out, 400, err("That file could not be stored."), base)
    val body = "{\"hash\":\"${put.hash}\",\"size\":${put.size},\"meta\":${jsonString(meta)}}"
    ask(ApiRequest(req.method, req.path, "", body), out, base)
  }

  /** The next [left] bytes of [input]. A connection that ends before that is an error. */
  private class Exactly(private val input: InputStream, private var left: Long) : InputStream() {
    override fun read(): Int = ByteArray(1).let { if (read(it, 0, 1) < 0) -1 else it[0].toInt() and 0xff }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
      if (left == 0L) return -1
      val n = input.read(b, off, minOf(len.toLong(), left).toInt())
      if (n < 0) throw EOFException()
      left -= n
      return n
    }
  }

  private fun login(req: Request, out: OutputStream, base: MutableList<Pair<String, String>>) {
    if (!req.secure && !LoginGuard.isLocalAddress(req.address)) {
      return json(out, 403, "{\"error\":\"Use the https:// address to log in.\",\"httpsPort\":${httpsPort ?: "null"}}", base)
    }
    when (val v = guard.check(req.address)) {
      is LoginGuard.Verdict.Blocked -> {
        val secs = maxOf(1L, (v.retryAfterMs + 999) / 1000)
        base.add("Retry-After" to secs.toString())
        val wait = if (secs > 90) "${(secs + 59) / 60} minutes" else "$secs seconds"
        val msg = if (v.scope == "hub") "Too many wrong PINs on this phone. Try again in $wait."
        else "Too many tries. Try again in $wait."
        return json(out, 429, err(msg), base)
      }
      LoginGuard.Verdict.Ok -> Unit
    }
    val body = req.body?.let { String(it, Charsets.UTF_8) } ?: ""
    val typed = Regex("\"pin\"\\s*:\\s*\"([^\"]{0,32})\"").find(body)?.groupValues?.get(1)?.trim() ?: ""
    val ok = typed.length == pin.length &&
      MessageDigest.isEqual(typed.toByteArray(), pin.toByteArray())
    if (!ok) {
      val r = guard.fail(req.address)
      log("console: wrong PIN from ${req.address ?: "unknown"}" +
        (r.lockedForMs?.let { " - ${r.totalFails} wrong so far, login locked for ${it / 60_000} min" } ?: ""))
      return json(out, 401, err("Wrong PIN"), base)
    }
    val sid = ByteArray(32).also { random.nextBytes(it) }.joinToString("") { String.format("%02x", it.toInt() and 0xff) }
    sessions[sid] = nowMs() + SESSION_TTL_MS
    log("console: logged in from ${req.address ?: "unknown"}")
    base.add(
      "Set-Cookie" to "$COOKIE=$sid; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; SameSite=Strict" +
        if (req.secure) "; Secure" else ""
    )
    json(out, 200, "{\"ok\":true}", base)
  }

  private fun events(socket: Socket, out: OutputStream) {
    socket.soTimeout = 0
    val head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n" +
      "Connection: keep-alive\r\nX-Content-Type-Options: nosniff\r\n\r\nretry: 3000\n\n"
    out.write(head.toByteArray())
    out.flush()
    val q = LinkedBlockingQueue<String>()
    sse.add(q)
    try {
      while (!closed) {
        val msg = q.poll(SSE_PING_MS, TimeUnit.MILLISECONDS) ?: ": ping\n\n"
        if (msg.isEmpty()) break
        out.write(msg.toByteArray())
        out.flush()
      }
    } finally {
      sse.remove(q)
    }
  }

  private fun upgrade(req: Request, socket: Socket, input: InputStream, out: OutputStream) {
    fun refuse(code: Int) = send(out, code, null, ByteArray(0))
    if (req.path != "/api/voice" || voice == null) return refuse(404)
    // Browsers always send Origin on WebSocket requests; require it to be this console.
    if (req.header("origin") == null || !sameOrigin(req)) return refuse(403)
    if (!authed(req)) return refuse(401)
    val key = req.header("sec-websocket-key")
    if (req.method != "GET" || req.header("sec-websocket-version") != "13" || !WsConnection.isValidKey(key)) {
      return refuse(400)
    }
    out.write(
      ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Accept: ${WsConnection.acceptKey(key!!)}\r\n\r\n").toByteArray()
    )
    out.flush()
    socket.soTimeout = 0
    val ws = WsConnection(input, out) { try { socket.close() } catch (_: IOException) {} }
    voice.attach(ws)
    ws.run()
  }

  private fun serveStatic(req: Request, out: OutputStream, base: List<Pair<String, String>>) {
    val rel = if (req.path == "/") "index.html" else req.path.substring(1)
    val safe = rel.isNotEmpty() && !rel.contains("..") && !rel.contains('\\') &&
      Regex("^[A-Za-z0-9_./-]+$").matches(rel)
    val type = MIME[rel.substringAfterLast('.', "")]
    val bytes = if (safe && type != null) assets(rel) else null
    if (bytes == null || type == null) return send(out, 404, "text/plain", "Not found".toByteArray(), base)
    val host = req.header("host") ?: ""
    val sockets = if (Regex("^[\\w.:\\[\\]-]+$").matches(host)) " ws://$host wss://$host" else ""
    send(
      out, 200, type, bytes,
      base + listOf(
        "Cache-Control" to "no-cache",
        "Content-Security-Policy" to "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; " +
          "style-src 'self'; script-src 'self'; connect-src 'self'$sockets; frame-ancestors 'none'"
      )
    )
  }

  private fun sessionId(req: Request): String? {
    for (part in (req.header("cookie") ?: "").split(';')) {
      val kv = part.trim().split('=', limit = 2)
      if (kv.size == 2 && kv[0] == COOKIE && Regex("^[0-9a-f]{64}$").matches(kv[1])) return kv[1]
    }
    return null
  }

  private fun authed(req: Request): Boolean {
    val sid = sessionId(req) ?: return false
    val exp = sessions[sid] ?: return false
    if (exp < nowMs()) {
      sessions.remove(sid)
      return false
    }
    return true
  }

  private fun sameOrigin(req: Request): Boolean {
    val origin = req.header("origin") ?: return true
    val host = origin.substringAfter("://", "")
    return host.isNotEmpty() && host == req.header("host")
  }

  private fun readRequest(input: InputStream, address: String?, secure: Boolean): Request? {
    val head = ByteArrayOutputStream()
    var last4 = 0
    while (true) {
      val b = input.read()
      if (b < 0) return null
      head.write(b)
      last4 = (last4 shl 8) or b
      if (last4 == 0x0d0a0d0a) break
      if (head.size() > MAX_HEADER_BYTES) return null
    }
    val lines = String(head.toByteArray(), Charsets.ISO_8859_1).split("\r\n")
    val parts = lines[0].split(' ')
    if (parts.size != 3 || !parts[2].startsWith("HTTP/1.")) return null
    val target = parts[1]
    if (!target.startsWith("/")) return null
    val headers = HashMap<String, String>()
    for (line in lines.drop(1)) {
      if (line.isEmpty()) continue
      val i = line.indexOf(':')
      if (i <= 0) return null
      headers[line.substring(0, i).trim().lowercase()] = line.substring(i + 1).trim()
    }
    var body: ByteArray? = null
    val len = headers["content-length"]?.toIntOrNull()
    if (parts[0] == "POST" && target.substringBefore('?') == FILE_PATH) {
      // Up to 10 MB: read only once the login is checked.
    } else if (len != null) {
      if (len < 0 || len > MAX_BODY_BYTES) return null
      body = ByteArray(len)
      var off = 0
      while (off < len) {
        val r = input.read(body, off, len - off)
        if (r < 0) return null
        off += r
      }
    } else if (headers.containsKey("transfer-encoding")) {
      return null
    }
    return Request(
      method = parts[0],
      path = target.substringBefore('?'),
      query = target.substringAfter('?', ""),
      headers = headers,
      body = body,
      address = address,
      secure = secure
    )
  }

  private fun err(msg: String) = "{\"error\":${jsonString(msg)}}"

  private fun json(out: OutputStream, status: Int, body: String, headers: List<Pair<String, String>>) =
    send(out, status, "application/json; charset=utf-8", body.toByteArray(Charsets.UTF_8), headers)

  private fun send(
    out: OutputStream,
    status: Int,
    type: String?,
    body: ByteArray,
    headers: List<Pair<String, String>> = emptyList()
  ) {
    writeHead(out, status, type, body.size.toLong(), headers)
    out.write(body)
    out.flush()
  }

  private fun writeHead(
    out: OutputStream, status: Int, type: String?, length: Long, headers: List<Pair<String, String>>
  ) {
    val sb = StringBuilder("HTTP/1.1 $status ${STATUS[status] ?: "Status"}\r\n")
    if (type != null) sb.append("Content-Type: $type\r\n")
    sb.append("Content-Length: $length\r\nConnection: close\r\n")
    for ((k, v) in headers) sb.append("$k: $v\r\n")
    sb.append("\r\n")
    out.write(sb.toString().toByteArray(Charsets.UTF_8))
  }
}
