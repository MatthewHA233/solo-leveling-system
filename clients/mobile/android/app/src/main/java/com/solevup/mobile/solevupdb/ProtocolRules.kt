package com.solevup.mobile.solevupdb

import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import java.util.UUID

// ══════════════════════════════════════════════
// 协议志 · 写入时的校验和把关（纯逻辑，不碰数据库；ProtocolStore.kt 调，JVM 单元测试 ProtocolRulesTest 测）
//   逐个照搬电脑端，报错的话一字不差（界面直接显示）：
//     协议        protocol.rs clean_name / clean_entries、session_leans_on
//     章程        protocol_charter.rs clean_sources / clean_clauses / clean_term / clean_recur、trial_end / ends_on / view、
//                 charter_calls_rule、guarded_part_changed
//     规则和预设  watch_rules.rs clean_name / one_of / bounded / clean_limits / clean_entries / clean_recur / clean_minute
//   改电脑端这几个函数要同时改这里（规则两端各有一份）。
//   字数照 Rust 的 chars()（码点），不是 Kotlin 的 length（UTF-16）。
// ══════════════════════════════════════════════

/** 写入时的校验没过：message 原样给界面（和电脑端同一句话） */
class ProtocolRuleException(message: String) : Exception(message)

private fun fail(message: String): Nothing = throw ProtocolRuleException(message)

/** 按码点数（Rust chars().count()） */
internal fun String.cpCount(): Int = codePointCount(0, length)

/** 按码点截（Rust chars().take(n)） */
internal fun String.cpTake(n: Int): String =
  if (cpCount() <= n) this else substring(0, offsetByCodePoints(0, n))

/** 一份章程（protocol_charter.rs Charter）。toJson 的形状和 serde 输出一样，库里存的、接口回的都是它 */
data class CharterDoc(
  val sources: List<Source> = emptyList(),
  val clauses: List<Clause> = emptyList(),
  val term: Term = Term(),
  val recur: Recur = Recur(),
) {
  data class Source(val role: String, val anchorId: String, val sentenceId: String, val text: String)
  data class Clause(val id: String, val text: String, val tool: String, val ruleIds: List<String>)
  data class Term(val days: Long? = null, val until: String? = null)
  data class Recur(
    val daily: Boolean = false,
    val weekdays: List<Long> = emptyList(),
    val everyDays: Long? = null,
    val monthDays: List<Long> = emptyList(),
    val perWeek: Long? = null,
  )

  fun toJson(): JSONObject = JSONObject()
    .put("sources", JSONArray().apply {
      for (s in sources) put(JSONObject()
        .put("role", s.role).put("anchor_id", s.anchorId).put("sentence_id", s.sentenceId).put("text", s.text))
    })
    .put("clauses", JSONArray().apply {
      for (c in clauses) put(JSONObject()
        .put("id", c.id).put("text", c.text).put("tool", c.tool).put("rule_ids", JSONArray(c.ruleIds)))
    })
    .put("term", JSONObject().put("days", orNull(term.days)).put("until", orNull(term.until)))
    .put("recur", JSONObject()
      .put("daily", recur.daily)
      .put("weekdays", JSONArray(recur.weekdays))
      .put("every_days", orNull(recur.everyDays))
      .put("month_days", JSONArray(recur.monthDays))
      .put("per_week", orNull(recur.perWeek)))

  companion object {
    /** 宽松地读（缺的字段按 serde 的默认值；读坏了 = 空章程，同电脑端 unwrap_or_default） */
    fun fromJson(o: JSONObject?): CharterDoc {
      if (o == null) return CharterDoc()
      val term = o.optJSONObject("term")
      val recur = o.optJSONObject("recur")
      return CharterDoc(
        sources = objects(o.optJSONArray("sources")).map {
          Source(str(it, "role"), str(it, "anchor_id"), str(it, "sentence_id"), str(it, "text"))
        },
        clauses = objects(o.optJSONArray("clauses")).map {
          Clause(str(it, "id"), str(it, "text"), strOr(it, "tool", "none"), strings(it.optJSONArray("rule_ids")))
        },
        term = Term(days = long(term, "days"), until = term?.let { t -> if (t.isNull("until")) null else t.optString("until") }),
        recur = Recur(
          daily = recur?.optBoolean("daily", false) ?: false,
          weekdays = longs(recur?.optJSONArray("weekdays")),
          everyDays = long(recur, "every_days"),
          monthDays = longs(recur?.optJSONArray("month_days")),
          perWeek = long(recur, "per_week"),
        ),
      )
    }

    fun parse(text: String?): CharterDoc =
      try { fromJson(text?.let { JSONObject(it) }) } catch (_: Throwable) { CharterDoc() }

    private fun orNull(v: Any?): Any = v ?: JSONObject.NULL
  }
}

