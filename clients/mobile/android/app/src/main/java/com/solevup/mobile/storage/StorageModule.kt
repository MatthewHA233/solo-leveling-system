package com.solevup.mobile.storage

import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.os.StatFs
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.solevup.mobile.solevupdb.SolevupDb
import com.solevup.mobile.syncclient.SyncClient
import com.solevup.mobile.videos.VideoDownloads
import java.io.File
import java.nio.file.Files
import java.util.concurrent.Executors

/**
 * 存储空间（Fairy 设置 → 存储空间，界面在 src/components/fairy/StorageSection.tsx）：
 *   · report：各类数据占多少、手机还剩多少（桌面端同样的一页是 src-tauri/src/storage.rs）
 *       数据库 = databases/ 里的库（笔记镜像 notes_mirror.db 算笔记）；聊天图片 = filesDir/chat-images；
 *       聊天录音 = filesDir/audio；笔记 = filesDir/notes-assets（图片缓存）+ notes_mirror.db；
 *       视频 = filesDir/videos（从电脑挑着下到手机的，videos/VideoSync.kt）；
 *       其他 = 更新安装包（外部私有目录 updates/）、缓存、其余（监督规则快照、Fairy 工作区、WebView 数据、设置……）
 *   · 按会话清理聊天图片和录音、取回：规则在 ChatMedia.kt 文件头（和桌面端 chat_media.rs 一样，改要一起改）
 *   · 每一类往下的文件列表、没人用的文件、按时间清理、勾选删除、清空笔记图片缓存：规则在 StorageFiles.kt 文件头
 *     （和桌面端 storage_files.rs 一样，改要一起改）
 * 遍历文件夹和删文件都在后台线程，不卡界面。
 */
class StorageModule(private val ctx: ReactApplicationContext) : ReactContextBaseJavaModule(ctx) {

  override fun getName(): String = "Storage"

  private val db: SolevupDb get() = SolevupDb.shared(ctx)
  private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-storage") }
  private val puller = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-storage-pull") }

  private fun run(promise: Promise, code: String, block: () -> Any?) {
    worker.execute {
      try {
        promise.resolve(block())
      } catch (t: Throwable) {
        promise.reject(code, t.message ?: t.toString(), t)
      }
    }
  }

  // ── 占用 ──

  private class Sum { var bytes = 0L; var files = 0 }

  /** 不跟符号链接（老系统上 dataDir/lib 是指向安装目录的链接） */
  private fun walk(root: File?, onFile: (File, Long) -> Unit) {
    if (root == null || !root.exists()) return
    val stack = ArrayDeque<File>()
    stack.add(root)
    while (stack.isNotEmpty()) {
      val dir = stack.removeLast()
      val children = dir.listFiles() ?: continue
      for (f in children) {
        if (Files.isSymbolicLink(f.toPath())) continue
        if (f.isDirectory) stack.add(f) else onFile(f, f.length())
      }
    }
  }

  private fun under(f: File, dir: File?): Boolean =
    dir != null && (f.path == dir.path || f.path.startsWith(dir.path + File.separator))

