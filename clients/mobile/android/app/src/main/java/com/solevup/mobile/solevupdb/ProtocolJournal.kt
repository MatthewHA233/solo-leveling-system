package com.solevup.mobile.solevupdb

import org.json.JSONArray
import org.json.JSONObject

// ══════════════════════════════════════════════
// 协议志 · 同步线上格式：SyncExport.protocol_journal 一个对象，每张表一个数组（对应 desktop protocol_sync.rs
//   ProtocolJournalSync 和各个 Sync*Row，snake_case 字段一一对应）。名单、章程、循环这些 JSON 列原样当字符串传。
//   老版本不带这一项、或缺某张表，按空处理（serde default）。合并规则见 ProtocolStore.kt 文件头。
// ══════════════════════════════════════════════

data class SyncProtocolRow(
  val id: String, val name: String, val intent: String, val apps: String, val sites: String,
  val strength: String, val dailyTargetMin: Long, val sortOrder: Long,
  val createdAt: String, val updatedAt: String, val deletedAt: String?,
)

data class SyncCharterRow(val protocolId: String, val charter: String, val since: String?, val updatedAt: String)

data class SyncCharterVersionRow(
  val uid: String, val protocolId: String, val at: String, val via: String, val reason: String, val charter: String,
)

data class SyncPresetRow(
  val id: String, val name: String, val mode: String, val entries: String, val sortOrder: Long,
  val createdAt: String, val updatedAt: String, val deletedAt: String?,
)

data class SyncRuleRow(
  val id: String, val name: String, val enabled: Boolean, val startMin: Long, val endMin: Long,
  val recur: String, val strength: String, val presetId: String?, val allowPresetId: String?, val sortOrder: Long,
  val createdAt: String, val updatedAt: String, val deletedAt: String?,
)

data class SyncGenesisRow(val id: String, val doc: String, val createdAt: String, val updatedAt: String)

/** 电脑上的一局（只从电脑给手机，手机存一份镜像） */
data class SyncSessionRow(
  val id: String, val protocolId: String, val protocolName: String, val rules: String, val startedAt: String,
  val plannedEndAt: String?, val endedAt: String?, val endReason: String?, val stopRequestedAt: String?,
  val updatedAt: String,
)