object ProtocolRules {
  const val TIME_PATTERN = "yyyy-MM-dd HH:mm:ss"
  private val TIME_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern(TIME_PATTERN)

  fun fmt(t: LocalDateTime): String = t.format(TIME_FMT)
  fun parseTime(s: String?): LocalDateTime? =
    try { if (s == null) null else LocalDateTime.parse(s, TIME_FMT) } catch (_: Throwable) { null }

  // ── 协议（protocol.rs） ──

  const val PROTOCOL_NAME_MAX = 60
  const val PROTOCOL_INTENT_MAX = 500
  const val ALLOW_RULE_MAX = 300
  const val ALLOW_MAX_ENTRIES = 200
  const val MAX_DAILY_TARGET_MIN = 24 * 60L
  const val DEFAULT_DAILY_TARGET_MIN = 600L
  val PROTOCOL_STRENGTHS = listOf("soft", "firm", "hard")
  const val RULE_PREFIX = "rule:"

  /** protocol.rs clean_name */
  fun cleanProtocolName(raw: String): String {
    val name = raw.trim()
    if (name.isEmpty()) fail("协议名不能为空")
    return name.cpTake(PROTOCOL_NAME_MAX)
  }

  fun cleanProtocolIntent(raw: String): String = raw.trim().cpTake(PROTOCOL_INTENT_MAX)

  /** 电脑端这一项是 serde 枚举，认不出的值在反序列化时就拒了 */
  fun cleanProtocolStrength(raw: String): String =
    if (raw in PROTOCOL_STRENGTHS) raw else fail("不认识的强度「$raw」")

  fun clampDailyTarget(v: Long): Long = v.coerceIn(0, MAX_DAILY_TARGET_MIN)

  /** protocol.rs clean_entries：去空、按小写去重；小道带来的 pass 不留 */
  fun cleanAllowEntries(list: JSONArray): JSONArray {
    if (list.length() > ALLOW_MAX_ENTRIES) fail("白名单最多 $ALLOW_MAX_ENTRIES 项")
    val seen = HashSet<String>()
    val out = JSONArray()
    for (e in objects(list)) {
      val rule = str(e, "rule").trim()
      if (rule.isEmpty()) continue
      if (rule.cpCount() > ALLOW_RULE_MAX) fail("白名单单项最长 $ALLOW_RULE_MAX 字")
      if (seen.add(rule.lowercase())) {
        val o = JSONObject().put("rule", rule).put("gray", e.optBoolean("gray", false))
        val intent = str(e, "intent").trim()
        if (intent.isNotEmpty()) o.put("intent", intent)
        out.put(o)
      }
    }
    return out
  }

  /** protocol.rs session_leans_on：正在进行的这一局是不是靠这份协议撑着 */
  fun sessionLeansOn(sessionProtocolId: String, protocolId: String, charterJson: String?): Boolean {
    if (sessionProtocolId == protocolId) return true
    if (!sessionProtocolId.startsWith(RULE_PREFIX) || charterJson == null) return false
    return sessionProtocolId.removePrefix(RULE_PREFIX).split('+').any { charterCallsRule(charterJson, it) }
  }

  // ── 章程（protocol_charter.rs） ──