  @ReactMethod
  fun report(promise: Promise) = run(promise, "REPORT_FAILED") {
    val filesDir = ctx.filesDir
    val dbDir = ctx.getDatabasePath("solevup.db").parentFile
    val imagesDir = db.chatImageDir
    val audioDir = db.chatAudioDir
    val notesAssets = File(filesDir, "notes-assets")
    val videos = File(filesDir, "videos")
    val cacheDirs = listOfNotNull(ctx.cacheDir, ctx.codeCacheDir)
    val sums = linkedMapOf(
      "database" to Sum(), "chatImages" to Sum(), "chatAudio" to Sum(), "notesCache" to Sum(), "notesDb" to Sum(), "videos" to Sum(),
      "updates" to Sum(), "cache" to Sum(), "rest" to Sum(),
    )
    fun add(key: String, size: Long) {
      val s = sums.getValue(key)
      s.bytes += size
      s.files += 1
    }
    walk(ctx.dataDir) { f, size ->
      val key = when {
        under(f, imagesDir) -> "chatImages"
        under(f, audioDir) -> "chatAudio"
        under(f, notesAssets) -> "notesCache"
        under(f, videos) -> "videos"
        under(f, dbDir) -> if (f.name.startsWith("notes_mirror.db")) "notesDb" else "database"
        cacheDirs.any { under(f, it) } -> "cache"
        else -> "rest"
      }
      add(key, size)
    }
    val external = ctx.getExternalFilesDir(null)
    val updates = external?.let { File(it, "updates") }
    walk(external) { f, size -> add(if (under(f, updates)) "updates" else "rest", size) }
    walk(ctx.externalCacheDir) { _, size -> add("cache", size) }

    val categories = Arguments.createArray()
    fun category(key: String, label: String, s: Sum, note: String?, parts: List<Pair<String, Sum>>? = null) {
      categories.pushMap(Arguments.createMap().apply {
        putString("key", key)
        putString("label", label)
        putDouble("bytes", s.bytes.toDouble())
        putInt("files", s.files)
        if (note != null) putString("note", note) else putNull("note")
        if (parts != null) {
          putArray("parts", Arguments.createArray().apply {
            for ((l, p) in parts) pushMap(Arguments.createMap().apply {
              putString("label", l)
              putDouble("bytes", p.bytes.toDouble())
            })
          })
        }
      })
    }
    category("database", "数据库", sums.getValue("database"), "昼夜表、聊天记录、模型用量、感知记录")
    category("chatImages", "聊天图片", sums.getValue("chatImages"), null)
    category("chatAudio", "聊天录音", sums.getValue("chatAudio"), null)
    val notes = Sum().apply {
      for (k in listOf("notesCache", "notesDb")) {
        bytes += sums.getValue(k).bytes
        files += sums.getValue(k).files
      }
    }
    category(
      "notes", "笔记", notes, "从电脑同步来的笔记副本，和看过的笔记图片的缓存（最多 300 MB）",
      listOf("图片缓存" to sums.getValue("notesCache"), "笔记副本" to sums.getValue("notesDb")),
    )
    category("videos", "视频", sums.getValue("videos"), "从电脑挑着下到手机的视频")
    val other = Sum().apply {
      for (k in listOf("updates", "cache", "rest")) {
        bytes += sums.getValue(k).bytes
        files += sums.getValue(k).files
      }
    }
    category(
      "other", "其他", other, null,
      listOf("更新安装包" to sums.getValue("updates"), "缓存" to sums.getValue("cache"), "其余" to sums.getValue("rest")),
    )
    val total = sums.values.sumOf { it.bytes }
    val stat = StatFs(filesDir.path)
    Arguments.createMap().apply {
      putDouble("total", total.toDouble())
      putMap("disk", Arguments.createMap().apply {
        putDouble("free", stat.availableBytes.toDouble())
        putDouble("total", stat.totalBytes.toDouble())
      })
      putArray("categories", categories)
    }
  }

  // ── 按会话 ──

  private fun usageMap(u: ChatMedia.Usage, into: WritableMap) {
    into.putInt("imageCount", u.imageCount)
    into.putDouble("imageBytes", u.imageBytes.toDouble())
    into.putInt("audioCount", u.audioCount)
    into.putDouble("audioBytes", u.audioBytes.toDouble())
  }

  private fun orphans(): List<ChatMedia.Orphan> = ChatMedia.orphanFiles(
    db.chatImageDir, db.chatAudioDir, db.chatImageIds(), db.chatAudioPaths().toSet(),
    System.currentTimeMillis(), ChatMedia.ORPHAN_GRACE_MS,
  )

