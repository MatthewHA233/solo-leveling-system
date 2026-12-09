package com.solevup.mobile.watch

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.time.LocalDateTime

// ══════════════════════════════════════════════
// 手机执行监督规则 · 拦截页（普通强度；WatchEnforcer 先回桌面再拉起它。锁屏强度不用它，用 WatchCover）
//   原生画（RN 还没起来时首帧不能慢）。说清楚：哪条规则在管、为什么、管到几点。
//   出路：回到桌面；「申请结束这一段」冷却 60 秒后能结束
//   （同桌面端软锁的申请结束 → 冷却 → 确认），结束后到会拦的规则里最早结束的那一刻之前手机不再拦。
//   颜色照手机端 src/theme.ts（浅色、克制）。
// ══════════════════════════════════════════════

class BlockActivity : Activity() {
  companion object {
    const val EXTRA_PKG = "pkg"
    const val EXTRA_LABEL = "label"
    const val EXTRA_RULE = "rule"
    const val EXTRA_REASON = "reason"
    const val EXTRA_UNTIL = "until"

    private const val BG = 0xFFF4F4F1.toInt()
    private const val SURFACE = 0xFFFFFFFF.toInt()
    private const val LINE = 0xFFE7E6E1.toInt()
    private const val INK = 0xFF23242A.toInt()
    private const val INK_SOFT = 0xFF74757C.toInt()
    private const val INK_FAINT = 0xFFAEAFB4.toInt()
    private const val ACCENT = 0xFF3E63DD.toInt()
  }

  private val handler = Handler(Looper.getMainLooper())
  private lateinit var stopButton: TextView
  private lateinit var stopHint: TextView
  private lateinit var cancelButton: TextView

  private val countdown = object : Runnable {
    override fun run() {
      renderStop()
      if (WatchEnforcer.stopWaitSecs(this@BlockActivity) > 0) handler.postDelayed(this, 1000)
    }
  }

  private fun dp(v: Int): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

  private fun text(s: String, sizeSp: Float, color: Int, bold: Boolean = false): TextView = TextView(this).apply {
    text = s
    setTextSize(TypedValue.COMPLEX_UNIT_SP, sizeSp)
    setTextColor(color)
    if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
    setLineSpacing(0f, 1.25f)
  }

  private fun rounded(color: Int, radiusDp: Int, stroke: Int? = null) = GradientDrawable().apply {
    setColor(color)
    cornerRadius = dp(radiusDp).toFloat()
    if (stroke != null) setStroke(dp(1), stroke)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    window.statusBarColor = BG
    window.navigationBarColor = BG
    @Suppress("DEPRECATION")
    window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
    WatchEnforcer.init(this)
    render(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    render(intent)
  }

  private fun render(intent: Intent) {
    val label = intent.getStringExtra(EXTRA_LABEL) ?: "这个应用"
    val rule = intent.getStringExtra(EXTRA_RULE).orEmpty()
    val reason = intent.getStringExtra(EXTRA_REASON).orEmpty()
    val until = intent.getStringExtra(EXTRA_UNTIL)

    val column = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(28), dp(72), dp(28), dp(32))
    }
    column.addView(text("协议志 · 监督规则", 13f, INK_FAINT))
    column.addView(space(14))
    column.addView(text("这会儿先不用「$label」", 26f, INK, bold = true))
    column.addView(space(12))
    column.addView(text(reason, 16f, INK_SOFT))
    if (rule.isNotEmpty()) {
      column.addView(space(20))
      val card = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(SURFACE, 14, LINE)
        setPadding(dp(16), dp(14), dp(16), dp(14))
      }
      card.addView(text("在管的规则", 12f, INK_FAINT))
      card.addView(space(4))
      card.addView(text(rule, 17f, INK, bold = true))
      if (until != null) {
        card.addView(space(2))
        card.addView(text("管到 $until", 14f, INK_SOFT))
      }
      column.addView(card)
    }

    column.addView(space(30))
    column.addView(TextView(this).apply {
      text = "回到桌面"
      gravity = Gravity.CENTER
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
      setTextColor(Color.WHITE)
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      background = rounded(ACCENT, 12)
      setPadding(0, dp(14), 0, dp(14))
      setOnClickListener { goHome() }
    })

    column.addView(space(22))
    stopButton = TextView(this).apply {
      gravity = Gravity.CENTER
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
      setPadding(0, dp(10), 0, dp(10))
      setOnClickListener { onStopTapped() }
    }
    stopHint = text("", 12f, INK_FAINT).apply { gravity = Gravity.CENTER }
    cancelButton = text("撤回", 13f, ACCENT).apply {
      gravity = Gravity.CENTER
      setPadding(0, dp(6), 0, dp(6))
      setOnClickListener {
        WatchEnforcer.cancelStop(this@BlockActivity)
        renderStop()
      }
    }
    column.addView(stopButton)
    column.addView(stopHint)
    column.addView(cancelButton)
    renderStop()

    val scroll = ScrollView(this).apply {
      setBackgroundColor(BG)
      addView(column, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
    setContentView(scroll)
    handler.removeCallbacks(countdown)
    if (WatchEnforcer.stopWaitSecs(this) > 0) handler.post(countdown)
  }

  private fun space(h: Int) = View(this).apply { layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, dp(h)) }

  private fun renderStop() {
    val wait = WatchEnforcer.stopWaitSecs(this)
    when {
      wait < 0 -> {
        stopButton.text = "申请结束这一段"
        stopButton.setTextColor(INK_SOFT)
        stopHint.text = "先冷静 ${WatchEnforcer.STOP_COOLDOWN_SECS} 秒，之后才能结束"
        cancelButton.visibility = View.GONE
      }
      wait > 0 -> {
        stopButton.text = "冷却中 · 还有 $wait 秒"
        stopButton.setTextColor(INK_FAINT)
        stopHint.text = "这一分钟里想想，是不是真的要现在用"
        cancelButton.visibility = View.VISIBLE
      }
      else -> {
        stopButton.text = "结束这一段"
        stopButton.setTextColor(0xFFE5484D.toInt())
        stopHint.text = "结束后到这一段结束前，手机上不再拦"
        cancelButton.visibility = View.VISIBLE
      }
    }
  }

  private fun onStopTapped() {
    val wait = WatchEnforcer.stopWaitSecs(this)
    if (wait < 0) {
      WatchEnforcer.requestStop(this)
      handler.removeCallbacks(countdown)
      handler.post(countdown)
      return
    }
    if (wait > 0) return
    val until = WatchEnforcer.confirmStop(this) ?: return
    stopButton.text = "已结束，到 ${WatchTime.untilText(until, LocalDateTime.now())} 前手机上不再拦"
    stopButton.setTextColor(INK_SOFT)
    stopButton.setOnClickListener(null)
    stopHint.text = ""
    cancelButton.visibility = View.GONE
  }

  private fun goHome() {
    val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try { startActivity(home) } catch (_: Throwable) {}
    finish()
  }

  @Deprecated("Deprecated in Java")
  override fun onBackPressed() {
    goHome()
  }

  override fun onDestroy() {
    handler.removeCallbacks(countdown)
    super.onDestroy()
  }
}
