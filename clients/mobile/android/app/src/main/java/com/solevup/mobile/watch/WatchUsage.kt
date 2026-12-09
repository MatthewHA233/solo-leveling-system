package com.solevup.mobile.watch

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Duration
import java.time.LocalDate
import java.time.LocalDateTime

// ══════════════════════════════════════════════
// 手机执行监督规则 · 计时计次（桌面端 watch_usage.rs observe / over_limit 的手机版，判法逐条对应，改要两端一起改）
//   名单里定了次数 / 时长的应用，要知道它今天用了多久、打开了几次、这次连着用了多久，才知道此刻该不该拦。
//   WatchEnforcer 每 2 秒看一眼前台（亮屏时），前台是要计数的应用就记上距上一次看的那几秒。
//   次数：离开不到 1 分钟又回来算同一次。连续用：只算在前台的时间，离开够了要歇的那么久（没定就是 1 分钟）才从头算；
//   连续用满了记下「歇到几点」，歇到之前一直拦。「当天」按本机日历零点清零；「这一段里」从规则这一段开始的时刻算。
//   次数用完：用了的次数超过了算超；正好用到那么多次、而且这一次已经离开了，也算超（下一次一打开就拦）。
//   和桌面端的差异：用量按包名记一份（桌面端按条目键 app:/site:/tag:）；存在 filesDir/watch/usage.json，只在这台手机上，
//   不和电脑合起来算。
// ══════════════════════════════════════════════

class WatchUsage {
  /** seconds 是哪一天的 */
  var day: LocalDate? = null
  var seconds: Long = 0
  /** 每一次打开的时刻（最近 36 小时的） */
  val opens: MutableList<LocalDateTime> = mutableListOf()
  var lastSeen: LocalDateTime? = null
  /** 这一次连续用了几秒（只算在前台的） */
  var streakSecs: Long = 0
  var restUntil: LocalDateTime? = null

  fun toJson(): JSONObject = JSONObject().apply {
    put("day", day?.toString())
    put("seconds", seconds)
    put("opens", JSONArray(opens.map { WatchTime.fmt(it) }))
    put("last_seen", lastSeen?.let { WatchTime.fmt(it) })
    put("streak_secs", streakSecs)
    put("rest_until", restUntil?.let { WatchTime.fmt(it) })
  }

