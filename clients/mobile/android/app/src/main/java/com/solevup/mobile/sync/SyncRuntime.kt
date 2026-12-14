package com.solevup.mobile.sync

import android.app.Activity
import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Bundle
import android.util.Log
import com.solevup.mobile.solevupdb.SolevupDb
import com.solevup.mobile.syncclient.SyncWorker
import com.solevup.mobile.syncserver.SyncHttpServer
import com.solevup.mobile.videos.VideoDownloads
import com.solevup.mobile.watch.WatchEnforcer
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 进程级同步运行时：HTTP server、UDP 发现、网络回调、周期任务都在这里，
 * 由 MainApplication 拉起，不依赖 RN 和任何页面。
 *
 * 进程存活靠常驻前台服务 SyncService（通知栏一条低优先级通知），WorkManager 15 分钟兜底。
 * 不在前台时广播带 sync_after_s，两端都放慢到 5 分钟一轮；回到前台立刻同步。
 * 改动不等整轮：本机一有写入就直推给对端（notifyLocalChange / notifyChatChange），整轮只传游标之后变过的。
 */
object SyncRuntime : SyncCoordinator.Listener {
  interface EventSink {
    fun onDbChanged(source: String, result: SolevupDb.ImportResult)
    fun onSyncStatus(deviceId: String, syncing: Boolean, ok: Boolean?, error: String?)
    /** 电脑上笔记改了（POST /api/sync/notes-changed）；空 = 不知道哪几页 */
    fun onNotesChanged(pageIds: List<String>) = Unit
  }

  data class Status(
    val running: Boolean,
    val port: Int,
    val ipv4s: List<String>,
    val error: String?,
    val alias: String,
    val deviceId: String,
    val deviceModel: String,
    val pairCode: String,
    // 下次自动同步的时间（毫秒）。不在前台时是 0
    val nextAutoSyncAt: Long,
  )

  private const val TAG = "SyncRuntime"
  private const val SOCKET_TIMEOUT_MS = 30_000
  private const val STARTUP_SYNC_DELAY_MS = 1_500L
  private const val NETWORK_SETTLE_MS = 2_000L
  private const val AUTO_SYNC_PERIOD_MS = 60_000L