  @ReactMethod
  fun chatMediaSessions(promise: Promise) = run(promise, "SESSIONS_FAILED") {
    val clearedImages = ChatMediaStore.cleared(db, ChatMedia.KIND_IMAGE)
    val clearedAudio = ChatMediaStore.cleared(db, ChatMedia.KIND_AUDIO)
    data class Row(val s: ChatMediaStore.SessionRefs, val usage: ChatMedia.Usage, val cleared: Int)
    val rows = ChatMediaStore.sessions(db).mapNotNull { s ->
      val usage = ChatMedia.usage(db.chatImageDir, db.chatAudioDir, s.refs)
      val cleared = s.refs.images.count { it in clearedImages } + s.refs.audio.count { it in clearedAudio }
      if (usage.bytes > 0 || cleared > 0) Row(s, usage, cleared) else null
    }.sortedWith(
      compareByDescending<Row> { it.usage.bytes }.thenByDescending { it.cleared }.thenByDescending { it.s.updatedAt }
    )
    var orphan = ChatMedia.Usage()
    for (o in orphans()) {
      orphan = if (o.isImage) orphan.copy(imageCount = orphan.imageCount + 1, imageBytes = orphan.imageBytes + o.bytes)
      else orphan.copy(audioCount = orphan.audioCount + 1, audioBytes = orphan.audioBytes + o.bytes)
    }
    Arguments.createMap().apply {
      putArray("sessions", Arguments.createArray().apply {
        for (r in rows) pushMap(Arguments.createMap().apply {
          putString("sessionId", r.s.sessionId)
          putString("title", r.s.title.ifBlank { "（没有标题）" })
          putString("updatedAt", r.s.updatedAt)
          usageMap(r.usage, this)
          putInt("cleared", r.cleared)
        })
      })
      putMap("orphans", Arguments.createMap().apply { usageMap(orphan, this) })
    }
  }

  /** 清掉一个会话在这台手机上的图片和录音；sessionId 为空 = 删掉的会话留下的 */
  @ReactMethod
  fun cleanSession(sessionId: String, promise: Promise) = run(promise, "CLEAN_FAILED") {
    val result = if (sessionId.isEmpty()) {
      var files = 0
      var bytes = 0L
      for (o in orphans()) {
        if (o.file.delete()) {
          files++
          bytes += o.bytes
          val parent = o.file.parentFile
          if (!o.isImage && parent != null && parent != db.chatAudioDir) parent.delete()
        }
      }
      ChatMedia.CleanResult(files, bytes)
    } else {
      val refs = ChatMediaStore.sessionRefs(db, sessionId)
      // 先记再删：删到一半断了，下一轮同步也不会把删掉的拉回来
      ChatMediaStore.mark(db, sessionId, refs)
      ChatMedia.deleteFiles(db.chatImageDir, db.chatAudioDir, refs)
    }
    Arguments.createMap().apply {
      putInt("files", result.files)
      putDouble("bytes", result.bytes.toDouble())
    }
  }

  /** 把一个会话清掉的文件取回来：拿掉清理记录，马上去各台已链接的设备拉。返回拿掉了几条 */
  @ReactMethod
  fun restoreSession(sessionId: String, promise: Promise) = run(promise, "RESTORE_FAILED") {
    val refs = ChatMediaStore.sessionRefs(db, sessionId)
    val n = ChatMediaStore.unmark(db, refs)
    if (n > 0) {
      for (link in db.listLinkedDevices()) {
        puller.execute {
          val images = try { SyncClient.pullChatImagesFrom(db, link.lastBase, link.authToken, link.deviceId) } catch (_: Throwable) { 0 }
          val audio = try { SyncClient.pullChatAudioFrom(db, link.lastBase, link.authToken, link.deviceId) } catch (_: Throwable) { 0 }
          if (images > 0 || audio > 0) emitArrived(images, audio)
        }
      }
    }
    n
  }

  /** 点占位取回一个文件：kind = image / audio，key = 图片 id / 录音相对路径 */
  @ReactMethod
  fun fetchBack(kind: String, key: String, promise: Promise) {
    puller.execute {
      try {
        val links = db.listLinkedDevices()
        if (links.isEmpty()) {
          promise.resolve(outcome(false, "还没有配对的设备"))
          return@execute
        }
        var reached = false
        for (link in links) {
          val got = try {
            SyncClient.fetchOneChatFile(db, link.lastBase, link.authToken, kind, key)
          } catch (_: Throwable) {
            continue
          }
          if (got) {
            val refs = if (kind == ChatMedia.KIND_IMAGE) ChatMedia.Refs(listOf(key), emptyList()) else ChatMedia.Refs(emptyList(), listOf(key))
            ChatMediaStore.unmark(db, refs)
            emitArrived(if (kind == ChatMedia.KIND_IMAGE) 1 else 0, if (kind == ChatMedia.KIND_AUDIO) 1 else 0)
            promise.resolve(outcome(true, null))
            return@execute
          }
          reached = true
        }
        promise.resolve(outcome(false, if (reached) "别的设备上也没有了" else "连不上别的设备"))
      } catch (t: Throwable) {
        promise.reject("FETCH_BACK_FAILED", t.message ?: t.toString(), t)
      }
    }
  }

