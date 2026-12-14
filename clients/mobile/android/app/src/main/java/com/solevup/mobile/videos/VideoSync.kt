package com.solevup.mobile.videos

import org.json.JSONArray
import org.json.JSONObject

/**
 * 电脑上的视频挑着下到手机（Fairy 设置 → 存储空间 → 视频；界面 src/components/fairy/StorageVideos.tsx）。
 *
 * 电脑那头：GET /api/sync/videos（清单）、GET /api/sync/videos/{id}（文件，支持 Range / If-Range），
 * 规则在 desktop src-tauri/src/sync_videos.rs 文件头；id 的形状、续传这里有一份，改要两端一起改。
 *
 *   · 选了哪些存在本机（VideoStore.kt，SharedPreferences），同步时电脑连得上就在后台下（VideoDownloads.kt）
 *   · 文件在 filesDir/videos：下完的是 <id>.<ext>，没下完的是 <id>.<ext>.part；id 只许字母、数字、- 和 _，
 *     所以文件名第一个点前面就是 id，能对回电脑上那一个。这些都不算存储空间里「没人用的文件」
 *   · 续传：.part 是哪个版本（电脑给的 etag）记在 VideoStore；接着下时带 Range: bytes=<已有>- 和 If-Range: <etag>。
 *     电脑回 206 且从这里接上 → 接在后面写；回 200（文件换过）→ 从头写；回 416 → 已有的和电脑上一样大就算下完，否则从头来。
 *     电脑上的 etag 和记下的不一样、或者 .part 比电脑上的还大，先删掉 .part 从头来
 *   · 默认只在不按流量计费的网络（Wi-Fi）上下；主人可以打开「用流量也下」
 *   · 删掉手机上这份 = 取消选择 + 删文件（下完的和没下完的），电脑上的不动
 *
 * 这里只放不碰安卓 API 的部分（JVM 单测在 app/src/test/.../videos/VideoSyncTest.kt）。
 */
object VideoSync {
  const val DIR = "videos"
  const val PART_SUFFIX = ".part"

  /** 电脑清单里的一个视频（字段和 desktop SyncVideo 一样） */
  data class RemoteVideo(
    val id: String,
    val title: String,
    val bytes: Long,
    val ext: String,
    val etag: String,
    val time: Long,
    val durationSec: Long?,
    val transcribed: Boolean,
    val contextPageId: String?,
    val bvid: String?,
    /** 哪台电脑上有（已配对设备的 device_id） */
    val deviceId: String,
  )

  fun isVideoId(id: String): Boolean =
    id.isNotEmpty() && id.length <= 64 && id.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' || it == '_' }

  fun isExt(ext: String): Boolean = ext.isNotEmpty() && ext.length <= 5 && ext.all { it in 'a'..'z' || it in '0'..'9' }

  fun fileName(id: String, ext: String): String = "$id.$ext"
  fun partName(id: String, ext: String): String = "$id.$ext$PART_SUFFIX"

  /** filesDir/videos 里的一个文件名 → (id, ext, 没下完)。认不出来的给 null */
  data class ParsedName(val id: String, val ext: String, val partial: Boolean)

  fun parseFileName(name: String): ParsedName? {
    val partial = name.endsWith(PART_SUFFIX)
    val base = if (partial) name.removeSuffix(PART_SUFFIX) else name
    val dot = base.indexOf('.')
    if (dot <= 0) return null
    val id = base.substring(0, dot)
    val ext = base.substring(dot + 1)
    if (!isVideoId(id) || !isExt(ext)) return null
    return ParsedName(id, ext, partial)
  }

  // ── 清单 ──

  /** GET /api/sync/videos 的回复 → 清单。对面不是电脑（手机互相配对、旧版本）或回得不对时给 null */
  fun parseCatalog(text: String, deviceId: String): List<RemoteVideo>? {
    val envelope = try { JSONObject(text) } catch (_: Throwable) { return null }
    if (!envelope.optBoolean("success")) return null
    val data = envelope.optJSONArray("data") ?: return null
    val out = ArrayList<RemoteVideo>()
    for (i in 0 until data.length()) {
      val o = data.optJSONObject(i) ?: continue
      val id = o.optString("id")
      val ext = o.optString("ext", "mp4").lowercase()
      val bytes = o.optLong("bytes", -1)
      val etag = o.optString("etag")
      if (!isVideoId(id) || !isExt(ext) || bytes <= 0 || etag.isEmpty()) continue
      out.add(
        RemoteVideo(
          id = id,
          title = o.optString("title").ifBlank { id },
          bytes = bytes,
          ext = ext,
          etag = etag,
          time = o.optLong("time", 0),
          durationSec = if (o.isNull("duration_sec")) null else o.optLong("duration_sec").takeIf { it > 0 },
          transcribed = o.optBoolean("transcribed"),
          contextPageId = if (o.isNull("context_page_id")) null else o.optString("context_page_id").ifBlank { null },
          bvid = if (o.isNull("bvid")) null else o.optString("bvid").ifBlank { null },
          deviceId = deviceId,
        ),
      )
    }
    return out
  }

