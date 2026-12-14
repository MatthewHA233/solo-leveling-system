package com.solevup.mobile.videos

import android.content.Context
import android.net.ConnectivityManager
import android.os.StatFs
import android.util.Log
import com.solevup.mobile.solevupdb.SolevupDb
import com.solevup.mobile.syncclient.SyncClient
import com.solevup.mobile.sync.SyncProtocol
import com.solevup.mobile.storage.StorageFiles
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 选了的视频在后台从电脑下到手机（规则见 VideoSync.kt 文件头）。
 * 什么时候跑：每轮同步成功后（SyncRuntime.onSyncStatus）、主人选了视频 / 打开视频列表 / 改了「用流量也下」时。
 * 同一时刻只跑一趟（一条线程），跑的时候又被叫了，跑完再来一趟。
 * 一趟：问各台已配对的电脑要清单（先过挑战应答，再带令牌）→ 存下清单 → 选了、手机上还没有的一个个接着下。
 */
object VideoDownloads {
  private const val TAG = "VideoDownloads"
  private const val CONNECT_TIMEOUT_MS = 5_000
  private const val READ_TIMEOUT_MS = 30_000
  private const val BUFFER = 256 * 1024
  private const val PROGRESS_EVERY_MS = 400L
  /** 每收这么多看一眼：还选着没有、网络换成按流量计费的没有 */
  private const val CHECK_EVERY_BYTES = 4L * 1024 * 1024
  /** 下完之后手机至少还要剩这么多 */
  private const val KEEP_FREE_BYTES = 300L * 1024 * 1024
  /** 同步完顺手叫的那种：清单拿到不到这么久、又没有要下的，就不再问电脑 */
  private const val CATALOG_FRESH_MS = 10L * 60 * 1000

  /** 一个视频这会儿怎么样了（只在内存里，给界面看） */
  data class Progress(val done: Long, val total: Long, val state: String, val error: String?)

  interface Listener {
    fun onProgress(id: String, p: Progress?)
    /** 清单或本机文件变了：界面重拉列表 */
    fun onChanged()
  }

  @Volatile var listener: Listener? = null

  private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-videos").apply { isDaemon = true } }
  private val running = AtomicBoolean(false)
  private val again = AtomicBoolean(false)
  private val forceNext = AtomicBoolean(false)
  private val progress = ConcurrentHashMap<String, Progress>()

  fun progressSnapshot(): Map<String, Progress> = HashMap(progress)

  /**
   * 叫它跑一趟（已经在跑就等这趟跑完再来一趟）。
   * force = false（同步完顺手叫的，前台每分钟一次）：没有要下的、清单又是刚拿的，就不去问电脑
   */
  fun kick(ctx: Context, force: Boolean = true) {
    val app = ctx.applicationContext
    if (force) forceNext.set(true)
    again.set(true)
    if (!running.compareAndSet(false, true)) return
    executor.execute {
      try {
        while (again.getAndSet(false)) {
          try {
            runOnce(app, forceNext.getAndSet(false))
          } catch (t: Throwable) {
            Log.w(TAG, "这一趟没跑完: ${t.message}")
          }
        }
      } finally {
        running.set(false)
        if (again.get()) kick(app, forceNext.get())
      }
    }
  }

  /** 删掉手机上这份（下完的和没下完的），不再下。电脑上的不动 */
  fun removeLocal(ctx: Context, id: String): Long {
    val store = VideoStore.shared(ctx)
    store.setSelected(listOf(id), false)
    var freed = 0L
    for (f in store.dir.listFiles() ?: emptyArray()) {
      val p = VideoSync.parseFileName(f.name) ?: continue
      if (p.id != id) continue
      val len = f.length()
      if (f.delete()) freed += len
    }
    store.setPartEtag(id, null)
    setProgress(id, null)
    listener?.onChanged()
    return freed
  }

  /** 存储空间 → 视频的条目（规则见 storage/StorageFiles.kt 文件头）：key = 视频 id */
  fun storageEntries(ctx: Context): List<StorageFiles.Entry> {
    val store = VideoStore.shared(ctx)
    val rows = VideoSync.rows(store.catalog(), store.localFiles(), store.selected(), store.known())
    return rows.map { r ->
      val paths = r.files.map { File(store.dir, it) }
      val name = r.files.firstOrNull() ?: VideoSync.fileName(r.id, r.ext)
      val base = StorageFiles.Entry(
        category = StorageFiles.CAT_VIDEOS,
        key = r.id,
        name = name,
        bytes = if (r.here) r.bytes else r.partBytes,
        time = r.time,
        ownerKind = "video",
        ownerId = r.id,
        owner = r.title,
        here = r.here,
        peer = r.peer,
        paths = paths,
      )
      when {
        r.here || r.partBytes > 0 -> base
        else -> base.lock(if (r.selected) "排着，同步时下到手机" else "在电脑上，手机上没有")
      }
    }
  }

