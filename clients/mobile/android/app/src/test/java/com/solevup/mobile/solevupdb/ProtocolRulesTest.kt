package com.solevup.mobile.solevupdb

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.time.LocalDateTime

// 协议志写入时的校验和把关（ProtocolRules.kt）、同步线上格式（ProtocolJournal.kt）。
// 用例照桌面端 protocol_charter.rs / watch_rules.rs / protocol.rs / protocol_sync.rs 的测试逐条搬来，报错的话也要一字不差
class ProtocolRulesTest {
  private fun at(s: String): LocalDateTime = ProtocolRules.parseTime(s)!!

  private fun errorOf(block: () -> Unit): String {
    try {
      block()
    } catch (e: ProtocolRuleException) {
      return e.message ?: ""
    }
    fail("应该报错")
    return ""
  }

  private fun clause(text: String, tool: String, ruleIds: List<String> = emptyList()) = CharterDoc.Clause("", text, tool, ruleIds)

  // ── protocol_charter.rs ──

  @Test fun clausesDropBlankAndGetIds() {
    val out = ProtocolRules.cleanClauses(listOf(clause("  ", "none"), clause(" 晚上十一点前上床 ", "device")))
    assertEquals(1, out.size)
    assertEquals("晚上十一点前上床", out[0].text)
    assertTrue(out[0].id.isNotEmpty())
  }

  @Test fun clauseIdsRepeatedGetNewOnes() {
    var n = 0
    val out = ProtocolRules.cleanClauses(
      listOf(CharterDoc.Clause("c1", "一", "none", emptyList()), CharterDoc.Clause("c1", "二", "none", emptyList())),
    ) { "new${++n}" }
    assertEquals(listOf("c1", "new1"), out.map { it.id })
  }

  @Test fun onlyDeviceClausesKeepRuleCalls() {
    val ids = listOf("r1", " r1 ", "r2")
    assertEquals(listOf("r1", "r2"), ProtocolRules.cleanClauses(listOf(clause("按时睡", "device", ids)))[0].ruleIds)
    assertTrue(ProtocolRules.cleanClauses(listOf(clause("按时睡", "ai", ids)))[0].ruleIds.isEmpty())
    val json = CharterDoc(clauses = ProtocolRules.cleanClauses(listOf(clause("按时睡", "device", ids)))).toJson().toString()
    assertTrue(ProtocolRules.charterCallsRule(json, "r2"))
    assertFalse(ProtocolRules.charterCallsRule(json, "r3"))
  }

  @Test fun clauseLimits() {
    assertEquals("不认识的执行方式「magic」", errorOf { ProtocolRules.cleanClauses(listOf(clause("跑步", "magic"))) })
    assertEquals("一条条文最长 120 字，写短一点", errorOf { ProtocolRules.cleanClauses(listOf(clause("字".repeat(121), "none"))) })
    // 码点数：120 个表情（每个两个 UTF-16 单元）也只算 120 字
    assertEquals(1, ProtocolRules.cleanClauses(listOf(clause("😀".repeat(120), "none"))).size)
    assertEquals("一份协议最多 12 条条文", errorOf { ProtocolRules.cleanClauses((1..13).map { clause("第$it 条", "none") }) })
    assertEquals(
      "一条条文最多调用 8 条监督规则",
      errorOf { ProtocolRules.cleanClauses(listOf(clause("锁", "device", (1..9).map { "r$it" }))) },
    )
  }

  @Test fun sourcesDedupeAndCheckRole() {
    val s = { role: String -> CharterDoc.Source(role, "a", "s", "想早睡") }
    assertEquals(1, ProtocolRules.cleanSources(listOf(s("vision"), s("view"))).size)
    assertEquals("不认识的来路角色「dream」", errorOf { ProtocolRules.cleanSources(listOf(s("dream"))) })
    assertEquals("来路要点到具体的一句锚点句", errorOf { ProtocolRules.cleanSources(listOf(CharterDoc.Source("vision", " ", "s", ""))) })
  }

  @Test fun termTakesOneKindOnly() {
    assertEquals("期限只能选一种：多少天，或者到哪天", errorOf { ProtocolRules.cleanTerm(CharterDoc.Term(30, "2027-01-01")) })
    assertEquals("结束日要写成 YYYY-MM-DD", errorOf { ProtocolRules.cleanTerm(CharterDoc.Term(null, "明年")) })
    assertEquals("期限的天数要在 1 到 3650 之间", errorOf { ProtocolRules.cleanTerm(CharterDoc.Term(0, null)) })
    assertEquals(30L, ProtocolRules.cleanTerm(CharterDoc.Term(30, null)).days)
    assertNull(ProtocolRules.cleanTerm(CharterDoc.Term(null, "  ")).until)
  }

