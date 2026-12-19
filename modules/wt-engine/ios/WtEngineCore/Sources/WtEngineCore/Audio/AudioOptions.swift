// The user's voice and cue switches (Kotlin twins: VoicePrefs, PttFeedbackPrefs). Stored natively
// because capture and cues run without JS. Plain flags, no secrets.

extension SettingsStore {
  fileprivate func flag(_ key: String, _ fallback: Bool) -> Bool { int(key).map { $0 != 0 } ?? fallback }
  fileprivate func setFlag(_ key: String, _ value: Bool) { setInt(key, value ? 1 : 0) }
}

/// Voice processing switches (ADR-047).
public struct VoiceOptions: Equatable, Sendable {
  public var noiseSuppression = true
  /// Do not send silence while the talk button is held.
  public var silenceTrim = true
  /// Hands-free: talk starts when you speak; the microphone stays open while online.
  public var vox = false

  public init() {}

  public init(_ store: SettingsStore) {
    noiseSuppression = store.flag("voice.noiseSuppression", true)
    silenceTrim = store.flag("voice.silenceTrim", true)
    vox = store.flag("voice.vox", false)
  }

  public func save(_ store: SettingsStore) {
    store.setFlag("voice.noiseSuppression", noiseSuppression)
    store.setFlag("voice.silenceTrim", silenceTrim)
    store.setFlag("voice.vox", vox)
  }

  public func map(mlAvailable: Bool) -> JsMap {
    ["noiseSuppression": noiseSuppression, "silenceTrim": silenceTrim, "vox": vox, "mlAvailable": mlAvailable]
  }
}

/// PTT cue switches (ADR-033).
public struct PttFeedbackOptions: Equatable, Sendable {
  public var tones = true
  public var haptics = true
  /// The listener's beep after a received burst; its own switch, apart from `tones`.
  public var overBeep = true

  public init() {}

  public init(_ store: SettingsStore) {
    tones = store.flag("ptt.tones", true)
    haptics = store.flag("ptt.haptics", true)
    overBeep = store.flag("ptt.overBeep", true)
  }

  public func save(_ store: SettingsStore) {
    store.setFlag("ptt.tones", tones)
    store.setFlag("ptt.haptics", haptics)
    store.setFlag("ptt.overBeep", overBeep)
  }

  public func map() -> JsMap { ["tones": tones, "haptics": haptics, "overBeep": overBeep] }
}
