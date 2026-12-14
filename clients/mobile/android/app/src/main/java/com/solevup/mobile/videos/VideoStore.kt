package com.solevup.mobile.videos

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * 视频同步记在本机的东西（只在这台手机上，不进同步；规则见 VideoSync.kt 文件头）：
 *   · selected：主人选了要下到手机的 id
 *   · catalog：上次拿到的电脑清单（连不上电脑时也列得出电脑上有哪些）；没拿到过是 null
 *   · parts：每个没下完的 .part 是电脑上哪个版本（etag），续传时带 If-Range
 *   · known：选过、下过的视频叫什么、多长、语境页是哪页（电脑上删了也还认得）
 *   · allowMetered：「用流量也下」，默认关
 */
class VideoStore private constructor(ctx: Context) {
  private val prefs: SharedPreferences = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
  val dir: File = File(ctx.filesDir, VideoSync.DIR)

  @Synchronized
  fun selected(): Set<String> = readSet(KEY_SELECTED)

  @Synchronized
  fun setSelected(ids: Collection<String>, on: Boolean) {
    val next = readSet(KEY_SELECTED).toMutableSet()
    for (id in ids) {
      if (!VideoSync.isVideoId(id)) continue
      if (on) next.add(id) else next.remove(id)
    }
    prefs.edit().putString(KEY_SELECTED, JSONArray(next.sorted()).toString()).apply()
  }

  @Synchronized
  fun catalog(): List<VideoSync.RemoteVideo>? {
    val raw = prefs.getString(KEY_CATALOG, null) ?: return null
    return try { VideoSync.catalogFromJson(JSONArray(raw)) } catch (_: Throwable) { null }
  }

  @Synchronized
  fun catalogAt(): Long = prefs.getLong(KEY_CATALOG_AT, 0L)

  @Synchronized
  fun saveCatalog(list: List<VideoSync.RemoteVideo>) {
    prefs.edit()
      .putString(KEY_CATALOG, VideoSync.catalogToJson(list).toString())
      .putLong(KEY_CATALOG_AT, System.currentTimeMillis())
      .apply()
    // 选了的视频顺手记下名字，电脑上删了也还认得
    val sel = selected()
    for (v in list) if (v.id in sel) remember(v)
  }

  @Synchronized
  fun partEtag(id: String): String? = readMap(KEY_PARTS).optString(id).ifEmpty { null }

  @Synchronized
  fun setPartEtag(id: String, etag: String?) {
    val m = readMap(KEY_PARTS)
    if (etag == null) m.remove(id) else m.put(id, etag)
    prefs.edit().putString(KEY_PARTS, m.toString()).apply()
  }

  @Synchronized
  fun known(): Map<String, VideoSync.Known> {
    val m = readMap(KEY_KNOWN)
    val out = HashMap<String, VideoSync.Known>()
    for (id in m.keys()) {
      val o = m.optJSONObject(id) ?: continue
      out[id] = VideoSync.Known(
        id = id,
        title = o.optString("title").ifBlank { id },
        durationSec = if (o.isNull("duration_sec")) null else o.optLong("duration_sec").takeIf { it > 0 },
        contextPageId = if (o.isNull("context_page_id")) null else o.optString("context_page_id").ifBlank { null },
        bvid = if (o.isNull("bvid")) null else o.optString("bvid").ifBlank { null },
        transcribed = o.optBoolean("transcribed"),
      )
    }
    return out
  }

  @Synchronized
  fun remember(v: VideoSync.RemoteVideo) {
    val m = readMap(KEY_KNOWN)
    m.put(v.id, JSONObject().apply {
      put("title", v.title)
      put("duration_sec", v.durationSec ?: JSONObject.NULL)
      put("context_page_id", v.contextPageId ?: JSONObject.NULL)
      put("bvid", v.bvid ?: JSONObject.NULL)
      put("transcribed", v.transcribed)
    })
    prefs.edit().putString(KEY_KNOWN, m.toString()).apply()
  }

  @Synchronized
  fun forgetKnown(id: String) {
    val m = readMap(KEY_KNOWN)
    m.remove(id)
    prefs.edit().putString(KEY_KNOWN, m.toString()).apply()
  }

  @Synchronized
  fun allowMetered(): Boolean = prefs.getBoolean(KEY_ALLOW_METERED, false)

  @Synchronized
  fun setAllowMetered(on: Boolean) {
    prefs.edit().putBoolean(KEY_ALLOW_METERED, on).apply()
  }

  /** videos 文件夹里的文件 */
  fun localFiles(): List<VideoSync.LocalFile> =
    (dir.listFiles() ?: emptyArray()).filter { it.isFile }.map { VideoSync.LocalFile(it.name, it.length(), it.lastModified()) }

  /** 下完的那个文件；没有给 null */
  fun completeFile(id: String): File? {
    if (!VideoSync.isVideoId(id)) return null
    return (dir.listFiles() ?: emptyArray()).firstOrNull { f ->
      val p = VideoSync.parseFileName(f.name)
      f.isFile && p != null && p.id == id && !p.partial
    }
  }

  private fun readSet(key: String): Set<String> {
    val raw = prefs.getString(key, null) ?: return emptySet()
    return try {
      val arr = JSONArray(raw)
      (0 until arr.length()).map { arr.optString(it) }.filter { VideoSync.isVideoId(it) }.toSet()
    } catch (_: Throwable) {
      emptySet()
    }
  }

  private fun readMap(key: String): JSONObject = try {
    JSONObject(prefs.getString(key, null) ?: "{}")
  } catch (_: Throwable) {
    JSONObject()
  }

  companion object {
    private const val PREFS = "solevup_videos"
    private const val KEY_SELECTED = "selected"
    private const val KEY_CATALOG = "catalog"
    private const val KEY_CATALOG_AT = "catalog_at"
    private const val KEY_PARTS = "parts"
    private const val KEY_KNOWN = "known"
    private const val KEY_ALLOW_METERED = "allow_metered"

    @Volatile private var instance: VideoStore? = null

    fun shared(ctx: Context): VideoStore =
      instance ?: synchronized(this) { instance ?: VideoStore(ctx.applicationContext).also { instance = it } }
  }
}
