package com.abinath.wifitalkie.wtengine.engine.android.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.NetworkInterface

data class WifiBindingInfo(
  val network: Network?,
  val localIpv4: String?
)

/**
 * Resolves the active Wi-Fi client Network for socket binding (ADR-023) and gracefully falls
 * back to wildcard binding + local interface IPv4 scan when the device itself is a Wi-Fi hotspot.
 */
object WifiNetworkBinder {
  fun resolveWifiBinding(context: Context): WifiBindingInfo {
    val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
    if (cm != null) {
      val wifiNet = findActiveWifiNetwork(cm)
      if (wifiNet != null) {
        val ip = extractIpv4FromLinkProperties(cm, wifiNet) ?: findLocalWifiIpv4Fallback()
        return WifiBindingInfo(network = wifiNet, localIpv4 = ip)
      }
    }
    // Hotspot mode (no TRANSPORT_WIFI client Network): wildcard bind + interface IPv4 discovery
    return WifiBindingInfo(network = null, localIpv4 = findLocalWifiIpv4Fallback())
  }

  fun bindDatagramSocketBestEffort(network: Network?, socket: DatagramSocket): Boolean {
    if (network == null) {
      return false
    }
    return runCatching {
      network.bindSocket(socket)
      true
    }.getOrDefault(false)
  }

  @Suppress("DEPRECATION")
  private fun findActiveWifiNetwork(cm: ConnectivityManager): Network? {
    val networks = runCatching { cm.allNetworks }.getOrNull() ?: return null
    for (network in networks) {
      val caps = runCatching { cm.getNetworkCapabilities(network) }.getOrNull() ?: continue
      if (
        caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
        !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
      ) {
        return network
      }
    }
    return null
  }

  private fun extractIpv4FromLinkProperties(cm: ConnectivityManager, network: Network): String? {
    val lp = runCatching { cm.getLinkProperties(network) }.getOrNull() ?: return null
    for (la in lp.linkAddresses) {
      val addr = la.address
      if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
        return addr.hostAddress
      }
    }
    return null
  }

  private fun findLocalWifiIpv4Fallback(): String? {
    val ifaces = runCatching { NetworkInterface.getNetworkInterfaces() }.getOrNull() ?: return null
    var fallback: String? = null
    while (ifaces.hasMoreElements()) {
      val nif = ifaces.nextElement()
      val isUp = runCatching { nif.isUp && !nif.isLoopback }.getOrDefault(false)
      if (!isUp) continue
      val name = nif.name.lowercase()
      val preferred = name.startsWith("wlan") || name.startsWith("ap") || name.startsWith("swlan")
      val addrs = nif.inetAddresses
      while (addrs.hasMoreElements()) {
        val addr = addrs.nextElement()
        if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
          val host = addr.hostAddress ?: continue
          if (preferred) {
            return host
          }
          if (fallback == null) {
            fallback = host
          }
        }
      }
    }
    return fallback
  }
}
