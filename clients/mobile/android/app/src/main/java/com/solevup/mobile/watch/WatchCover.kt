package com.solevup.mobile.watch

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.solevup.mobile.R
import java.time.Duration
import java.time.LocalDateTime
import java.time.ZoneOffset

// ══════════════════════════════════════════════
// 手机执行监督规则 · 锁屏（锁屏强度 + 白名单；对应桌面端 lock_screen.rs + LockScreenWindow.tsx）
//   主人的话（docs/协议志梳理/02）：锁屏监控是换一个「不可以关闭进程」的桌面，只能用 Solevup 和部分白名单的软件（有对应图标）。
//   由无障碍服务画一层盖满屏幕的悬浮层（TYPE_ACCESSIBILITY_OVERLAY），不用把 Solevup 设成默认桌面。
//   什么时候盖、什么时候让开由 WatchEnforcer.syncCover 定：在桌面、名单外的应用 → 盖上；白名单里的应用、Solevup、
//   电话和系统设置（最后的出口，同桌面端放行任务管理器）→ 让开。灭屏、系统锁屏没解开时也让开，不挡解锁。
//   画面照桌面端：整屏一张照片（按时段挑），现在几点、几号、锁到几点还剩多久；底下一排应用：Solevup、拨号、白名单里的；
//   右下「申请结束」（冷却 60 秒，同拦截页）；左下照片作者。
//   照片是桌面端 public/lockscreen/ 那几张裁成竖屏、压过的（res/drawable-nodpi/lock_*.jpg），时段和挑法同 lib/lockscreen-photos.ts。
// ══════════════════════════════════════════════

/** 锁屏上要画的东西 */
data class CoverState(
  /** 哪几条规则在锁 */
  val rules: String,
  /** 锁到几点；null = 没有定 */
  val until: LocalDateTime?,
  /** 白名单里的手机应用（包名） */
  val allow: List<String>,
  /** 默认拨号的包名（打电话一直能用） */
  val dialer: String?,
  /** 刚才被拦的那一下（「抖音」：锁屏时只能用白名单里的应用） */
  val notice: String?,
)

object WatchCover {
  private const val TAG = "WatchCover"
  private const val CLOCK_MS = 1_000L
  private const val ICON_DP = 52
  private const val COLUMNS = 4
  private val WEEKDAYS = arrayOf("一", "二", "三", "四", "五", "六", "日")

  private data class Photo(val res: Int, val slot: String, val author: String, val license: String)

  // 同桌面端 lib/lockscreen-photos.ts LOCK_PHOTOS
  private val PHOTOS = listOf(
    Photo(R.drawable.lock_night_1, "night", "Ryan Hutton", "CC0"),
    Photo(R.drawable.lock_night_2, "night", "Filip Wessman", "CC0"),
    Photo(R.drawable.lock_night_3, "night", "Johannes Groll", "CC0"),
    Photo(R.drawable.lock_night_4, "night", "Korney Violin", "CC0"),
    Photo(R.drawable.lock_dawn_1, "dawn", "George Chernilevsky", "公有领域"),
    Photo(R.drawable.lock_dawn_2, "dawn", "Jingwei Ke", "CC0"),
    Photo(R.drawable.lock_dawn_3, "dawn", "Alex Shutin", "CC0"),
    Photo(R.drawable.lock_day_1, "day", "Sergei Akulich", "CC0"),
    Photo(R.drawable.lock_dusk_1, "dusk", "Denise Hoffmeister", "CC0"),
  )

  private val main = Handler(Looper.getMainLooper())
  private var root: FrameLayout? = null
  private var state: CoverState? = null
  private var photoRes = 0

  private var clockView: TextView? = null
  private var dateView: TextView? = null
  private var lockView: TextView? = null
  private var noticeView: TextView? = null
  private var stopButton: TextView? = null
  private var cancelButton: TextView? = null

  private val ticker = object : Runnable {
    override fun run() {
      renderTime()
      main.postDelayed(this, CLOCK_MS)
    }
  }

  val isShowing: Boolean get() = root != null

  /** 几点算哪个时段（同桌面端 slotAt） */
  private fun slotAt(hour: Int): String = when {
    hour >= 21 || hour < 5 -> "night"
    hour < 9 -> "dawn"
    hour < 17 -> "day"
    else -> "dusk"
  }

  /** 同一时段每天换一张（同桌面端 photoFor） */
  private fun photoFor(now: LocalDateTime): Photo {
    val slot = slotAt(now.hour)
    val pool = PHOTOS.filter { it.slot == slot }.ifEmpty { PHOTOS }
    val day = now.toLocalDate().atStartOfDay().toEpochSecond(ZoneOffset.UTC) / 86_400
    return pool[Math.floorMod(day, pool.size.toLong()).toInt()]
  }

