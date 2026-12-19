// Swift twin of engine/core/safety/ManDownLogic.kt (ADR-042). Pure logic, fed by CoreMotion
// on iOS. Values in m/s^2 (CoreMotion reports g: multiply by `gravity` first).

/// Man down: no movement for `stillMs`. Fall: free fall, an impact soon after, then stillness
/// for `fallStillMs`. `onSample` returns "fall" or "mandown" once, then nothing until `reset`.
public final class ManDownLogic {
  public static let gravity = 9.81
  public static let reasonManDown = "mandown"
  public static let reasonFall = "fall"

  private let stillMs: Int64
  private let fallStillMs: Int64
  private let moveThreshold: Double
  private let freeFallMax: Double
  private let freeFallMinMs: Int64
  private let impactMin: Double
  private let impactWindowMs: Int64

  private var lastMoveMs: Int64 = -1
  private var prevMag = Double.nan
  private var freeFallStartMs: Int64 = -1
  private var freeFallEndMs: Int64 = -1
  private var impactAtMs: Int64 = -1
  private var fired = false
  public private(set) var lastMagnitude = Double.nan

  public init(
    stillMs: Int64 = 90_000, fallStillMs: Int64 = 5_000, moveThreshold: Double = 1.2, freeFallMax: Double = 3.0,
    freeFallMinMs: Int64 = 60, impactMin: Double = 24.0, impactWindowMs: Int64 = 1_000
  ) {
    self.stillMs = stillMs
    self.fallStillMs = fallStillMs
    self.moveThreshold = moveThreshold
    self.freeFallMax = freeFallMax
    self.freeFallMinMs = freeFallMinMs
    self.impactMin = impactMin
    self.impactWindowMs = impactWindowMs
  }

  public func msSinceMove(nowMs: Int64) -> Int64 { lastMoveMs < 0 ? 0 : nowMs - lastMoveMs }

  public func reset(nowMs: Int64) {
    lastMoveMs = nowMs
    prevMag = .nan
    freeFallStartMs = -1
    freeFallEndMs = -1
    impactAtMs = -1
    fired = false
  }

  public func onSample(nowMs: Int64, x: Double, y: Double, z: Double) -> String? {
    if lastMoveMs < 0 { lastMoveMs = nowMs }
    let mag = (x * x + y * y + z * z).squareRoot()
    let moved = abs(mag - Self.gravity) > moveThreshold || (!prevMag.isNaN && abs(mag - prevMag) > moveThreshold)
    prevMag = mag
    lastMagnitude = mag

    if mag < freeFallMax {
      if freeFallStartMs < 0 { freeFallStartMs = nowMs }
      freeFallEndMs = nowMs
    } else if freeFallStartMs >= 0 {
      let longEnough = freeFallEndMs - freeFallStartMs >= freeFallMinMs
      if mag > impactMin && longEnough && nowMs - freeFallEndMs <= impactWindowMs {
        impactAtMs = nowMs
        freeFallStartMs = -1
      } else if nowMs - freeFallEndMs > impactWindowMs {
        freeFallStartMs = -1
      }
    }

    if moved { lastMoveMs = nowMs }
    if fired { return nil }

    if impactAtMs >= 0 {
      if nowMs - impactAtMs > fallStillMs + 10_000 {
        impactAtMs = -1 // got up and moved on
      } else if nowMs - lastMoveMs >= fallStillMs && lastMoveMs >= impactAtMs {
        fired = true
        return Self.reasonFall
      }
    }
    if nowMs - lastMoveMs >= stillMs {
      fired = true
      return Self.reasonManDown
    }
    return nil
  }
}
