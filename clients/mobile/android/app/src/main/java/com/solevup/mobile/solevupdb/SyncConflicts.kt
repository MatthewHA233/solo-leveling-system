package com.solevup.mobile.solevupdb

import android.database.sqlite.SQLiteDatabase
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

// ══════════════════════════════════════════════
// 同步冲突 · 被盖掉的改动（主人 2026-12-14：「要有详细的同步冲突管理」）
//   昼夜表计划层（plan_nodes、planned_blocks、plan_islands、plan_island_checks）和协议志（protocols、
//   protocol_charters、watch_presets、watch_rules、protocol_genesis）按行同步、updated_at 新的赢。导入对面的一份时，
//   对面新的一行可能盖掉这台手机上还没推过去的改动：盖掉了就在这里记一条（record 的格式见两端 notes-conflicts.ts，kind = overwrite）。
//   规则两端各有一份（desktop sync_conflicts.rs 文件头），改要两端一起改：
//     · 导入之前，把本机「推游标之后改过」的那几行（= 还没推给这台对端的本机改动）照同步线上的格式拍一张；
//       导完再拍一次同样的那几行，变了的就是被盖掉了：before = 本机那一版，after = 现在的
//     · 没有推游标（第一次同步、重新配对后）不记；对面的钟比这边快、这一行最后是从对面导进来的，会多记；
//       本机的改动推过去了、在对面输了，不算没推过去，不记
//   记下的存在表 sync_conflicts，跟着整份同步推给电脑（SyncExport.sync_conflicts，updated_at 在游标之后的），
//   电脑合进它那张表（按 id，updatedAt 新的赢）；手机里的笔记网页「同步冲突」那一页经电脑的 /api/notes/conflicts 拉到它们。
//   「恢复成我这版」在电脑上做：电脑把 before 那一版当成一次新的改动写进去，再同步回手机。
//   这张表只记手机这边发现的；处理的结果在电脑那张表里，这里的不改，留 KEEP_DAYS 天。
// ══════════════════════════════════════════════

object SyncConflicts {
  private const val TAG = "SyncConflicts"
  private const val KEEP_DAYS = 30L

  fun ensureTable(db: SQLiteDatabase) {
    db.execSQL(
      """CREATE TABLE IF NOT EXISTS sync_conflicts (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        record TEXT NOT NULL
      )""".trimIndent(),
    )
  }

  class Watch internal constructor(val since: String?, val before: Map<String, JSONObject>, val peer: String)

  /** 导入之前调：peerDeviceId = 这份是哪台对端的 */
  fun start(store: SolevupDb, peerDeviceId: String): Watch {
    return try {
      val since = store.syncCursor(peerDeviceId).push
      val alias = store.listLinkedDevices().firstOrNull { it.deviceId == peerDeviceId }?.alias?.takeIf { it.isNotBlank() }
      val peer = if (alias != null) "${alias}上" else "电脑上"
      Watch(since, if (since != null) snapshot(store, since) else emptyMap(), peer)
    } catch (t: Throwable) {
      Log.w(TAG, "拍本机没推过去的改动失败：${t.message}")
      Watch(null, emptyMap(), "电脑上")
    }
  }

