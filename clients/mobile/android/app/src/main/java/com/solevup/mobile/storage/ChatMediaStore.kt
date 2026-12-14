package com.solevup.mobile.storage

import android.database.sqlite.SQLiteDatabase
import com.solevup.mobile.solevupdb.SolevupDb

/**
 * 本机的聊天文件清理记录（表 chat_media_cleared，只在这台设备上、不进同步）和按会话读引用。
 * 规则见 ChatMedia.kt 文件头（desktop chat_media.rs 同一份，改要一起改）。
 */
object ChatMediaStore {
  /** SolevupDb.onOpen 里调，和别的新表一样每次打开时补建 */
  fun ensureTable(db: SQLiteDatabase) {
    db.execSQL(
      """CREATE TABLE IF NOT EXISTS chat_media_cleared (
           kind TEXT NOT NULL,
           key TEXT NOT NULL,
           session_id TEXT,
           cleared_at TEXT NOT NULL,
           PRIMARY KEY (kind, key)
         )""".trimIndent()
    )
  }

  /** 本机清理过的（kind = image / audio） */
  fun cleared(db: SolevupDb, kind: String): Set<String> {
    val out = HashSet<String>()
    db.readableDatabase.rawQuery("SELECT key FROM chat_media_cleared WHERE kind = ?", arrayOf(kind)).use { c ->
      while (c.moveToNext()) out.add(c.getString(0))
    }
    return out
  }

  data class SessionRefs(val sessionId: String, val title: String, val updatedAt: String, val refs: ChatMedia.Refs)

  /** 还在的会话各自引用了哪些图片和录音（没有的会话不出现） */
  fun sessions(db: SolevupDb): List<SessionRefs> {
    val grouped = LinkedHashMap<String, Triple<String, String, MutableList<Pair<String?, String?>>>>()
    db.readableDatabase.rawQuery(
      """SELECT s.id, s.title, s.updated_at, m.content, m.audio_path
         FROM chat_sessions s JOIN chat_messages m ON m.session_id = s.id
         WHERE s.deleted_at IS NULL
           AND (m.content LIKE '[图片:%' OR (m.audio_path IS NOT NULL AND m.audio_path != ''))
         ORDER BY s.id, m.timestamp, m.rowid""".trimIndent(),
      null,
    ).use { c ->
      while (c.moveToNext()) {
        val id = c.getString(0)
        val entry = grouped.getOrPut(id) {
          Triple(if (c.isNull(1)) "" else c.getString(1), c.getString(2) ?: "", ArrayList())
        }
        entry.third.add((if (c.isNull(3)) null else c.getString(3)) to (if (c.isNull(4)) null else c.getString(4)))
      }
    }
    return grouped.mapNotNull { (id, v) ->
      val refs = ChatMedia.collect(v.third)
      if (refs.isEmpty) null else SessionRefs(id, v.first, v.second, refs)
    }
  }

  /** 每个聊天图片 / 录音最早出现在哪条消息（存储空间的文件列表说明「属于谁」用，规则见 StorageFiles.kt） */
  fun owners(db: SolevupDb): StorageFiles.ChatOwners {
    val images = HashMap<String, StorageFiles.ChatOwner>()
    val audio = HashMap<String, StorageFiles.ChatOwner>()
    db.readableDatabase.rawQuery(
      """SELECT m.session_id, COALESCE(s.title, ''), m.timestamp, m.content, m.audio_path
         FROM chat_messages m LEFT JOIN chat_sessions s ON s.id = m.session_id
         WHERE m.content LIKE '[图片:%' OR (m.audio_path IS NOT NULL AND m.audio_path != '')
         ORDER BY m.timestamp, m.rowid""".trimIndent(),
      null,
    ).use { c ->
      while (c.moveToNext()) {
        val content = if (c.isNull(3)) null else c.getString(3)
        val owner = StorageFiles.ChatOwner(
          sessionId = c.getString(0),
          label = StorageFiles.chatOwnerLabel(c.getString(1) ?: "", content),
          time = StorageFiles.parseTimeMs(c.getString(2) ?: ""),
        )
        for (id in ChatMedia.imageIdsIn(content)) images.putIfAbsent(id, owner)
        val path = if (c.isNull(4)) null else c.getString(4)
        if (path != null && com.solevup.mobile.sync.SyncProtocol.isChatAudioPath(path)) audio.putIfAbsent(path, owner)
      }
    }
    return StorageFiles.ChatOwners(images, audio)
  }

  fun sessionRefs(db: SolevupDb, sessionId: String): ChatMedia.Refs {
    val rows = ArrayList<Pair<String?, String?>>()
    db.readableDatabase.rawQuery(
      "SELECT content, audio_path FROM chat_messages WHERE session_id = ? ORDER BY timestamp, rowid",
      arrayOf(sessionId),
    ).use { c ->
      while (c.moveToNext()) rows.add((if (c.isNull(0)) null else c.getString(0)) to (if (c.isNull(1)) null else c.getString(1)))
    }
    return ChatMedia.collect(rows)
  }

  /** 记下清理过的：之后自动拉取跳过它们 */
  fun mark(db: SolevupDb, sessionId: String, refs: ChatMedia.Refs) {
    val w = db.writableDatabase
    val now = SolevupDb.nowIso()
    w.beginTransaction()
    try {
      for ((kind, keys) in listOf(ChatMedia.KIND_IMAGE to refs.images, ChatMedia.KIND_AUDIO to refs.audio)) {
        for (key in keys) {
          w.execSQL(
            "INSERT OR REPLACE INTO chat_media_cleared (kind, key, session_id, cleared_at) VALUES (?, ?, ?, ?)",
            arrayOf(kind, key, sessionId, now),
          )
        }
      }
      w.setTransactionSuccessful()
    } finally {
      w.endTransaction()
    }
  }

  /** 拿掉清理记录（取回）；返回拿掉了几条 */
  fun unmark(db: SolevupDb, refs: ChatMedia.Refs): Int {
    val w = db.writableDatabase
    var n = 0
    for ((kind, keys) in listOf(ChatMedia.KIND_IMAGE to refs.images, ChatMedia.KIND_AUDIO to refs.audio)) {
      for (key in keys) n += w.delete("chat_media_cleared", "kind = ? AND key = ?", arrayOf(kind, key))
    }
    return n
  }
}
