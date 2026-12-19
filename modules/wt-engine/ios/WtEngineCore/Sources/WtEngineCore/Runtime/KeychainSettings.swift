// Small counters that must live exactly as long as the team keys. iOS deletes UserDefaults with
// the app but keeps the keychain, so after a reinstall the phone is the same member again.
#if canImport(Security)
  import Foundation
  import Security

  /// Values are read from the keychain once and then kept in memory; writes happen in the
  /// background, because the engine stores a counter each time somebody starts to talk.
  public final class KeychainSettings: SettingsStore {
    private let service: String
    private let lock = NSLock()
    private let writer = DispatchQueue(label: "wt.keychain", qos: .utility)
    private var known: [String: String?] = [:]

    public init(service: String) { self.service = service }

    public func string(_ key: String) -> String? {
      lock.lock()
      defer { lock.unlock() }
      if let value = known[key] { return value }
      let (value, certain) = read(key)
      // Before the first unlock the keychain is closed: ask again next time.
      if certain { known[key] = .some(value) }
      return value
    }

    public func setString(_ key: String, _ value: String?) {
      lock.lock()
      known[key] = .some(value)
      writer.async { [self] in write(key, value) }
      lock.unlock()
    }

    public func int(_ key: String) -> Int64? { string(key).flatMap { Int64($0) } }
    public func setInt(_ key: String, _ value: Int64?) { setString(key, value.map { String($0) }) }

    /// Waits until everything is stored.
    public func flush() { writer.sync {} }

    private func item(_ key: String) -> [CFString: Any] {
      [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: key]
    }

    private func read(_ key: String) -> (String?, Bool) {
      var query = item(key)
      query[kSecReturnData] = true
      var found: CFTypeRef?
      let status = SecItemCopyMatching(query as CFDictionary, &found)
      guard status == errSecSuccess, let data = found as? Data else {
        return (nil, status == errSecItemNotFound)
      }
      return (String(data: data, encoding: .utf8), true)
    }

    private func write(_ key: String, _ value: String?) {
      guard let value else {
        SecItemDelete(item(key) as CFDictionary)
        return
      }
      let data = Data(value.utf8)
      let status = SecItemUpdate(item(key) as CFDictionary, [kSecValueData: data] as [CFString: Any] as CFDictionary)
      guard status == errSecItemNotFound else { return }
      var new = item(key)
      new[kSecValueData] = data
      new[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      SecItemAdd(new as CFDictionary, nil)
    }
  }
#endif
