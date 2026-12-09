package com.solevup.mobile.watch

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.LocalDateTime

// 手机执行监督规则的算法，用例照桌面端 watch_schedule.rs / watch_usage.rs / protocol_charter.rs 的测试逐条搬来
class WatchPlanTest {
  private fun at(s: String): LocalDateTime = WatchTime.parse(s)!!
  private fun day(s: String): LocalDate = LocalDate.parse(s)
  private val anchor = day("2026-12-01")

  private fun rule(start: Int, end: Int, recur: WatchRecur = WatchRecur(emptySet(), null, emptySet())) =
    WatchRule("r", "规则", true, start, end, recur, "normal", null, null, "2026-12-01 09:00:00")

  private fun until(r: WatchRule, now: String) = WatchPlan.activeWindow(r, anchor, at(now))?.second

  // ── watch_schedule.rs ──

  @Test fun plainRangeIsActiveInsideOnly() {
    val r = rule(12 * 60, 13 * 60)
    assertEquals(at("2026-12-04 13:00:00"), until(r, "2026-12-04 12:30:00"))
    assertNull(until(r, "2026-12-04 13:00:00"))
    assertNull(until(r, "2026-12-04 11:59:59"))
  }

  @Test fun overnightRangeSpansMidnight() {
    val r = rule(23 * 60 + 30, 7 * 60)
    assertEquals(at("2026-12-05 07:00:00"), until(r, "2026-12-04 23:45:00"))
    assertEquals(at("2026-12-05 07:00:00"), until(r, "2026-12-05 06:00:00"))
    assertNull(until(r, "2026-12-05 12:00:00"))
  }

  @Test fun earlyMorningBelongsToTheDayBefore() {
    val r = rule(23 * 60 + 30, 7 * 60, WatchRecur(setOf(5), null, emptySet()))
    assertNotNull("周六凌晨还是周五那段", until(r, "2026-12-05 03:00:00"))
    assertNull("周六夜里不算", until(r, "2026-12-05 23:45:00"))
    assertNull("周日凌晨是周六那段，不算", until(r, "2026-12-06 03:00:00"))
  }

  @Test fun allDayRunsToMidnight() {
    val r = rule(0, 0, WatchRecur(setOf(5), null, emptySet()))
    assertEquals(at("2026-12-05 00:00:00"), until(r, "2026-12-04 15:00:00"))
    assertNull(until(r, "2026-12-05 15:00:00"))
  }

  @Test fun recurKindsAreAlternatives() {
    assertTrue("都没选 = 每天", WatchPlan.dayCounts(WatchRecur(emptySet(), null, emptySet()), day("2026-12-04"), anchor))
    val everyOther = WatchRecur(emptySet(), 2, emptySet())
    assertTrue(WatchPlan.dayCounts(everyOther, day("2026-12-03"), anchor))
    assertFalse(WatchPlan.dayCounts(everyOther, day("2026-12-04"), anchor))
    val mixed = WatchRecur(setOf(1), null, setOf(4))
    assertTrue("不是周一，但是 4 号", WatchPlan.dayCounts(mixed, day("2026-12-04"), anchor))
    assertFalse(WatchPlan.dayCounts(mixed, day("2026-12-05"), anchor))
  }

  @Test fun windowStartForOvernightAndAllDay() {
    val r = rule(23 * 60 + 30, 7 * 60)
    assertEquals(at("2026-12-04 23:30:00") to at("2026-12-05 07:00:00"), WatchPlan.activeWindow(r, anchor, at("2026-12-05 06:00:00")))
    assertEquals(at("2026-12-04 00:00:00"), WatchPlan.activeWindow(rule(0, 0), anchor, at("2026-12-04 15:00:00"))?.first)
  }

  // ── protocol_charter.rs in_force ──

  private fun protocol(clauses: Int, recur: CharterRecur = CharterRecur(false, emptySet(), null, emptySet(), null), endsOn: String? = null) =
    WatchProtocol("p", "协议", clauses, listOf("r"), recur, "2026-12-04 10:00:00", endsOn)