  // ── 每一类往下的文件（规则在 StorageFiles.kt 文件头）──

  private val notesAssetsDir: File get() = File(ctx.filesDir, "notes-assets")
  private val notesMirrorFile: File get() = ctx.getDatabasePath("notes_mirror.db")

  /** 笔记库另开一个短连接读写（NotesMirrorModule 自己那个连接是私有的）；库还没建时是 null */
  private fun <T> withNotesMirror(writable: Boolean, block: (SQLiteDatabase) -> T): T? {
    val f = notesMirrorFile
    if (!f.exists()) return null
    val flags = if (writable) SQLiteDatabase.OPEN_READWRITE else SQLiteDatabase.OPEN_READONLY
    return SQLiteDatabase.openDatabase(f.path, null, flags).use(block)
  }

  private fun cacheRows(): List<StorageFiles.CacheRow>? = try {
    withNotesMirror(false) { d ->
      val out = ArrayList<StorageFiles.CacheRow>()
      d.rawQuery("SELECT key, file, size, used_at, pinned FROM assets", null).use { c ->
        while (c.moveToNext()) {
          out.add(StorageFiles.CacheRow(c.getString(0), c.getString(1), c.getLong(2), c.getLong(3), c.getInt(4) != 0))
        }
      }
      out
    } ?: emptyList<StorageFiles.CacheRow>().takeIf { notesAssetsDir.listFiles().isNullOrEmpty() }
  } catch (_: Throwable) {
    null
  }

  /** 附件文件名 → 用到它的页面标题 */
  private fun pageTitles(): Map<String, String> = try {
    withNotesMirror(false) { d ->
      val out = HashMap<String, String>()
      val names = HashSet<String>()
      d.rawQuery("SELECT title, meta, content FROM pages", null).use { c ->
        while (c.moveToNext()) {
          names.clear()
          StorageFiles.assetNamesIn(c.getString(1) ?: "", names)
          StorageFiles.assetNamesIn(c.getString(2) ?: "", names)
          val title = c.getString(0) ?: ""
          for (n in names) out.putIfAbsent(n, title)
        }
      }
      out
    } ?: emptyMap()
  } catch (_: Throwable) {
    emptyMap()
  }

  private fun installedVersionCode(): Long =
    ctx.packageManager.getPackageInfo(ctx.packageName, 0).longVersionCode

