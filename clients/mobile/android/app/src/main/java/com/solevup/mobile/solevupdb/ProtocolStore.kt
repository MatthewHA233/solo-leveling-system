package com.solevup.mobile.solevupdb

import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteStatement
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLDecoder
import java.time.LocalDateTime
import java.util.UUID

// ══════════════════════════════════════════════
// 协议志 · 手机上的一份：协议、章程（各版）、监督规则、预设、开局文档，外加电脑上那几局的镜像
//   表结构照电脑端（protocol.rs、protocol_charter.rs、watch_rules.rs、protocol_genesis.rs），新库旧库都在打开时补建。
//   读写：src/lib/protocol/*-api.ts 经 SolevupDbModule.protocolCall 调 ProtocolStore.call，路径和返回的
//   { success, data, error } 和电脑端 protocols_api.rs 一模一样，界面和 Fairy 的工具不用分电脑 / 手机。
//   写成功后 SolevupDbModule 调 SyncRuntime.notifyLocalChange() 直推电脑，再叫 WatchEnforcer 重算。
//
//   跟着局域网全量同步走，规则两端各有一份（电脑 protocol_sync.rs 文件头），改规则要同时改两端：
//     · 按行合并，updated_at 新的赢。协议、预设、规则删除是软删（deleted_at），对端才知道
//     · 时间戳到秒、本地时间：本机每次改动的 updated_at 都比这一行上次的大（同一秒就往后挪一秒，见 bumped）；
//       导入时时间戳相同、对面是删除而本地还在，也采用（删除赢）
//     · 章程按 protocol_id 合并（不单独删，跟着协议走）；开局文档按 id 合并，没有删除
//     · 章程各版只增不改，按 uid 去重（本机的自增 id 只在本机用）
//     · 一局（protocol_sessions）只从电脑单向给手机：手机只存镜像、不导出，结束超过 SESSION_KEEP_DAYS 天的删掉
//     · 拦截记录、灰色判断、小道、watch_usage、应用分类不同步（理由见 protocol_sync.rs 文件头）
//   写入时的把关两端各有一份（同步导入不做：导进来的是对面写入时已经过了检查的结果）：
//     charterSave        ↔ protocol_charter.rs charter_save（磨合期过了改条文 / 期限 / 循环要 via = fairy + 理由；
//                           条文调用的规则得存在）
//     watchPresetDelete  ↔ watch_rules.rs watch_preset_delete（还有规则在用的预设不让删）
//     watchRuleDelete    ↔ watch_rules.rs watch_rule_delete（还有协议在调用的规则不让删）
//     protocolsDelete    ↔ protocol.rs protocols_delete（电脑上正在进行的一局靠着它不让删，看的是镜像里还没结束的那局；
//                           手机多一条：手机这边正在执行的监督规则被它调用着，也不让删）
//   校验和报错的话在 ProtocolRules.kt。
//   导入时对面新的一行盖掉了本机还没推过去的改动（协议、章程、预设、规则、开局文档），记一条同步冲突（SyncConflicts.kt；
//   电脑端 sync_conflicts.rs），笔记的「同步冲突」页里能看、能恢复成本机那一版。
// ══════════════════════════════════════════════

/** 镜像里结束超过几天的局删掉（电脑整份导出只带最近 3 天的，增量带当时变的） */
private const val SESSION_KEEP_DAYS = 7L
private const val SESSION_PROTOCOL_ID_MAX = 4096
private const val VERSION_LIST_LIMIT = 100

private const val PROTOCOL_COLUMNS = "id, name, intent, apps, sites, strength, daily_target_min, created_at, updated_at"
private const val PRESET_COLUMNS = "id, name, mode, entries, created_at, updated_at"
private const val RULE_COLUMNS =
  "id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id, created_at, updated_at"

/** 本机改一行时的 updated_at：这一行上次改动就在同一秒或更晚时，往后挪一秒（desktop protocol_sync.rs bumped） */
private fun bumped(column: String, now: String) =
  "CASE WHEN $column >= $now THEN datetime($column, '+1 second') ELSE $now END"

/** 导入时这一行要不要盖掉本地的：新的赢；时间相同、对面是删除而本地还在，也采用（desktop protocol_sync.rs lww_where） */
private fun lwwWhere(table: String) =
  """WHERE excluded.updated_at > $table.updated_at
        OR (excluded.updated_at = $table.updated_at AND excluded.deleted_at IS NOT NULL AND $table.deleted_at IS NULL)"""

