package com.solevup.mobile.watch

import android.content.Context
import com.solevup.mobile.solevupdb.SolevupDb
import com.solevup.mobile.syncclient.SyncClient
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.net.URLEncoder
import java.time.LocalDateTime

// ══════════════════════════════════════════════
// 手机执行监督规则 · 从电脑拉一份协议、章程、监督规则、预设（存盘格式见 WatchModel.kt WatchSnapshot.parse）
//   配了几台电脑时按最近同步的先试，取第一台认得出来的（先过 SyncClient.verifyPeer 的挑战应答再发令牌，
//   同 SyncCoordinator.runRound；对面是手机就跳过）。读的是桌面端 protocols_api.rs 那几个带令牌可读的接口。
// ══════════════════════════════════════════════

object WatchFetcher {
  class FetchException(message: String) : Exception(message)

  private const val CONNECT_TIMEOUT_MS = 4_000
  private const val READ_TIMEOUT_MS = 15_000
  private const val MAX_BODY_LEN = 8 * 1024 * 1024

  fun fetch(context: Context): JSONObject {
    val db = SolevupDb.shared(context)
    val links = db.listLinkedDevices().sortedByDescending { it.lastSyncedAt ?: "" }
    if (links.isEmpty()) throw FetchException("还没有配对电脑")
    var lastError: String? = null
    for (link in links) {
      try {
        val hello = SyncClient.verifyPeer(link.lastBase, db.deviceId(), link.deviceId, link.authToken)
        if (hello.optString("device_type") == "mobile") continue
        return fetchFrom(link.lastBase, link.authToken)
      } catch (t: Throwable) {
        lastError = "${link.alias}：${t.message ?: t.javaClass.simpleName}"
      }
    }
    throw FetchException(lastError ?: "没有配对的电脑")
  }

  private fun fetchFrom(base: String, token: String): JSONObject {
    val protocols = getArray(base, "/api/protocols", token)
    val out = JSONArray()
    for (i in 0 until protocols.length()) {
      val p = protocols.optJSONObject(i) ?: continue
      val id = p.optString("id").takeIf { it.isNotEmpty() } ?: continue
      val view = getObject(base, "/api/protocols/${URLEncoder.encode(id, "UTF-8")}/charter", token)
      out.put(JSONObject().put("id", id).put("name", p.optString("name")).put("view", view))
    }
    return JSONObject()
      .put("fetched_at", WatchTime.fmt(LocalDateTime.now()))
      .put("protocols", out)
      .put("rules", getArray(base, "/api/watch-rules", token))
      .put("presets", getArray(base, "/api/watch-presets", token))
  }

  private fun getArray(base: String, path: String, token: String): JSONArray =
    envelope(base, path, token).optJSONArray("data") ?: JSONArray()

  private fun getObject(base: String, path: String, token: String): JSONObject =
    envelope(base, path, token).optJSONObject("data") ?: JSONObject()

  private fun envelope(base: String, path: String, token: String): JSONObject {
    val conn = (URL("$base$path").openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = CONNECT_TIMEOUT_MS
      readTimeout = READ_TIMEOUT_MS
      setRequestProperty("Accept", "application/json")
      setRequestProperty("Authorization", "Bearer $token")
      useCaches = false
    }
    try {
      val code = conn.responseCode
      if (code !in 200..299) throw FetchException("GET $path -> HTTP $code")
      val bytes = conn.inputStream.use { it.readBytes() }
      if (bytes.size > MAX_BODY_LEN) throw FetchException("$path 响应过大")
      val json = JSONObject(String(bytes, Charsets.UTF_8))
      if (!json.optBoolean("success")) throw FetchException(json.optString("error", "$path 出错"))
      return json
    } finally {
      conn.disconnect()
    }
  }
}
