package com.solevup.mobile.watch

import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

// ══════════════════════════════════════════════
// 手机执行监督规则 · 此刻该管什么（桌面端 watch_schedule.rs plan_now 的手机版）
//   生效的规则 = 开着 + 有一份今天生效的协议在调用（protocol_charter.rs in_force / rules_called_on）
//               + 规则自己的循环今天算数 + 此刻在它的时段里（watch_schedule.rs day_counts / active_window）。
//   这几段算法和桌面端逐条对应，改要两端一起改（桌面端还有一份 TS：lib/watch-rule-time.ts、lib/protocol-brief.ts）。
//   和桌面端的差异：
//     · 只认安卓的应用条目（platform = android）；网站、应用分类手机上先不管（还没有读网址、没有包名 → 分类的对照）。
//     · 不开「局」：每次前台变化时直接对照这份计划判断（WatchEnforcer）。
//     · 交给 AI 管控的项手机上不判断，先放行；定了最长几分钟的，当天用满了就拦（同桌面端 smart.max_minutes）。
// ══════════════════════════════════════════════

object WatchTime {
  private val FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")
  private val CLOCK: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm")

  fun parse(s: String?): LocalDateTime? {
    val t = s?.trim()?.replace('T', ' ')?.take(19) ?: return null
    return try {
      LocalDateTime.parse(t, FMT)
    } catch (_: Throwable) {
      try { LocalDate.parse(t.take(10)).atStartOfDay() } catch (_: Throwable) { null }
    }
  }

  fun fmt(t: LocalDateTime): String = t.format(FMT)

  fun clock(t: LocalDateTime): String = t.format(CLOCK)

  /** 「22:00」「明天 07:00」 */
  fun untilText(t: LocalDateTime, now: LocalDateTime): String {
    val days = ChronoUnit.DAYS.between(now.toLocalDate(), t.toLocalDate())
    return when (days) {
      0L -> clock(t)
      1L -> "明天 ${clock(t)}"
      else -> "${t.monthValue} 月 ${t.dayOfMonth} 日 ${clock(t)}"
    }
  }
}

object WatchPlan {
  private const val MINUTES_PER_DAY = 24 * 60

  /** 管着一个应用的一项（来自某条规则的某个名单） */
  data class Item(
    val ruleId: String,
    val ruleName: String,
    val label: String,
    val limits: WatchLimits,
    /** 这条规则这一段从什么时候开始（「这一段里几次」从这里数） */
    val segmentStart: LocalDateTime,
  )

  data class ActiveRule(
    val id: String,
    val name: String,
    val strength: String,
    val start: LocalDateTime,
    val until: LocalDateTime,
    /** 名单里有几个安卓应用 */
    val apps: Int,
  )

  class Plan(
    val active: List<ActiveRule>,
    /** 黑名单：包名 → 管着它的几项（普通、锁屏强度的规则） */
    val block: Map<String, List<Item>>,
    /** 锁屏白名单：非 null = 此刻是白名单模式，名单外的都拦 */
    val allow: Map<String, List<Item>>?,
    /** 轻度规则：到前台只提醒 */
    val remind: Map<String, List<Item>>,
    /** 锁屏模式是哪几条规则开的 */
    val lockNames: List<String>,
    /** 会拦的那几条规则里最早结束的时刻（「结束这一段」暂停到这里） */
    val enforcingUntil: LocalDateTime?,
  ) {
    /** 这个包名要计数的那几项 */
    fun countedItems(pkg: String): List<Item> =
      (block[pkg].orEmpty() + allow?.get(pkg).orEmpty() + remind[pkg].orEmpty()).filter { it.limits.counted }

    /** 有哪些包名要计数 */
    fun countedPackages(): Set<String> =
      (block.keys + (allow?.keys ?: emptySet()) + remind.keys).filter { countedItems(it).isNotEmpty() }.toSet()

    companion object {
      val EMPTY = Plan(emptyList(), emptyMap(), null, emptyMap(), emptyList(), null)
    }
  }

  // ── 协议今天生不生效（protocol_charter.rs recur_counts / in_force）──

  fun recurCounts(recur: CharterRecur, day: LocalDate, since: LocalDate?): Boolean {
    val nothingSet = !recur.daily && recur.weekdays.isEmpty() && recur.everyDays == null &&
      recur.monthDays.isEmpty() && recur.perWeek == null
    if (nothingSet || recur.daily || recur.perWeek != null) return true
    val byWeek = day.dayOfWeek.value in recur.weekdays
    val byMonth = day.dayOfMonth in recur.monthDays
    // 「每隔几天」从写下条文那天数起
    val byInterval = recur.everyDays?.let { n ->
      val gap = ChronoUnit.DAYS.between(since ?: day, day)
      n > 0 && gap >= 0 && gap % n == 0L
    } ?: false
    return byWeek || byMonth || byInterval
  }

  fun inForce(p: WatchProtocol, day: LocalDate): Boolean {
    if (p.clauseCount == 0) return false
    val last = p.endsOn?.let { runCatching { LocalDate.parse(it.take(10)) }.getOrNull() }
    if (last != null && day.isAfter(last)) return false
    return recurCounts(p.recur, day, WatchTime.parse(p.since)?.toLocalDate())
  }