/** 新库和旧库都在打开时补建（不走 onUpgrade，那是破坏式的）。execSQL 一次只跑一句 */
internal fun ensureProtocolTables(db: SQLiteDatabase) {
  listOf(
    """CREATE TABLE IF NOT EXISTS protocols (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         intent TEXT NOT NULL DEFAULT '',
         apps TEXT NOT NULL DEFAULT '[]',
         sites TEXT NOT NULL DEFAULT '[]',
         strength TEXT NOT NULL DEFAULT 'soft',
         daily_target_min INTEGER NOT NULL DEFAULT 600,
         sort_order INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         deleted_at TEXT
       )""",
    """CREATE TABLE IF NOT EXISTS protocol_sessions (
         id TEXT PRIMARY KEY,
         protocol_id TEXT NOT NULL,
         protocol_name TEXT NOT NULL,
         rules TEXT NOT NULL,
         started_at TEXT NOT NULL,
         planned_end_at TEXT,
         ended_at TEXT,
         end_reason TEXT,
         stop_requested_at TEXT,
         updated_at TEXT NOT NULL DEFAULT ''
       )""",
    "CREATE INDEX IF NOT EXISTS idx_protocol_sessions_open ON protocol_sessions(ended_at)",
    """CREATE TABLE IF NOT EXISTS protocol_charters (
         protocol_id TEXT PRIMARY KEY,
         charter TEXT NOT NULL DEFAULT '{}',
         since TEXT,
         updated_at TEXT NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS protocol_charter_versions (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         protocol_id TEXT NOT NULL,
         at TEXT NOT NULL,
         via TEXT NOT NULL DEFAULT 'owner',
         reason TEXT NOT NULL DEFAULT '',
         charter TEXT NOT NULL,
         uid TEXT
       )""",
    "CREATE INDEX IF NOT EXISTS idx_protocol_charter_versions ON protocol_charter_versions(protocol_id, id)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_protocol_charter_versions_uid ON protocol_charter_versions(uid)",
    """CREATE TABLE IF NOT EXISTS watch_presets (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         mode TEXT NOT NULL DEFAULT 'block',
         entries TEXT NOT NULL DEFAULT '[]',
         sort_order INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         deleted_at TEXT
       )""",
    """CREATE TABLE IF NOT EXISTS watch_rules (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         enabled INTEGER NOT NULL DEFAULT 0,
         start_min INTEGER NOT NULL DEFAULT 0,
         end_min INTEGER NOT NULL DEFAULT 0,
         recur TEXT NOT NULL DEFAULT '{}',
         strength TEXT NOT NULL DEFAULT 'normal',
         preset_id TEXT,
         allow_preset_id TEXT,
         sort_order INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         deleted_at TEXT
       )""",
    """CREATE TABLE IF NOT EXISTS protocol_genesis (
         id TEXT PRIMARY KEY,
         doc TEXT NOT NULL,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL
       )""",
  ).forEach { db.execSQL(it.trimIndent()) }
}

object ProtocolStore {
  /** json = { success, data, error } 信封；wrote = 这次改了库（调用方据此直推、重算执行） */
  class CallResult(val json: String, val wrote: Boolean)

  private class NotFound(message: String) : Exception(message)

  /**
   * 照电脑端 protocols_api.rs 的路径和形状处理一次调用。enforcingRuleIds = 手机此刻正在执行的监督规则
   * （删协议时的把关用，WatchEnforcer.enforcingRuleIds）
   */
  fun call(db: SQLiteDatabase, method: String, path: String, body: String?, enforcingRuleIds: Set<String> = emptySet()): CallResult =
    try {
      val req = body?.takeIf { it.isNotBlank() }?.let { JSONObject(it) } ?: JSONObject()
      val (data, wrote) = route(db, method.uppercase(), path, req, enforcingRuleIds)
      CallResult(JSONObject().put("success", true).put("data", data ?: JSONObject.NULL).toString(), wrote)
    } catch (t: Throwable) {
      CallResult(JSONObject().put("success", false).put("error", t.message ?: t.javaClass.simpleName).toString(), false)
    }

  private fun route(db: SQLiteDatabase, method: String, path: String, body: JSONObject, enforcing: Set<String>): Pair<Any?, Boolean> {
    val seg = path.substringBefore('?').trim('/').split('/').map { URLDecoder.decode(it, "UTF-8") }
    val notFound = NotFound("手机上没有这个接口：$method $path")
    if (seg.size < 2 || seg[0] != "api") throw notFound
    val id = seg.getOrNull(2)
    return when (seg[1]) {
      "protocols" -> when {
        seg.size == 2 && method == "GET" -> listProtocols(db) to false
        seg.size == 2 && method == "POST" -> protocolsCreate(db, body) to true
        seg.size == 3 && method == "PATCH" -> protocolsUpdate(db, id!!, body) to true
        seg.size == 3 && method == "DELETE" -> protocolsDelete(db, id!!, enforcing).let { null to true }
        seg.size == 4 && seg[3] == "charter" && method == "GET" -> charterGet(db, id!!) to false
        seg.size == 4 && seg[3] == "charter" && method == "PUT" -> charterSave(db, id!!, body) to true
        seg.size == 5 && seg[3] == "charter" && seg[4] == "versions" && method == "GET" -> charterVersions(db, id!!) to false
        else -> throw notFound
      }
      "watch-presets" -> when {
        seg.size == 2 && method == "GET" -> listPresets(db) to false
        seg.size == 2 && method == "POST" -> watchPresetCreate(db, body) to true
        seg.size == 3 && method == "PATCH" -> watchPresetUpdate(db, id!!, body) to true
        seg.size == 3 && method == "DELETE" -> watchPresetDelete(db, id!!).let { null to true }
        seg.size == 4 && seg[3] == "clone" && method == "POST" -> watchPresetClone(db, id!!) to true
        else -> throw notFound
      }
      "watch-rules" -> when {
        seg.size == 2 && method == "GET" -> listRules(db) to false
        seg.size == 2 && method == "POST" -> watchRuleCreate(db, body) to true
        seg.size == 3 && method == "PATCH" -> watchRuleUpdate(db, id!!, body) to true
        seg.size == 3 && method == "DELETE" -> watchRuleDelete(db, id!!).let { null to true }
        seg.size == 4 && seg[3] == "clone" && method == "POST" -> watchRuleClone(db, id!!) to true
        else -> throw notFound
      }
      else -> throw notFound
    }
  }

  // ── 小工具 ──

  private fun nowText(): String = ProtocolRules.fmt(LocalDateTime.now())

  private inline fun <T> tx(db: SQLiteDatabase, block: () -> T): T {
    db.beginTransaction()
    try {
      val r = block()
      db.setTransactionSuccessful()
      return r
    } finally {
      db.endTransaction()
    }
  }

