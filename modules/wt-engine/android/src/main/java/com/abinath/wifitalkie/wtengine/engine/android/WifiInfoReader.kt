package com.abinath.wifitalkie.wtengine.engine.android

import android.content.Context
import android.net.wifi.WifiManager

/**
 * Wi-Fi link facts for the HUD (ADR-043): signal (RSSI), frequency and link speed of this
 * phone's Wi-Fi connection. No SSID/BSSID (those need location access and are not shown).
 * `connected` is false when the phone is not a Wi-Fi client (for example it is the hotspot).
 */
object WifiInfoReader {
  fun read(context: Context): Map<String, Any?> {
    val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      ?: return mapOf("connected" to false)
    @Suppress("DEPRECATION")
    val info = runCatching { wm.connectionInfo }.getOrNull()
    val rssi = info?.rssi ?: INVALID_RSSI
    val freq = info?.frequency ?: -1
    if (info == null || info.networkId == -1 && freq <= 0 || rssi <= INVALID_RSSI) {
      return mapOf("connected" to false, "wifiEnabled" to wm.isWifiEnabled)
    }
    return mapOf(
      "connected" to true,
      "wifiEnabled" to true,
      "rssi" to rssi,
      "frequencyMhz" to freq,
      "linkSpeedMbps" to info.linkSpeed
    )
  }

  private const val INVALID_RSSI = -127
}