  private fun setProgress(id: String, p: Progress?) {
    if (p == null) progress.remove(id) else progress[id] = p
    listener?.onProgress(id, p)
  }

  private fun metered(ctx: Context): Boolean {
    val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return false
    return try { cm.isActiveNetworkMetered } catch (_: Throwable) { false }
  }

  private fun runOnce(ctx: Context, force: Boolean) {
    val store = VideoStore.shared(ctx)
    val db = SolevupDb.shared(ctx)
    val links = db.listLinkedDevices().sortedByDescending { it.lastSyncedAt ?: "" }
    if (links.isEmpty()) return
    if (!force) {
      val pending = store.catalog()?.let { VideoSync.todo(it, store.localFiles(), store.selected()) } ?: emptyList()
      if (pending.isEmpty() && System.currentTimeMillis() - store.catalogAt() < CATALOG_FRESH_MS) return
    }
    // 1. 清单：连得上的电脑拿新的；连不上的那几台沿用上次的
    val fresh = ArrayList<List<VideoSync.RemoteVideo>>()
    val reachable = LinkedHashMap<String, SolevupDb.LinkedDevice>()
    for (link in links) {
      val list: List<VideoSync.RemoteVideo>? = try {
        fetchCatalog(db, link)
      } catch (t: Throwable) {
        Log.i(TAG, "${link.alias} 的视频清单没拿到: ${t.message}")
        null
      }
      if (list == null) continue
      fresh.add(list)
      reachable[link.deviceId] = link
    }
    if (fresh.isNotEmpty()) {
      val kept = (store.catalog() ?: emptyList()).filter { it.deviceId !in reachable.keys }
      store.saveCatalog(VideoSync.mergeCatalogs(fresh + listOf(kept)))
      listener?.onChanged()
    }
    // 2. 要下的
    val catalog = store.catalog() ?: return
    val todo = VideoSync.todo(catalog, store.localFiles(), store.selected())
    for (v in todo) {
      if (progress[v.id]?.state == "waitWifi") setProgress(v.id, null)
    }
    val ready = todo.filter { it.deviceId in reachable.keys }
    if (ready.isEmpty()) return
    if (!VideoSync.networkAllowed(metered(ctx), store.allowMetered())) {
      for (v in ready) setProgress(v.id, Progress(partSize(store, v), v.bytes, "waitWifi", null))
      return
    }
    for (v in ready) {
      if (v.id !in store.selected()) continue
      val link = reachable[v.deviceId] ?: continue
      try {
        download(ctx, store, link, v)
      } catch (t: Throwable) {
        // 多半是连不上了：.part 留着下次接着下，这一趟这台电脑不再试
        Log.i(TAG, "${v.id} 没下完: ${t.message}")
        setProgress(v.id, Progress(partSize(store, v), v.bytes, "paused", null))
        reachable.remove(v.deviceId)
      }
    }
  }

  private fun partSize(store: VideoStore, v: VideoSync.RemoteVideo): Long =
    File(store.dir, VideoSync.partName(v.id, v.ext)).takeIf { it.isFile }?.length() ?: 0L

  /** 一台电脑的清单。对面是手机、旧版本没有这个接口：给 null */
  private fun fetchCatalog(db: SolevupDb, link: SolevupDb.LinkedDevice): List<VideoSync.RemoteVideo>? {
    val base = SyncProtocol.normalizeBase(link.lastBase)
    // 先确认对面持有同一个令牌，再带令牌（同 SyncCoordinator.runRound）
    val hello = SyncClient.verifyPeer(base, db.deviceId(), link.deviceId, link.authToken)
    if (hello.optString("device_type") == "mobile") return null
    val conn = open("$base/api/sync/videos", link.authToken)
    try {
      val code = conn.responseCode
      if (code !in 200..299) return null
      val text = conn.inputStream.use { String(it.readBytes(), Charsets.UTF_8) }
      return VideoSync.parseCatalog(text, link.deviceId)
    } finally {
      conn.disconnect()
    }
  }

  private fun open(url: String, token: String): HttpURLConnection =
    (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = CONNECT_TIMEOUT_MS
      readTimeout = READ_TIMEOUT_MS
      setRequestProperty("Authorization", "Bearer $token")
      useCaches = false
    }