  private inline fun <T> query(db: SQLiteDatabase, sql: String, args: Array<String>, read: (Cursor) -> T): List<T> =
    db.rawQuery(sql, args).use { c ->
      val out = ArrayList<T>(c.count)
      while (c.moveToNext()) out.add(read(c))
      out
    }

  private fun exists(db: SQLiteDatabase, sql: String, vararg args: String): Boolean =
    db.rawQuery(sql, arrayOf(*args)).use { it.moveToFirst() }

  private fun nextOrder(db: SQLiteDatabase, table: String): Long =
    db.rawQuery("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM $table", null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0 }

  private fun Cursor.str(i: Int): String? = if (isNull(i)) null else getString(i)

  private fun arrayOr(text: String?): JSONArray = try { JSONArray(text ?: "[]") } catch (_: Throwable) { JSONArray() }
  private fun objectOr(text: String?): JSONObject = try { JSONObject(text ?: "{}") } catch (_: Throwable) { JSONObject() }

  /** 请求体里给了（不是缺、也不是 null）这一项 */
  private fun given(body: JSONObject, key: String): Boolean = body.has(key) && !body.isNull(key)

  private fun newId(): String = UUID.randomUUID().toString()

  // ── 协议（protocol.rs） ──

  private fun protocolJson(c: Cursor): JSONObject = JSONObject()
    .put("id", c.getString(0)).put("name", c.getString(1)).put("intent", c.getString(2))
    .put("apps", arrayOr(c.str(3))).put("sites", arrayOr(c.str(4)))
    .put("strength", c.getString(5).takeIf { it in ProtocolRules.PROTOCOL_STRENGTHS } ?: "soft")
    .put("daily_target_min", c.getLong(6)).put("created_at", c.getString(7)).put("updated_at", c.getString(8))

  private fun getProtocol(db: SQLiteDatabase, id: String): JSONObject? =
    query(db, "SELECT $PROTOCOL_COLUMNS FROM protocols WHERE id = ? AND deleted_at IS NULL", arrayOf(id)) { protocolJson(it) }.firstOrNull()

  private fun protocolAlive(db: SQLiteDatabase, id: String): Boolean =
    exists(db, "SELECT 1 FROM protocols WHERE id = ? AND deleted_at IS NULL", id)

  fun listProtocols(db: SQLiteDatabase): JSONArray = JSONArray(
    query(db, "SELECT $PROTOCOL_COLUMNS FROM protocols WHERE deleted_at IS NULL ORDER BY sort_order ASC, created_at ASC", emptyArray()) { protocolJson(it) },
  )

  fun protocolsCreate(db: SQLiteDatabase, body: JSONObject): JSONObject {
    val name = ProtocolRules.cleanProtocolName(ProtocolRules.str(body, "name"))
    val id = newId()
    val ts = nowText()
    return tx(db) {
      db.execSQL(
        "INSERT INTO protocols (id, name, daily_target_min, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        arrayOf<Any>(id, name, ProtocolRules.DEFAULT_DAILY_TARGET_MIN, nextOrder(db, "protocols"), ts),
      )
      getProtocol(db, id) ?: throw IllegalStateException("新建的协议没读到")
    }
  }

  fun protocolsUpdate(db: SQLiteDatabase, id: String, body: JSONObject): JSONObject = tx(db) {
    val current = getProtocol(db, id) ?: throw ProtocolRuleException("协议不存在")
    val name = if (given(body, "name")) ProtocolRules.cleanProtocolName(ProtocolRules.str(body, "name")) else current.getString("name")
    val intent = if (given(body, "intent")) ProtocolRules.cleanProtocolIntent(ProtocolRules.str(body, "intent")) else current.getString("intent")
    val apps = body.optJSONArray("apps")?.let { ProtocolRules.cleanAllowEntries(it) } ?: current.getJSONArray("apps")
    val sites = body.optJSONArray("sites")?.let { ProtocolRules.cleanAllowEntries(it) } ?: current.getJSONArray("sites")
    val strength = if (given(body, "strength")) ProtocolRules.cleanProtocolStrength(ProtocolRules.str(body, "strength")) else current.getString("strength")
    val target = ProtocolRules.long(body, "daily_target_min")?.let { ProtocolRules.clampDailyTarget(it) } ?: current.getLong("daily_target_min")
    db.execSQL(
      """UPDATE protocols SET name = ?2, intent = ?3, apps = ?4, sites = ?5, strength = ?6, daily_target_min = ?7,
           updated_at = ${bumped("updated_at", "?8")} WHERE id = ?1""",
      arrayOf<Any>(id, name, intent, apps.toString(), sites.toString(), strength, target, nowText()),
    )
    getProtocol(db, id) ?: throw ProtocolRuleException("协议不存在")
  }

  /** 镜像里电脑上还没结束的那一局（定好的结束时刻已经过了的当作镜像没跟上，不算） */
  private data class OpenSession(val protocolId: String, val protocolName: String)

  private fun mirroredOpenSession(db: SQLiteDatabase, now: String): OpenSession? =
    query(
      db,
      """SELECT protocol_id, protocol_name FROM protocol_sessions
         WHERE ended_at IS NULL AND (planned_end_at IS NULL OR planned_end_at > ?)
         ORDER BY started_at DESC LIMIT 1""",
      arrayOf(now),
    ) { OpenSession(it.getString(0), it.getString(1)) }.firstOrNull()

