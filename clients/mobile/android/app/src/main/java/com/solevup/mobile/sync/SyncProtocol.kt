package com.solevup.mobile.sync

import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URL

/**
 * LAN 同步协议常量与工具，全部对齐 desktop
 * （lib.rs 的 API 端口、sync_discovery.rs 的发现报文、db.rs 的 sync_pair_code）。
 */
object SyncProtocol {
  // HTTP API 和 UDP 发现共用同一端口：desktop 把广播发到 group:port、把回应单播到 addr:port，
  // 两端端口不一致就互相发现不了。
  const val DEFAULT_PORT = 39733
  const val MULTICAST_GROUP = "224.0.0.167"
  const val DISCOVERY_VERSION = "1.0"
  private const val CHAT_AUDIO_SEGMENT_MAX_LEN = 96

  // 蜂窝 / VPN 网卡上没有可配对的电脑，不展示也不发广播
  private val NON_LAN_PREFIXES = listOf("rmnet", "ccmni", "pdp", "dummy", "tun", "ppp")

  /** 补 scheme 和默认端口，存库与发请求都用这个形态。 */
  /** 图片 id 会拼进路径，只收发送端生成的格式 */
  fun isChatImageId(id: String): Boolean =
    id.length == 16 && id.all { it in '0'..'9' || it in 'a'..'f' }

  /**
   * 录音的相对路径会拼进本机路径，只收两端自己会生成的形状 "<会话 id>/<文件名>.wav"
   * （desktop chat_audio.rs is_chat_audio_path 是同一规则，改要一起改）：
   *   · 正好两段，用 / 分开（没有反斜杠、盘符、..、空段）
   *   · 会话 id：字母、数字、-、_
   *   · 文件名：数字开头（是时间戳），字母、数字、-、_、+，以 .wav 结尾
   */
  fun isChatAudioPath(path: String): Boolean {
    val parts = path.split('/')
    if (parts.size != 2) return false
    val session = parts[0]
    val file = parts[1]
    if (!file.endsWith(".wav")) return false
    val stem = file.removeSuffix(".wav")
    val sessionOk = session.isNotEmpty() && session.length <= CHAT_AUDIO_SEGMENT_MAX_LEN &&
      session.all { isAsciiLetterOrDigit(it) || it == '-' || it == '_' }
    val stemOk = stem.isNotEmpty() && stem.length <= CHAT_AUDIO_SEGMENT_MAX_LEN && stem[0] in '0'..'9' &&
      stem.all { isAsciiLetterOrDigit(it) || it == '-' || it == '_' || it == '+' }
    return sessionOk && stemOk
  }

  private fun isAsciiLetterOrDigit(c: Char): Boolean = c in '0'..'9' || c in 'a'..'z' || c in 'A'..'Z'

  /** 对端回的是不是一个 WAV（旧版对端没有这个接口时回的不是）。head = 响应开头的字节，len = 其中有效的长度 */
  fun isWavHeader(head: ByteArray, len: Int): Boolean =
    len >= 12 && head.size >= 12 &&
      head[0] == 'R'.code.toByte() && head[1] == 'I'.code.toByte() && head[2] == 'F'.code.toByte() && head[3] == 'F'.code.toByte() &&
      head[8] == 'W'.code.toByte() && head[9] == 'A'.code.toByte() && head[10] == 'V'.code.toByte() && head[11] == 'E'.code.toByte()

  fun normalizeBase(raw: String): String {
    val trimmed = raw.trim().trimEnd('/')
    val withScheme = if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      trimmed
    } else "http://$trimmed"
    val url = URL(withScheme)
    val port = if (url.port == -1) DEFAULT_PORT else url.port
    return "${url.protocol}://${url.host}:$port"
  }

  /** 跟 desktop db.rs sync_pair_code 一致的 FNV-1a 64bit，格式 XXXX-XXXX。 */
  fun pairCode(deviceId: String): String {
    val input = "solevup:sync:v1:$deviceId"
    var hash = 0xcbf29ce484222325UL
    for (byte in input.toByteArray(Charsets.UTF_8)) {
      hash = hash xor (byte.toUByte().toULong())
      hash = (hash * 0x100000001b3UL)
    }
    val hex = hash.toString(16).padStart(16, '0')
    return "${hex.substring(0, 4)}-${hex.substring(4, 8)}".uppercase()
  }

  /** 可用于局域网通信的网卡（up、非回环、非虚拟、有 IPv4）。 */
  fun lanInterfaces(): List<NetworkInterface> {
    val out = ArrayList<NetworkInterface>()
    try {
      val ifs = NetworkInterface.getNetworkInterfaces() ?: return out
      for (nif in ifs) {
        if (!nif.isUp || nif.isLoopback || nif.isVirtual) continue
        if (NON_LAN_PREFIXES.any { nif.name.startsWith(it) }) continue
        if (nif.inetAddresses.toList().none { it is Inet4Address && !it.isLoopbackAddress }) continue
        out.add(nif)
      }
    } catch (_: Throwable) {
      // 枚举失败等同无网卡，下次网络变化再试
    }
    return out
  }

  fun lanIpv4Addresses(): List<String> =
    lanInterfaces().flatMap { nif ->
      nif.inetAddresses.toList()
        .filter { it is Inet4Address && !it.isLoopbackAddress }
        .mapNotNull { it.hostAddress }
    }
}
