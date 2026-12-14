package com.solevup.mobile.watch

import org.json.JSONArray
import org.json.JSONObject

// ══════════════════════════════════════════════
// 手机执行监督规则 · 执行用的那一份（协议 + 章程、监督规则、预设）
//   数据在手机本机的协议志里（solevupdb/ProtocolStore.kt，和电脑互相同步），WatchFetcher 读成一份 JSON，
//   WatchEnforcer 存在 filesDir/watch/snapshot.json 当缓存，这里只负责把它读成结构。
//   字段名照接口的形状（snake_case，手机和电脑一样）：/api/protocols、/api/protocols/{id}/charter、/api/watch-rules、/api/watch-presets。
// ══════════════════════════════════════════════

/** 一项的限制（桌面端 EntryLimits）；全空 = 黑名单里就是禁止、白名单里就是随便用 */
data class WatchLimits(
  val streakUseMin: Int?,
  val streakRestMin: Int?,
  val sessionTimes: Int?,
  val dayMinutes: Int?,
  val dayTimes: Int?,
  /** 交给 AI 管控时的初衷；null = 没交给 AI */
  val smartIntent: String?,
  val smartMaxMinutes: Int?,
) {
  /** 有没有要计数的限制（桌面端 watch_usage.rs counted） */
  val counted: Boolean
    get() = streakUseMin != null || sessionTimes != null || dayMinutes != null || dayTimes != null || smartMaxMinutes != null

  val smart: Boolean get() = smartIntent != null

  /** 没定任何限制、也没交给 AI */
  val bare: Boolean get() = !counted && !smart

  companion object {
    val NONE = WatchLimits(null, null, null, null, null, null, null)
  }
}

data class WatchEntry(
  /** app / site / tag */
  val kind: String,
  val target: String,
  /** 应用条目的平台；老数据不写 = windows */
  val platform: String,
  val label: String?,
  val limits: WatchLimits,
) {
  val isAndroidApp: Boolean get() = kind == "app" && platform == "android"
}

data class WatchPreset(
  val id: String,
  val name: String,
  /** block 黑名单 / allow 白名单 */
  val mode: String,
  val entries: List<WatchEntry>,
)

data class WatchRecur(val weekdays: Set<Int>, val everyDays: Int?, val monthDays: Set<Int>)

data class WatchRule(
  val id: String,
  val name: String,
  val enabled: Boolean,
  val startMin: Int,
  val endMin: Int,
  val recur: WatchRecur,
  /** light / normal / lock */
  val strength: String,
  val presetId: String?,
  val allowPresetId: String?,
  /** 「每隔几天」从这天数起 */
  val createdAt: String,
)

data class CharterRecur(
  val daily: Boolean,
  val weekdays: Set<Int>,
  val everyDays: Int?,
  val monthDays: Set<Int>,
  val perWeek: Int?,
)

/** 一份协议和它的章程里执行用得上的那几样 */
data class WatchProtocol(
  val id: String,
  val name: String,
  val clauseCount: Int,
  /** 条文调用的监督规则 id（所有条文合起来） */
  val ruleIds: List<String>,
  val recur: CharterRecur,
  /** 第一次写下条文的时刻（本地时间 YYYY-MM-DD HH:MM:SS） */
  val since: String?,
  /** 最后一天（YYYY-MM-DD），桌面端按期限算好的；null = 不设期限 */
  val endsOn: String?,
)