  /** protocol.rs protocols_delete：删除只是藏起来。正在进行的这一局靠它撑着时不让删 */
  fun protocolsDelete(db: SQLiteDatabase, id: String, enforcingRuleIds: Set<String>) = tx(db) {
    val now = nowText()
    val charter = query(db, "SELECT charter FROM protocol_charters WHERE protocol_id = ?", arrayOf(id)) { it.getString(0) }.firstOrNull()
    mirroredOpenSession(db, now)?.let { s ->
      if (ProtocolRules.sessionLeansOn(s.protocolId, id, charter)) {
        throw ProtocolRuleException(
          if (s.protocolId == id) "「${s.protocolName}」这一局正在进行，先结束这一局再删"
          else "它调用的监督规则正在执行（「${s.protocolName}」），等这一段结束再删",
        )
      }
    }
    if (charter != null && enforcingRuleIds.any { ProtocolRules.charterCallsRule(charter, it) }) {
      throw ProtocolRuleException("它调用的监督规则正在这台手机上执行，等这一段结束再删")
    }
    // 删除也算一次改动（updated_at 跟着挪），同步到对端才认得出是新的
    db.execSQL(
      "UPDATE protocols SET deleted_at = ?2, updated_at = ${bumped("updated_at", "?2")} WHERE id = ?1 AND deleted_at IS NULL",
      arrayOf<Any>(id, now),
    )
  }

  // ── 章程（protocol_charter.rs） ──

  private fun loadCharter(db: SQLiteDatabase, protocolId: String): ProtocolRules.StoredCharter? =
    query(db, "SELECT charter, since, updated_at FROM protocol_charters WHERE protocol_id = ?", arrayOf(protocolId)) {
      ProtocolRules.StoredCharter(CharterDoc.parse(it.getString(0)), it.str(1), it.getString(2))
    }.firstOrNull()

  fun charterGet(db: SQLiteDatabase, protocolId: String): JSONObject {
    if (!protocolAlive(db, protocolId)) throw ProtocolRuleException("协议不存在")
    return ProtocolRules.charterView(protocolId, loadCharter(db, protocolId), LocalDateTime.now())
  }

  /** protocol_charter.rs charter_save：整份换掉，每次改动留一版 */
  fun charterSave(db: SQLiteDatabase, protocolId: String, body: JSONObject): JSONObject {
    val raw = body.optJSONObject("charter") ?: throw ProtocolRuleException("缺少章程内容")
    val next = ProtocolRules.cleanCharter(CharterDoc.fromJson(raw))
    val via = if (ProtocolRules.str(body, "via") == ProtocolRules.VIA_FAIRY) ProtocolRules.VIA_FAIRY else ProtocolRules.VIA_OWNER
    val reason = ProtocolRules.clip(ProtocolRules.str(body, "reason"), ProtocolRules.REASON_MAX_CHARS)
    val now = LocalDateTime.now()
    val ts = ProtocolRules.fmt(now)
    return tx(db) {
      if (!protocolAlive(db, protocolId)) throw ProtocolRuleException("协议不存在")
      val stored = loadCharter(db, protocolId)
      val old = stored?.charter ?: CharterDoc()
      val oldSince = stored?.since
      if (old == next) return@tx ProtocolRules.charterView(protocolId, stored, now)
      for (ruleId in next.clauses.flatMap { it.ruleIds }) {
        if (!exists(db, "SELECT 1 FROM watch_rules WHERE id = ? AND deleted_at IS NULL", ruleId)) {
          throw ProtocolRuleException("条文调用的监督规则不存在（可能已经删了）")
        }
      }
      ProtocolRules.trialGuard(old, oldSince, next, via, reason, now)?.let { throw ProtocolRuleException(it) }
      // 第一次写下条文的那一刻算立起来，磨合期从这里起算
      val since = oldSince ?: ts.takeIf { next.clauses.isNotEmpty() }
      val json = next.toJson().toString()
      db.execSQL(
        """INSERT INTO protocol_charters (protocol_id, charter, since, updated_at) VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(protocol_id) DO UPDATE SET charter = excluded.charter, since = excluded.since,
             updated_at = ${bumped("protocol_charters.updated_at", "excluded.updated_at")}""",
        arrayOf<Any?>(protocolId, json, since, ts),
      )
      // 每版一个 uid：两台设备上的各版按它去重
      db.execSQL(
        "INSERT INTO protocol_charter_versions (protocol_id, at, via, reason, charter, uid) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        arrayOf<Any>(protocolId, ts, via, reason, json, newId()),
      )
      ProtocolRules.charterView(protocolId, loadCharter(db, protocolId), now)
    }
  }

  /** 各版章程，最近的在前 */
  fun charterVersions(db: SQLiteDatabase, protocolId: String): JSONArray = JSONArray(
    query(
      db,
      "SELECT id, at, via, reason, charter FROM protocol_charter_versions WHERE protocol_id = ? ORDER BY at DESC, id DESC LIMIT $VERSION_LIST_LIMIT",
      arrayOf(protocolId),
    ) {
      JSONObject().put("id", it.getLong(0)).put("at", it.getString(1)).put("via", it.getString(2))
        .put("reason", it.getString(3)).put("charter", CharterDoc.parse(it.getString(4)).toJson())
    },
  )

  // ── 预设（watch_rules.rs） ──

  /** 预设 id → 在用它的规则名 */
  private fun presetUsers(db: SQLiteDatabase, presetId: String): List<String> = query(
    db,
    """SELECT name FROM watch_rules WHERE deleted_at IS NULL AND (preset_id = ?1 OR allow_preset_id = ?1)
       ORDER BY sort_order, created_at""",
    arrayOf(presetId),
  ) { it.getString(0) }