  @Test fun recurSortsAndBoundsDays() {
    assertEquals(listOf(1L, 3L, 5L), ProtocolRules.cleanCharterRecur(CharterDoc.Recur(weekdays = listOf(5, 1, 3, 1))).weekdays)
    assertEquals("星期几要在 1 到 7 之间", errorOf { ProtocolRules.cleanCharterRecur(CharterDoc.Recur(weekdays = listOf(8))) })
    assertEquals("每隔几天要在 2 到 60 之间", errorOf { ProtocolRules.cleanCharterRecur(CharterDoc.Recur(everyDays = 1)) })
    assertEquals("一周几次要在 1 到 7 之间", errorOf { ProtocolRules.cleanCharterRecur(CharterDoc.Recur(perWeek = 8)) })
  }

  @Test fun endsOnCountsTheFirstDay() {
    assertEquals("2026-12-06", ProtocolRules.endsOn(CharterDoc.Term(3, null), "2026-12-04 10:00:00"))
    assertNull(ProtocolRules.endsOn(CharterDoc.Term(), "2026-12-04 10:00:00"))
    assertEquals("2027-01-01", ProtocolRules.endsOn(CharterDoc.Term(null, "2027-01-01"), null))
  }

  @Test fun trialLastsThreeDays() {
    assertEquals("2026-12-07 10:00:00", ProtocolRules.fmt(ProtocolRules.trialEnd("2026-12-04 10:00:00")!!))
  }

  @Test fun afterTrialOnlyFairyWithReasonChangesClauses() {
    val old = CharterDoc(clauses = listOf(CharterDoc.Clause("c1", "早睡", "none", emptyList())))
    val next = old.copy(clauses = listOf(CharterDoc.Clause("c1", "十一点前睡", "none", emptyList())))
    val since = "2026-12-01 10:00:00"
    val inTrial = at("2026-12-03 10:00:00")
    val after = at("2026-12-05 10:00:00")
    assertNull("磨合期里随便改", ProtocolRules.trialGuard(old, since, next, "owner", "", inTrial))
    assertEquals(
      "磨合期已经过了：条文、期限、循环要跟 Fairy 说理由，由它来改",
      ProtocolRules.trialGuard(old, since, next, "owner", "想改", after),
    )
    assertNotNull("Fairy 也要理由", ProtocolRules.trialGuard(old, since, next, "fairy", "", after))
    assertNull(ProtocolRules.trialGuard(old, since, next, "fairy", "主人说太早", after))
    // 来路不在把关里
    val withSource = old.copy(sources = listOf(CharterDoc.Source("vision", "a", "s", "想早睡")))
    assertNull(ProtocolRules.trialGuard(old, since, withSource, "owner", "", after))
    assertFalse(ProtocolRules.guardedPartChanged(old, withSource))
  }

  @Test fun charterJsonRoundTripsInSerdeShape() {
    val c = ProtocolRules.cleanCharter(CharterDoc(
      sources = listOf(CharterDoc.Source("vision", "a1", "s1", "想早睡")),
      clauses = listOf(CharterDoc.Clause("c1", "十一点前上床", "device", listOf("r1"))),
      term = CharterDoc.Term(30, null),
      recur = CharterDoc.Recur(weekdays = listOf(1, 3)),
    ))
    val json = c.toJson()
    assertTrue(json.getJSONObject("term").isNull("until"))
    assertTrue(json.getJSONObject("recur").isNull("every_days"))
    assertEquals("a1", json.getJSONArray("sources").getJSONObject(0).getString("anchor_id"))
    assertEquals(c, CharterDoc.parse(json.toString()))
    // 读坏了 = 空章程（同电脑端 unwrap_or_default）
    assertEquals(CharterDoc(), CharterDoc.parse("不是 JSON"))
  }

  @Test fun viewOpenUntilTrialEnds() {
    val stored = ProtocolRules.StoredCharter(CharterDoc(), "2026-12-04 10:00:00", "2026-12-04 10:00:00")
    val v = ProtocolRules.charterView("p1", stored, at("2026-12-07 10:00:00"))
    assertTrue(v.getBoolean("open"))
    assertEquals("2026-12-07 10:00:00", v.getString("trial_until"))
    assertFalse(ProtocolRules.charterView("p1", stored, at("2026-12-07 10:00:01")).getBoolean("open"))
    val empty = ProtocolRules.charterView("p1", null, at("2026-12-07 10:00:00"))
    assertTrue(empty.getBoolean("open"))
    assertTrue(empty.isNull("since"))
  }

