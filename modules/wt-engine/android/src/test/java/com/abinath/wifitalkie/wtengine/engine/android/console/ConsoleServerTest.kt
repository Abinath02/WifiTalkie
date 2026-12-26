package com.abinath.wifitalkie.wtengine.engine.android.console

import com.abinath.wifitalkie.wtengine.engine.core.console.LoginGuard
import com.abinath.wifitalkie.wtengine.engine.core.console.SelfCert
import com.abinath.wifitalkie.wtengine.engine.core.console.WsConnection
import com.abinath.wifitalkie.wtengine.engine.core.files.BlobStore
import java.io.BufferedReader
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.Socket
import java.security.KeyStore
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConsoleServerTest {
  private val loopback: InetAddress = InetAddress.getByName("127.0.0.1")
  private val apiCalls = LinkedBlockingQueue<ConsoleServer.ApiRequest>()
  private val attached = LinkedBlockingQueue<WsConnection>()
  private var server: ConsoleServer? = null
  private val folder: File = createTempDir()
  private val blobs = BlobStore(folder)

  @After
  fun tearDown() {
    server?.close()
    folder.deleteRecursively()
  }

  private fun start(pin: String = "123456", guard: LoginGuard = LoginGuard()): Int {
    val s = ConsoleServer(
      assets = { path -> if (path == "index.html") "<html>console</html>".toByteArray() else null },
      api = { req, respond ->
        apiCalls.offer(req)
        respond(200, "{\"path\":\"${req.path}\"}")
      },
      voice = { ws -> attached.offer(ws) },
      log = {},
      pin = pin,
      guard = guard,
      files = blobs
    )
    server = s
    return s.listen(0, bindAddress = loopback)
  }

  private class Resp(val status: Int, val headers: Map<String, String>, val body: String)

  private fun readResp(input: InputStream): Resp {
    val r = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
    val status = r.readLine().split(' ')[1].toInt()
    val headers = HashMap<String, String>()
    while (true) {
      val line = r.readLine() ?: break
      if (line.isEmpty()) break
      val i = line.indexOf(':')
      headers[line.substring(0, i).lowercase()] = line.substring(i + 1).trim()
    }
    val len = headers["content-length"]?.toInt() ?: 0
    val buf = CharArray(len)
    var off = 0
    while (off < len) {
      val n = r.read(buf, off, len - off)
      if (n < 0) break
      off += n
    }
    return Resp(status, headers, String(buf, 0, off))
  }

  private fun request(
    port: Int,
    method: String,
    path: String,
    body: String? = null,
    cookie: String? = null,
    origin: String? = null
  ): Resp {
    Socket(loopback, port).use { s ->
      val sb = StringBuilder("$method $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n")
      if (cookie != null) sb.append("Cookie: $cookie\r\n")
      if (origin != null) sb.append("Origin: $origin\r\n")
      val bytes = body?.toByteArray() ?: ByteArray(0)
      if (body != null) sb.append("Content-Type: application/json\r\nContent-Length: ${bytes.size}\r\n")
      sb.append("\r\n")
      s.getOutputStream().write(sb.toString().toByteArray() + bytes)
      return readResp(s.getInputStream())
    }
  }

  private fun login(port: Int, pin: String = "123456"): String {
    val r = request(port, "POST", "/api/login", "{\"pin\":\"$pin\"}")
    assertEquals(200, r.status)
    return r.headers.getValue("set-cookie").substringBefore(';')
  }

  @Test
  fun servesThePageAndRefusesTheApiWithoutLogin() {
    val port = start()
    val page = request(port, "GET", "/")
    assertEquals(200, page.status)
    assertEquals("<html>console</html>", page.body)
    assertTrue(page.headers.getValue("content-security-policy").contains("script-src 'self'"))
    assertEquals(404, request(port, "GET", "/../secret.js").status)
    assertEquals(404, request(port, "GET", "/missing.js").status)
    assertEquals(401, request(port, "GET", "/api/state").status)
    assertTrue(request(port, "GET", "/api/session").body.contains("\"authed\":false"))
    assertTrue(apiCalls.isEmpty())
  }

  @Test
  fun aRightPinOpensASessionAndApiCallsReachTheApp() {
    val port = start()
    assertEquals(401, request(port, "POST", "/api/login", "{\"pin\":\"654321\"}").status)
    val cookie = login(port)
    assertTrue(cookie.startsWith("wt_hub="))
    assertTrue(request(port, "GET", "/api/session", cookie = cookie).body.contains("\"authed\":true"))
    val state = request(port, "GET", "/api/state", cookie = cookie)
    assertEquals(200, state.status)
    assertEquals("{\"path\":\"/api/state\"}", state.body)
    val chat = request(port, "GET", "/api/chat?room=2", cookie = cookie)
    assertEquals(200, chat.status)
    apiCalls.poll()
    val call = apiCalls.poll(1, TimeUnit.SECONDS)
    assertEquals("room=2", call?.query)
    request(port, "POST", "/api/chat", "{\"roomId\":1,\"text\":\"hi\"}", cookie = cookie)
    assertEquals("{\"roomId\":1,\"text\":\"hi\"}", apiCalls.poll(1, TimeUnit.SECONDS)?.body)
    assertEquals(200, request(port, "GET", "/api/field", cookie = cookie).status)
    assertEquals("/api/field", apiCalls.poll(1, TimeUnit.SECONDS)?.path)
    request(port, "POST", "/api/field", "{\"do\":\"roll\"}", cookie = cookie)
    assertEquals("{\"do\":\"roll\"}", apiCalls.poll(1, TimeUnit.SECONDS)?.body)
    // Join steps belong to the laptop hub only.
    assertEquals(404, request(port, "POST", "/api/join/preview", "{}", cookie = cookie).status)
    // Logout ends the session.
    assertEquals(200, request(port, "POST", "/api/logout", "{}", cookie = cookie).status)
    assertEquals(401, request(port, "GET", "/api/state", cookie = cookie).status)
  }

  private class Raw(val status: Int, val head: String, val body: ByteArray)

  private fun raw(port: Int, line: String, headers: List<String>, body: ByteArray? = null): Raw {
    Socket(loopback, port).use { s ->
      s.soTimeout = 5_000
      val all = listOf(line, "Host: 127.0.0.1:$port") + headers +
        listOfNotNull(body?.let { "Content-Length: ${it.size}" })
      s.getOutputStream().write((all.joinToString("\r\n") + "\r\n\r\n").toByteArray())
      // The server may answer and hang up without reading a body it does not want.
      if (body != null) runCatching { s.getOutputStream().write(body) }
      val got = s.getInputStream().readBytes()
      val gap = (0..got.size - 4).first { String(got, it, 4, Charsets.ISO_8859_1) == "\r\n\r\n" }
      val head = String(got, 0, gap, Charsets.ISO_8859_1)
      return Raw(head.split(' ')[1].toInt(), head, got.copyOfRange(gap + 4, got.size))
    }
  }

  @Test
  fun filesGoBetweenTheBrowserAndTheStore() {
    val port = start()
    val login = "Cookie: ${login(port)}"
    fun get(hash: String, vararg h: String) = raw(port, "GET /api/file?hash=$hash HTTP/1.1", h.toList())
    fun post(body: ByteArray, vararg h: String) = raw(port, "POST /api/file HTTP/1.1", h.toList(), body)

    val photo = byteArrayOf(-1, 0xD8.toByte(), -1) + ByteArray(600_000) { (it * 31).toByte() }
    assertEquals(200, post(photo, login, "X-File-Meta: ab\"c").status)
    val hash = blobs.list().single().hash
    val asked = apiCalls.poll(1, TimeUnit.SECONDS)
    assertEquals("/api/file", asked?.path)
    assertEquals("{\"hash\":\"$hash\",\"size\":${photo.size},\"meta\":\"ab\\\"c\"}", asked?.body)

    val shown = get(hash, login)
    assertEquals(200, shown.status)
    assertArrayEquals(photo, shown.body)
    assertTrue(shown.head.contains("Content-Type: image/jpeg\r\n"))
    assertTrue(shown.head.contains("Content-Security-Policy: default-src 'none'; sandbox"))
    // A page from a teammate is saved, never opened.
    val page = blobs.putBytes("<html><script>1</script>".toByteArray())!!
    val saved = get(page.hash, login)
    assertTrue(saved.head.contains("Content-Type: application/octet-stream\r\n"))
    assertTrue(saved.head.contains("Content-Disposition: attachment"))
    for (bad in listOf("", "../x", "0".repeat(64), hash + "0")) assertEquals(404, get(bad, login).status)

    val meta = "X-File-Meta: ab"
    val few = byteArrayOf(1, 2, 3)
    assertEquals(401, get(hash).status)
    assertEquals(401, post(few, meta).status)
    assertEquals(403, post(few, login, meta, "Origin: http://evil.example").status)
    assertEquals(400, post(few, login).status)
    assertEquals(400, post(ByteArray(0), login, meta).status)
    assertEquals(400, raw(port, "POST /api/file HTTP/1.1", listOf(login, meta, "Content-Length: 10485761")).status)
    assertEquals(2, blobs.list().size)
    assertTrue(apiCalls.isEmpty())
  }

  @Test
  fun anUploadThatBreaksOffLeavesNothing() {
    val port = start()
    val cookie = login(port)
    Socket(loopback, port).use { s ->
      s.getOutputStream().write(
        ("POST /api/file HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nCookie: $cookie\r\nX-File-Meta: ab\r\n" +
          "Content-Length: 1000\r\n\r\nabc").toByteArray()
      )
      s.shutdownOutput()
      assertEquals(-1, s.getInputStream().read())
    }
    assertEquals(0, folder.listFiles()!!.size)
    assertTrue(apiCalls.isEmpty())
  }

  @Test
  fun crossSitePostsAreRefused() {
    val port = start()
    val cookie = login(port)
    val r = request(port, "POST", "/api/chat", "{}", cookie = cookie, origin = "http://evil.example")
    assertEquals(403, r.status)
    assertTrue(apiCalls.isEmpty())
  }

  @Test
  fun wrongPinsAreLimitedPerAddress() {
    var now = 1_000_000L
    val port = start(guard = LoginGuard { now })
    repeat(5) { assertEquals(401, request(port, "POST", "/api/login", "{\"pin\":\"000000\"}").status) }
    val blocked = request(port, "POST", "/api/login", "{\"pin\":\"123456\"}")
    assertEquals(429, blocked.status)
    assertNotNull(blocked.headers["retry-after"])
    now += 61_000
    assertEquals(200, request(port, "POST", "/api/login", "{\"pin\":\"123456\"}").status)
  }

  @Test
  fun notifyReachesTheEventStream() {
    val port = start()
    val cookie = login(port)
    Socket(loopback, port).use { s ->
      s.soTimeout = 3000
      s.getOutputStream().write(
        "GET /api/events HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nCookie: $cookie\r\n\r\n".toByteArray()
      )
      val r = BufferedReader(InputStreamReader(s.getInputStream()))
      assertTrue(r.readLine().contains("200"))
      while (r.readLine() != "retry: 3000") Unit
      Thread.sleep(100)
      server!!.notify("chat")
      server!!.notify("chat")
      server!!.notify("bogus")
      var line = r.readLine()
      while (line.isEmpty()) line = r.readLine()
      assertEquals("event: chat", line)
    }
  }

  private fun wsUpgrade(port: Int, cookie: String?, origin: String?): Pair<Socket, Int> {
    val s = Socket(loopback, port)
    val sb = StringBuilder(
      "GET /api/voice HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nUpgrade: websocket\r\n" +
        "Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
    )
    if (cookie != null) sb.append("Cookie: $cookie\r\n")
    if (origin != null) sb.append("Origin: $origin\r\n")
    s.getOutputStream().write((sb.toString() + "\r\n").toByteArray())
    val r = BufferedReader(InputStreamReader(s.getInputStream()))
    val status = r.readLine().split(' ')[1].toInt()
    if (status == 101) {
      var accept: String? = null
      while (true) {
        val l = r.readLine()
        if (l.isEmpty()) break
        if (l.lowercase().startsWith("sec-websocket-accept:")) accept = l.substringAfter(':').trim()
      }
      // RFC 6455 section 1.3 example.
      assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", accept)
    }
    return s to status
  }

  private fun maskedFrame(op: Int, payload: ByteArray): ByteArray {
    val mask = byteArrayOf(1, 2, 3, 4)
    val body = ByteArray(payload.size) { (payload[it].toInt() xor mask[it and 3].toInt()).toByte() }
    return byteArrayOf((0x80 or op).toByte(), (0x80 or payload.size).toByte()) + mask + body
  }

  @Test
  fun voiceSocketNeedsLoginAndSameOrigin() {
    val port = start()
    val origin = "http://127.0.0.1:$port"
    wsUpgrade(port, null, origin).let { (s, st) -> s.close(); assertEquals(401, st) }
    val cookie = login(port)
    wsUpgrade(port, cookie, null).let { (s, st) -> s.close(); assertEquals(403, st) }
    wsUpgrade(port, cookie, "http://evil.example").let { (s, st) -> s.close(); assertEquals(403, st) }
    assertTrue(attached.isEmpty())
    val (s, st) = wsUpgrade(port, cookie, origin)
    s.use {
      assertEquals(101, st)
      val ws = attached.poll(1, TimeUnit.SECONDS)!!
      val texts = LinkedBlockingQueue<String>()
      ws.handlers = object : WsConnection.Handlers {
        override fun onText(text: String) {
          texts.offer(text)
          ws.sendText("echo:$text")
        }
      }
      s.getOutputStream().write(maskedFrame(0x1, "{\"t\":\"listen\",\"room\":1}".toByteArray()))
      assertEquals("{\"t\":\"listen\",\"room\":1}", texts.poll(1, TimeUnit.SECONDS))
      val input = s.getInputStream()
      assertEquals(0x81, input.read())
      val n = input.read()
      val echoed = ByteArray(n).also { var o = 0; while (o < n) o += input.read(it, o, n - o) }
      assertEquals("echo:{\"t\":\"listen\",\"room\":1}", String(echoed))
    }
  }

  @Test
  fun httpsServesWithTheSelfSignedCertificate() {
    val cert = SelfCert.make(listOf("192.168.1.20"))
    val s = ConsoleServer(
      assets = { path -> if (path == "index.html") "ok".toByteArray() else null },
      api = { _, r -> r(200, "{}") },
      voice = null,
      log = {}
    )
    server = s
    val port = s.listen(0, cert.sslContext(), loopback)
    assertEquals(port, s.httpsPort)
    val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
      load(null, null)
      setCertificateEntry("c", cert.x509)
    }
    val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(ks) }
    val ctx = SSLContext.getInstance("TLS").apply { init(null, tmf.trustManagers, null) }
    (ctx.socketFactory.createSocket(loopback, port) as SSLSocket).use { sock ->
      sock.startHandshake()
      sock.outputStream.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".toByteArray())
      val r = readResp(sock.inputStream)
      assertEquals(200, r.status)
      assertEquals("ok", r.body)
    }
  }

  @Test
  fun selfCertNamesTheIpAndIsReused() {
    val dir = createTempDir()
    try {
      val a = SelfCert.loadOrMake(dir, "192.168.1.20")
      assertTrue(a.covers("192.168.1.20", System.currentTimeMillis()))
      assertFalse(a.covers("10.0.0.9", System.currentTimeMillis()))
      val b = SelfCert.loadOrMake(dir, "192.168.1.20")
      assertEquals(a.fingerprint, b.fingerprint)
      val c = SelfCert.loadOrMake(dir, "10.0.0.9")
      assertFalse(a.fingerprint == c.fingerprint)
      a.x509.verify(a.x509.publicKey)
      assertEquals(95, a.fingerprint.length)
      // Apple's browsers refuse more than 825 days; a certificate saved by an older app is replaced.
      val day = 24L * 3600 * 1000
      assertTrue(a.x509.notAfter.time - a.x509.notBefore.time <= 825 * day)
      val old = SelfCert.make(listOf("10.0.0.9"), validDays = 825)
      File(dir, "console-tls.key").writeBytes(old.keyPkcs8)
      File(dir, "console-tls.crt").writeBytes(old.certDer)
      assertFalse(old.fingerprint == SelfCert.loadOrMake(dir, "10.0.0.9").fingerprint)
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test
  fun base64AndFrames() {
    assertEquals("", WsConnection.base64(ByteArray(0)))
    assertEquals("Zm9vYg==", WsConnection.base64("foob".toByteArray()))
    assertEquals("Zm9vYmE=", WsConnection.base64("fooba".toByteArray()))
    assertEquals("Zm9vYmFy", WsConnection.base64("foobar".toByteArray()))
    assertTrue(WsConnection.isValidKey("dGhlIHNhbXBsZSBub25jZQ=="))
    assertFalse(WsConnection.isValidKey("short=="))
    val f = WsConnection.encodeFrame(0x2, ByteArray(300))
    assertEquals(0x82, f[0].toInt() and 0xff)
    assertEquals(126, f[1].toInt())
    assertEquals(304, f.size)
  }
}