  /** 规则 id → 条文里调用了它的协议名 */
  private fun ruleUsers(db: SQLiteDatabase, ruleId: String): List<String> = query(
    db,
    """SELECT p.name, c.charter FROM protocol_charters c JOIN protocols p ON p.id = c.protocol_id
       WHERE p.deleted_at IS NULL ORDER BY p.sort_order, p.created_at""",
    emptyArray(),
  ) { it.getString(0) to it.getString(1) }.filter { ProtocolRules.charterCallsRule(it.second, ruleId) }.map { it.first }

  private fun presetJson(db: SQLiteDatabase, c: Cursor): JSONObject {
    val id = c.getString(0)
    return JSONObject().put("id", id).put("name", c.getString(1)).put("mode", c.getString(2))
      .put("entries", arrayOr(c.str(3))).put("used_by", JSONArray(presetUsers(db, id)))
      .put("created_at", c.getString(4)).put("updated_at", c.getString(5))
  }

  private fun getPreset(db: SQLiteDatabase, id: String): JSONObject? =
    query(db, "SELECT $PRESET_COLUMNS FROM watch_presets WHERE id = ? AND deleted_at IS NULL", arrayOf(id)) { presetJson(db, it) }.firstOrNull()

  fun listPresets(db: SQLiteDatabase): JSONArray = JSONArray(
    query(db, "SELECT $PRESET_COLUMNS FROM watch_presets WHERE deleted_at IS NULL ORDER BY sort_order, created_at", emptyArray()) {
      presetJson(db, it)
    },
  )

  fun watchPresetCreate(db: SQLiteDatabase, body: JSONObject): JSONObject {
    val name = ProtocolRules.cleanWatchName(ProtocolRules.str(body, "name"), "预设")
    val mode = ProtocolRules.oneOf(ProtocolRules.strOr(body, "mode", "block"), ProtocolRules.PRESET_MODES, "名单种类")
    val id = newId()
    val ts = nowText()
    return tx(db) {
      db.execSQL(
        "INSERT INTO watch_presets (id, name, mode, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
        arrayOf<Any>(id, name, mode, nextOrder(db, "watch_presets"), ts),
      )
      getPreset(db, id) ?: throw IllegalStateException("新建的预设没读到")
    }
  }

  fun watchPresetUpdate(db: SQLiteDatabase, id: String, body: JSONObject): JSONObject = tx(db) {
    val current = getPreset(db, id) ?: throw ProtocolRuleException("预设不存在")
    val name = if (given(body, "name")) ProtocolRules.cleanWatchName(ProtocolRules.str(body, "name"), "预设") else current.getString("name")
    val mode = if (given(body, "mode")) ProtocolRules.oneOf(ProtocolRules.str(body, "mode"), ProtocolRules.PRESET_MODES, "名单种类") else current.getString("mode")
    val entries = body.optJSONArray("entries")?.let { ProtocolRules.cleanPresetEntries(it) } ?: current.getJSONArray("entries")
    db.execSQL(
      "UPDATE watch_presets SET name = ?2, mode = ?3, entries = ?4, updated_at = ${bumped("updated_at", "?5")} WHERE id = ?1",
      arrayOf<Any>(id, name, mode, entries.toString(), nowText()),
    )
    getPreset(db, id) ?: throw ProtocolRuleException("预设不存在")
  }

  fun watchPresetClone(db: SQLiteDatabase, id: String): JSONObject = tx(db) {
    val source = getPreset(db, id) ?: throw ProtocolRuleException("预设不存在")
    val newId = newId()
    val name = ProtocolRules.cleanWatchName(source.getString("name") + ProtocolRules.COPY_SUFFIX, "预设")
    val ts = nowText()
    db.execSQL(
      """INSERT INTO watch_presets (id, name, mode, entries, sort_order, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)""",
      arrayOf<Any>(newId, name, source.getString("mode"), source.getJSONArray("entries").toString(), nextOrder(db, "watch_presets"), ts),
    )
    getPreset(db, newId) ?: throw IllegalStateException("复制出来的预设没读到")
  }

  /** watch_rules.rs watch_preset_delete：还有规则在用的预设不让删 */
  fun watchPresetDelete(db: SQLiteDatabase, id: String) = tx(db) {
    val users = presetUsers(db, id)
    if (users.isNotEmpty()) throw ProtocolRuleException("还有规则在用它：${users.joinToString("、")}")
    db.execSQL(
      "UPDATE watch_presets SET deleted_at = ?2, updated_at = ${bumped("updated_at", "?2")} WHERE id = ?1 AND deleted_at IS NULL",
      arrayOf<Any>(id, nowText()),
    )
  }

  // ── 监督规则（watch_rules.rs） ──

  private fun ruleJson(db: SQLiteDatabase, c: Cursor): JSONObject {
    val id = c.getString(0)
    return JSONObject().put("id", id).put("name", c.getString(1)).put("enabled", c.getLong(2) != 0L)
      .put("start_min", c.getLong(3)).put("end_min", c.getLong(4)).put("recur", objectOr(c.str(5)))
      .put("strength", c.getString(6)).put("preset_id", c.str(7) ?: JSONObject.NULL)
      .put("allow_preset_id", c.str(8) ?: JSONObject.NULL).put("used_by", JSONArray(ruleUsers(db, id)))
      .put("created_at", c.getString(9)).put("updated_at", c.getString(10))
  }

  private fun getRule(db: SQLiteDatabase, id: String): JSONObject? =
    query(db, "SELECT $RULE_COLUMNS FROM watch_rules WHERE id = ? AND deleted_at IS NULL", arrayOf(id)) { ruleJson(db, it) }.firstOrNull()

  fun listRules(db: SQLiteDatabase): JSONArray = JSONArray(
    query(db, "SELECT $RULE_COLUMNS FROM watch_rules WHERE deleted_at IS NULL ORDER BY sort_order, created_at", emptyArray()) {
      ruleJson(db, it)
    },
  )

