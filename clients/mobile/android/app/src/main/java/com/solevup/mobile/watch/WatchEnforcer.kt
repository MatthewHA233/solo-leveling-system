package com.solevup.mobile.watch

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.telecom.TelecomManager
import android.util.Log
import android.view.accessibility.AccessibilityWindowInfo
import android.view.inputmethod.InputMethodManager
import com.solevup.mobile.perception.SolevupAccessibilityService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.lang.ref.WeakReference
import java.time.LocalDate
import java.time.LocalDateTime
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

// ══════════════════════════════════════════════
// 手机执行监督规则 · 执行（桌面端 watch_schedule.rs + protocol_watch.rs + watch_usage.rs 采样那一段的手机版）
//   · 规则读手机本机的协议志（WatchFetcher → solevupdb/ProtocolStore.kt，和电脑互相同步）：无障碍服务在的时候
//     每 5 分钟读一次，手机上改了协议志、或者从电脑同步进来了马上一次；读到的存一份 snapshot.json 当缓存。
//   · 每 20 秒按这一份算一次计划（WatchPlan），前台一换（无障碍窗口事件）就对照计划判断，每 2 秒亮屏时记一次用量。
//   · 普通强度：名单里的应用到前台 → 回桌面 + 拉起拦截页（BlockActivity）。
//   · 锁屏强度 + 白名单：盖上一层关不掉的锁屏（WatchCover），桌面也盖住，只能用 Solevup、拨号和白名单里的应用；
//     名单外的到前台 → 回桌面、锁屏盖上来并写一句刚才拦了谁。电话、权限弹窗、输入法、系统设置（最后的出口）让开。
//     灭屏、系统锁屏没解开时也让开，不挡解锁。盖不盖由 syncCover 按此刻的前台定，前台一换、每 2 秒各看一次。
//   · 轻度：不拦，到前台发一条通知，同一个应用 10 分钟最多一条；带限制的超了才提醒（同桌面端）。
//   · 总开关「在这台手机上执行」默认关（锁屏强度会把名单外的应用都拦掉，不能悄悄生效）。
//   · 拦截页和锁屏上都能「申请结束这一段」：冷却 60 秒（同桌面端软锁）后结束，到会拦的规则里最早结束的那一刻之前手机不再拦。
//   拦截放在感知层那个无障碍服务里（SolevupAccessibilityService 只转发事件），出错只记日志，不拖垮感知。
// ══════════════════════════════════════════════

object WatchEnforcer {
  private const val TAG = "WatchEnforcer"
  private const val PREFS = "solevup_watch"
  private const val KEY_ENABLED = "enabled"
  private const val KEY_PAUSED_UNTIL = "paused_until"
  private const val KEY_STOP_REQUESTED = "stop_requested_at"
  private const val KEY_BLOCK_DAY = "block_day"
  private const val KEY_BLOCK_COUNT = "block_count"
  private const val KEY_LAST_BLOCK = "last_block"
  private const val KEY_SNAPSHOT_ERROR = "snapshot_error"

  private const val TICK_MS = 2_000L
  private const val PLAN_EVERY_MS = 20_000L
  private const val FETCH_EVERY_MS = 5 * 60_000L
  private const val FETCH_DEBOUNCE_MS = 800L
  private const val FLUSH_EVERY_MS = 30_000L
  private const val SAME_BLOCK_MS = 1_500L
  /** 窗口事件之后隔多久按窗口列表再核一次前台（开应用时桌面的过渡动画会在新应用之后再报一次事件） */
  private const val SETTLE_MS = 500L
  private const val REMIND_COOLDOWN_MS = 10 * 60_000L
  private const val EXEMPT_CACHE_MS = 60_000L
  const val STOP_COOLDOWN_SECS = 60L
  private const val REMIND_CHANNEL = "watch_remind"
  private const val REMIND_NOTIFY_BASE = 39_800