  // ── protocol.rs ──

  @Test fun deleteBlockedWhileSessionLeansOnProtocol() {
    val charter = """{"clauses":[{"id":"c1","text":"按时睡","tool":"device","rule_ids":["r1"]}]}"""
    assertTrue("这一局就是它", ProtocolRules.sessionLeansOn("p1", "p1", null))
    assertFalse("别的协议手动开的局不相干", ProtocolRules.sessionLeansOn("p2", "p1", charter))
    assertTrue("规则开的局里有它调用的规则", ProtocolRules.sessionLeansOn("rule:r0+r1", "p1", charter))
    assertFalse("规则开的局里没有它调用的", ProtocolRules.sessionLeansOn("rule:r2", "p1", charter))
    assertFalse("没写章程就没调用规则", ProtocolRules.sessionLeansOn("rule:r1", "p1", null))
    assertFalse("浮岛的局不看章程", ProtocolRules.sessionLeansOn("island:r1", "p1", charter))
  }

  @Test fun allowEntriesDedupeAndDropPass() {
    val list = JSONArray()
      .put(JSONObject().put("rule", " Code.exe ").put("gray", true).put("pass", "p1"))
      .put(JSONObject().put("rule", "code.exe"))
      .put(JSONObject().put("rule", "  "))
      .put(JSONObject().put("rule", "bilibili.com").put("intent", " 学习视频 "))
    val out = ProtocolRules.cleanAllowEntries(list)
    assertEquals(2, out.length())
    assertEquals("Code.exe", out.getJSONObject(0).getString("rule"))
    assertTrue(out.getJSONObject(0).getBoolean("gray"))
    assertFalse("小道带来的不留", out.getJSONObject(0).has("pass"))
    assertFalse("空的用意不写", out.getJSONObject(0).has("intent"))
    assertEquals("学习视频", out.getJSONObject(1).getString("intent"))
    assertEquals("协议名不能为空", errorOf { ProtocolRules.cleanProtocolName("  ") })
    assertEquals(60, ProtocolRules.cleanProtocolName("名".repeat(80)).cpCount())
    assertEquals(1440L, ProtocolRules.clampDailyTarget(5000))
  }

  // ── watch_rules.rs ──

  private fun entry(kind: String, target: String) = JSONObject().put("kind", kind).put("target", target)

  @Test fun entriesDedupeAndCheckKind() {
    val out = ProtocolRules.cleanPresetEntries(
      JSONArray().put(entry("app", "Game.exe")).put(entry("app", "game.exe")).put(entry("site", " ")).put(entry("tag", "12")),
    )
    assertEquals(2, out.length())
    assertEquals("不认识的条目种类「device」", errorOf { ProtocolRules.cleanPresetEntries(JSONArray().put(entry("device", "x"))) })
    assertEquals("应用分类要用活动标签的 id", errorOf { ProtocolRules.cleanPresetEntries(JSONArray().put(entry("tag", "娱乐"))) })
  }

  @Test fun entriesKeepPlatformAndLabel() {
    val phone = entry("app", "com.example.video").put("platform", "android").put("label", " 视频 ")
    val win = entry("app", "Game.exe").put("platform", "windows")
    val out = ProtocolRules.cleanPresetEntries(
      JSONArray().put(phone).put(JSONObject(phone.toString())).put(win).put(entry("app", "game.exe")).put(entry("app", "com.example.video")),
    )
    assertEquals("同名不同平台算两项，windows 和不写是一回事", 3, out.length())
    assertEquals("android", out.getJSONObject(0).getString("platform"))
    assertEquals("视频", out.getJSONObject(0).getString("label"))
    assertFalse(out.getJSONObject(1).has("platform"))
    val site = entry("site", "example.com").put("platform", "android")
    assertFalse("网站不分平台", ProtocolRules.cleanPresetEntries(JSONArray().put(site)).getJSONObject(0).has("platform"))
    assertEquals("不认识的平台「linux」", errorOf { ProtocolRules.cleanPresetEntries(JSONArray().put(entry("app", "x").put("platform", "linux"))) })
  }