  const val TRIAL_DAYS = 3L
  private const val MAX_SOURCES = 16
  private const val MAX_CLAUSES = 12
  private const val CLAUSE_MAX_CHARS = 120
  private const val SOURCE_TEXT_MAX_CHARS = 300
  const val REASON_MAX_CHARS = 300
  private const val MAX_TERM_DAYS = 3650L
  private const val CHARTER_MAX_EVERY_DAYS = 60L
  private const val MAX_RULES_PER_CLAUSE = 8
  private val ROLES = listOf("vision", "view", "guide")
  private val TOOLS = listOf("device", "ai", "none")
  const val TOOL_DEVICE = "device"
  const val VIA_FAIRY = "fairy"
  const val VIA_OWNER = "owner"
  private val DATE_RE = Regex("""^(\d{4})-(\d{1,2})-(\d{1,2})$""")

  fun clip(s: String, max: Int): String = s.trim().cpTake(max)

  fun cleanSources(list: List<CharterDoc.Source>): List<CharterDoc.Source> {
    if (list.size > MAX_SOURCES) fail("一份协议最多关联 $MAX_SOURCES 句锚点句")
    val seen = HashSet<Pair<String, String>>()
    val out = ArrayList<CharterDoc.Source>(list.size)
    for (s in list) {
      if (s.role !in ROLES) fail("不认识的来路角色「${s.role}」")
      val anchorId = s.anchorId.trim()
      val sentenceId = s.sentenceId.trim()
      if (anchorId.isEmpty() || sentenceId.isEmpty()) fail("来路要点到具体的一句锚点句")
      // 同一句在一份协议里只担一个角色
      if (seen.add(anchorId to sentenceId)) out.add(CharterDoc.Source(s.role, anchorId, sentenceId, clip(s.text, SOURCE_TEXT_MAX_CHARS)))
    }
    return out
  }

  fun cleanClauses(list: List<CharterDoc.Clause>, newId: () -> String = { UUID.randomUUID().toString() }): List<CharterDoc.Clause> {
    val out = ArrayList<CharterDoc.Clause>(list.size)
    val seen = HashSet<String>()
    for (c in list) {
      val text = c.text.trim()
      if (text.isEmpty()) continue
      if (text.cpCount() > CLAUSE_MAX_CHARS) fail("一条条文最长 $CLAUSE_MAX_CHARS 字，写短一点")
      if (c.tool !in TOOLS) fail("不认识的执行方式「${c.tool}」")
      val given = c.id.trim()
      val id = if (given.isEmpty() || given in seen) newId() else given
      seen.add(id)
      // 只有电子设备监督的条文能调用监督规则；换成别的执行方式，调用关系不留
      val ruleIds = ArrayList<String>()
      if (c.tool == TOOL_DEVICE) {
        for (r in c.ruleIds.map { it.trim() }.filter { it.isNotEmpty() }) if (r !in ruleIds) ruleIds.add(r)
        if (ruleIds.size > MAX_RULES_PER_CLAUSE) fail("一条条文最多调用 $MAX_RULES_PER_CLAUSE 条监督规则")
      }
      out.add(CharterDoc.Clause(id, text, c.tool, ruleIds))
    }
    if (out.size > MAX_CLAUSES) fail("一份协议最多 $MAX_CLAUSES 条条文")
    return out
  }

  fun cleanTerm(term: CharterDoc.Term): CharterDoc.Term {
    val days = term.days
    if (days != null && days !in 1..MAX_TERM_DAYS) fail("期限的天数要在 1 到 $MAX_TERM_DAYS 之间")
    val until = term.until?.trim()?.takeIf { it.isNotEmpty() }?.also {
      if (parseDate(it) == null) fail("结束日要写成 YYYY-MM-DD")
    }
    if (days != null && until != null) fail("期限只能选一种：多少天，或者到哪天")
    return CharterDoc.Term(days, until)
  }

  /** protocol_charter.rs / watch_rules.rs clean_day_list：去重、排序 */
  fun cleanDayList(list: List<Long>, max: Long, what: String): List<Long> {
    val out = ArrayList<Long>()
    for (d in list) {
      if (d !in 1..max) fail("${what}要在 1 到 $max 之间")
      if (d !in out) out.add(d)
    }
    out.sort()
    return out
  }