  /** 什么时候都不拦：系统界面、权限和安装、电话 */
  private val ALWAYS_EXEMPT = setOf(
    "android", "com.android.systemui", "com.android.settings",
    "com.android.permissioncontroller", "com.google.android.permissioncontroller",
    "com.android.packageinstaller", "com.google.android.packageinstaller",
    "com.android.phone", "com.android.server.telecom", "com.android.incallui", "com.android.emergency",
    "com.oplus.securitypermission", "com.coloros.securitypermission", "com.oplus.battery",
  )

  /** 弹出来盖一下、不算「换了应用」的：系统界面、输入法 */
  private val TRANSIENT = setOf("android", "com.android.systemui")

  private val main = Handler(Looper.getMainLooper())
  private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-watch").apply { isDaemon = true } }

  @Volatile private var appContext: Context? = null
  @Volatile private var service: WeakReference<AccessibilityService>? = null
  private lateinit var prefs: SharedPreferences
  private lateinit var usage: WatchUsageStore

  @Volatile private var snapshot: WatchSnapshot? = null
  @Volatile private var plan: WatchPlan.Plan = WatchPlan.Plan.EMPTY
  @Volatile private var foreground: String? = null

  private var lastPlanAt = 0L
  private var lastSampleAt = 0L
  private var lastFlushAt = 0L
  private var lastFetchAt = 0L
  private var lastBlockPkg: String? = null
  private var lastBlockAt = 0L
  private val lastRemindAt = mutableMapOf<String, Long>()
  private var exemptCache: Set<String> = emptySet()
  /** 桌面（启动器）：一直不拦，但锁屏模式下要被锁屏盖住 */
  private var homeCache: Set<String> = emptySet()
  /** 系统默认的拨号：锁屏上一直摆着 */
  private var dialerCache: String? = null
  /** 锁屏上写的「刚才拦了谁」；锁屏收起就清掉 */
  private var coverNotice: String? = null
  private var transientCache: Set<String> = TRANSIENT
  private var exemptAt = 0L
  private var activeSignature = ""

  private val fetching = AtomicBoolean(false)
  @Volatile private var fetchAgain = false

  /** WatchModule 挂上来，状态变了就叫它给 JS 发事件 */
  @Volatile var statusListener: (() -> Unit)? = null

  private val ticker = object : Runnable {
    override fun run() {
      try {
        tick()
      } catch (t: Throwable) {
        Log.w(TAG, "tick failed", t)
      }
      main.postDelayed(this, TICK_MS)
    }
  }

  private val fetchRunnable = Runnable { fetchNow() }
  private val settleRunnable = Runnable {
    try {
      settleForeground()
    } catch (t: Throwable) {
      Log.w(TAG, "settle failed", t)
    }
  }

  // ── 生命周期 ──

  /** 第一次用到时读存盘的那一份和开关；JS 和无障碍服务谁先来都行 */
  @Synchronized fun init(context: Context) {
    if (appContext != null) return
    val ctx = context.applicationContext
    prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    usage = WatchUsageStore(File(ctx.filesDir, "watch/usage.json"))
    loadSnapshotFile(ctx)
    // 别的线程看到 appContext 就会去读 prefs / usage：最后才赋值
    appContext = ctx
    rebuildPlan()
  }

  /** 无障碍服务连上：开始盯前台、定时拉规则 */
  fun attach(s: AccessibilityService) {
    init(s)
    service = WeakReference(s)
    main.removeCallbacks(ticker)
    main.post(ticker)
    scheduleFetch(0)
    notifyStatus()
  }

  fun detach() {
    WatchCover.hide()
    main.removeCallbacks(settleRunnable)
    service = null
    main.removeCallbacks(ticker)
    main.removeCallbacks(fetchRunnable)
    appContext?.let { usage.flush(LocalDateTime.now()) }
    notifyStatus()
  }

  private fun snapshotFile(ctx: Context) = File(ctx.filesDir, "watch/snapshot.json")

  private fun loadSnapshotFile(ctx: Context) {
    try {
      val f = snapshotFile(ctx)
      snapshot = if (f.exists()) WatchSnapshot.parse(JSONObject(f.readText())) else null
    } catch (t: Throwable) {
      Log.w(TAG, "load snapshot failed", t)
    }
  }