data class WatchSnapshot(
  /** 什么时候从电脑拉到的（本地时间） */
  val fetchedAt: String?,
  val protocols: List<WatchProtocol>,
  val rules: List<WatchRule>,
  val presets: Map<String, WatchPreset>,
) {
  companion object {
    /** 存盘的格式：{ fetched_at, protocols: [{ id, name, view }], rules: [...], presets: [...] }，后三样是接口原样的 JSON（ProtocolStore 回的，形状同桌面端） */
    fun parse(json: JSONObject): WatchSnapshot {
      val protocols = json.optJSONArray("protocols").objects().map { p ->
        parseProtocol(p.optString("id"), p.optString("name"), p.optJSONObject("view") ?: JSONObject())
      }
      val rules = json.optJSONArray("rules").objects().map(::parseRule)
      val presets = json.optJSONArray("presets").objects().map(::parsePreset).associateBy { it.id }
      return WatchSnapshot(json.optStringOrNull("fetched_at"), protocols, rules, presets)
    }

    private fun parseProtocol(id: String, name: String, view: JSONObject): WatchProtocol {
      val charter = view.optJSONObject("charter") ?: JSONObject()
      val clauses = charter.optJSONArray("clauses").objects()
      val recur = charter.optJSONObject("recur") ?: JSONObject()
      return WatchProtocol(
        id = id,
        name = name,
        clauseCount = clauses.size,
        ruleIds = clauses.flatMap { it.optJSONArray("rule_ids").strings() },
        recur = CharterRecur(
          daily = recur.optBoolean("daily", false),
          weekdays = recur.optJSONArray("weekdays").ints().toSet(),
          everyDays = recur.optIntOrNull("every_days"),
          monthDays = recur.optJSONArray("month_days").ints().toSet(),
          perWeek = recur.optIntOrNull("per_week"),
        ),
        since = view.optStringOrNull("since"),
        endsOn = view.optStringOrNull("ends_on"),
      )
    }

    private fun parseRule(r: JSONObject): WatchRule {
      val recur = r.optJSONObject("recur") ?: JSONObject()
      return WatchRule(
        id = r.optString("id"),
        name = r.optString("name"),
        enabled = r.optBoolean("enabled", false),
        startMin = r.optInt("start_min", 0),
        endMin = r.optInt("end_min", 0),
        recur = WatchRecur(
          weekdays = recur.optJSONArray("weekdays").ints().toSet(),
          everyDays = recur.optIntOrNull("every_days"),
          monthDays = recur.optJSONArray("month_days").ints().toSet(),
        ),
        strength = r.optString("strength", "normal"),
        presetId = r.optStringOrNull("preset_id"),
        allowPresetId = r.optStringOrNull("allow_preset_id"),
        createdAt = r.optString("created_at"),
      )
    }

    private fun parsePreset(p: JSONObject): WatchPreset = WatchPreset(
      id = p.optString("id"),
      name = p.optString("name"),
      mode = p.optString("mode", "block"),
      entries = p.optJSONArray("entries").objects().map { e ->
        val l = e.optJSONObject("limits") ?: JSONObject()
        val smart = l.optJSONObject("smart")
        WatchEntry(
          kind = e.optString("kind", "app"),
          target = e.optString("target"),
          platform = e.optStringOrNull("platform") ?: "windows",
          label = e.optStringOrNull("label"),
          limits = WatchLimits(
            streakUseMin = l.optIntOrNull("streak_use_min"),
            streakRestMin = l.optIntOrNull("streak_rest_min"),
            sessionTimes = l.optIntOrNull("session_times"),
            dayMinutes = l.optIntOrNull("day_minutes"),
            dayTimes = l.optIntOrNull("day_times"),
            smartIntent = smart?.optString("intent")?.takeIf { it.isNotBlank() },
            smartMaxMinutes = smart?.optIntOrNull("max_minutes"),
          ),
        )
      },
    )
  }
}

// ── JSON 小工具：桌面端的 null 和缺字段都当没有 ──

internal fun JSONArray?.objects(): List<JSONObject> {
  if (this == null) return emptyList()
  return (0 until length()).mapNotNull { optJSONObject(it) }
}

internal fun JSONArray?.strings(): List<String> {
  if (this == null) return emptyList()
  return (0 until length()).mapNotNull { i -> optString(i).takeIf { it.isNotEmpty() && !isNull(i) } }
}

internal fun JSONArray?.ints(): List<Int> {
  if (this == null) return emptyList()
  return (0 until length()).mapNotNull { i -> if (isNull(i)) null else optInt(i, Int.MIN_VALUE).takeIf { it != Int.MIN_VALUE } }
}

internal fun JSONObject.optIntOrNull(key: String): Int? =
  if (!has(key) || isNull(key)) null else optInt(key, Int.MIN_VALUE).takeIf { it != Int.MIN_VALUE }

internal fun JSONObject.optStringOrNull(key: String): String? =
  if (!has(key) || isNull(key)) null else optString(key).takeIf { it.isNotEmpty() }