  private fun listOther(now: Long): List<StorageFiles.Entry> {
    val out = ArrayList<StorageFiles.Entry>()
    val cat = StorageFiles.CAT_OTHER
    // 更新安装包
    val updates = ctx.getExternalFilesDir(null)?.let { File(it, "updates") }
    val installed = installedVersionCode()
    for (f in updates?.listFiles() ?: emptyArray()) {
      if (!f.isFile) continue
      val e = StorageFiles.Entry(cat, "updates/${f.name}", f.name, f.length(), f.lastModified(), paths = listOf(f))
      if (StorageFiles.isTempName(f.name)) {
        out.add(if (now - e.time >= StorageFiles.TEMP_GRACE_MS) e.orphan("没下完的更新安装包") else e.owned("app", null, "正在下的更新安装包").lock("正在下"))
        continue
      }
      @Suppress("DEPRECATION")
      val info = ctx.packageManager.getPackageArchiveInfo(f.path, PackageManager.GET_META_DATA)
      val version = info?.versionName?.let { " $it" }.orEmpty()
      out.add(
        if (StorageFiles.isLeftoverApk(info?.longVersionCode, installed)) e.orphan("已经装上的更新安装包$version")
        else e.owned("app", null, "下好还没装的更新安装包$version"),
      )
    }
    // 缓存（整组删里面的东西）
    out.add(
      StorageFiles.groupEntry(cat, "group:cache", "缓存", listOfNotNull(ctx.cacheDir, ctx.codeCacheDir, ctx.externalCacheDir))
        .owned("cache", null, "缓存，删了会自己再生成"),
    )
    // filesDir 第一层里不归前几类的
    val skipFiles = setOf("chat-images", "audio", "notes-assets", "videos")
    for (f in ctx.filesDir.listFiles() ?: emptyArray()) {
      if (f.name in skipFiles || Files.isSymbolicLink(f.toPath())) continue
      out.add(
        when {
          f.isDirectory -> StorageFiles.groupEntry(cat, "group:files/${f.name}", "${f.name}/", listOf(f)).owned("app", null, "应用要用的文件夹").lock("应用要用")
          StorageFiles.isTempName(f.name) -> {
            val e = StorageFiles.Entry(cat, "files/${f.name}", f.name, f.length(), f.lastModified(), paths = listOf(f))
            if (now - e.time >= StorageFiles.TEMP_GRACE_MS) e.orphan("没写完的临时文件") else e.owned("app", null, "刚写进来的文件").lock("刚写进来，过一阵再看")
          }
          else -> StorageFiles.Entry(cat, "files/${f.name}", f.name, f.length(), f.lastModified(), paths = listOf(f)).owned("app", null, "应用要用的文件").lock("应用要用")
        },
      )
    }
    // 应用目录第一层里别的（WebView 数据、设置……），外部私有目录里除了更新包的
    val skipData = setOf("files", "cache", "code_cache", "databases", "lib")
    for (f in ctx.dataDir.listFiles() ?: emptyArray()) {
      if (f.name in skipData || Files.isSymbolicLink(f.toPath())) continue
      out.add(StorageFiles.groupEntry(cat, "group:data/${f.name}", "${f.name}/", listOf(f)).owned("app", null, "应用要用的文件夹").lock("应用要用"))
    }
    for (f in ctx.getExternalFilesDir(null)?.listFiles() ?: emptyArray()) {
      if (f.name == "updates") continue
      out.add(StorageFiles.groupEntry(cat, "group:external/${f.name}", "${f.name}/", listOf(f)).owned("app", null, "应用要用的文件").lock("应用要用"))
    }
    return out.filter { it.bytes > 0 || it.files > 0 || it.key == "group:cache" }
  }

  private fun dbFiles(): List<File> = ctx.getDatabasePath("solevup.db").parentFile?.listFiles()?.filter { it.isFile } ?: emptyList()

  private fun collect(categories: List<String>): List<StorageFiles.Entry> {
    val now = System.currentTimeMillis()
    val out = ArrayList<StorageFiles.Entry>()
    val chat = if (StorageFiles.CAT_CHAT_IMAGES in categories || StorageFiles.CAT_CHAT_AUDIO in categories) ChatMediaStore.owners(db) else null
    for (c in categories) {
      when (c) {
        StorageFiles.CAT_CHAT_IMAGES -> out.addAll(StorageFiles.listChatImages(db.chatImageDir, chat!!, now))
        StorageFiles.CAT_CHAT_AUDIO -> out.addAll(StorageFiles.listChatAudio(db.chatAudioDir, chat!!, now))
        StorageFiles.CAT_NOTES -> {
          out.addAll(StorageFiles.listNotesCache(notesAssetsDir, cacheRows(), pageTitles(), now))
          for (f in dbFiles().filter { it.name.startsWith("notes_mirror.db") }) {
            out.add(
              StorageFiles.Entry(c, "db/${f.name}", f.name, f.length(), f.lastModified(), paths = listOf(f))
                .owned("app", null, "从电脑同步来的笔记副本").lock("笔记副本不在这里删"),
            )
          }
        }
        // 从电脑挑着下到手机的视频 + 电脑上有、手机上没有的（here / peer 标在哪台设备上，规则在 videos/VideoSync.kt）
        StorageFiles.CAT_VIDEOS -> out.addAll(VideoDownloads.storageEntries(ctx))
        StorageFiles.CAT_DATABASE -> for (f in dbFiles().filterNot { it.name.startsWith("notes_mirror.db") }) {
          out.add(
            StorageFiles.Entry(c, f.name, f.name, f.length(), f.lastModified(), paths = listOf(f))
              .owned("app", null, "数据库：昼夜表、聊天、设置都在里面").lock("数据库不能在这里删"),
          )
        }
        StorageFiles.CAT_OTHER -> out.addAll(listOther(now))
      }
    }
    return out
  }