  fun remoteToJson(v: RemoteVideo): JSONObject = JSONObject().apply {
    put("id", v.id)
    put("title", v.title)
    put("bytes", v.bytes)
    put("ext", v.ext)
    put("etag", v.etag)
    put("time", v.time)
    put("duration_sec", v.durationSec ?: JSONObject.NULL)
    put("transcribed", v.transcribed)
    put("context_page_id", v.contextPageId ?: JSONObject.NULL)
    put("bvid", v.bvid ?: JSONObject.NULL)
    put("device_id", v.deviceId)
  }

  fun remoteFromJson(o: JSONObject): RemoteVideo? {
    val id = o.optString("id")
    val ext = o.optString("ext", "mp4")
    if (!isVideoId(id) || !isExt(ext)) return null
    return RemoteVideo(
      id = id,
      title = o.optString("title").ifBlank { id },
      bytes = o.optLong("bytes"),
      ext = ext,
      etag = o.optString("etag"),
      time = o.optLong("time"),
      durationSec = if (o.isNull("duration_sec")) null else o.optLong("duration_sec").takeIf { it > 0 },
      transcribed = o.optBoolean("transcribed"),
      contextPageId = if (o.isNull("context_page_id")) null else o.optString("context_page_id").ifBlank { null },
      bvid = if (o.isNull("bvid")) null else o.optString("bvid").ifBlank { null },
      deviceId = o.optString("device_id"),
    )
  }

  fun catalogToJson(list: List<RemoteVideo>): JSONArray = JSONArray().apply { list.forEach { put(remoteToJson(it)) } }

  fun catalogFromJson(arr: JSONArray?): List<RemoteVideo> {
    if (arr == null) return emptyList()
    return (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let { remoteFromJson(it) } }
  }

  /** 几台电脑的清单并成一份：同一个 id 留文件最新的那份 */
  fun mergeCatalogs(lists: List<List<RemoteVideo>>): List<RemoteVideo> {
    val byId = LinkedHashMap<String, RemoteVideo>()
    for (list in lists) for (v in list) {
      val have = byId[v.id]
      if (have == null || v.time > have.time) byId[v.id] = v
    }
    return byId.values.sortedByDescending { it.time }
  }

  // ── 续传 ──

  sealed class ResumePlan {
    /** 从头下（先删掉 .part） */
    object Restart : ResumePlan()
    /** 从第 from 个字节接着下 */
    data class Resume(val from: Long) : ResumePlan()
    /** .part 已经和电脑上一样大，改名就算下完 */
    object Complete : ResumePlan()
  }

  /** 开始下之前：已有多少（.part 的大小，没有 = 0）、.part 是哪个版本（记下的 etag）、电脑上现在是什么样 */
  fun planResume(partBytes: Long, partEtag: String?, remoteEtag: String, remoteBytes: Long): ResumePlan = when {
    partBytes <= 0 -> ResumePlan.Restart
    partEtag == null || partEtag != remoteEtag -> ResumePlan.Restart
    partBytes > remoteBytes -> ResumePlan.Restart
    partBytes == remoteBytes -> ResumePlan.Complete
    else -> ResumePlan.Resume(partBytes)
  }

  /** Content-Range: bytes START-END/TOTAL → (start, end, total)；total 是 * 时给 -1 */
  data class ContentRange(val start: Long, val end: Long, val total: Long)

  fun parseContentRange(value: String?): ContentRange? {
    val v = value?.trim() ?: return null
    if (!v.startsWith("bytes ")) return null
    val rest = v.removePrefix("bytes ").trim()
    val slash = rest.indexOf('/')
    if (slash < 0) return null
    val range = rest.substring(0, slash)
    val total = rest.substring(slash + 1).let { if (it == "*") -1L else it.toLongOrNull() ?: return null }
    val dash = range.indexOf('-')
    if (dash <= 0) return null
    val start = range.substring(0, dash).toLongOrNull() ?: return null
    val end = range.substring(dash + 1).toLongOrNull() ?: return null
    if (end < start) return null
    return ContentRange(start, end, total)
  }

  sealed class WriteMode {
    /** 接在 .part 后面写 */
    object Append : WriteMode()
    /** 清空 .part，从头写 */
    object Truncate : WriteMode()
    /** .part 已经完整，不用再收（416 且大小对得上） */
    object AlreadyComplete : WriteMode()
    /** 不对劲（404、对不上的 206 等）：这次不写，.part 留着下次再说 */
    data class Fail(val reason: String) : WriteMode()
  }