  private val started = AtomicBoolean(false)
  private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "solevup-sync-runtime").apply { isDaemon = true }
  }

  private lateinit var appContext: Context

  private val db: SolevupDb by lazy { SolevupDb.shared(appContext) }

  val coordinator: SyncCoordinator by lazy { SyncCoordinator(db, this) }

  private val pairing = SyncPairing()

  @Volatile private var server: SyncHttpServer? = null
  @Volatile private var discovery: SyncDiscovery? = null
  @Volatile private var lastError: String? = null
  @Volatile private var sink: EventSink? = null
  @Volatile private var pendingNetworkSync: ScheduledFuture<*>? = null
  @Volatile private var autoSync: ScheduledFuture<*>? = null
  @Volatile private var nextAutoSyncAt = 0L
  @Volatile private var inForeground = false

  fun start(application: Application) {
    if (!started.compareAndSet(false, true)) return
    appContext = application.applicationContext
    application.registerActivityLifecycleCallbacks(foregroundTracker)
    scheduler.execute { bootstrap() }
  }

  /** 本机的同步数据刚被改过（数据库模块写入成功后调）。运行时还没起来就不管，启动那一轮会带上 */
  fun notifyLocalChange() {
    if (started.get() && ::appContext.isInitialized) coordinator.notifyLocalChange()
  }

  /** 本机的聊天记录刚被改过（数据库模块写入成功后调） */
  fun notifyChatChange() {
    if (started.get() && ::appContext.isInitialized) coordinator.notifyChatChange()
  }

  /** RN 模块注册；reload 后新模块实例会覆盖旧的。 */
  fun setEventSink(next: EventSink?) {
    sink = next
  }

  fun clearEventSink(current: EventSink) {
    if (sink === current) sink = null
  }

  fun status(): Status {
    val id = db.deviceId()
    return Status(
      running = server != null,
      port = SyncProtocol.DEFAULT_PORT,
      ipv4s = SyncProtocol.lanIpv4Addresses(),
      error = lastError,
      alias = db.syncAlias(),
      deviceId = id,
      deviceModel = Build.MODEL ?: "Android",
      pairCode = SyncProtocol.pairCode(id),
      nextAutoSyncAt = nextAutoSyncAt,
    )
  }

  fun nearbyPeers(): List<SyncDiscovery.NearbyPeer> = discovery?.listPeers() ?: emptyList()

  /** 主人点刷新。会阻塞几秒，调用方开线程 */
  fun refreshPeers(): List<SyncDiscovery.NearbyPeer> = discovery?.discoverRound() ?: emptyList()

  /** 改别名后马上广播，附近设备不用等下一轮。已链接设备下次同步时更新 */
  fun setAlias(alias: String): Status {
    db.setSyncAlias(alias)
    discovery?.announceNow()
    return status()
  }

  /** 生成配对码给对方设备输入（5 分钟有效，用一次就作废） */
  fun createPairCode(): SyncPairing.PairCode = pairing.generate()

  /** 启动失败时由配对页手动重试。 */
  fun retry(): Status {
    startEndpoints()
    return status()
  }

  private fun bootstrap() {
    startEndpoints()
    registerNetworkCallback()
    try {
      SyncWorker.enqueuePeriodic(appContext)
    } catch (t: Throwable) {
      Log.w(TAG, "enqueue periodic failed", t)
    }
    scheduler.schedule(
      { coordinator.enqueueAll("startup", 0) },
      STARTUP_SYNC_DELAY_MS, TimeUnit.MILLISECONDS,
    )
  }

  @Synchronized
  private fun startEndpoints() {
    var error: String? = null
    if (server == null) {
      try {
        val s = SyncHttpServer(
          SyncProtocol.DEFAULT_PORT, db, pairing,
          coordinator::onLinksChanged, coordinator::onInboundImport, ::onNotesChanged,
        )
        s.start(SOCKET_TIMEOUT_MS, false)
        server = s
      } catch (t: Throwable) {
        error = "同步服务启动失败：${t.message}"
        Log.w(TAG, error, t)
      }
    }
    if (discovery == null) {
      try {
        val d = SyncDiscovery(appContext, db, SyncProtocol.DEFAULT_PORT, ::onPeerSeen, ::syncAfterSeconds)
        d.start()
        discovery = d
      } catch (t: Throwable) {
        error = error ?: "设备发现启动失败：${t.message}"
        Log.w(TAG, error, t)
      }
    }
    lastError = error
  }

  private fun registerNetworkCallback() {
    val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    try {
      cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = scheduleNetworkSync()
      })
    } catch (t: Throwable) {
      Log.w(TAG, "register network callback failed", t)
    }
  }

  // onAvailable 触发时路由和 DHCP 还没稳定，稍等再重建组播；连续切换只跑最后一次
  private fun scheduleNetworkSync() {
    pendingNetworkSync?.cancel(false)
    pendingNetworkSync = scheduler.schedule({
      try {
        discovery?.restart()
      } catch (t: Throwable) {
        Log.w(TAG, "discovery restart failed", t)
      }
      coordinator.enqueueAll("network", 0)
    }, NETWORK_SETTLE_MS, TimeUnit.MILLISECONDS)
  }

  // 在前台时每分钟同步附近的已链接设备（和 desktop 一样）。后台靠 WorkManager
  private fun startAutoSync() {
    autoSync?.cancel(false)
    nextAutoSyncAt = System.currentTimeMillis() + AUTO_SYNC_PERIOD_MS
    autoSync = scheduler.scheduleWithFixedDelay({
      nextAutoSyncAt = System.currentTimeMillis() + AUTO_SYNC_PERIOD_MS
      try {
        val peers = nearbyPeers().associateBy { it.deviceId }
        for (link in db.listLinkedDevices()) {
          val peer = peers[link.deviceId] ?: continue
          coordinator.enqueue(link.copy(lastBase = peer.base), "auto", SyncCoordinator.FOREGROUND_COOLDOWN_MS)
        }
      } catch (t: Throwable) {
        Log.w(TAG, "auto sync failed", t)
      }
    }, AUTO_SYNC_PERIOD_MS, AUTO_SYNC_PERIOD_MS, TimeUnit.MILLISECONDS)
  }

  // 不在前台时两端都放慢：桌面看广播里的 sync_after_s，手机自己按同样的间隔冷却
  private fun syncAfterSeconds(): Int =
    if (inForeground) 0 else (SyncCoordinator.BACKGROUND_SYNC_MS / 1000).toInt()

  private fun onPeerSeen(peer: SyncDiscovery.NearbyPeer) {
    coordinator.onPeerSeen(
      peer,
      if (inForeground) SyncCoordinator.DISCOVER_COOLDOWN_MS else SyncCoordinator.BACKGROUND_SYNC_MS,
    )
  }

  private fun stopAutoSync() {
    autoSync?.cancel(false)
    autoSync = null
    nextAutoSyncAt = 0L
  }

  private val foregroundTracker = object : Application.ActivityLifecycleCallbacks {
    private var startedCount = 0

    override fun onActivityStarted(activity: Activity) {
      startedCount++
      if (startedCount == 1) inForeground = true
      if (startedCount == 1 && ::appContext.isInitialized) {
        scheduler.execute {
          discovery?.announceNow()
          coordinator.enqueueAll("foreground", SyncCoordinator.FOREGROUND_COOLDOWN_MS)
          startAutoSync()
        }
      }
    }

    override fun onActivityStopped(activity: Activity) {
      startedCount = (startedCount - 1).coerceAtLeast(0)
      if (startedCount == 0) {
        inForeground = false
        scheduler.execute {
          stopAutoSync()
          // 马上告诉桌面放慢，不用等下一轮广播
          discovery?.announceNow()
        }
      }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
    override fun onActivityResumed(activity: Activity) = Unit
    override fun onActivityPaused(activity: Activity) = Unit
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
    override fun onActivityDestroyed(activity: Activity) = Unit
  }

  override fun onDbChanged(source: String, result: SolevupDb.ImportResult) {
    // 协议志从对面同步进来：手机执行监督规则的那一份跟着重算（WatchFetcher 读本机库）
    if (result.protocolJournal > 0) {
      try { WatchEnforcer.refresh(appContext) } catch (t: Throwable) { Log.w(TAG, "watch refresh failed", t) }
    }
    sink?.onDbChanged(source, result)
  }

  private fun onNotesChanged(pageIds: List<String>) {
    sink?.onNotesChanged(pageIds)
  }

  override fun onSyncStatus(deviceId: String, syncing: Boolean, ok: Boolean?, error: String?) {
    // 同步成了 = 电脑这会儿连得上：选了要下到手机的视频接着下（videos/VideoDownloads.kt）
    if (!syncing && ok == true) VideoDownloads.kick(appContext, force = false)
    sink?.onSyncStatus(deviceId, syncing, ok, error)
  }

  override fun onRoundFailed() {
    discovery?.announceNow()
  }
}