  private fun entryMap(e: StorageFiles.Entry): WritableMap = Arguments.createMap().apply {
    putString("category", e.category)
    putString("key", e.key)
    putString("name", e.name)
    putDouble("bytes", e.bytes.toDouble())
    putInt("files", e.files)
    putDouble("time", e.time.toDouble())
    putString("owner", e.owner)
    putString("ownerKind", e.ownerKind)
    if (e.ownerId != null) putString("ownerId", e.ownerId) else putNull("ownerId")
    putBoolean("orphan", e.orphan)
    if (e.locked != null) putString("locked", e.locked) else putNull("locked")
    putBoolean("here", e.here)
    if (e.peer != null) putBoolean("peer", e.peer) else putNull("peer")
  }

  private fun selection(files: List<StorageFiles.Entry>): WritableMap = Arguments.createMap().apply {
    putArray("files", Arguments.createArray().apply { files.forEach { pushMap(entryMap(it)) } })
    putInt("count", files.size)
    putDouble("bytes", files.sumOf { it.bytes }.toDouble())
  }

  private fun known(category: String): String =
    StorageFiles.ALL.firstOrNull { it == category } ?: throw IllegalArgumentException("没有「$category」这一类")

  @ReactMethod
  fun listFiles(category: String, promise: Promise) = run(promise, "LIST_FAILED") {
    Arguments.createArray().apply { collect(listOf(known(category))).forEach { pushMap(entryMap(it)) } }
  }

  @ReactMethod
  fun listOrphans(promise: Promise) = run(promise, "LIST_FAILED") {
    val cats = listOf(StorageFiles.CAT_CHAT_IMAGES, StorageFiles.CAT_CHAT_AUDIO, StorageFiles.CAT_NOTES, StorageFiles.CAT_OTHER)
    selection(collect(cats).filter { it.orphan && it.locked == null })
  }

  @ReactMethod
  fun previewOld(category: String, days: Int, promise: Promise) = run(promise, "PREVIEW_FAILED") {
    val files = collect(listOf(known(category)))
    selection(StorageFiles.olderThan(files, System.currentTimeMillis() - days * StorageFiles.DAY_MS))
  }

  /** 删勾选的：items = [{ category, key }]，按 key 在重新列出来的清单里找，找不到或不能删的跳过 */
  @ReactMethod
  fun deleteFiles(items: ReadableArray, promise: Promise) = run(promise, "DELETE_FAILED") {
    val wanted = LinkedHashSet<Pair<String, String>>()
    for (i in 0 until items.size()) {
      val m = items.getMap(i) ?: continue
      wanted.add(known(m.getString("category") ?: "") to (m.getString("key") ?: ""))
    }
    val current = collect(wanted.map { it.first }.distinct()).associateBy { it.category to it.key }
    val doomed = ArrayList<StorageFiles.Entry>()
    var skipped = 0
    for (w in wanted) {
      val e = current[w]
      if (e == null || e.locked != null) skipped++ else doomed.add(e)
    }
    deleteEntries(doomed, skipped)
  }

  /** 清空笔记图片缓存：还没传到电脑的（pinned）不删。返回删了多少、留下几张 */
  @ReactMethod
  fun clearNotesCache(promise: Promise) = run(promise, "CLEAR_FAILED") {
    val all = collect(listOf(StorageFiles.CAT_NOTES)).filter { it.ownerKind == "cache" || it.orphan }
    val kept = all.count { it.locked != null }
    deleteEntries(all.filter { it.locked == null }, 0).apply { putInt("kept", kept) }
  }