  @Test fun inForceNeedsClausesTermAndRecur() {
    assertTrue("没设期限和循环 = 每天都生效", WatchPlan.inForce(protocol(1), day("2026-12-20")))
    assertFalse("没有条文不算", WatchPlan.inForce(protocol(0), day("2026-12-05")))
    assertTrue("最后一天还算", WatchPlan.inForce(protocol(1, endsOn = "2026-12-08"), day("2026-12-08")))
    assertFalse("过了期限就停", WatchPlan.inForce(protocol(1, endsOn = "2026-12-08"), day("2026-12-09")))
    val weekly = CharterRecur(false, setOf(1, 3), null, emptySet(), null)
    assertTrue("周一", WatchPlan.inForce(protocol(1, weekly), day("2026-12-07")))
    assertFalse("周二不在", WatchPlan.inForce(protocol(1, weekly), day("2026-12-08")))
    val everyTwo = CharterRecur(false, emptySet(), 2, emptySet(), null)
    assertTrue(WatchPlan.inForce(protocol(1, everyTwo), day("2026-12-06")))
    assertFalse(WatchPlan.inForce(protocol(1, everyTwo), day("2026-12-07")))
    val perWeek = CharterRecur(false, emptySet(), null, emptySet(), 3)
    assertTrue("一周几次的当天商量，先算在", WatchPlan.inForce(protocol(1, perWeek), day("2026-12-07")))
  }

  // ── watch_usage.rs ──

  private fun limits(
    streakUse: Int? = null, streakRest: Int? = null, session: Int? = null,
    dayMin: Int? = null, dayTimes: Int? = null, smart: String? = null, smartMax: Int? = null,
  ) = WatchLimits(streakUse, streakRest, session, dayMin, dayTimes, smart, smartMax)

  /** 从 from 起每 2 秒在前台一次，连着 secs 秒 */
  private fun useFor(u: WatchUsage, l: WatchLimits, from: String, secs: Long): LocalDateTime {
    val start = at(from)
    var t = start
    var first = true
    while (java.time.Duration.between(start, t).seconds < secs) {
      WatchUsage.observe(u, listOf(l), t, if (first) 0 else 2)
      first = false
      t = t.plusSeconds(2)
    }
    return t.minusSeconds(2)
  }

  @Test fun dayMinutesAddUpAndResetAtMidnight() {
    val l = limits(dayMin = 1)
    val u = WatchUsage()
    val seg = at("2026-12-09 00:00:00")
    var end = useFor(u, l, "2026-12-09 10:00:00", 40)
    assertNull(WatchUsage.overLimit(l, u, end, seg))
    end = useFor(u, l, "2026-12-09 11:00:00", 30)
    assertNotNull("两段加起来过了 1 分钟", WatchUsage.overLimit(l, u, end, seg))
    assertNull("第二天清零", WatchUsage.overLimit(l, u, at("2026-12-10 08:00:00"), at("2026-12-10 00:00:00")))
  }

  @Test fun opensSplitByAMinuteAway() {
    val l = limits(dayTimes = 2)
    val u = WatchUsage()
    val seg = at("2026-12-09 00:00:00")
    useFor(u, l, "2026-12-09 10:00:00", 10)
    useFor(u, l, "2026-12-09 10:00:30", 10)
    assertEquals("离开不到 1 分钟算同一次", 1, u.opens.size)
    val end = useFor(u, l, "2026-12-09 10:05:00", 10)
    assertEquals(2, u.opens.size)
    assertNull("第 2 次还在用，不拦", WatchUsage.overLimit(l, u, end, seg))
    assertNotNull("第 2 次用完离开了，下一次就拦", WatchUsage.overLimit(l, u, at("2026-12-09 10:07:00"), seg))
  }

  @Test fun sessionTimesCountFromSegmentStart() {
    val l = limits(session = 1)
    val u = WatchUsage()
    useFor(u, l, "2026-12-09 21:00:00", 10)
    val seg = at("2026-12-09 22:00:00")
    assertNull("这一段之前打开的不算", WatchUsage.overLimit(l, u, at("2026-12-09 22:30:00"), seg))
    useFor(u, l, "2026-12-09 22:40:00", 10)
    assertNotNull(WatchUsage.overLimit(l, u, at("2026-12-09 22:50:00"), seg))
  }

  @Test fun streakForcesRestThenStartsOver() {
    val l = limits(streakUse = 1, streakRest = 5)
    val u = WatchUsage()
    val seg = at("2026-12-09 00:00:00")
    val end = useFor(u, l, "2026-12-09 10:00:00", 62)
    assertEquals(end.plusMinutes(5), u.restUntil)
    assertNotNull("连续用满 1 分钟，歇着", WatchUsage.overLimit(l, u, end, seg))
    val tried = useFor(u, l, "2026-12-09 10:02:00", 20)
    assertEquals(0L, u.streakSecs)
    assertNotNull(WatchUsage.overLimit(l, u, tried, seg))
    assertNull("歇够了放开", WatchUsage.overLimit(l, u, at("2026-12-09 10:07:00"), seg))
    val again = useFor(u, l, "2026-12-09 10:08:00", 30)
    assertNull("从头算，30 秒还没满", WatchUsage.overLimit(l, u, again, seg))
  }