  // ── 开关、暂停 ──

  fun isEnabled(): Boolean = appContext != null && prefs.getBoolean(KEY_ENABLED, false)

  fun setEnabled(context: Context, on: Boolean) {
    init(context)
    prefs.edit().putBoolean(KEY_ENABLED, on).apply()
    if (on) scheduleFetch(0)
    main.post {
      judgeForeground(fromTick = true)
      syncCover()
    }
    notifyStatus()
  }

  private fun pausedUntil(now: LocalDateTime): LocalDateTime? =
    WatchTime.parse(prefs.getString(KEY_PAUSED_UNTIL, null))?.takeIf { it.isAfter(now) }

  /** 拦截页「申请结束这一段」：记下申请的时刻，冷却过了才能结束。返回还要等几秒 */
  fun requestStop(context: Context): Long {
    init(context)
    val now = LocalDateTime.now()
    val at = WatchTime.parse(prefs.getString(KEY_STOP_REQUESTED, null))
    if (at == null || at.isBefore(now.minusMinutes(30))) {
      prefs.edit().putString(KEY_STOP_REQUESTED, WatchTime.fmt(now)).apply()
      return STOP_COOLDOWN_SECS
    }
    return stopWaitSecs(context)
  }

  /** 申请过结束的话还要等几秒；没申请过返回 -1 */
  fun stopWaitSecs(context: Context): Long {
    init(context)
    val now = LocalDateTime.now()
    val at = WatchTime.parse(prefs.getString(KEY_STOP_REQUESTED, null)) ?: return -1
    if (at.isBefore(now.minusMinutes(30))) return -1
    val left = STOP_COOLDOWN_SECS - java.time.Duration.between(at, now).seconds
    return left.coerceAtLeast(0)
  }

  fun cancelStop(context: Context) {
    init(context)
    prefs.edit().remove(KEY_STOP_REQUESTED).apply()
  }

  /** 冷却过了：结束这一段，到会拦的规则里最早结束的那一刻。返回暂停到几点；还不能结束返回 null */
  fun confirmStop(context: Context): LocalDateTime? {
    if (stopWaitSecs(context) != 0L) return null
    val now = LocalDateTime.now()
    val until = plan.enforcingUntil ?: now.plusMinutes(30)
    prefs.edit().putString(KEY_PAUSED_UNTIL, WatchTime.fmt(until)).remove(KEY_STOP_REQUESTED).apply()
    main.post { syncCover() }
    notifyStatus()
    return until
  }

  // ── 规则 ──

  /**
   * 手机此刻正在执行（会拦）的监督规则 id：无障碍服务在、总开关开着、没在「结束这一段」的暂停里、强度不是轻度。
   * 删协议时的把关用（ProtocolStore.protocolsDelete，对应电脑上「这一局靠着它不让删」；轻度电脑上也不开局）
   */
  fun enforcingRuleIds(context: Context): Set<String> {
    init(context)
    if (service?.get() == null || !isEnabled() || pausedUntil(LocalDateTime.now()) != null) return emptySet()
    return plan.active.filter { it.strength != "light" }.map { it.id }.toSet()
  }

  fun refresh(context: Context) {
    init(context)
    scheduleFetch(FETCH_DEBOUNCE_MS)
  }

  private fun scheduleFetch(delayMs: Long) {
    main.removeCallbacks(fetchRunnable)
    main.postDelayed(fetchRunnable, delayMs)
  }

