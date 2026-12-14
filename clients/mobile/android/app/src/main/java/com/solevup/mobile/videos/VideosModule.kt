package com.solevup.mobile.videos

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.util.concurrent.Executors

/**
 * 视频同步给 JS 用（src/lib/videos.ts；界面 src/components/fairy/StorageVideos.tsx、播放器 src/components/video/）。
 * 规则在 VideoSync.kt 文件头。进度和变化用事件 SolevupVideos 推给 JS：
 *   { type: 'progress', id, done, total, state, error } / { type: 'progress', id, cleared: true } / { type: 'changed' }
 */
class VideosModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx), VideoDownloads.Listener {

  override fun getName(): String = "Videos"

  private val store: VideoStore get() = VideoStore.shared(ctx)
  private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-videos-module") }

  override fun initialize() {
    super.initialize()
    VideoDownloads.listener = this
  }

  override fun invalidate() {
    if (VideoDownloads.listener === this) VideoDownloads.listener = null
    super.invalidate()
  }

  private fun run(promise: Promise, code: String, block: () -> Any?) {
    worker.execute {
      try {
        promise.resolve(block())
      } catch (t: Throwable) {
        promise.reject(code, t.message ?: t.toString(), t)
      }
    }
  }

  private fun progressMap(p: VideoDownloads.Progress): WritableMap = Arguments.createMap().apply {
    putDouble("done", p.done.toDouble())
    putDouble("total", p.total.toDouble())
    putString("state", p.state)
    if (p.error != null) putString("error", p.error) else putNull("error")
  }

  private fun rowMap(r: VideoSync.Row, p: VideoDownloads.Progress?): WritableMap = Arguments.createMap().apply {
    putString("id", r.id)
    putString("title", r.title)
    putDouble("bytes", r.bytes.toDouble())
    putDouble("time", r.time.toDouble())
    if (r.durationSec != null) putDouble("durationSec", r.durationSec.toDouble()) else putNull("durationSec")
    putBoolean("transcribed", r.transcribed)
    if (r.contextPageId != null) putString("contextPageId", r.contextPageId) else putNull("contextPageId")
    if (r.bvid != null) putString("bvid", r.bvid) else putNull("bvid")
    putBoolean("here", r.here)
    if (r.peer != null) putBoolean("peer", r.peer) else putNull("peer")
    putBoolean("selected", r.selected)
    putDouble("partBytes", r.partBytes.toDouble())
    putString("status", r.status.name.lowercase())
    if (p != null) putMap("progress", progressMap(p)) else putNull("progress")
  }

  /** 列表：手机上的 + 电脑上的（上次拿到的清单） */
  @ReactMethod
  fun list(promise: Promise) = run(promise, "VIDEOS_LIST_FAILED") {
    val rows = VideoSync.rows(store.catalog(), store.localFiles(), store.selected(), store.known())
    val progress = VideoDownloads.progressSnapshot()
    Arguments.createMap().apply {
      putArray("rows", Arguments.createArray().apply { rows.forEach { pushMap(rowMap(it, progress[it.id])) } })
      putDouble("catalogAt", store.catalogAt().toDouble())
      putBoolean("allowMetered", store.allowMetered())
    }
  }

  /** 去电脑上拿一次新清单，顺便把选了的接着下（结果用 changed 事件告诉 JS） */
  @ReactMethod
  fun refresh(promise: Promise) {
    VideoDownloads.kick(ctx)
    promise.resolve(null)
  }

  /** 选上 = 下到手机；取消 = 删掉手机上这份（电脑上的不动）。返回空出多少字节 */
  @ReactMethod
  fun select(ids: ReadableArray, on: Boolean, promise: Promise) = run(promise, "VIDEOS_SELECT_FAILED") {
    val list = (0 until ids.size()).mapNotNull { ids.getString(it) }.filter { VideoSync.isVideoId(it) }
    var freed = 0L
    if (on) {
      store.setSelected(list, true)
      val catalog = store.catalog()?.associateBy { it.id } ?: emptyMap()
      list.forEach { id -> catalog[id]?.let { store.remember(it) } }
      VideoDownloads.kick(ctx)
    } else {
      list.forEach { freed += VideoDownloads.removeLocal(ctx, it) }
    }
    freed.toDouble()
  }

  /** 手机上下完的那个文件的地址（file://…）；没有给 null */
  @ReactMethod
  fun localUri(id: String, promise: Promise) = run(promise, "VIDEOS_URI_FAILED") {
    store.completeFile(id)?.let { "file://${it.absolutePath}" }
  }

  @ReactMethod
  fun setAllowMetered(on: Boolean, promise: Promise) = run(promise, "VIDEOS_SETTING_FAILED") {
    store.setAllowMetered(on)
    VideoDownloads.kick(ctx)
    null
  }

  // NativeEventEmitter 要这两个
  @ReactMethod
  fun addListener(eventName: String) = Unit

  @ReactMethod
  fun removeListeners(count: Double) = Unit

  override fun onProgress(id: String, p: VideoDownloads.Progress?) {
    emit(Arguments.createMap().apply {
      putString("type", "progress")
      putString("id", id)
      if (p != null) {
        putDouble("done", p.done.toDouble())
        putDouble("total", p.total.toDouble())
        putString("state", p.state)
        if (p.error != null) putString("error", p.error) else putNull("error")
      } else {
        putBoolean("cleared", true)
      }
    })
  }

  override fun onChanged() {
    emit(Arguments.createMap().apply { putString("type", "changed") })
  }

  private fun emit(payload: WritableMap) {
    if (!ctx.hasActiveReactInstance()) return
    ctx.runOnJSQueueThread {
      try {
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(EVENT, payload)
      } catch (_: Throwable) {
      }
    }
  }

  companion object {
    const val EVENT = "SolevupVideos"
  }
}