  /** 收到回复后怎么写：from = 这次从第几个字节要的（0 = 从头），partBytes = .part 现在多大 */
  fun writeModeFor(code: Int, contentRange: String?, from: Long, partBytes: Long, remoteBytes: Long): WriteMode = when (code) {
    200 -> WriteMode.Truncate
    206 -> {
      val cr = parseContentRange(contentRange)
      when {
        cr == null -> WriteMode.Fail("电脑回的分段不对")
        cr.start == from && from == partBytes -> if (from == 0L) WriteMode.Truncate else WriteMode.Append
        cr.start == 0L -> WriteMode.Truncate
        else -> WriteMode.Fail("电脑回的分段接不上")
      }
    }
    416 -> if (partBytes == remoteBytes && partBytes > 0) WriteMode.AlreadyComplete else WriteMode.Fail("要的分段超出文件，从头再下")
    404 -> WriteMode.Fail("电脑上已经没有这个视频")
    else -> WriteMode.Fail("电脑回 HTTP $code")
  }

  // ── 列表 ──

  /** 本机 videos 文件夹里的一个文件 */
  data class LocalFile(val name: String, val bytes: Long, val time: Long)

  /** 记下的视频信息（选过或下过的），电脑上删了也还认得是哪个 */
  data class Known(val id: String, val title: String, val durationSec: Long?, val contextPageId: String?, val bvid: String?, val transcribed: Boolean)

  enum class Status {
    /** 手机上有 */
    HERE,
    /** 选了，正在下 / 等着下 */
    QUEUED,
    /** 只在电脑上，没选 */
    DESKTOP,
  }

  data class Row(
    val id: String,
    val title: String,
    /** 下完的：手机上这份的大小；其余：电脑上的大小（不知道是 0） */
    val bytes: Long,
    val time: Long,
    val durationSec: Long?,
    val transcribed: Boolean,
    val contextPageId: String?,
    val bvid: String?,
    val ext: String,
    val here: Boolean,
    /** 电脑上有没有；null = 还没拿到过电脑的清单 */
    val peer: Boolean?,
    val selected: Boolean,
    /** 没下完的已经下了多少 */
    val partBytes: Long,
    val status: Status,
    /** 下完的那个文件 / 没下完的 .part（删的时候用） */
    val files: List<String>,
  )

  /**
   * 电脑上的清单（catalog = null：还没拿到过）、本机文件、选了哪些、记下的信息 → 列表。
   * 下完的在前，再是正在下的，最后是只在电脑上的；同一组里按时间从新到旧
   */
  fun rows(catalog: List<RemoteVideo>?, local: List<LocalFile>, selected: Set<String>, known: Map<String, Known>): List<Row> {
    data class Mine(var done: LocalFile? = null, var ext: String? = null, var part: LocalFile? = null)
    val mine = LinkedHashMap<String, Mine>()
    for (f in local) {
      val p = parseFileName(f.name) ?: continue
      val m = mine.getOrPut(p.id) { Mine() }
      if (p.partial) m.part = f else { m.done = f; m.ext = p.ext }
    }
    val remote = catalog?.associateBy { it.id } ?: emptyMap()
    val ids = LinkedHashSet<String>().apply {
      addAll(mine.keys)
      addAll(remote.keys)
      addAll(selected.filter { isVideoId(it) })
    }
    val out = ArrayList<Row>()
    for (id in ids) {
      val m = mine[id]
      val r = remote[id]
      val k = known[id]
      val here = m?.done != null
      val sel = id in selected
      val status = when {
        here -> Status.HERE
        sel -> Status.QUEUED
        else -> Status.DESKTOP
      }
      // 没选、也没下、电脑上也没有了（剩个 .part）：只在有 .part 时列出来，让主人删
      if (!here && !sel && r == null && m?.part == null) continue
      out.add(
        Row(
          id = id,
          title = r?.title ?: k?.title ?: id,
          bytes = m?.done?.bytes ?: r?.bytes ?: 0L,
          time = m?.done?.time ?: r?.time ?: m?.part?.time ?: 0L,
          durationSec = r?.durationSec ?: k?.durationSec,
          transcribed = r?.transcribed ?: k?.transcribed ?: false,
          contextPageId = r?.contextPageId ?: k?.contextPageId,
          bvid = r?.bvid ?: k?.bvid,
          ext = m?.ext ?: r?.ext ?: "mp4",
          here = here,
          peer = if (catalog == null) null else r != null,
          selected = sel,
          partBytes = if (here) 0L else m?.part?.bytes ?: 0L,
          status = status,
          files = listOfNotNull(m?.done?.name, m?.part?.name),
        ),
      )
    }
    val rank = mapOf(Status.HERE to 0, Status.QUEUED to 1, Status.DESKTOP to 2)
    return out.sortedWith(compareBy<Row> { rank.getValue(it.status) }.thenByDescending { it.time })
  }

  /** 要下的：选了、手机上还没有、电脑清单里有 */
  fun todo(catalog: List<RemoteVideo>, local: List<LocalFile>, selected: Set<String>): List<RemoteVideo> {
    val done = local.mapNotNull { parseFileName(it.name) }.filter { !it.partial }.map { it.id }.toSet()
    return catalog.filter { it.id in selected && it.id !in done }
  }

  /** 现在能不能下：按流量计费的网络上要主人打开「用流量也下」 */
  fun networkAllowed(metered: Boolean, allowMetered: Boolean): Boolean = !metered || allowMetered
}