  @Test fun shortBreakDoesNotResetStreak() {
    val l = limits(streakUse = 2, streakRest = 10)
    val u = WatchUsage()
    useFor(u, l, "2026-12-09 10:00:00", 70)
    useFor(u, l, "2026-12-09 10:04:10", 30)
    assertTrue("离开不够久，连续没断", u.restUntil == null && u.streakSecs >= 90)
    val end = useFor(u, l, "2026-12-09 10:04:42", 30)
    assertTrue("两段加起来满 2 分钟，歇着", u.restUntil?.isAfter(end) == true)
  }

  @Test fun smartMaxMinutesCountsTheDay() {
    val l = limits(smart = "查资料", smartMax = 1)
    assertTrue(l.counted)
    val u = WatchUsage()
    val end = useFor(u, l, "2026-12-09 10:00:00", 64)
    assertNotNull(WatchUsage.overLimit(l, u, end, at("2026-12-09 00:00:00")))
    assertFalse("只交给 AI、没定最长的不用计数", limits(smart = "查资料").counted)
  }

  @Test fun sleepGapIsNotCountedAsUse() {
    val l = limits(dayMin = 10)
    val u = WatchUsage()
    WatchUsage.observe(u, listOf(l), at("2026-12-09 10:00:00"), 0)
    WatchUsage.observe(u, listOf(l), at("2026-12-09 11:00:00"), 3600)
    assertEquals(6L, u.seconds)
  }

  // ── 合成计划：只认安卓的应用条目 ──

  private fun snapshotJson(): JSONObject {
    fun entry(target: String, platform: String?, limits: JSONObject = JSONObject()) =
      JSONObject().put("kind", "app").put("target", target).put("limits", limits).apply { if (platform != null) put("platform", platform) }
    val presets = JSONArray()
      .put(JSONObject().put("id", "block").put("name", "黑").put("mode", "block").put("entries", JSONArray()
        .put(entry("com.example.video", "android"))
        .put(entry("game.exe", null))
        .put(entry("com.example.read", "android", JSONObject().put("day_minutes", 30)))))
      .put(JSONObject().put("id", "allow").put("name", "白").put("mode", "allow").put("entries", JSONArray()
        .put(entry("com.example.notes", "android"))))
    fun ruleJson(id: String, strength: String, start: Int, end: Int, preset: String?, allow: String?) = JSONObject()
      .put("id", id).put("name", "规则$id").put("enabled", true).put("start_min", start).put("end_min", end)
      .put("recur", JSONObject()).put("strength", strength)
      .put("preset_id", preset ?: JSONObject.NULL).put("allow_preset_id", allow ?: JSONObject.NULL)
      .put("created_at", "2026-12-01 09:00:00")
    val rules = JSONArray()
      .put(ruleJson("a", "normal", 9 * 60, 12 * 60, "block", null))
      .put(ruleJson("b", "lock", 22 * 60, 7 * 60, null, "allow"))
      .put(ruleJson("c", "normal", 0, 0, "block", null))
    val view = JSONObject()
      .put("charter", JSONObject().put("clauses", JSONArray().put(JSONObject().put("id", "1").put("text", "按时").put("tool", "device")
        .put("rule_ids", JSONArray().put("a").put("b")))).put("recur", JSONObject()))
      .put("since", "2026-12-04 10:00:00").put("ends_on", JSONObject.NULL)
    return JSONObject().put("fetched_at", "2026-12-09 08:00:00")
      .put("protocols", JSONArray().put(JSONObject().put("id", "p").put("name", "协议").put("view", view)))
      .put("rules", rules).put("presets", presets)
  }

  @Test fun planTakesOnlyAndroidAppsOfRulesCalledByProtocols() {
    val s = WatchSnapshot.parse(snapshotJson())
    val morning = WatchPlan.build(s, at("2026-12-09 10:00:00"))
    assertEquals("c 没有协议调用，不管", listOf("a"), morning.active.map { it.id })
    assertEquals(setOf("com.example.video", "com.example.read"), morning.block.keys)
    assertNull(morning.allow)
    assertEquals(setOf("com.example.read"), morning.countedPackages())

    val night = WatchPlan.build(s, at("2026-12-09 23:00:00"))
    assertEquals(listOf("b"), night.active.map { it.id })
    assertEquals(setOf("com.example.notes"), night.allow?.keys)
    assertEquals(at("2026-12-10 07:00:00"), night.enforcingUntil)

    assertTrue(WatchPlan.build(s, at("2026-12-09 15:00:00")).active.isEmpty())
  }
}