  fun cleanCharterRecur(r: CharterDoc.Recur): CharterDoc.Recur {
    val everyDays = r.everyDays
    if (everyDays != null && everyDays !in 2..CHARTER_MAX_EVERY_DAYS) fail("每隔几天要在 2 到 $CHARTER_MAX_EVERY_DAYS 之间")
    val perWeek = r.perWeek
    if (perWeek != null && perWeek !in 1..7) fail("一周几次要在 1 到 7 之间")
    return CharterDoc.Recur(
      daily = r.daily,
      weekdays = cleanDayList(r.weekdays, 7, "星期几"),
      everyDays = everyDays,
      monthDays = cleanDayList(r.monthDays, 31, "每月几号"),
      perWeek = perWeek,
    )
  }

  fun cleanCharter(c: CharterDoc, newId: () -> String = { UUID.randomUUID().toString() }): CharterDoc = CharterDoc(
    sources = cleanSources(c.sources),
    clauses = cleanClauses(c.clauses, newId),
    term = cleanTerm(c.term),
    recur = cleanCharterRecur(c.recur),
  )

  fun parseDate(s: String): LocalDate? {
    val m = DATE_RE.matchEntire(s) ?: return null
    return try {
      LocalDate.of(m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt())
    } catch (_: Throwable) { null }
  }

  fun trialEnd(since: String?): LocalDateTime? = parseTime(since)?.plusDays(TRIAL_DAYS)

  fun endsOn(term: CharterDoc.Term, since: String?): String? {
    term.until?.let { return it }
    val days = term.days ?: return null
    val start = parseTime(since)?.toLocalDate() ?: return null
    return start.plusDays(days - 1).toString()
  }

  /** 过了磨合期，这三样要经 Fairy 并且写下理由才能改 */
  fun guardedPartChanged(old: CharterDoc, new: CharterDoc): Boolean =
    old.clauses != new.clauses || old.term != new.term || old.recur != new.recur

  /** charter_save 的磨合期把关：没过返回 null，过不去返回那句报错 */
  fun trialGuard(old: CharterDoc, oldSince: String?, next: CharterDoc, via: String, reason: String, now: LocalDateTime): String? {
    val pastTrial = trialEnd(oldSince)?.let { now.isAfter(it) } ?: false
    return if (pastTrial && guardedPartChanged(old, next) && (via != VIA_FAIRY || reason.isEmpty()))
      "磨合期已经过了：条文、期限、循环要跟 Fairy 说理由，由它来改"
    else null
  }

  /** 这段章程（库里存的 JSON）有没有条文调用了这条监督规则 */
  fun charterCallsRule(charterJson: String, ruleId: String): Boolean =
    CharterDoc.parse(charterJson).clauses.any { ruleId in it.ruleIds }

  /** protocol_charter.rs view：GET/PUT /api/protocols/{id}/charter 回的那一份 */
  fun charterView(protocolId: String, stored: StoredCharter?, now: LocalDateTime): JSONObject {
    if (stored == null) {
      return JSONObject()
        .put("protocol_id", protocolId).put("charter", CharterDoc().toJson())
        .put("since", JSONObject.NULL).put("trial_until", JSONObject.NULL)
        .put("open", true).put("ends_on", JSONObject.NULL).put("updated_at", JSONObject.NULL)
    }
    val trial = trialEnd(stored.since)
    return JSONObject()
      .put("protocol_id", protocolId)
      .put("charter", stored.charter.toJson())
      .put("since", stored.since ?: JSONObject.NULL)
      .put("trial_until", trial?.let { fmt(it) } ?: JSONObject.NULL)
      .put("open", trial?.let { !now.isAfter(it) } ?: true)
      .put("ends_on", endsOn(stored.charter.term, stored.since) ?: JSONObject.NULL)
      .put("updated_at", stored.updatedAt)
  }

  data class StoredCharter(val charter: CharterDoc, val since: String?, val updatedAt: String)

  // ── 监督规则和预设（watch_rules.rs） ──

  private const val WATCH_NAME_MAX = 40
  private const val LABEL_MAX_CHARS = 60
  private const val TARGET_MAX_CHARS = 300
  private const val SMART_INTENT_MAX = 200
  private const val MAX_PRESET_ENTRIES = 300
  const val MINUTES_PER_DAY = 24 * 60L
  private const val MAX_TIMES = 200L
  private const val RULE_MAX_EVERY_DAYS = 60L
  const val COPY_SUFFIX = " 副本"
  val PRESET_MODES = listOf("block", "allow")
  private val ENTRY_KINDS = listOf("app", "site", "tag")
  private val PLATFORMS = listOf("windows", "mac", "android")
  private const val PLATFORM_DEFAULT = "windows"
  val WATCH_STRENGTHS = listOf("light", "normal", "lock")
  const val STRENGTH_LOCK = "lock"