  private fun fetchNow() {
    val ctx = appContext ?: return
    if (!fetching.compareAndSet(false, true)) {
      fetchAgain = true
      return
    }
    lastFetchAt = SystemClock.elapsedRealtime()
    io.execute {
      try {
        val json = WatchFetcher.fetch(ctx)
        val parsed = WatchSnapshot.parse(json)
        val f = snapshotFile(ctx)
        f.parentFile?.mkdirs()
        val tmp = File(f.path + ".tmp")
        tmp.writeText(json.toString())
        tmp.renameTo(f)
        snapshot = parsed
        prefs.edit().remove(KEY_SNAPSHOT_ERROR).apply()
        Log.i(TAG, "snapshot: ${parsed.protocols.size} protocols, ${parsed.rules.size} rules, ${parsed.presets.size} presets")
      } catch (t: Throwable) {
        prefs.edit().putString(KEY_SNAPSHOT_ERROR, t.message ?: t.javaClass.simpleName).apply()
        Log.i(TAG, "snapshot fetch failed: ${t.message}")
      } finally {
        fetching.set(false)
        main.post {
          rebuildPlan()
          judgeForeground(fromTick = true)
          syncCover()
          notifyStatus()
          if (fetchAgain) {
            fetchAgain = false
            scheduleFetch(FETCH_DEBOUNCE_MS)
          }
        }
      }
    }
  }

  private fun rebuildPlan() {
    val s = snapshot
    val now = LocalDateTime.now()
    plan = if (s == null) WatchPlan.Plan.EMPTY else try {
      WatchPlan.build(s, now)
    } catch (t: Throwable) {
      Log.w(TAG, "build plan failed", t)
      WatchPlan.Plan.EMPTY
    }
    lastPlanAt = SystemClock.elapsedRealtime()
    val sig = plan.active.joinToString("|") { "${it.id}@${it.until}" }
    if (sig != activeSignature) {
      activeSignature = sig
      notifyStatus()
    }
  }

  // ── 前台 ──

  /** 锁屏这一层自己冒出来的窗口事件（不是我们的 Activity）：不算换了前台，感知也不记 */
  fun isOwnCoverEvent(pkg: String, cls: String?): Boolean {
    val ctx = appContext ?: return false
    return WatchCover.isShowing && pkg == ctx.packageName && cls?.endsWith("Activity") != true
  }

  /** 无障碍窗口事件（主线程） */
  fun onWindowChanged(pkg: String, cls: String? = null) {
    val ctx = appContext ?: return
    refreshExempt(ctx)
    if (pkg in transientCache || isOwnCoverEvent(pkg, cls)) return
    if (foreground != pkg) {
      foreground = pkg
      try {
        judgeForeground(fromTick = false)
        syncCover()
      } catch (t: Throwable) {
        Log.w(TAG, "judge failed", t)
      }
    }
    main.removeCallbacks(settleRunnable)
    main.postDelayed(settleRunnable, SETTLE_MS)
  }

  /** 真正在前台的应用：窗口列表里获得焦点的那个应用窗口（锁屏是悬浮层，不在里面）；拿不到返回 null */
  private fun frontApp(): String? {
    val s = service?.get() ?: return null
    return try {
      val apps = s.windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
      val top = apps.firstOrNull { it.isFocused } ?: apps.firstOrNull { it.isActive } ?: apps.firstOrNull()
      top?.root?.packageName?.toString()
    } catch (_: Throwable) {
      null
    }
  }

  /** 按窗口列表把记着的前台纠正过来，变了就重新判断 */
  private fun settleForeground() {
    val pkg = frontApp() ?: return
    if (pkg in transientCache || pkg == foreground) return
    foreground = pkg
    judgeForeground(fromTick = false)
    syncCover()
  }

  private fun tick() {
    val ctx = appContext ?: return
    val now = SystemClock.elapsedRealtime()
    if (now - lastPlanAt >= PLAN_EVERY_MS) rebuildPlan()
    // 关着时不定时拉（协议志页面打开、改了规则时 JS 会叫 refresh）
    if (isEnabled() && now - lastFetchAt >= FETCH_EVERY_MS) fetchNow()
    settleForeground()
    sampleUsage(ctx, now)
    judgeForeground(fromTick = true)
    syncCover()
    if (now - lastFlushAt >= FLUSH_EVERY_MS) {
      lastFlushAt = now
      io.execute { usage.flush(LocalDateTime.now()) }
    }
  }