  companion object {
    private const val MAX_STEP_SECS = 6L
    /** 离开不到这么久又回来，算同一次 */
    private const val OPEN_GAP_SECS = 60L
    private const val KEEP_OPENS_HOURS = 36L
    private const val SECS_PER_MIN = 60L

    fun fromJson(o: JSONObject): WatchUsage = WatchUsage().apply {
      day = o.optStringOrNull("day")?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
      seconds = o.optLong("seconds", 0)
      opens += o.optJSONArray("opens").strings().mapNotNull { WatchTime.parse(it) }
      lastSeen = WatchTime.parse(o.optStringOrNull("last_seen"))
      streakSecs = o.optLong("streak_secs", 0)
      restUntil = WatchTime.parse(o.optStringOrNull("rest_until"))
    }

    /** 连续用要离开多久才算断：歇多久（没定就是 1 分钟） */
    private fun streakBreakSecs(l: WatchLimits): Long =
      maxOf(l.streakRestMin?.let { it * SECS_PER_MIN } ?: OPEN_GAP_SECS, OPEN_GAP_SECS)

    private fun secsBetween(a: LocalDateTime, b: LocalDateTime): Long = Duration.between(a, b).seconds

    /** 记一次「它在前台」。step = 距上一次采样过了几秒；limits = 管着这个应用的那几项的限制 */
    fun observe(u: WatchUsage, limits: List<WatchLimits>, now: LocalDateTime, step: Long) {
      val today = now.toLocalDate()
      if (u.day != today) {
        u.day = today
        u.seconds = 0
      }
      val gap = u.lastSeen?.let { secsBetween(it, now) }
      if (gap == null || gap >= OPEN_GAP_SECS) u.opens += now
      val s = step.coerceIn(0, MAX_STEP_SECS)
      u.seconds += s
      u.lastSeen = now

      val resting = u.restUntil?.isAfter(now) == true
      val breakSecs = limits.maxOfOrNull { streakBreakSecs(it) } ?: OPEN_GAP_SECS
      if (resting || gap == null || gap >= breakSecs) u.streakSecs = 0
      if (!resting) {
        u.streakSecs += s
        // 连续用满了：记下歇到几点，连续从头算
        for (l in limits) {
          val useMin = l.streakUseMin ?: continue
          if (u.streakSecs >= useMin * SECS_PER_MIN) {
            val rest = (l.streakRestMin ?: useMin).toLong()
            val until = now.plusMinutes(rest)
            u.restUntil = u.restUntil?.let { maxOf(it, until) } ?: until
            u.streakSecs = 0
          }
        }
      }
      u.opens.removeAll { secsBetween(it, now) >= KEEP_OPENS_HOURS * 3600 }
    }

    /** 此刻超没超：超了返回一句为什么 */
    fun overLimit(l: WatchLimits, u: WatchUsage?, now: LocalDateTime, segmentStart: LocalDateTime): String? {
      val usage = u ?: WatchUsage()
      val today = now.toLocalDate()
      if (l.streakUseMin != null) {
        val until = usage.restUntil
        if (until != null && until.isAfter(now)) return "连续用够了，歇到 ${WatchTime.clock(until)}"
      }
      val seconds = if (usage.day == today) usage.seconds else 0
      l.dayMinutes?.let { m -> if (seconds >= m * SECS_PER_MIN) return "今天的 $m 分钟用完了" }
      l.smartMaxMinutes?.let { m -> if (seconds >= m * SECS_PER_MIN) return "今天最长 $m 分钟，用完了" }
      val inUse = usage.lastSeen?.let { secsBetween(it, now) < OPEN_GAP_SECS } == true
      fun usedUp(limit: Int, count: Int): Boolean = count > limit || (count == limit && !inUse)
      l.dayTimes?.let { n ->
        if (usedUp(n, usage.opens.count { it.toLocalDate() == today })) return "今天的 $n 次用完了"
      }
      l.sessionTimes?.let { n ->
        if (usedUp(n, usage.opens.count { !it.isBefore(segmentStart) })) return "这一段的 $n 次用完了"
      }
      return null
    }
  }
}

/** 包名 → 用量，存在一个 JSON 文件里 */
class WatchUsageStore(private val file: File) {
  private val map: MutableMap<String, WatchUsage> = mutableMapOf()
  private var dirty = false

  init {
    try {
      if (file.exists()) {
        val o = JSONObject(file.readText())
        for (k in o.keys()) o.optJSONObject(k)?.let { map[k] = WatchUsage.fromJson(it) }
      }
    } catch (_: Throwable) {
      map.clear()
    }
  }

  @Synchronized fun get(pkg: String): WatchUsage? = map[pkg]

  @Synchronized fun observe(pkg: String, limits: List<WatchLimits>, now: LocalDateTime, step: Long) {
    WatchUsage.observe(map.getOrPut(pkg) { WatchUsage() }, limits, now, step)
    dirty = true
  }

  /** 有改动才写；三天前的整条丢掉 */
  @Synchronized fun flush(now: LocalDateTime) {
    if (!dirty) return
    map.entries.removeAll { (_, u) -> u.lastSeen?.isBefore(now.minusDays(3)) == true }
    val o = JSONObject()
    for ((k, u) in map) o.put(k, u.toJson())
    try {
      file.parentFile?.mkdirs()
      val tmp = File(file.path + ".tmp")
      tmp.writeText(o.toString())
      tmp.renameTo(file)
      dirty = false
    } catch (_: Throwable) {
      // 下一轮再写
    }
  }
}
