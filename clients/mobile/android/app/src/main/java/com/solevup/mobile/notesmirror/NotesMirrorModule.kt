package com.solevup.mobile.notesmirror

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors

/**
 * 手机上的笔记库（库文件 notes_mirror.db，名字沿用早先「镜像」的叫法）。
 *   手机里的笔记网页和 Fairy 的笔记工具都读写这一份；它和电脑上的笔记实时对齐：手机上的改动先写这里、马上推给电脑，
 *   电脑上的改动拉下来，两边都改了同一页时在 JS 里按块三方合并（规则在 src/lib/notes/notes-sync.ts 文件头）。
 *   这一层只管存取，不解释正文：meta / content / extract 都是 JS 那边序列化好的 JSON 字符串，原样存、原样拼回去。
 *   附件（图片）另外存文件：filesDir/notes-assets/，表 assets 记着每个文件对应哪个地址、多大、上次什么时候用过；
 *   超过上限按最久没用的删，pinned（手机上新加、还没传到电脑的）不删。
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

  @ReactMethod
  fun deleteKv(key: String, promise: Promise) = run(promise, "MIRROR_KV_FAILED") { db ->
    db.delete("kv", "key = ?", arrayOf(key)) > 0
  }

  // ── 附件缓存：key 是网页里的请求地址（/api/notes/assets/xxx.png、/api/bilibili/cover?url=…）──

  private val assetDir by lazy { File(ctx.applicationContext.filesDir, "notes-assets").apply { mkdirs() } }

  private fun fileNameOf(key: String): String {
    val digest = MessageDigest.getInstance("SHA-1").digest(key.toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }
  }

  /** 一个附件：{ mime, data: base64 }；没有是 null。读到就记一下用过的时间 */
  @ReactMethod
  fun assetGet(key: String, promise: Promise) = run(promise, "MIRROR_ASSET_FAILED") { db ->
    val row = db.rawQuery("SELECT file, mime FROM assets WHERE key = ?", arrayOf(key)).use { c ->
      if (c.moveToFirst()) Pair(c.getString(0), c.getString(1)) else null
    } ?: return@run null
    val file = File(assetDir, row.first)
    if (!file.exists()) {
      db.delete("assets", "key = ?", arrayOf(key))
      return@run null
    }
    db.execSQL("UPDATE assets SET used_at = ? WHERE key = ?", arrayOf<Any>(System.currentTimeMillis(), key))
    val data = Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
    JSONObject().put("mime", row.second).put("data", data).toString()
  }

  /** 存一个附件（base64）。pinned = 不许按上限删（手机上新加、还没传到电脑的）。存完超过上限就删最久没用的 */
  @ReactMethod
  fun assetPut(key: String, base64: String, mime: String, pinned: Boolean, promise: Promise) = run(promise, "MIRROR_ASSET_FAILED") { db ->
    val bytes = Base64.decode(base64, Base64.DEFAULT)
    val name = fileNameOf(key)
    File(assetDir, name).writeBytes(bytes)
    val keepPinned = db.rawQuery("SELECT pinned FROM assets WHERE key = ?", arrayOf(key)).use { c ->
      c.moveToFirst() && c.getInt(0) != 0
    }
    db.insertWithOnConflict(
      "assets", null,
      ContentValues().apply {
        put("key", key)
        put("file", name)
        put("mime", mime)
        put("size", bytes.size.toLong())
        put("used_at", System.currentTimeMillis())
        put("pinned", if (pinned || keepPinned) 1 else 0)
      },
      SQLiteDatabase.CONFLICT_REPLACE,
    )
    trimAssets(db)
    true
  }

  /** 传到电脑以后：可以按上限删了 */
  @ReactMethod
  fun assetUnpin(key: String, promise: Promise) = run(promise, "MIRROR_ASSET_FAILED") { db ->
    db.execSQL("UPDATE assets SET pinned = 0 WHERE key = ?", arrayOf<Any>(key))
    true
  }

  /** 缓存占了多少：{ count, bytes } */
  @ReactMethod
  fun assetStats(promise: Promise) = run(promise, "MIRROR_ASSET_FAILED") { db ->
    db.rawQuery("SELECT COUNT(*), COALESCE(SUM(size), 0) FROM assets", null).use { c ->
      c.moveToFirst()
      "{\"count\":${c.getLong(0)},\"bytes\":${c.getLong(1)}}"
    }
  }

  private fun trimAssets(db: SQLiteDatabase) {
    var total = db.rawQuery("SELECT COALESCE(SUM(size), 0) FROM assets", null).use { c -> c.moveToFirst(); c.getLong(0) }
    if (total <= ASSET_MAX_BYTES) return
    val doomed = mutableListOf<Pair<String, String>>()
    db.rawQuery("SELECT key, file, size FROM assets WHERE pinned = 0 ORDER BY used_at ASC", null).use { c ->
      while (c.moveToNext() && total > ASSET_TRIM_TO_BYTES) {
        doomed.add(Pair(c.getString(0), c.getString(1)))
        total -= c.getLong(2)
      }
    }
    for ((key, file) in doomed) {
      db.delete("assets", "key = ?", arrayOf(key))
      // 同一个文件可能被另一个地址用着（传到电脑后换了名字的那张）：没人用了才删文件
      val stillUsed = db.rawQuery("SELECT 1 FROM assets WHERE file = ? LIMIT 1", arrayOf(file)).use { it.moveToFirst() }
      if (!stillUsed) File(assetDir, file).delete()
    }
  }

  /** 把 from 这个地址的附件也挂到 to 上（手机上新加的图传到电脑后换了名字：两个地址都能读到同一个文件） */
  @ReactMethod
  fun assetAlias(from: String, to: String, promise: Promise) = run(promise, "MIRROR_ASSET_FAILED") { db ->
    val row = db.rawQuery("SELECT file, mime, size FROM assets WHERE key = ?", arrayOf(from)).use { c ->
      if (c.moveToFirst()) Triple(c.getString(0), c.getString(1), c.getLong(2)) else null
    } ?: return@run false
    db.insertWithOnConflict(
      "assets", null,
      ContentValues().apply {
        put("key", to)
        put("file", row.first)
        put("mime", row.second)
        put("size", row.third)
        put("used_at", System.currentTimeMillis())
        put("pinned", 0)
      },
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
      createAssets(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
      if (oldVersion < 2) createAssets(db)
    }

    private fun createAssets(db: SQLiteDatabase) {
      db.execSQL(
        """CREATE TABLE IF NOT EXISTS assets (
             key TEXT PRIMARY KEY,
             file TEXT NOT NULL,
             mime TEXT NOT NULL DEFAULT '',
             size INTEGER NOT NULL DEFAULT 0,
             used_at INTEGER NOT NULL DEFAULT 0,
             pinned INTEGER NOT NULL DEFAULT 0
           )""",
      )
      db.execSQL("CREATE INDEX IF NOT EXISTS idx_assets_used ON assets(used_at)")
    }
  }

  companion object {
    private const val DB_NAME = "notes_mirror.db"
    private const val DB_VERSION = 2
    /** 附件缓存上限：超了删到 TRIM_TO 以下 */
    private const val ASSET_MAX_BYTES = 300L * 1024 * 1024
    private const val ASSET_TRIM_TO_BYTES = 240L * 1024 * 1024
  }
}
