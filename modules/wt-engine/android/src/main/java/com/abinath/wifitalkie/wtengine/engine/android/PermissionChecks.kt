package com.abinath.wifitalkie.wtengine.engine.android

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import androidx.core.content.ContextCompat

object PermissionChecks {
  private const val PERMISSION_ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
  private const val API_LEVEL_ANDROID_17 = 37

  fun hasRecordAudio(context: Context): Boolean {
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.RECORD_AUDIO
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun hasPostNotifications(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return true
    }
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun hasNearbyWifiDevices(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return true
    }
    return ContextCompat.checkSelfPermission(
      context,
      Manifest.permission.NEARBY_WIFI_DEVICES
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun hasLocalNetwork(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < API_LEVEL_ANDROID_17) {
      return true
    }
    return ContextCompat.checkSelfPermission(
      context,
      PERMISSION_ACCESS_LOCAL_NETWORK
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun missingDiscoveryPermissionReason(context: Context): String? {
    if (!hasNearbyWifiDevices(context)) {
      return "PERMISSION_NEARBY_WIFI_DENIED"
    }
    if (!hasLocalNetwork(context)) {
      return "PERMISSION_LOCAL_NETWORK_DENIED"
    }
    return null
  }

  fun isIgnoringBatteryOptimizations(context: Context): Boolean {
    val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
    return pm.isIgnoringBatteryOptimizations(context.packageName)
  }

  fun sdkInt(): Int = Build.VERSION.SDK_INT
}