  private fun download(ctx: Context, store: VideoStore, link: SolevupDb.LinkedDevice, v: VideoSync.RemoteVideo) {
    store.dir.mkdirs()
    store.remember(v)
    val part = File(store.dir, VideoSync.partName(v.id, v.ext))
    val target = File(store.dir, VideoSync.fileName(v.id, v.ext))
    // 同一个视频别的扩展名留下的 .part（电脑上换了文件）：删掉
    for (f in store.dir.listFiles() ?: emptyArray()) {
      val p = VideoSync.parseFileName(f.name) ?: continue
      if (p.id == v.id && p.partial && f.name != part.name) f.delete()
    }
    val have = if (part.isFile) part.length() else 0L
    var from = when (val plan = VideoSync.planResume(have, store.partEtag(v.id), v.etag, v.bytes)) {
      is VideoSync.ResumePlan.Complete -> {
        finish(store, v, part, target)
        return
      }
      is VideoSync.ResumePlan.Restart -> {
        part.delete()
        0L
      }
      is VideoSync.ResumePlan.Resume -> plan.from
    }
    val free = try { StatFs(store.dir.path).availableBytes } catch (_: Throwable) { Long.MAX_VALUE }
    if (free - (v.bytes - from) < KEEP_FREE_BYTES) {
      setProgress(v.id, Progress(from, v.bytes, "error", "手机空间不够"))
      return
    }
    store.setPartEtag(v.id, v.etag)
    setProgress(v.id, Progress(from, v.bytes, "downloading", null))

    val conn = open("${SyncProtocol.normalizeBase(link.lastBase)}/api/sync/videos/${v.id}", link.authToken)
    if (from > 0) {
      conn.setRequestProperty("Range", "bytes=$from-")
      conn.setRequestProperty("If-Range", v.etag)
    }
    try {
      val code = conn.responseCode
      if (code == HttpURLConnection.HTTP_UNAUTHORIZED) throw SyncClient.SyncException("这台设备还没有配对")
      when (val mode = VideoSync.writeModeFor(code, conn.getHeaderField("Content-Range"), from, part.takeIf { it.isFile }?.length() ?: 0L, v.bytes)) {
        is VideoSync.WriteMode.AlreadyComplete -> {
          finish(store, v, part, target)
          return
        }
        is VideoSync.WriteMode.Fail -> {
          if (code == 416) {
            part.delete()
            store.setPartEtag(v.id, null)
          }
          setProgress(v.id, Progress(from, v.bytes, "error", mode.reason))
          return
        }
        is VideoSync.WriteMode.Truncate -> from = 0L
        is VideoSync.WriteMode.Append -> Unit
      }
      // 电脑上文件换过时整份给的是新版本：记下新的 etag，大小以这次回的为准
      conn.getHeaderField("ETag")?.takeIf { it.isNotBlank() }?.let { store.setPartEtag(v.id, it) }
      val total = VideoSync.parseContentRange(conn.getHeaderField("Content-Range"))?.total?.takeIf { it > 0 }
        ?: conn.contentLengthLong.takeIf { it >= 0 }?.let { from + it }
        ?: v.bytes
      var done = from
      var lastEmit = 0L
      var sinceCheck = 0L
      var stopped = false
      conn.inputStream.use { input ->
        FileOutputStream(part, from > 0).use { out ->
          val buf = ByteArray(BUFFER)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            done += n
            sinceCheck += n
            val now = System.currentTimeMillis()
            if (now - lastEmit >= PROGRESS_EVERY_MS) {
              lastEmit = now
              setProgress(v.id, Progress(done, total, "downloading", null))
            }
            if (sinceCheck >= CHECK_EVERY_BYTES) {
              sinceCheck = 0
              if (v.id !in store.selected()) { stopped = true; break }
              if (!VideoSync.networkAllowed(metered(ctx), store.allowMetered())) {
                setProgress(v.id, Progress(done, total, "waitWifi", null))
                return
              }
            }
          }
        }
      }
      if (stopped || v.id !in store.selected()) {
        // 主人不要了（removeLocal 已经删过一遍，这里再收个尾）
        part.delete()
        store.setPartEtag(v.id, null)
        setProgress(v.id, null)
        return
      }
      if (part.length() == total) {
        finish(store, v, part, target)
      } else {
        setProgress(v.id, Progress(part.length(), total, "paused", null))
      }
    } finally {
      conn.disconnect()
    }
  }

  private fun finish(store: VideoStore, v: VideoSync.RemoteVideo, part: File, target: File) {
    if (v.id !in store.selected()) {
      part.delete()
      store.setPartEtag(v.id, null)
      setProgress(v.id, null)
      return
    }
    target.delete()
    if (!part.renameTo(target)) {
      setProgress(v.id, Progress(part.length(), v.bytes, "error", "存不下"))
      return
    }
    store.setPartEtag(v.id, null)
    // 同一个视频以前下的别的扩展名：删掉，只留这一份
    for (f in store.dir.listFiles() ?: emptyArray()) {
      val p = VideoSync.parseFileName(f.name) ?: continue
      if (p.id == v.id && f.name != target.name) f.delete()
    }
    setProgress(v.id, null)
    listener?.onChanged()
  }
}
