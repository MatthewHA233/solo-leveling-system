package com.solevup.mobile.notesmirror

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * 笔记镜像：桌面端笔记在手机上的一份副本（库文件 notes_mirror.db）。
 *   笔记不在局域网同步协议里，桌面端是唯一数据源；手机端在连得上电脑时把变过的页面整页拉下来存这里，
 *   连不上时照这份显示。手机上的改动先进 outbox，连上电脑再按块推过去（规则在 src/lib/notes/notes-sync.ts）。
 *   这一层只管存取，不解释正文：meta / content / extract 都是 JS 那边序列化好的 JSON 字符串，原样存、原样拼回去。
 */
class NotesMirrorModule(ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

  override fun getName(): String = "NotesMirror"

  private val helper by lazy { Helper(ctx.applicationContext) }
  /** 一个线程串行读写：同步拉页面和界面读页面不会互相踩 */
  private val io = Executors.newSingleThreadExecutor()

  private fun run(promise: Promise, code: String, block: (SQLiteDatabase) -> Any?) {
    io.execute {
      try {
        promise.resolve(block(helper.writableDatabase))
      } catch (e: Throwable) {
        promise.reject(code, e.message, e)
      }
    }
  }

  /** 全部页面的元信息，拼成一个 JSON 数组字符串 */
  @ReactMethod
  fun listMetas(promise: Promise) = run(promise, "MIRROR_LIST_FAILED") { db ->
    val sb = StringBuilder("[")
    db.rawQuery("SELECT meta FROM pages", null).use { c ->
      var first = true
      while (c.moveToNext()) {
        if (!first) sb.append(',')
        sb.append(c.getString(0))
        first = false
      }
    }
    sb.append(']').toString()
  }

  /** 每一页从正文里抽出来的东西（引用、锚点句），拼成 { pageId: extract } */
  @ReactMethod
  fun listExtracts(promise: Promise) = run(promise, "MIRROR_LIST_FAILED") { db ->
    val sb = StringBuilder("{")
    db.rawQuery("SELECT id, extract FROM pages", null).use { c ->
      var first = true
      while (c.moveToNext()) {
        if (!first) sb.append(',')
        sb.append(JSONObject.quote(c.getString(0))).append(':').append(c.getString(1))
        first = false
      }
    }
    sb.append('}').toString()
  }

  /** 一页：{ meta, content }；没有这一页是 null */
  @ReactMethod
  fun getPage(id: String, promise: Promise) = run(promise, "MIRROR_GET_FAILED") { db ->
    db.rawQuery("SELECT meta, content FROM pages WHERE id = ?", arrayOf(id)).use { c ->
      if (!c.moveToFirst()) null
      else "{\"meta\":${c.getString(0)},\"content\":${c.getString(1)}}"
    }
  }

  /**
   * 存一批页面（有就整行换掉）。rows = JSON 数组：
   *   { id, updatedAt, title, meta: 字符串, content: 字符串, contentText, extract: 字符串 }
   */
  @ReactMethod
  fun putPages(rowsJson: String, promise: Promise) = run(promise, "MIRROR_PUT_FAILED") { db ->
    val rows = JSONArray(rowsJson)
    db.beginTransaction()
    try {
      for (i in 0 until rows.length()) {
        val r = rows.getJSONObject(i)
        val cv = ContentValues().apply {
          put("id", r.getString("id"))
          put("updated_at", r.getString("updatedAt"))
          put("title", r.optString("title", ""))
          put("meta", r.getString("meta"))
          put("content", r.getString("content"))
          put("content_text", r.optString("contentText", ""))
          put("extract", r.getString("extract"))
        }
        db.insertWithOnConflict("pages", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
      }
      db.setTransactionSuccessful()
    } finally {
      db.endTransaction()
    }
    rows.length()
  }

  /** 只换元信息（移动、改名、收藏这类不动正文的变化） */
  @ReactMethod
  fun putMetas(rowsJson: String, promise: Promise) = run(promise, "MIRROR_PUT_FAILED") { db ->
    val rows = JSONArray(rowsJson)
    db.beginTransaction()
    try {
      for (i in 0 until rows.length()) {
        val r = rows.getJSONObject(i)
        val cv = ContentValues().apply {
          put("title", r.optString("title", ""))
          put("meta", r.getString("meta"))
        }
        db.update("pages", cv, "id = ?", arrayOf(r.getString("id")))
      }
      db.setTransactionSuccessful()
    } finally {
      db.endTransaction()
    }
    rows.length()
  }

  @ReactMethod
  fun deletePages(idsJson: String, promise: Promise) = run(promise, "MIRROR_DELETE_FAILED") { db ->
    val ids = JSONArray(idsJson)
    var n = 0
    db.beginTransaction()
    try {
      for (i in 0 until ids.length()) n += db.delete("pages", "id = ?", arrayOf(ids.getString(i)))
      db.setTransactionSuccessful()
    } finally {
      db.endTransaction()
    }
    n
  }

  /** 按字找：标题或正文里有。返回 [{ meta, snippet }]，标题命中的排前面 */
  @ReactMethod
  fun search(query: String, limit: Int, promise: Promise) = run(promise, "MIRROR_SEARCH_FAILED") { db ->
    val q = query.trim()
    if (q.isEmpty()) return@run "[]"
    val like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    val out = JSONArray()
    db.rawQuery(
      """SELECT meta, content_text, title LIKE ? ESCAPE '\' AS in_title FROM pages
         WHERE title LIKE ? ESCAPE '\' OR content_text LIKE ? ESCAPE '\'
         ORDER BY in_title DESC, updated_at DESC LIMIT ?""",
      arrayOf(like, like, like, limit.toString()),
    ).use { c ->
      while (c.moveToNext()) {
        val text = c.getString(1) ?: ""
        val at = text.indexOf(q, ignoreCase = true)
        val snippet = if (at < 0) "" else {
          val start = (at - 24).coerceAtLeast(0)
          val end = (at + q.length + 60).coerceAtMost(text.length)
          (if (start > 0) "…" else "") + text.substring(start, end).replace('\n', ' ') + (if (end < text.length) "…" else "")
        }
        out.put(JSONObject().put("meta", JSONObject(c.getString(0))).put("snippet", snippet))
      }
    }
    out.toString()
  }

  // ── 键值：想法卡片列表、上次同步时间这类整份存的东西 ──

  @ReactMethod
  fun getKv(key: String, promise: Promise) = run(promise, "MIRROR_KV_FAILED") { db ->
    db.rawQuery("SELECT value FROM kv WHERE key = ?", arrayOf(key)).use { c ->
      if (c.moveToFirst()) c.getString(0) else null
    }
  }

  @ReactMethod
  fun setKv(key: String, value: String, promise: Promise) = run(promise, "MIRROR_KV_FAILED") { db ->
    db.insertWithOnConflict(
      "kv", null,
      ContentValues().apply { put("key", key); put("value", value) },
      SQLiteDatabase.CONFLICT_REPLACE,
    )
    true
  }

  // ── 待推给电脑的改动 ──

  @ReactMethod
  fun outboxAdd(op: String, promise: Promise) = run(promise, "MIRROR_OUTBOX_FAILED") { db ->
    db.insert("outbox", null, ContentValues().apply {
      put("op", op)
      put("created_at", System.currentTimeMillis())
    }).toDouble()
  }

  /** 按先后：[{ seq, op: 字符串, attempts, lastError }] */
  @ReactMethod
  fun outboxList(promise: Promise) = run(promise, "MIRROR_OUTBOX_FAILED") { db ->
    val out = JSONArray()
    db.rawQuery("SELECT seq, op, attempts, last_error FROM outbox ORDER BY seq", null).use { c ->
      while (c.moveToNext()) {
        out.put(
          JSONObject()
            .put("seq", c.getLong(0))
            .put("op", c.getString(1))
            .put("attempts", c.getInt(2))
            .put("lastError", c.getString(3)),
        )
      }
    }
    out.toString()
  }

  @ReactMethod
  fun outboxRemove(seq: Double, promise: Promise) = run(promise, "MIRROR_OUTBOX_FAILED") { db ->
    db.delete("outbox", "seq = ?", arrayOf(seq.toLong().toString()))
  }

  @ReactMethod
  fun outboxFail(seq: Double, error: String, promise: Promise) = run(promise, "MIRROR_OUTBOX_FAILED") { db ->
    db.execSQL(
      "UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE seq = ?",
      arrayOf<Any>(error, seq.toLong()),
    )
    true
  }

  /** 页数、占多少字节（感知层里显示用） */
  @ReactMethod
  fun stats(promise: Promise) = run(promise, "MIRROR_STATS_FAILED") { db ->
    db.rawQuery(
      "SELECT COUNT(*), COALESCE(SUM(LENGTH(meta) + LENGTH(content) + LENGTH(extract)), 0) FROM pages",
      null,
    ).use { c ->
      c.moveToFirst()
      "{\"pages\":${c.getLong(0)},\"bytes\":${c.getLong(1)}}"
    }
  }

  private class Helper(context: Context) : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION) {
    override fun onCreate(db: SQLiteDatabase) {
      db.execSQL(
        """CREATE TABLE pages (
             id TEXT PRIMARY KEY,
             updated_at TEXT NOT NULL,
             title TEXT NOT NULL DEFAULT '',
             meta TEXT NOT NULL,
             content TEXT NOT NULL DEFAULT '[]',
             content_text TEXT NOT NULL DEFAULT '',
             extract TEXT NOT NULL DEFAULT '{}'
           )""",
      )
      db.execSQL("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      db.execSQL(
        """CREATE TABLE outbox (
             seq INTEGER PRIMARY KEY AUTOINCREMENT,
             op TEXT NOT NULL,
             created_at INTEGER NOT NULL,
             attempts INTEGER NOT NULL DEFAULT 0,
             last_error TEXT NOT NULL DEFAULT ''
           )""",
      )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}
  }

  companion object {
    private const val DB_NAME = "notes_mirror.db"
    private const val DB_VERSION = 1
  }
}