  /** 导入之后调：本机没推过去的改动被盖掉了的，记一条 */
  fun finish(store: SolevupDb, watch: Watch) {
    val since = watch.since ?: return
    if (watch.before.isEmpty()) return
    try {
      val after = snapshot(store, since)
      val rows = JSONArray()
      var plan = 0
      var journal = 0
      for ((key, before) in watch.before) {
        val now = after[key]
        if (now != null && now.toString() == before.toString()) continue
        val (table, rowKey) = key.split('\u0000', limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        if (table.startsWith("plan")) plan++ else journal++
        rows.put(JSONObject().apply {
          put("table", table)
          put("key", rowKey)
          put("label", label(store, table, before))
          put("beforeText", text(store, table, before))
          put("afterText", if (now == null) "（这一行没了）" else text(store, table, now))
          put("before", before)
          put("after", now ?: JSONObject.NULL)
        })
      }
      if (rows.length() == 0) return
      val parts = listOf(plan to "昼夜表计划层", journal to "协议志").filter { it.first > 0 }.joinToString("、") { "${it.second} ${it.first} 处" }
      val at = SolevupDb.nowIso()
      val record = JSONObject().apply {
        put("id", UUID.randomUUID().toString())
        put("kind", "overwrite")
        put("pageId", JSONObject.NULL)
        put("pageTitle", "")
        put("device", "phone")
        put("sides", JSONObject().put("local", "手机上").put("remote", watch.peer))
        put("createdAt", at)
        put("updatedAt", at)
        put("spots", JSONArray())
        put("tailIds", JSONArray())
        put("lost", JSONObject.NULL)
        put("rows", rows)
        put("summary", "从${watch.peer}同步进来时，手机上还没推过去的改动被盖掉了：$parts")
        put("resolution", JSONObject.NULL)
        put("resolvedAt", JSONObject.NULL)
      }
      val db = store.writableDatabase
      db.execSQL(
        "INSERT OR REPLACE INTO sync_conflicts (id, created_at, updated_at, record) VALUES (?, ?, ?, ?)",
        arrayOf(record.getString("id"), at, at, record.toString()),
      )
      prune(db)
      Log.i(TAG, "记了一条被盖掉的改动：${rows.length()} 处")
    } catch (t: Throwable) {
      Log.w(TAG, "记被盖掉的改动失败：${t.message}")
    }
  }

  /** 跟着整份同步推给电脑的：since 之后记的（since = null 全部） */
  fun exportRecords(db: SQLiteDatabase, since: String?): List<String> {
    val out = ArrayList<String>()
    db.rawQuery("SELECT updated_at, record FROM sync_conflicts", null).use { c ->
      while (c.moveToNext()) {
        if (since != null && c.getString(0) <= since) continue
        out.add(c.getString(1))
      }
    }
    return out
  }

  private fun prune(db: SQLiteDatabase) {
    val cutoff = SolevupDb.cursorBack(SolevupDb.nowIso(), KEEP_DAYS * 86_400L) ?: return
    db.execSQL("DELETE FROM sync_conflicts WHERE created_at < ?", arrayOf(cutoff))
  }

  // ── 拍一张：(表, 键) → 同步线上格式的那一行 ──

  private fun snapshot(store: SolevupDb, since: String): Map<String, JSONObject> {
    val o = SyncJson.exportToJson(store.exportSync(since))
    val out = LinkedHashMap<String, JSONObject>()
    fun take(arr: JSONArray?, table: String, key: (JSONObject) -> String) {
      if (arr == null) return
      for (i in 0 until arr.length()) {
        val row = arr.optJSONObject(i) ?: continue
        out[table + '\u0000' + key(row)] = row
      }
    }
    take(o.optJSONArray("plan_nodes"), "plan_nodes") { it.optString("sync_id") }
    take(o.optJSONArray("planned_blocks"), "planned_blocks") { it.optString("sync_id") }
    take(o.optJSONArray("plan_islands"), "plan_islands") { it.optString("id") }
    take(o.optJSONArray("plan_island_checks"), "plan_island_checks") {
      "${it.optString("date")}|${it.optString("island_id")}|${it.optString("item_id")}"
    }
    val j = o.optJSONObject("protocol_journal")
    take(j?.optJSONArray("protocols"), "protocols") { it.optString("id") }
    take(j?.optJSONArray("charters"), "protocol_charters") { it.optString("protocol_id") }
    take(j?.optJSONArray("presets"), "watch_presets") { it.optString("id") }
    take(j?.optJSONArray("rules"), "watch_rules") { it.optString("id") }
    take(j?.optJSONArray("genesis"), "protocol_genesis") { it.optString("id") }
    return out
  }

  // ── 读得懂的一句（和 desktop sync_conflicts.rs row_label / row_text 一样） ──

  private fun s(o: JSONObject, k: String): String = if (o.isNull(k)) "" else o.optString(k)

  private fun docName(doc: String): String = try {
    JSONObject(doc).optString("name")
  } catch (_: Throwable) {
    ""
  }

  private fun hm(m: Int): String = "%02d:%02d".format(m / 60, m % 60)

  private fun planTitle(store: SolevupDb, syncId: String): String =
    store.readableDatabase.rawQuery("SELECT title FROM plan_nodes WHERE sync_id = ?", arrayOf(syncId)).use { c ->
      if (c.moveToFirst()) c.getString(0) ?: "" else ""
    }

  private fun protocolName(store: SolevupDb, id: String): String =
    store.readableDatabase.rawQuery("SELECT name FROM protocols WHERE id = ?", arrayOf(id)).use { c ->
      if (c.moveToFirst()) c.getString(0) ?: "" else ""
    }

  private fun label(store: SolevupDb, table: String, v: JSONObject): String = when (table) {
    "plan_nodes" -> "任务「${s(v, "title")}」"
    "planned_blocks" -> "计划块 ${s(v, "date")} ${hm(v.optInt("minute"))}"
    "plan_islands" -> "浮岛「${docName(s(v, "doc"))}」"
    "plan_island_checks" -> "浮岛勾选 ${s(v, "date")}"
    "protocols" -> "协议「${s(v, "name")}」"
    "protocol_charters" -> "协议「${protocolName(store, s(v, "protocol_id"))}」的章程"
    "watch_presets" -> "预设「${s(v, "name")}」"
    "watch_rules" -> "监督规则「${s(v, "name")}」"
    "protocol_genesis" -> "开局文档"
    else -> table
  }

  private fun text(store: SolevupDb, table: String, v: JSONObject): String {
    val deleted = !v.isNull("deleted_at") && v.has("deleted_at")
    if (table == "plan_island_checks") return "${s(v, "item_id")} 那一项${if (deleted) "没勾" else "勾上了"}"
    var t = when (table) {
      "plan_nodes" -> buildString {
        append("${s(v, "title")} · ${s(v, "status")}")
        v.optJSONObject("detail")?.let { d ->
          if (!d.isNull("due_date") && d.has("due_date")) append(" · 截止 ${d.optString("due_date")}")
          val note = if (d.isNull("note")) "" else d.optString("note")
          if (note.isNotEmpty()) append(" · 备注 $note")
        }
      }
      "planned_blocks" -> buildString {
        append(planTitle(store, s(v, "plan_node_sync_id")))
        val note = s(v, "note")
        if (note.isNotEmpty()) append(" · $note")
      }
      "plan_islands" -> docName(s(v, "doc"))
      "protocols" -> "${s(v, "name")} · 强度 ${s(v, "strength")}"
      "protocol_charters" -> try {
        val clauses = JSONObject(s(v, "charter")).optJSONArray("clauses")
        val texts = (0 until (clauses?.length() ?: 0)).mapNotNull { clauses?.optJSONObject(it)?.optString("text") }.filter { it.isNotEmpty() }
        if (texts.isEmpty()) "章程" else texts.joinToString("；")
      } catch (_: Throwable) {
        "章程"
      }
      "watch_presets" -> {
        val n = try { JSONArray(s(v, "entries")).length() } catch (_: Throwable) { 0 }
        "${s(v, "name")} · ${if (s(v, "mode") == "allow") "白名单" else "黑名单"} · $n 项"
      }
      "watch_rules" -> "${s(v, "name")} · ${if (v.optBoolean("enabled")) "开" else "关"} · ${hm(v.optInt("start_min"))}–${hm(v.optInt("end_min"))} · 强度 ${s(v, "strength")}"
      else -> ""
    }
    if (deleted) t += "（删掉了）"
    return t
  }
}