  /** 开着、并且这一天有生效的协议在调用的规则（watch_rules.rs rules_in_force） */
  fun rulesInForce(s: WatchSnapshot, day: LocalDate): List<WatchRule> {
    val called = s.protocols.filter { inForce(it, day) }.flatMap { it.ruleIds }.toSet()
    return s.rules.filter { it.enabled && it.id in called }
  }

  // ── 规则此刻在不在它的时段里（watch_schedule.rs day_counts / active_window）──

  fun dayCounts(recur: WatchRecur, day: LocalDate, anchor: LocalDate): Boolean {
    if (recur.weekdays.isEmpty() && recur.everyDays == null && recur.monthDays.isEmpty()) return true
    val byWeek = day.dayOfWeek.value in recur.weekdays
    // 「每隔几天」从规则建出来的那天数起
    val byInterval = recur.everyDays?.let { n -> n > 0 && Math.floorMod(ChronoUnit.DAYS.between(anchor, day), n.toLong()) == 0L } ?: false
    val byMonth = day.dayOfMonth in recur.monthDays
    return byWeek || byInterval || byMonth
  }

  private fun atMinute(day: LocalDate, minute: Int): LocalDateTime {
    val m = minute.coerceIn(0, MINUTES_PER_DAY - 1)
    return day.atTime(LocalTime.of(m / 60, m % 60))
  }

  /** 此刻在管的话返回这一段从几点到几点；跨半夜的时段，后半夜算前一天的那一段 */
  fun activeWindow(rule: WatchRule, anchor: LocalDate, now: LocalDateTime): Pair<LocalDateTime, LocalDateTime>? {
    val today = now.toLocalDate()
    val tomorrow = today.plusDays(1)
    if (rule.startMin == 0 && rule.endMin == 0) {
      return if (dayCounts(rule.recur, today, anchor)) today.atStartOfDay() to tomorrow.atStartOfDay() else null
    }
    val startToday = atMinute(today, rule.startMin)
    val endToday = atMinute(today, rule.endMin)
    if (rule.endMin > rule.startMin) {
      return if (!now.isBefore(startToday) && now.isBefore(endToday) && dayCounts(rule.recur, today, anchor)) startToday to endToday else null
    }
    // 跨半夜
    if (!now.isBefore(startToday)) {
      return if (dayCounts(rule.recur, today, anchor)) startToday to atMinute(tomorrow, rule.endMin) else null
    }
    if (now.isBefore(endToday)) {
      val yesterday = today.minusDays(1)
      return if (dayCounts(rule.recur, yesterday, anchor)) atMinute(yesterday, rule.startMin) to endToday else null
    }
    return null
  }

  // ── 合成一份计划 ──

  private fun androidApps(preset: WatchPreset?): List<WatchEntry> =
    preset?.entries?.filter { it.isAndroidApp && it.target.isNotBlank() }.orEmpty()

  private fun MutableMap<String, MutableList<Item>>.put(e: WatchEntry, rule: WatchRule, start: LocalDateTime) {
    getOrPut(e.target) { mutableListOf() }.add(Item(rule.id, rule.name, e.label ?: e.target, e.limits, start))
  }

  fun build(s: WatchSnapshot, now: LocalDateTime): Plan {
    val active = mutableListOf<ActiveRule>()
    val block = mutableMapOf<String, MutableList<Item>>()
    val remind = mutableMapOf<String, MutableList<Item>>()
    var allow: MutableMap<String, MutableList<Item>>? = null
    val lockNames = mutableListOf<String>()
    var enforcingUntil: LocalDateTime? = null

    for (rule in rulesInForce(s, now.toLocalDate())) {
      val anchor = WatchTime.parse(rule.createdAt)?.toLocalDate() ?: now.toLocalDate()
      val (start, until) = activeWindow(rule, anchor, now) ?: continue
      val preset = rule.presetId?.let { s.presets[it] }
      // 「管哪些」那一格放的若是白名单预设（界面上不会，接口能），当白名单用
      val mainIsAllow = preset?.mode == "allow"
      val entries = if (mainIsAllow) emptyList() else androidApps(preset)

      if (rule.strength == "light") {
        active += ActiveRule(rule.id, rule.name, rule.strength, start, until, entries.size)
        for (e in entries) {
          // 只交给 AI、没有计数的：轻度不提醒（同桌面端）
          if (!e.limits.counted && e.limits.smart) continue
          remind.put(e, rule, start)
        }
        continue
      }

      val lockAllow = if (rule.strength == "lock") rule.allowPresetId?.let { s.presets[it] } else null
      val allowPresets = listOfNotNull(preset?.takeIf { mainIsAllow }, lockAllow)
      if (preset == null && allowPresets.isEmpty()) continue
      active += ActiveRule(rule.id, rule.name, rule.strength, start, until, entries.size + allowPresets.sumOf { androidApps(it).size })
      for (e in entries) block.put(e, rule, start)
      if (allowPresets.isNotEmpty()) {
        val list = allow ?: mutableMapOf<String, MutableList<Item>>().also { allow = it }
        for (p in allowPresets) for (e in androidApps(p)) list.put(e, rule, start)
        lockNames += rule.name
      }
      if (entries.isNotEmpty() || allowPresets.isNotEmpty()) {
        enforcingUntil = enforcingUntil?.let { minOf(it, until) } ?: until
      }
    }
    return Plan(active, block, allow, remind, lockNames, enforcingUntil)
  }
}