  fun cleanWatchName(raw: String, what: String): String {
    val name = raw.trim()
    if (name.isEmpty()) fail("${what}的名字不能为空")
    return name.cpTake(WATCH_NAME_MAX)
  }

  fun oneOf(value: String, allowed: List<String>, what: String): String =
    if (value in allowed) value else fail("不认识的$what「$value」")

  fun bounded(value: Long?, min: Long, max: Long, what: String): Long? {
    if (value != null && value !in min..max) fail("${what}要在 $min 到 $max 之间")
    return value
  }

  /** watch_rules.rs clean_limits；输出 serde 的形状（每项都在，没有的是 null） */
  fun cleanLimits(l: JSONObject?): JSONObject {
    val streakUse = bounded(long(l, "streak_use_min"), 1, MINUTES_PER_DAY, "连续使用的分钟数")
    val streakRest = bounded(long(l, "streak_rest_min"), 1, MINUTES_PER_DAY, "休息的分钟数")
    if ((streakUse != null) != (streakRest != null)) fail("「连续用多久」和「休息多久」要一起填")
    val smartIn = l?.optJSONObject("smart")
    val smart: Any = if (smartIn == null) JSONObject.NULL else {
      val intent = str(smartIn, "intent").trim().cpTake(SMART_INTENT_MAX)
      if (intent.isEmpty()) fail("智能弹性 AI 管控要写一句初衷")
      JSONObject().put("intent", intent)
        .put("max_minutes", bounded(long(smartIn, "max_minutes"), 1, MINUTES_PER_DAY, "最长时间") ?: JSONObject.NULL)
    }
    val sessionTimes = bounded(long(l, "session_times"), 1, MAX_TIMES, "一局里的次数")
    val dayMinutes = bounded(long(l, "day_minutes"), 1, MINUTES_PER_DAY, "当天累计的分钟数")
    val dayTimes = bounded(long(l, "day_times"), 1, MAX_TIMES, "当天的次数")
    return JSONObject()
      .put("streak_use_min", streakUse ?: JSONObject.NULL)
      .put("streak_rest_min", streakRest ?: JSONObject.NULL)
      .put("session_times", sessionTimes ?: JSONObject.NULL)
      .put("day_minutes", dayMinutes ?: JSONObject.NULL)
      .put("day_times", dayTimes ?: JSONObject.NULL)
      .put("smart", smart)
  }

  /** watch_rules.rs clean_entries：windows 存成不写（和老数据一样），label 和 target 一样就不留 */
  fun cleanPresetEntries(list: JSONArray): JSONArray {
    if (list.length() > MAX_PRESET_ENTRIES) fail("一个预设最多 $MAX_PRESET_ENTRIES 项")
    val seen = HashSet<Triple<String, String, String>>()
    val out = JSONArray()
    for (e in objects(list)) {
      val kind = oneOf(str(e, "kind"), ENTRY_KINDS, "条目种类")
      val target = str(e, "target").trim()
      if (target.isEmpty()) continue
      if (target.cpCount() > TARGET_MAX_CHARS) fail("单项最长 $TARGET_MAX_CHARS 字")
      if (kind == "tag" && target.toLongOrNull() == null) fail("应用分类要用活动标签的 id")
      val givenPlatform = str(e, "platform").trim().takeIf { it.isNotEmpty() }
      val platform = if (kind == "app" && givenPlatform != null && givenPlatform != PLATFORM_DEFAULT)
        oneOf(givenPlatform, PLATFORMS, "平台") else null
      val label = str(e, "label").trim().takeIf { it.isNotEmpty() && it != target }?.cpTake(LABEL_MAX_CHARS)
      if (seen.add(Triple(kind, platform ?: "", target.lowercase()))) {
        val o = JSONObject().put("kind", kind).put("target", target)
        if (platform != null) o.put("platform", platform)
        if (label != null) o.put("label", label)
        o.put("limits", cleanLimits(e.optJSONObject("limits")))
        o.put("hard", e.optBoolean("hard", false))
        out.put(o)
      }
    }
    return out
  }