data class ProtocolJournal(
  val protocols: List<SyncProtocolRow> = emptyList(),
  val charters: List<SyncCharterRow> = emptyList(),
  val charterVersions: List<SyncCharterVersionRow> = emptyList(),
  val presets: List<SyncPresetRow> = emptyList(),
  val rules: List<SyncRuleRow> = emptyList(),
  val genesis: List<SyncGenesisRow> = emptyList(),
  val sessions: List<SyncSessionRow> = emptyList(),
) {
  val isEmpty: Boolean
    get() = protocols.isEmpty() && charters.isEmpty() && charterVersions.isEmpty() && presets.isEmpty() &&
      rules.isEmpty() && genesis.isEmpty() && sessions.isEmpty()

  fun toJson(): JSONObject = JSONObject()
    .put("protocols", JSONArray().apply {
      for (r in protocols) put(JSONObject()
        .put("id", r.id).put("name", r.name).put("intent", r.intent).put("apps", r.apps).put("sites", r.sites)
        .put("strength", r.strength).put("daily_target_min", r.dailyTargetMin).put("sort_order", r.sortOrder)
        .put("created_at", r.createdAt).put("updated_at", r.updatedAt).put("deleted_at", n(r.deletedAt)))
    })
    .put("charters", JSONArray().apply {
      for (r in charters) put(JSONObject()
        .put("protocol_id", r.protocolId).put("charter", r.charter).put("since", n(r.since)).put("updated_at", r.updatedAt))
    })
    .put("charter_versions", JSONArray().apply {
      for (r in charterVersions) put(JSONObject()
        .put("uid", r.uid).put("protocol_id", r.protocolId).put("at", r.at).put("via", r.via)
        .put("reason", r.reason).put("charter", r.charter))
    })
    .put("presets", JSONArray().apply {
      for (r in presets) put(JSONObject()
        .put("id", r.id).put("name", r.name).put("mode", r.mode).put("entries", r.entries).put("sort_order", r.sortOrder)
        .put("created_at", r.createdAt).put("updated_at", r.updatedAt).put("deleted_at", n(r.deletedAt)))
    })
    .put("rules", JSONArray().apply {
      for (r in rules) put(JSONObject()
        .put("id", r.id).put("name", r.name).put("enabled", r.enabled).put("start_min", r.startMin).put("end_min", r.endMin)
        .put("recur", r.recur).put("strength", r.strength).put("preset_id", n(r.presetId))
        .put("allow_preset_id", n(r.allowPresetId)).put("sort_order", r.sortOrder)
        .put("created_at", r.createdAt).put("updated_at", r.updatedAt).put("deleted_at", n(r.deletedAt)))
    })
    .put("genesis", JSONArray().apply {
      for (r in genesis) put(JSONObject()
        .put("id", r.id).put("doc", r.doc).put("created_at", r.createdAt).put("updated_at", r.updatedAt))
    })
    .put("sessions", JSONArray().apply {
      for (r in sessions) put(JSONObject()
        .put("id", r.id).put("protocol_id", r.protocolId).put("protocol_name", r.protocolName).put("rules", r.rules)
        .put("started_at", r.startedAt).put("planned_end_at", n(r.plannedEndAt)).put("ended_at", n(r.endedAt))
        .put("end_reason", n(r.endReason)).put("stop_requested_at", n(r.stopRequestedAt)).put("updated_at", r.updatedAt))
    })

  companion object {
    val EMPTY = ProtocolJournal()

    /** 读不出来的行丢掉（同 SyncJson.arr）；缺必填字段的行也丢掉，和电脑端 serde 拒收一样 */
    fun fromJson(o: JSONObject?): ProtocolJournal {
      if (o == null) return EMPTY
      return ProtocolJournal(
        protocols = rows(o, "protocols") {
          SyncProtocolRow(
            id = req(it, "id"), name = req(it, "name"), intent = it.optString("intent", ""),
            apps = req(it, "apps"), sites = req(it, "sites"), strength = req(it, "strength"),
            dailyTargetMin = reqLong(it, "daily_target_min"), sortOrder = it.optLong("sort_order", 0),
            createdAt = req(it, "created_at"), updatedAt = req(it, "updated_at"), deletedAt = opt(it, "deleted_at"),
          )
        },
        charters = rows(o, "charters") {
          SyncCharterRow(req(it, "protocol_id"), req(it, "charter"), opt(it, "since"), req(it, "updated_at"))
        },
        charterVersions = rows(o, "charter_versions") {
          SyncCharterVersionRow(
            uid = req(it, "uid"), protocolId = req(it, "protocol_id"), at = req(it, "at"), via = req(it, "via"),
            reason = it.optString("reason", ""), charter = req(it, "charter"),
          )
        },
        presets = rows(o, "presets") {
          SyncPresetRow(
            id = req(it, "id"), name = req(it, "name"), mode = req(it, "mode"), entries = req(it, "entries"),
            sortOrder = it.optLong("sort_order", 0), createdAt = req(it, "created_at"), updatedAt = req(it, "updated_at"),
            deletedAt = opt(it, "deleted_at"),
          )
        },
        rules = rows(o, "rules") {
          SyncRuleRow(
            id = req(it, "id"), name = req(it, "name"), enabled = it.getBoolean("enabled"),
            startMin = reqLong(it, "start_min"), endMin = reqLong(it, "end_min"), recur = req(it, "recur"),
            strength = req(it, "strength"), presetId = opt(it, "preset_id"), allowPresetId = opt(it, "allow_preset_id"),
            sortOrder = it.optLong("sort_order", 0), createdAt = req(it, "created_at"), updatedAt = req(it, "updated_at"),
            deletedAt = opt(it, "deleted_at"),
          )
        },
        genesis = rows(o, "genesis") {
          SyncGenesisRow(req(it, "id"), req(it, "doc"), req(it, "created_at"), req(it, "updated_at"))
        },
        sessions = rows(o, "sessions") {
          SyncSessionRow(
            id = req(it, "id"), protocolId = req(it, "protocol_id"), protocolName = req(it, "protocol_name"),
            rules = req(it, "rules"), startedAt = req(it, "started_at"), plannedEndAt = opt(it, "planned_end_at"),
            endedAt = opt(it, "ended_at"), endReason = opt(it, "end_reason"), stopRequestedAt = opt(it, "stop_requested_at"),
            updatedAt = req(it, "updated_at"),
          )
        },
      )
    }

    private fun n(v: String?): Any = v ?: JSONObject.NULL

    private fun req(o: JSONObject, key: String): String =
      (if (o.isNull(key)) null else o.opt(key) as? String) ?: throw IllegalArgumentException("缺 $key")

    private fun reqLong(o: JSONObject, key: String): Long =
      (if (o.isNull(key)) null else o.opt(key) as? Number)?.toLong() ?: throw IllegalArgumentException("缺 $key")

    private fun opt(o: JSONObject, key: String): String? = if (o.isNull(key)) null else o.opt(key) as? String

    private fun <T> rows(parent: JSONObject, key: String, parse: (JSONObject) -> T): List<T> {
      val arr = parent.optJSONArray(key) ?: return emptyList()
      val out = ArrayList<T>(arr.length())
      for (i in 0 until arr.length()) {
        val o = arr.optJSONObject(i) ?: continue
        try { out.add(parse(o)) } catch (_: Throwable) {}
      }
      return out
    }
  }
}