  fun watchRuleCreate(db: SQLiteDatabase, body: JSONObject): JSONObject {
    val name = ProtocolRules.cleanWatchName(ProtocolRules.str(body, "name"), "规则")
    val id = newId()
    val ts = nowText()
    return tx(db) {
      db.execSQL(
        "INSERT INTO watch_rules (id, name, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        arrayOf<Any>(id, name, nextOrder(db, "watch_rules"), ts),
      )
      getRule(db, id) ?: throw IllegalStateException("新建的规则没读到")
    }
  }

  /** 规则要用的预设：空串 = 取消；给了就得存在（watch_rules.rs resolve_preset_ref） */
  private fun resolvePresetRef(db: SQLiteDatabase, body: JSONObject, key: String, current: String?): String? {
    if (!given(body, key)) return current
    val id = ProtocolRules.str(body, key).trim()
    if (id.isEmpty()) return null
    if (!exists(db, "SELECT 1 FROM watch_presets WHERE id = ? AND deleted_at IS NULL", id)) throw ProtocolRuleException("要用的预设不存在")
    return id
  }

  fun watchRuleUpdate(db: SQLiteDatabase, id: String, body: JSONObject): JSONObject = tx(db) {
    val current = getRule(db, id) ?: throw ProtocolRuleException("规则不存在")
    val name = if (given(body, "name")) ProtocolRules.cleanWatchName(ProtocolRules.str(body, "name"), "规则") else current.getString("name")
    val startMin = ProtocolRules.long(body, "start_min")?.let { ProtocolRules.cleanMinute(it, "开始时刻") } ?: current.getLong("start_min")
    val endMin = ProtocolRules.long(body, "end_min")?.let { ProtocolRules.cleanMinute(it, "结束时刻") } ?: current.getLong("end_min")
    val recur = body.optJSONObject("recur")?.let { ProtocolRules.cleanRuleRecur(it) } ?: current.getJSONObject("recur")
    val strength = if (given(body, "strength")) ProtocolRules.oneOf(ProtocolRules.str(body, "strength"), ProtocolRules.WATCH_STRENGTHS, "监控强度") else current.getString("strength")
    val presetId = resolvePresetRef(db, body, "preset_id", current.optString("preset_id").takeIf { !current.isNull("preset_id") })
    val allowPresetId = resolvePresetRef(db, body, "allow_preset_id", current.optString("allow_preset_id").takeIf { !current.isNull("allow_preset_id") })
    val enabled = if (given(body, "enabled")) body.optBoolean("enabled") else current.getBoolean("enabled")
    ProtocolRules.checkRuleCanEnable(enabled, presetId, strength, allowPresetId)
    db.execSQL(
      """UPDATE watch_rules SET name = ?2, enabled = ?3, start_min = ?4, end_min = ?5, recur = ?6, strength = ?7,
           preset_id = ?8, allow_preset_id = ?9, updated_at = ${bumped("updated_at", "?10")}
         WHERE id = ?1""",
      arrayOf<Any?>(id, name, if (enabled) 1 else 0, startMin, endMin, recur.toString(), strength, presetId, allowPresetId, nowText()),
    )
    getRule(db, id) ?: throw ProtocolRuleException("规则不存在")
  }

  /** 复制出来的规则默认关着 */
  fun watchRuleClone(db: SQLiteDatabase, id: String): JSONObject = tx(db) {
    val s = getRule(db, id) ?: throw ProtocolRuleException("规则不存在")
    val newId = newId()
    val name = ProtocolRules.cleanWatchName(s.getString("name") + ProtocolRules.COPY_SUFFIX, "规则")
    val ts = nowText()
    db.execSQL(
      """INSERT INTO watch_rules (id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id,
           sort_order, created_at, updated_at)
         VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)""",
      arrayOf<Any?>(
        newId, name, s.getLong("start_min"), s.getLong("end_min"), s.getJSONObject("recur").toString(), s.getString("strength"),
        s.optString("preset_id").takeIf { !s.isNull("preset_id") },
        s.optString("allow_preset_id").takeIf { !s.isNull("allow_preset_id") },
        nextOrder(db, "watch_rules"), ts,
      ),
    )
    getRule(db, newId) ?: throw IllegalStateException("复制出来的规则没读到")
  }

  /** watch_rules.rs watch_rule_delete：还有协议的条文在调用的规则不让删 */
  fun watchRuleDelete(db: SQLiteDatabase, id: String) = tx(db) {
    val users = ruleUsers(db, id)
    if (users.isNotEmpty()) throw ProtocolRuleException("还有协议在调用它：${users.joinToString("、")}")
    db.execSQL(
      "UPDATE watch_rules SET deleted_at = ?2, updated_at = ${bumped("updated_at", "?2")} WHERE id = ?1 AND deleted_at IS NULL",
      arrayOf<Any>(id, nowText()),
    )
  }

  // ── 手机执行用的那一份（watch/WatchFetcher.kt，形状见 WatchModel.kt WatchSnapshot.parse） ──

  fun watchSnapshot(db: SQLiteDatabase): JSONObject {
    val now = LocalDateTime.now()
    val protocols = JSONArray()
    for (p in ProtocolRules.objects(listProtocols(db))) {
      val id = p.getString("id")
      protocols.put(JSONObject().put("id", id).put("name", p.getString("name"))
        .put("view", ProtocolRules.charterView(id, loadCharter(db, id), now)))
    }
    return JSONObject()
      .put("fetched_at", ProtocolRules.fmt(now))
      .put("protocols", protocols)
      .put("rules", listRules(db))
      .put("presets", listPresets(db))
  }
}