  private fun deleteEntries(doomed: List<StorageFiles.Entry>, skippedBefore: Int): WritableMap {
    var skipped = skippedBefore
    // 聊天文件有消息引用的先记下来：删到一半断了，下一轮同步也不会拉回来
    val marks = doomed.mapNotNull { e ->
      when (e.category) {
        StorageFiles.CAT_CHAT_IMAGES ->
          if (e.key.endsWith(".jpg")) Triple(ChatMedia.KIND_IMAGE, e.key.removeSuffix(".jpg"), e.ownerId) else null
        StorageFiles.CAT_CHAT_AUDIO -> Triple(ChatMedia.KIND_AUDIO, e.key, e.ownerId)
        else -> null
      }
    }
    val sessions = Arguments.createArray()
    val audio = Arguments.createArray()
    for ((session, refs) in StorageFiles.planMarks(marks)) {
      ChatMediaStore.mark(db, session, refs)
      sessions.pushString(session)
      refs.audio.forEach { audio.pushString(it) }
    }
    // 笔记缓存：先去掉缓存表里的记录；这时候又被标成还没传的（pinned）就不删
    val cacheFiles = doomed.filter { it.category == StorageFiles.CAT_NOTES && it.cacheKeys.isNotEmpty() }.map { it.key }.toSet()
    val blocked = HashSet<String>()
    if (cacheFiles.isNotEmpty()) {
      withNotesMirror(true) { d ->
        for (file in cacheFiles) {
          val pinned = d.rawQuery("SELECT 1 FROM assets WHERE file = ? AND pinned != 0 LIMIT 1", arrayOf(file)).use { it.moveToFirst() }
          if (pinned) blocked.add(file) else d.delete("assets", "file = ?", arrayOf(file))
        }
      } ?: blocked.addAll(cacheFiles)
    }
    var files = 0
    var bytes = 0L
    for (e in doomed) {
      if (e.category == StorageFiles.CAT_NOTES && e.key in blocked) {
        skipped++
        continue
      }
      if (e.category == StorageFiles.CAT_VIDEOS) {
        // 删手机上这份 = 不再下到手机，下完的和没下完的一起删；电脑上的不动
        val freed = VideoDownloads.removeLocal(ctx, e.key)
        if (freed > 0) {
          files += e.paths.size.coerceAtLeast(1)
          bytes += freed
        } else {
          skipped++
        }
        continue
      }
      if (e.key.startsWith("group:")) {
        // 一组：删里面的东西，文件夹本身留着
        var ok = true
        for (root in e.paths) root.listFiles()?.forEach { if (!it.deleteRecursively()) ok = false }
        val left = StorageFiles.totals(e.paths)
        files += (e.files - left.second).coerceAtLeast(0)
        bytes += (e.bytes - left.first).coerceAtLeast(0)
        if (!ok) skipped++
        continue
      }
      val f = e.paths.firstOrNull()
      if (f != null && f.delete()) {
        files++
        bytes += e.bytes
        if (e.category == StorageFiles.CAT_CHAT_AUDIO) {
          val parent = f.parentFile
          if (parent != null && parent != db.chatAudioDir) parent.delete() // 不空就删不掉，正好
        }
      } else {
        skipped++
      }
    }
    return Arguments.createMap().apply {
      putInt("files", files)
      putDouble("bytes", bytes.toDouble())
      putInt("skipped", skipped)
      putArray("sessions", sessions)
      putArray("audio", audio)
    }
  }

  private fun outcome(ok: Boolean, reason: String?) = Arguments.createMap().apply {
    putBoolean("ok", ok)
    if (reason != null) putString("reason", reason) else putNull("reason")
  }

  /** 和同步拉到文件时一样的事件：占位的图片、不在本机的语音收到后会再试（ImageAttachments.tsx、useAudioPlayback.ts） */
  private fun emitArrived(images: Int, audio: Int) {
    if (!ctx.hasActiveReactInstance()) return
    val payload = Arguments.createMap().apply {
      putString("source", "storage")
      putMap("changed", Arguments.createMap().apply {
        putInt("chatImages", images)
        putInt("chatAudio", audio)
      })
    }
    ctx.runOnJSQueueThread {
      try {
        ctx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit("SolevupDbChanged", payload)
      } catch (_: Throwable) {
      }
    }
  }
}