  @Test fun limitsInSerdeShape() {
    val out = ProtocolRules.cleanLimits(JSONObject().put("day_minutes", 30))
    assertEquals(30L, out.getLong("day_minutes"))
    for (k in listOf("streak_use_min", "streak_rest_min", "session_times", "day_times", "smart")) assertTrue(k, out.isNull(k))
    assertEquals("「连续用多久」和「休息多久」要一起填", errorOf { ProtocolRules.cleanLimits(JSONObject().put("streak_use_min", 10)) })
    ProtocolRules.cleanLimits(JSONObject().put("streak_use_min", 10).put("streak_rest_min", 30))
    assertEquals("智能弹性 AI 管控要写一句初衷", errorOf { ProtocolRules.cleanLimits(JSONObject().put("smart", JSONObject().put("intent", "  "))) })
    assertEquals("当天的次数要在 1 到 200 之间", errorOf { ProtocolRules.cleanLimits(JSONObject().put("day_times", 0)) })
  }

  @Test fun ruleFieldsAndEnableCheck() {
    assertEquals("规则的名字不能为空", errorOf { ProtocolRules.cleanWatchName(" ", "规则") })
    assertEquals("开始时刻要是一天里的时刻", errorOf { ProtocolRules.cleanMinute(1440, "开始时刻") })
    assertEquals("不认识的监控强度「max」", errorOf { ProtocolRules.oneOf("max", ProtocolRules.WATCH_STRENGTHS, "监控强度") })
    val recur = ProtocolRules.cleanRuleRecur(JSONObject().put("weekdays", JSONArray(listOf(7, 1, 7))))
    assertEquals("[1,7]", recur.getJSONArray("weekdays").toString())
    assertTrue(recur.isNull("every_days"))
    assertEquals("每隔几天要在 2 到 60 之间", errorOf { ProtocolRules.cleanRuleRecur(JSONObject().put("every_days", 61)) })
    assertEquals(
      "这条规则还没选预设，不知道要管哪些应用，先选一个再开",
      errorOf { ProtocolRules.checkRuleCanEnable(true, null, "normal", "allow1") },
    )
    ProtocolRules.checkRuleCanEnable(true, null, "lock", "allow1")
    ProtocolRules.checkRuleCanEnable(false, null, "normal", null)
  }

  // ── protocol_sync.rs ──

  @Test fun importChecks() {
    assertTrue(ProtocolRules.validId("p1"))
    assertFalse(ProtocolRules.validId(""))
    assertFalse(ProtocolRules.validId("x".repeat(81)))
    assertTrue(ProtocolRules.jsonKindOk("[]", true))
    assertFalse(ProtocolRules.jsonKindOk("{}", true))
    assertTrue(ProtocolRules.jsonKindOk("""{"a":1}""", false))
    assertFalse(ProtocolRules.jsonKindOk("[1]", false))
    assertFalse(ProtocolRules.jsonKindOk("坏的", false))
  }

  @Test fun journalJsonRoundTripAndOldPeers() {
    val j = ProtocolJournal(
      protocols = listOf(SyncProtocolRow("p1", "早睡", "", "[]", "[]", "soft", 600, 0, "2026-12-01 10:00:00", "2026-12-01 10:00:00", null)),
      charters = listOf(SyncCharterRow("p1", "{}", null, "2026-12-01 10:00:00")),
      charterVersions = listOf(SyncCharterVersionRow("u1", "p1", "2026-12-01 10:00:00", "owner", "", "{}")),
      presets = listOf(SyncPresetRow("w1", "游戏", "block", "[]", 0, "2026-12-01 10:00:00", "2026-12-02 10:00:00", "2026-12-02 10:00:00")),
      rules = listOf(SyncRuleRow("r1", "晚上", true, 1380, 420, "{}", "lock", null, "w1", 1, "2026-12-01 10:00:00", "2026-12-01 10:00:00", null)),
      genesis = listOf(SyncGenesisRow("g1", "{}", "2026-12-01 10:00:00", "2026-12-01 10:00:00")),
      sessions = listOf(SyncSessionRow("s1", "rule:r1", "晚上", "{}", "2026-12-01 23:00:00", null, null, null, null, "2026-12-01 23:00:00")),
    )
    val wire = j.toJson()
    assertTrue("删除标记为空时传 null（serde Option）", wire.getJSONArray("protocols").getJSONObject(0).isNull("deleted_at"))
    assertEquals(j, ProtocolJournal.fromJson(JSONObject(wire.toString())))
    assertEquals("老版本不带这一项", ProtocolJournal.EMPTY, ProtocolJournal.fromJson(null))
    // 缺必填字段的行丢掉，别的行照收
    val partial = JSONObject().put("protocols", JSONArray().put(JSONObject().put("id", "p2")).put(wire.getJSONArray("protocols").get(0)))
    assertEquals(listOf("p1"), ProtocolJournal.fromJson(partial).protocols.map { it.id })
  }
}