// ── 同步（全量同步里调，规则见文件头） ──

internal object ProtocolSync {
  private fun changedSince(since: String?, updatedAt: String, deletedAt: String?): Boolean =
    since == null || updatedAt > since || (deletedAt != null && deletedAt > since)

  /** since 之后变过的（含删除标记）；since = null 整份。手机不导出局（只从电脑来） */
  fun exportRows(db: SQLiteDatabase, since: String?): ProtocolJournal {
    fun Cursor.s(i: Int): String? = if (isNull(i)) null else getString(i)
    fun <T> rows(sql: String, read: (Cursor) -> T): List<T> = db.rawQuery(sql, null).use { c ->
      val out = ArrayList<T>()
      while (c.moveToNext()) out.add(read(c))
      out
    }
    val protocols = rows(
      "SELECT id, name, intent, apps, sites, strength, daily_target_min, sort_order, created_at, updated_at, deleted_at FROM protocols",
    ) {
      SyncProtocolRow(it.getString(0), it.getString(1), it.getString(2), it.getString(3), it.getString(4), it.getString(5),
        it.getLong(6), it.getLong(7), it.getString(8), it.getString(9), it.s(10))
    }.filter { changedSince(since, it.updatedAt, it.deletedAt) }
    val charters = rows("SELECT protocol_id, charter, since, updated_at FROM protocol_charters") {
      SyncCharterRow(it.getString(0), it.getString(1), it.s(2), it.getString(3))
    }.filter { changedSince(since, it.updatedAt, null) }
    val versions = rows(
      "SELECT uid, protocol_id, at, via, reason, charter FROM protocol_charter_versions WHERE uid IS NOT NULL ORDER BY id",
    ) {
      SyncCharterVersionRow(it.getString(0), it.getString(1), it.getString(2), it.getString(3), it.getString(4), it.getString(5))
    }.filter { changedSince(since, it.at, null) }
    val presets = rows("SELECT id, name, mode, entries, sort_order, created_at, updated_at, deleted_at FROM watch_presets") {
      SyncPresetRow(it.getString(0), it.getString(1), it.getString(2), it.getString(3), it.getLong(4), it.getString(5),
        it.getString(6), it.s(7))
    }.filter { changedSince(since, it.updatedAt, it.deletedAt) }
    val rules = rows(
      """SELECT id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id, sort_order,
                created_at, updated_at, deleted_at FROM watch_rules""",
    ) {
      SyncRuleRow(it.getString(0), it.getString(1), it.getLong(2) != 0L, it.getLong(3), it.getLong(4), it.getString(5),
        it.getString(6), it.s(7), it.s(8), it.getLong(9), it.getString(10), it.getString(11), it.s(12))
    }.filter { changedSince(since, it.updatedAt, it.deletedAt) }
    val genesis = rows("SELECT id, doc, created_at, updated_at FROM protocol_genesis") {
      SyncGenesisRow(it.getString(0), it.getString(1), it.getString(2), it.getString(3))
    }.filter { changedSince(since, it.updatedAt, null) }
    return ProtocolJournal(protocols, charters, versions, presets, rules, genesis, sessions = emptyList())
  }

  /** 返回 (写进去的行数, 跳过数)。调用方负责事务 */
  fun importRows(db: SQLiteDatabase, j: ProtocolJournal): Pair<Int, Int> {
    var applied = 0
    var skipped = 0
    fun count(n: Int) { if (n > 0) applied++ else skipped++ }
    fun SQLiteStatement.opt(i: Int, v: String?) { if (v == null) bindNull(i) else bindString(i, v) }
    fun SQLiteStatement.changed(): Int {
      execute()
      return db.rawQuery("SELECT changes()", null).use { c -> if (c.moveToFirst()) c.getInt(0) else 0 }
    }

    if (j.protocols.isNotEmpty()) db.compileStatement(
      """INSERT INTO protocols (id, name, intent, apps, sites, strength, daily_target_min, sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, intent = excluded.intent, apps = excluded.apps, sites = excluded.sites,
           strength = excluded.strength, daily_target_min = excluded.daily_target_min, sort_order = excluded.sort_order,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         ${lwwWhere("protocols")}""",
    ).use { st ->
      for (r in j.protocols) {
        val ok = ProtocolRules.validId(r.id) && r.name.isNotBlank() && ProtocolRules.jsonKindOk(r.apps, true) &&
          ProtocolRules.jsonKindOk(r.sites, true) && r.strength in ProtocolRules.PROTOCOL_STRENGTHS
        if (!ok) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.id); st.bindString(2, r.name); st.bindString(3, r.intent); st.bindString(4, r.apps)
        st.bindString(5, r.sites); st.bindString(6, r.strength); st.bindLong(7, r.dailyTargetMin); st.bindLong(8, r.sortOrder)
        st.bindString(9, r.createdAt); st.bindString(10, r.updatedAt); st.opt(11, r.deletedAt)
        count(st.changed())
      }
    }

