// Swift twin of engine/core/crypto/Aead.kt and Hkdf.kt.
// iOS uses CryptoKit; elsewhere (Windows/Linux test builds) apple/swift-crypto offers the same API.
#if canImport(CryptoKit)
  import CryptoKit
#else
  import Crypto
#endif

public enum AeadErrorReason: String, Error, Equatable, Sendable {
  case AUTH_FAILED
  case INVALID_PARAMETERS
}

public enum Aead {
  public static let aes256KeySize = 32
  public static let aesGcmNonceSize = 12
  public static let aesGcmTagSize = 16

  /// AES-256-GCM seal returning ciphertext || tag16.
  public static func seal(key: [UInt8], nonce: [UInt8], plaintext: [UInt8], aad: [UInt8])
    -> Result<[UInt8], AeadErrorReason>
  {
    if key.count != aes256KeySize || nonce.count != aesGcmNonceSize {
      return .failure(.INVALID_PARAMETERS)
    }
    do {
      let box = try AES.GCM.seal(
        plaintext, using: SymmetricKey(data: key), nonce: try AES.GCM.Nonce(data: nonce),
        authenticating: aad)
      return .success(Array(box.ciphertext) + Array(box.tag))
    } catch {
      return .failure(.INVALID_PARAMETERS)
    }
  }

  /// Opens ciphertext || tag16. Never throws; every failure is AUTH_FAILED.
  public static func open(key: [UInt8], nonce: [UInt8], ciphertextWithTag: [UInt8], aad: [UInt8])
    -> Result<[UInt8], AeadErrorReason>
  {
    if key.count != aes256KeySize || nonce.count != aesGcmNonceSize
      || ciphertextWithTag.count < aesGcmTagSize
    {
      return .failure(.AUTH_FAILED)
    }
    do {
      let split = ciphertextWithTag.count - aesGcmTagSize
      let box = try AES.GCM.SealedBox(
        nonce: try AES.GCM.Nonce(data: nonce),
        ciphertext: ciphertextWithTag[0..<split],
        tag: ciphertextWithTag[split...])
      let opened = try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
      return .success(Array(opened))
    } catch {
      return .failure(.AUTH_FAILED)
    }
  }
}

public enum Hkdf {
  public static let hashLen = 32

  public static func sha256(_ data: [UInt8]) -> [UInt8] {
    Array(SHA256.hash(data: data))
  }

  public static func constantTimeEquals(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    if a.count != b.count { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count { diff |= a[i] ^ b[i] }
    return diff == 0
  }

  public static func hmacSha256(key: [UInt8], data: [UInt8]) -> [UInt8] {
    // HMAC zero-pads short keys, so an empty key equals 32 zero bytes (matches the Kotlin twin).
    let effective = key.isEmpty ? [UInt8](repeating: 0, count: hashLen) : key
    return Array(HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: effective)))
  }

  public static func extract(salt: [UInt8]?, ikm: [UInt8]) -> [UInt8] {
    let s = (salt == nil || salt!.isEmpty) ? [UInt8](repeating: 0, count: hashLen) : salt!
    return hmacSha256(key: s, data: ikm)
  }

  public static func expand(prk: [UInt8], info: [UInt8], length: Int) -> [UInt8] {
    precondition(prk.count >= hashLen, "HKDF PRK must be at least \(hashLen) bytes")
    precondition(length >= 0 && length <= 255 * hashLen, "HKDF output length out of range")
    if length == 0 { return [] }
    var out = [UInt8]()
    out.reserveCapacity(length)
    var prev = [UInt8]()
    var counter: UInt8 = 1
    while out.count < length {
      prev = hmacSha256(key: prk, data: prev + info + [counter])
      out.append(contentsOf: prev.prefix(length - out.count))
      counter &+= 1
    }
    return out
  }

  public static func deriveKey(ikm: [UInt8], salt: [UInt8]?, info: [UInt8], length: Int) -> [UInt8] {
    var prk = extract(salt: salt, ikm: ikm)
    defer { prk.zeroize() }
    return expand(prk: prk, info: info, length: length)
  }
}