  /** 亮着屏、也解了锁（锁屏界面上前台还记着刚才的应用，不能算它在用） */
  private fun inUse(ctx: Context): Boolean {
    if ((ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager)?.isInteractive != true) return false
    return (ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked != true
  }

  /** 亮屏时前台是要计数的应用：记上距上一次的那几秒 */
  private fun sampleUsage(ctx: Context, nowMs: Long) {
    val step = if (lastSampleAt == 0L) 0L else (nowMs - lastSampleAt) / 1000
    lastSampleAt = nowMs
    val pkg = foreground ?: return
    if (!isEnabled() || !inUse(ctx)) return
    val items = plan.countedItems(pkg)
    if (items.isEmpty()) return
    usage.observe(pkg, items.map { it.limits }, LocalDateTime.now(), step)
  }

  /** reason 不带应用名（拦截页标题、状态卡上另写应用名） */
  private data class Verdict(val ruleName: String, val reason: String, val lock: Boolean)

  /** 这个应用此刻该不该拦；不拦返回 null */
  private fun judge(pkg: String, p: WatchPlan.Plan, now: LocalDateTime): Verdict? {
    val ctx = appContext ?: return null
    if (pkg == ctx.packageName || pkg in exemptCache) return null
    val blockItems = p.block[pkg].orEmpty()
    blockItems.firstOrNull { it.limits.bare }?.let {
      return Verdict(it.ruleName, "在名单里，这一段不能用", p.allow != null)
    }
    for (it in blockItems) {
      if (!it.limits.counted) continue
      WatchUsage.overLimit(it.limits, usage.get(pkg), now, it.segmentStart)?.let { why ->
        return Verdict(it.ruleName, why, p.allow != null)
      }
    }
    val allow = p.allow ?: return null
    val allowItems = allow[pkg].orEmpty()
    if (allowItems.isEmpty()) {
      return Verdict(p.lockNames.joinToString("、"), "锁屏时只能用白名单里的应用", true)
    }
    if (allowItems.any { !it.limits.counted }) return null
    var why: String? = null
    for (it in allowItems) {
      val over = WatchUsage.overLimit(it.limits, usage.get(pkg), now, it.segmentStart) ?: return null
      why = over
    }
    return Verdict(allowItems.first().ruleName, why ?: "用完了", true)
  }

  private fun judgeForeground(fromTick: Boolean) {
    val ctx = appContext ?: return
    if (!isEnabled()) return
    val pkg = foreground ?: return
    // 定时检查：锁着屏、灭着屏时不管（亮屏解锁回到那个应用会有窗口事件）
    if (fromTick && !inUse(ctx)) return
    val now = LocalDateTime.now()
    if (pausedUntil(now) != null) return
    val p = plan
    if (p.active.isEmpty()) return
    refreshExempt(ctx)
    val verdict = judge(pkg, p, now)
    if (verdict != null) {
      // 定时检查时再看一眼真正在前台的是不是它（刚拦过、拉下了通知栏、锁着屏都不补拦）
      if (fromTick && !stillInFront(pkg)) return
      block(ctx, pkg, verdict, p)
      return
    }
    remind(ctx, pkg, p, now)
  }

  private fun stillInFront(pkg: String): Boolean {
    val s = service?.get() ?: return false
    val root = try { s.rootInActiveWindow } catch (_: Throwable) { null } ?: return false
    return root.packageName?.toString() == pkg
  }

  private fun block(ctx: Context, pkg: String, v: Verdict, p: WatchPlan.Plan) {
    val nowMs = SystemClock.elapsedRealtime()
    if (pkg == lastBlockPkg && nowMs - lastBlockAt < SAME_BLOCK_MS) return
    lastBlockPkg = pkg
    lastBlockAt = nowMs
    val label = appLabel(ctx, pkg)
    service?.get()?.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME)
    if (v.lock) {
      // 锁屏模式：不拉拦截页，回到桌面后锁屏盖上来（syncCover），上面写一句刚才拦了谁
      coverNotice = "刚才的「$label」：${v.reason}"
      main.postDelayed({ syncCover() }, 120)
      recordBlock(pkg, label, v)
      return
    }
    val until = p.enforcingUntil
    val intent = Intent(ctx, BlockActivity::class.java).apply {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)
      putExtra(BlockActivity.EXTRA_PKG, pkg)
      putExtra(BlockActivity.EXTRA_LABEL, label)
      putExtra(BlockActivity.EXTRA_RULE, v.ruleName)
      putExtra(BlockActivity.EXTRA_REASON, v.reason)
      putExtra(BlockActivity.EXTRA_UNTIL, until?.let { WatchTime.untilText(it, LocalDateTime.now()) })
    }
    // 回桌面的动画和拉起拦截页别撞上
    main.postDelayed({
      try {
        (service?.get() ?: ctx).startActivity(intent)
      } catch (t: Throwable) {
        Log.w(TAG, "start block page failed", t)
      }
    }, 120)
    recordBlock(pkg, label, v)
  }

  private fun recordBlock(pkg: String, label: String, v: Verdict) {
    val today = LocalDate.now().toString()
    val count = if (prefs.getString(KEY_BLOCK_DAY, null) == today) prefs.getInt(KEY_BLOCK_COUNT, 0) else 0
    val last = JSONObject()
      .put("at", WatchTime.fmt(LocalDateTime.now()))
      .put("pkg", pkg)
      .put("label", label)
      .put("ruleName", v.ruleName)
      .put("reason", v.reason)
    prefs.edit()
      .putString(KEY_BLOCK_DAY, today)
      .putInt(KEY_BLOCK_COUNT, count + 1)
      .putString(KEY_LAST_BLOCK, last.toString())
      .apply()
    Log.i(TAG, "block $pkg (${v.ruleName}): ${v.reason}")
    notifyStatus()
  }

  /** 轻度规则：到前台提醒一下 */
  private fun remind(ctx: Context, pkg: String, p: WatchPlan.Plan, now: LocalDateTime) {
    val items = p.remind[pkg] ?: return
    var hit: Pair<WatchPlan.Item, String>? = null
    for (it in items) {
      if (it.limits.counted) {
        val over = WatchUsage.overLimit(it.limits, usage.get(pkg), now, it.segmentStart) ?: continue
        hit = it to "「${it.label}」$over"
      } else {
        hit = it to "「${it.label}」在「${it.ruleName}」的名单里"
      }
      break
    }
    val (item, text) = hit ?: return
    val nowMs = SystemClock.elapsedRealtime()
    if (nowMs - (lastRemindAt[pkg] ?: 0L) < REMIND_COOLDOWN_MS) return
    lastRemindAt[pkg] = nowMs
    postRemind(ctx, item.ruleName, text, pkg)
  }

  private fun postRemind(ctx: Context, ruleName: String, text: String, pkg: String) {
    val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
    try {
      if (nm.getNotificationChannel(REMIND_CHANNEL) == null) {
        nm.createNotificationChannel(NotificationChannel(REMIND_CHANNEL, "监督规则提醒", NotificationManager.IMPORTANCE_DEFAULT))
      }
      val open = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)?.let {
        PendingIntent.getActivity(ctx, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      }
      val n = Notification.Builder(ctx, REMIND_CHANNEL)
        .setSmallIcon(ctx.applicationInfo.icon)
        .setContentTitle("「$ruleName」提醒")
        .setContentText(text)
        .setAutoCancel(true)
        .apply { if (open != null) setContentIntent(open) }
        .build()
      nm.notify(REMIND_NOTIFY_BASE + (pkg.hashCode() and 0xff), n)
    } catch (t: Throwable) {
      Log.w(TAG, "remind failed", t)
    }
  }

  // ── 锁屏 ──

  /** 锁屏模式下此刻盖不盖：前台在桌面、名单外的应用 → 盖；Solevup、白名单里的、电话和系统设置 → 让开 */
  private fun syncCover() {
    val ctx = appContext ?: return
    val s = service?.get()
    val now = LocalDateTime.now()
    val p = plan
    val locking = s != null && isEnabled() && pausedUntil(now) == null && p.allow != null && p.active.isNotEmpty()
    if (!locking || !inUse(ctx)) {
      WatchCover.hide()
      coverNotice = null
      return
    }
    refreshExempt(ctx)
    val pkg = foreground
    val cover = when {
      pkg == null || pkg in homeCache -> true
      pkg == ctx.packageName || pkg in exemptCache -> false
      else -> judge(pkg, p, now) != null
    }
    if (!cover) {
      // 「刚才拦了谁」只在刚拦完那一下有意义：让开过一次就清掉
      WatchCover.hide()
      coverNotice = null
      return
    }
    WatchCover.show(s!!, CoverState(
      rules = p.lockNames.joinToString("、"),
      until = p.enforcingUntil,
      allow = p.allow.orEmpty().keys.sortedBy { appLabel(ctx, it) },
      dialer = dialerCache,
      notice = coverNotice,
    ))
  }

  // ── 不拦的应用 ──

  private fun refreshExempt(ctx: Context) {
    val now = SystemClock.elapsedRealtime()
    if (exemptAt != 0L && now - exemptAt < EXEMPT_CACHE_MS) return
    exemptAt = now
    val pm = ctx.packageManager
    val out = HashSet(ALWAYS_EXEMPT)
    val transient = HashSet(TRANSIENT)
    val homes = HashSet<String>()
    try {
      val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
      pm.queryIntentActivities(home, PackageManager.MATCH_DEFAULT_ONLY).forEach { homes += it.activityInfo.packageName }
    } catch (_: Throwable) {}
    // 自己也能当桌面的不算（比如 Solevup 将来加了桌面入口），设置一类的放行优先
    homes -= ctx.packageName
    out += homes
    try {
      val imm = ctx.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
      imm?.enabledInputMethodList?.forEach {
        out += it.packageName
        transient += it.packageName
      }
    } catch (_: Throwable) {}
    try {
      (ctx.getSystemService(Context.TELECOM_SERVICE) as? TelecomManager)?.defaultDialerPackage?.let {
        out += it
        dialerCache = it
      }
    } catch (_: Throwable) {}
    exemptCache = out
    homeCache = homes - ALWAYS_EXEMPT
    transientCache = transient
  }

  // ── 状态 ──

  fun appLabel(ctx: Context, pkg: String): String = try {
    val pm = ctx.packageManager
    pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
  } catch (_: Throwable) {
    pkg
  }

  private fun notifyStatus() {
    val l = statusListener ?: return
    main.post { try { l() } catch (_: Throwable) {} }
  }

  fun statusJson(context: Context): String {
    init(context)
    val now = LocalDateTime.now()
    val today = LocalDate.now().toString()
    val active = JSONArray()
    for (r in plan.active) {
      active.put(JSONObject()
        .put("ruleId", r.id)
        .put("ruleName", r.name)
        .put("strength", r.strength)
        .put("until", WatchTime.fmt(r.until))
        .put("apps", r.apps))
    }
    val last = prefs.getString(KEY_LAST_BLOCK, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
    return JSONObject()
      .put("enabled", isEnabled())
      .put("accessibility", SolevupAccessibilityService.isEnabled(context))
      .put("snapshotAt", snapshot?.fetchedAt ?: JSONObject.NULL)
      .put("snapshotError", prefs.getString(KEY_SNAPSHOT_ERROR, null) ?: JSONObject.NULL)
      .put("active", active)
      .put("blockedToday", if (prefs.getString(KEY_BLOCK_DAY, null) == today) prefs.getInt(KEY_BLOCK_COUNT, 0) else 0)
      .put("lastBlock", last ?: JSONObject.NULL)
      .put("pausedUntil", pausedUntil(now)?.let { WatchTime.fmt(it) } ?: JSONObject.NULL)
      .toString()
  }
}