  /** watch_rules.rs clean_recur：{ weekdays, every_days, month_days } */
  fun cleanRuleRecur(r: JSONObject?): JSONObject {
    val weekdays = cleanDayList(longs(r?.optJSONArray("weekdays")), 7, "星期几")
    val everyDays = bounded(long(r, "every_days"), 2, RULE_MAX_EVERY_DAYS, "每隔几天")
    val monthDays = cleanDayList(longs(r?.optJSONArray("month_days")), 31, "每月几号")
    return JSONObject()
      .put("weekdays", JSONArray(weekdays))
      .put("every_days", everyDays ?: JSONObject.NULL)
      .put("month_days", JSONArray(monthDays))
  }

  fun cleanMinute(value: Long, what: String): Long =
    if (value in 0 until MINUTES_PER_DAY) value else fail("${what}要是一天里的时刻")

  /** watch_rule_update 末尾：开着就得知道要管哪些应用 */
  fun checkRuleCanEnable(enabled: Boolean, presetId: String?, strength: String, allowPresetId: String?) {
    if (enabled && presetId == null && !(strength == STRENGTH_LOCK && allowPresetId != null)) {
      fail("这条规则还没选预设，不知道要管哪些应用，先选一个再开")
    }
  }

  // ── 同步导入的校验（protocol_sync.rs valid_id / json_kind_ok） ──

  const val SYNC_MAX_ID_CHARS = 80
  const val SYNC_MAX_JSON_BYTES = 256 * 1024

  fun validId(id: String): Boolean = id.isNotEmpty() && id.cpCount() <= SYNC_MAX_ID_CHARS

  fun jsonKindOk(text: String, wantArray: Boolean): Boolean {
    if (text.toByteArray(Charsets.UTF_8).size > SYNC_MAX_JSON_BYTES) return false
    val t = text.trim()
    return try {
      if (wantArray) { JSONArray(t); t.startsWith("[") } else { JSONObject(t); t.startsWith("{") }
    } catch (_: Throwable) { false }
  }

  // ── JSON 小工具：缺字段和 null 都当没有 ──

  internal fun objects(a: JSONArray?): List<JSONObject> =
    if (a == null) emptyList() else (0 until a.length()).mapNotNull { a.optJSONObject(it) }

  internal fun strings(a: JSONArray?): List<String> =
    if (a == null) emptyList() else (0 until a.length()).mapNotNull { i -> if (a.isNull(i)) null else a.opt(i) as? String }

  internal fun longs(a: JSONArray?): List<Long> =
    if (a == null) emptyList() else (0 until a.length()).mapNotNull { i -> (a.opt(i) as? Number)?.let { numberToLong(it) } }

  internal fun long(o: JSONObject?, key: String): Long? {
    if (o == null || !o.has(key) || o.isNull(key)) return null
    return (o.opt(key) as? Number)?.let { numberToLong(it) }
  }

  /** 带小数的数电脑端 serde 会拒；这里截成一个必定越界的值，让后面的范围检查报错 */
  private fun numberToLong(n: Number): Long {
    val d = n.toDouble()
    return if (d == Math.floor(d) && !d.isInfinite()) n.toLong() else Long.MIN_VALUE
  }

  internal fun str(o: JSONObject, key: String): String = strOr(o, key, "")

  internal fun strOr(o: JSONObject, key: String, fallback: String): String =
    if (!o.has(key) || o.isNull(key)) fallback else (o.opt(key) as? String) ?: fallback
}

private fun objects(a: JSONArray?) = ProtocolRules.objects(a)
private fun strings(a: JSONArray?) = ProtocolRules.strings(a)
private fun longs(a: JSONArray?) = ProtocolRules.longs(a)
private fun long(o: JSONObject?, key: String) = ProtocolRules.long(o, key)
private fun str(o: JSONObject, key: String) = ProtocolRules.str(o, key)
private fun strOr(o: JSONObject, key: String, fallback: String) = ProtocolRules.strOr(o, key, fallback)