  /** 盖上（已经盖着就只更新内容） */
  fun show(service: AccessibilityService, next: CoverState) {
    val now = LocalDateTime.now()
    val photo = photoFor(now)
    if (root != null && photo.res == photoRes) {
      if (next != state) {
        state = next
        rebuild(service, next, photo)
      }
      return
    }
    hide()
    state = next
    photoRes = photo.res
    val wm = service.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    val frame = FrameLayout(service)
    val lp = WindowManager.LayoutParams(
      MATCH_PARENT, MATCH_PARENT,
      WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
      WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS or
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
      PixelFormat.OPAQUE,
    ).apply {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    try {
      wm.addView(frame, lp)
    } catch (t: Throwable) {
      Log.w(TAG, "add cover failed", t)
      return
    }
    root = frame
    rebuild(service, next, photo)
    main.removeCallbacks(ticker)
    main.post(ticker)
  }

  fun hide() {
    main.removeCallbacks(ticker)
    val r = root ?: return
    root = null
    state = null
    photoRes = 0
    clockView = null
    dateView = null
    lockView = null
    noticeView = null
    stopButton = null
    cancelButton = null
    try {
      (r.context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).removeView(r)
    } catch (t: Throwable) {
      Log.w(TAG, "remove cover failed", t)
    }
  }

  // ── 画面 ──

  private fun dp(ctx: Context, v: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt()

  private fun text(ctx: Context, s: String, sizeSp: Float, color: Int = Color.WHITE, bold: Boolean = false): TextView =
    TextView(ctx).apply {
      text = s
      setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
      setTextColor(color)
      if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      setShadowLayer(dp(ctx, 6).toFloat(), 0f, dp(ctx, 1).toFloat(), 0x99000000.toInt())
    }

  private fun rebuild(service: AccessibilityService, s: CoverState, photo: Photo) {
    val frame = root ?: return
    val ctx: Context = service
    frame.removeAllViews()

    frame.addView(ImageView(ctx).apply {
      setImageResource(photo.res)
      scaleType = ImageView.ScaleType.CENTER_CROP
    }, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
    // 上下压暗，字和图标在任何照片上都看得清
    frame.addView(View(ctx).apply {
      background = GradientDrawable(
        GradientDrawable.Orientation.TOP_BOTTOM,
        intArrayOf(0x8C000000.toInt(), 0x33000000, 0x40000000, 0xB3000000.toInt()),
      )
    }, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

    val column = LinearLayout(ctx).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(ctx, 28), dp(ctx, 96), dp(ctx, 28), dp(ctx, 40))
    }
    clockView = text(ctx, "", 76f, bold = false).also {
      it.typeface = Typeface.create("sans-serif-light", Typeface.NORMAL)
      column.addView(it)
    }
    dateView = text(ctx, "", 17f, 0xE6FFFFFF.toInt()).also { column.addView(it) }
    column.addView(View(ctx), LinearLayout.LayoutParams(MATCH_PARENT, dp(ctx, 18)))
    lockView = text(ctx, "", 15f, 0xE6FFFFFF.toInt()).also { column.addView(it) }
    noticeView = text(ctx, "", 13f, 0xCCFFFFFF.toInt()).also {
      it.setPadding(0, dp(ctx, 8), 0, 0)
      column.addView(it)
    }
    // 中间留白，应用排在下半屏
    column.addView(View(ctx), LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
    column.addView(appGrid(service, s))
    column.addView(View(ctx), LinearLayout.LayoutParams(MATCH_PARENT, dp(ctx, 28)))
    column.addView(footer(service, photo))
    frame.addView(column, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

    renderTime()
    renderStop(ctx)
  }

  /** Solevup、拨号、白名单里的应用 */
  private fun appGrid(service: AccessibilityService, s: CoverState): View {
    val ctx: Context = service
    val pkgs = buildList {
      add(ctx.packageName)
      s.dialer?.let { add(it) }
      addAll(s.allow)
    }.distinct().filter { ctx.packageManager.getLaunchIntentForPackage(it) != null }
    val grid = GridLayout(ctx).apply { columnCount = COLUMNS }
    val cellWidth = (ctx.resources.displayMetrics.widthPixels - dp(ctx, 56)) / COLUMNS
    for (pkg in pkgs) {
      val cell = LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(0, dp(ctx, 8), 0, dp(ctx, 8))
        setOnClickListener { open(service, pkg) }
      }
      cell.addView(ImageView(ctx).apply {
        try { setImageDrawable(ctx.packageManager.getApplicationIcon(pkg)) } catch (_: Throwable) {}
      }, LinearLayout.LayoutParams(dp(ctx, ICON_DP), dp(ctx, ICON_DP)))
      cell.addView(text(ctx, WatchEnforcer.appLabel(ctx, pkg), 12f).apply {
        gravity = Gravity.CENTER
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        setPadding(dp(ctx, 4), dp(ctx, 6), dp(ctx, 4), 0)
      }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
      grid.addView(cell, GridLayout.LayoutParams().apply { width = cellWidth })
    }
    if (s.allow.isEmpty()) {
      return LinearLayout(ctx).apply {
        orientation = LinearLayout.VERTICAL
        addView(grid)
        addView(text(ctx, "白名单里还没有手机应用，在协议志里给这条规则的白名单加上", 12f, 0xB3FFFFFF.toInt()).apply {
          setPadding(0, dp(ctx, 10), 0, 0)
        })
      }
    }
    return grid
  }

  /** 左下照片作者，右下申请结束 */
  private fun footer(service: AccessibilityService, photo: Photo): View {
    val ctx: Context = service
    val row = LinearLayout(ctx).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.BOTTOM
    }
    row.addView(text(ctx, "照片 · ${photo.author} · ${photo.license}", 11f, 0x99FFFFFF.toInt()),
      LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
    val stopColumn = LinearLayout(ctx).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.END
    }
    cancelButton = text(ctx, "撤回", 13f, 0xE6FFFFFF.toInt()).apply {
      setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
      setOnClickListener {
        WatchEnforcer.cancelStop(ctx)
        renderStop(ctx)
      }
    }
    stopButton = text(ctx, "", 14f, bold = true).apply {
      setPadding(dp(ctx, 16), dp(ctx, 10), dp(ctx, 16), dp(ctx, 10))
      background = GradientDrawable().apply {
        setColor(0x33FFFFFF)
        cornerRadius = dp(ctx, 20).toFloat()
      }
      setOnClickListener { onStopTapped(ctx) }
    }
    stopColumn.addView(cancelButton)
    stopColumn.addView(stopButton)
    row.addView(stopColumn)
    return row
  }

  private fun renderTime() {
    val s = state ?: return
    val now = LocalDateTime.now()
    clockView?.text = WatchTime.clock(now)
    dateView?.text = "${now.monthValue}月${now.dayOfMonth}日 星期${WEEKDAYS[now.dayOfWeek.value - 1]}"
    lockView?.text = buildString {
      append("「${s.rules}」锁屏中")
      val until = s.until
      if (until != null) {
        append(" · 锁到 ${WatchTime.untilText(until, now)}")
        val left = Duration.between(now, until)
        if (!left.isNegative) append(" · 还剩 ${leftText(left)}")
      }
    }
    noticeView?.apply {
      text = s.notice.orEmpty()
      visibility = if (s.notice.isNullOrEmpty()) View.GONE else View.VISIBLE
    }
    root?.let { renderStop(it.context) }
  }

  private fun leftText(d: Duration): String {
    val minutes = d.toMinutes()
    return if (minutes < 60) "${minutes.coerceAtLeast(1)} 分钟" else "${minutes / 60} 小时 ${minutes % 60} 分"
  }

  private fun renderStop(ctx: Context) {
    val button = stopButton ?: return
    val wait = WatchEnforcer.stopWaitSecs(ctx)
    button.text = when {
      wait < 0 -> "申请结束"
      wait > 0 -> "冷却中 · $wait 秒"
      else -> "结束这一段"
    }
    button.setTextColor(if (wait == 0L) 0xFFFF8A80.toInt() else Color.WHITE)
    cancelButton?.visibility = if (wait < 0) View.GONE else View.VISIBLE
  }

  private fun onStopTapped(ctx: Context) {
    val wait = WatchEnforcer.stopWaitSecs(ctx)
    when {
      wait < 0 -> WatchEnforcer.requestStop(ctx)
      wait == 0L -> {
        // 结束后 WatchEnforcer 会收起这一层
        WatchEnforcer.confirmStop(ctx)
        return
      }
    }
    renderStop(ctx)
  }

  /** 打开一个应用：先让开，前台换过去以后 WatchEnforcer 再按它定盖不盖 */
  private fun open(service: AccessibilityService, pkg: String) {
    val launch = service.packageManager.getLaunchIntentForPackage(pkg) ?: return
    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
    try {
      service.startActivity(launch)
      hide()
    } catch (t: Throwable) {
      Log.w(TAG, "open $pkg failed", t)
    }
  }
}