    if (j.charters.isNotEmpty()) db.compileStatement(
      """INSERT INTO protocol_charters (protocol_id, charter, since, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(protocol_id) DO UPDATE SET
           charter = excluded.charter, since = excluded.since, updated_at = excluded.updated_at
         WHERE excluded.updated_at > protocol_charters.updated_at""",
    ).use { st ->
      for (r in j.charters) {
        if (!ProtocolRules.validId(r.protocolId) || !ProtocolRules.jsonKindOk(r.charter, false)) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.protocolId); st.bindString(2, r.charter); st.opt(3, r.since); st.bindString(4, r.updatedAt)
        count(st.changed())
      }
    }

    if (j.charterVersions.isNotEmpty()) db.compileStatement(
      """INSERT OR IGNORE INTO protocol_charter_versions (uid, protocol_id, at, via, reason, charter)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)""",
    ).use { st ->
      for (r in j.charterVersions) {
        val ok = ProtocolRules.validId(r.uid) && ProtocolRules.validId(r.protocolId) &&
          r.via in listOf(ProtocolRules.VIA_OWNER, ProtocolRules.VIA_FAIRY) && ProtocolRules.jsonKindOk(r.charter, false)
        if (!ok) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.uid); st.bindString(2, r.protocolId); st.bindString(3, r.at); st.bindString(4, r.via)
        st.bindString(5, r.reason); st.bindString(6, r.charter)
        count(st.changed())
      }
    }

    if (j.presets.isNotEmpty()) db.compileStatement(
      """INSERT INTO watch_presets (id, name, mode, entries, sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, mode = excluded.mode, entries = excluded.entries, sort_order = excluded.sort_order,
           created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         ${lwwWhere("watch_presets")}""",
    ).use { st ->
      for (r in j.presets) {
        val ok = ProtocolRules.validId(r.id) && r.name.isNotBlank() && r.mode in ProtocolRules.PRESET_MODES &&
          ProtocolRules.jsonKindOk(r.entries, true)
        if (!ok) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.id); st.bindString(2, r.name); st.bindString(3, r.mode); st.bindString(4, r.entries)
        st.bindLong(5, r.sortOrder); st.bindString(6, r.createdAt); st.bindString(7, r.updatedAt); st.opt(8, r.deletedAt)
        count(st.changed())
      }
    }

    if (j.rules.isNotEmpty()) db.compileStatement(
      """INSERT INTO watch_rules (id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id,
                                  sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, enabled = excluded.enabled, start_min = excluded.start_min, end_min = excluded.end_min,
           recur = excluded.recur, strength = excluded.strength, preset_id = excluded.preset_id,
           allow_preset_id = excluded.allow_preset_id, sort_order = excluded.sort_order, created_at = excluded.created_at,
           updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         ${lwwWhere("watch_rules")}""",
    ).use { st ->
      for (r in j.rules) {
        val minutesOk = r.startMin in 0 until ProtocolRules.MINUTES_PER_DAY && r.endMin in 0 until ProtocolRules.MINUTES_PER_DAY
        val ok = ProtocolRules.validId(r.id) && r.name.isNotBlank() && minutesOk &&
          r.strength in ProtocolRules.WATCH_STRENGTHS && ProtocolRules.jsonKindOk(r.recur, false)
        if (!ok) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.id); st.bindString(2, r.name); st.bindLong(3, if (r.enabled) 1 else 0)
        st.bindLong(4, r.startMin); st.bindLong(5, r.endMin); st.bindString(6, r.recur); st.bindString(7, r.strength)
        st.opt(8, r.presetId); st.opt(9, r.allowPresetId); st.bindLong(10, r.sortOrder)
        st.bindString(11, r.createdAt); st.bindString(12, r.updatedAt); st.opt(13, r.deletedAt)
        count(st.changed())
      }
    }

    if (j.genesis.isNotEmpty()) db.compileStatement(
      """INSERT INTO protocol_genesis (id, doc, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, created_at = excluded.created_at, updated_at = excluded.updated_at
         WHERE excluded.updated_at > protocol_genesis.updated_at""",
    ).use { st ->
      for (r in j.genesis) {
        if (!ProtocolRules.validId(r.id) || !ProtocolRules.jsonKindOk(r.doc, false)) { count(0); continue }
        st.clearBindings()
        st.bindString(1, r.id); st.bindString(2, r.doc); st.bindString(3, r.createdAt); st.bindString(4, r.updatedAt)
        count(st.changed())
      }
    }

    // 电脑上的局：存镜像（删协议时的把关要看），按 updated_at 新的赢；结束了好几天的删掉
    if (j.sessions.isNotEmpty()) {
      db.compileStatement(
        """INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at, planned_end_at, ended_at,
                                          end_reason, stop_requested_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
           ON CONFLICT(id) DO UPDATE SET
             protocol_id = excluded.protocol_id, protocol_name = excluded.protocol_name, rules = excluded.rules,
             started_at = excluded.started_at, planned_end_at = excluded.planned_end_at, ended_at = excluded.ended_at,
             end_reason = excluded.end_reason, stop_requested_at = excluded.stop_requested_at, updated_at = excluded.updated_at
           WHERE excluded.updated_at > protocol_sessions.updated_at""",
      ).use { st ->
        for (r in j.sessions) {
          val ok = ProtocolRules.validId(r.id) && r.protocolId.isNotEmpty() && r.protocolId.length <= SESSION_PROTOCOL_ID_MAX &&
            ProtocolRules.jsonKindOk(r.rules, false)
          if (!ok) { count(0); continue }
          st.clearBindings()
          st.bindString(1, r.id); st.bindString(2, r.protocolId); st.bindString(3, r.protocolName); st.bindString(4, r.rules)
          st.bindString(5, r.startedAt); st.opt(6, r.plannedEndAt); st.opt(7, r.endedAt); st.opt(8, r.endReason)
          st.opt(9, r.stopRequestedAt); st.bindString(10, r.updatedAt)
          count(st.changed())
        }
      }
      db.execSQL(
        "DELETE FROM protocol_sessions WHERE ended_at IS NOT NULL AND updated_at < ?",
        arrayOf<Any>(ProtocolRules.fmt(LocalDateTime.now().minusDays(SESSION_KEEP_DAYS))),
      )
    }
    return applied to skipped
  }
}
