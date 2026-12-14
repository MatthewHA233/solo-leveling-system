package com.solevup.mobile.storage

import com.solevup.mobile.sync.SyncProtocol
import java.io.File
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * 存储空间里每一类往下看到一个个文件：文件列表、没人用的文件、按时间清理、勾选删除（Fairy 设置 → 存储空间）。
 *
 * 规则两端各有一份，改要同时改（desktop src-tauri/src/storage_files.rs；界面手机端 src/components/fairy/StorageSection.tsx，
 * 桌面端 components/settings/StorageSettings.tsx、StorageFileBrowser.tsx）：
 *   · 一条 = category + key（删的时候用）+ name + bytes + files（一条可以是一组文件，比如缓存）+ time（毫秒）
 *     + owner（属于谁）+ orphan（没人用）+ locked（不能在这里删的原因）+ here / peer（这台设备上有没有、对端有没有）。
 *     time：聊天文件取消息的时间，笔记缓存取上次用到的时间，其余取文件的修改时间
 *   · 聊天图片 / 录音：owner = 会话标题 + 那条消息的开头。删 = 只删这台设备上的文件；有消息引用的先按会话记进
 *     chat_media_cleared（和按会话清理同一张表、同一套跳过规则，见 ChatMedia.kt），同步不会再拉回来
 *   · 没人用的（orphan）：
 *       聊天图片 / 录音没有任何消息引用、放了超过一天（刚选还没发的图、还没落库的录音不算）
 *       笔记附件：桌面端 = 没有任何页面的正文、封面、图标用到，放了超过一天；手机端 = 缓存目录里缓存表没有记录的文件（放了超过一小时）
 *       没写完的临时文件（.part / .tmp 等），放了超过一小时
 *       手机端：已经装上的更新安装包（版本不比现在装的新）
 *     界面上先列出来、给总数和大小，再一起删
 *   · 按时间清理：time 早于 N 天前、没有 locked 的。先给个数和大小，删的就是预览里那些
 *   · 删的时候按 key 在重新列出来的清单里找，找不到或 locked 的跳过（界面上看到的清单过时了也删不错）
 *   · 笔记附件：桌面端是原件，有页面在用的不能在这里删；手机端是缓存（filesDir/notes-assets，300 MB 封顶，
 *     NotesMirrorModule.kt），删了下次打开再从电脑取，手机上新加、还没传到电脑的（pinned）不能删
 *   · 视频：桌面端列出来，不在这里删（去 B 站面板删）；手机端是从电脑挑着下到手机的（filesDir/videos，
 *     规则在 videos/VideoSync.kt），条目 key = 视频 id，用 here / peer 标在哪台设备上；只在电脑上的不能删，
 *     删手机上这份 = 不再下到手机（电脑上的不动）。下完的、没下完的都不算没人用的
 *
 * 这里只放不碰安卓 API 的部分（JVM 单测在 app/src/test/.../storage/StorageFilesTest.kt）。
 */
object StorageFiles {
  const val DAY_MS = 24L * 3600L * 1000L
  const val ORPHAN_GRACE_MS = DAY_MS
  const val TEMP_GRACE_MS = 3600L * 1000L

  const val CAT_DATABASE = "database"
  const val CAT_CHAT_IMAGES = "chatImages"
  const val CAT_CHAT_AUDIO = "chatAudio"
  const val CAT_NOTES = "notes"
  const val CAT_VIDEOS = "videos"
  const val CAT_OTHER = "other"
  val ALL = listOf(CAT_DATABASE, CAT_CHAT_IMAGES, CAT_CHAT_AUDIO, CAT_NOTES, CAT_VIDEOS, CAT_OTHER)

  data class Entry(
    val category: String,
    val key: String,
    val name: String,
    val bytes: Long,
    val time: Long,
    val files: Int = 1,
    val owner: String = "",
    /** chat / note / video / app / cache / none */
    val ownerKind: String = "none",
    val ownerId: String? = null,
    val orphan: Boolean = false,
    val locked: String? = null,
    val here: Boolean = true,
    val peer: Boolean? = null,
    /** 删的时候删哪些（文件或文件夹）。文件夹只删里面的东西 */
    val paths: List<File> = emptyList(),
    /** 笔记缓存：这个文件在缓存表里对应哪些地址 */
    val cacheKeys: List<String> = emptyList(),
  ) {
    fun owned(kind: String, id: String?, label: String) = copy(ownerKind = kind, ownerId = id, owner = label)
    fun lock(reason: String) = copy(locked = reason)
    fun orphan(label: String) = copy(orphan = true, ownerKind = "none", owner = label)
  }

  // ── 纯函数（两端一样，改要一起改）──

  fun isTempName(name: String): Boolean {
    val n = name.lowercase()
    return listOf(".part", ".tmp", ".partial", ".crdownload", ".download").any { n.endsWith(it) }
  }

  private fun isHexOrDash(c: Char) = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F' || c == '-'
  private fun isAlnum(c: Char) = c in '0'..'9' || c in 'a'..'z' || c in 'A'..'Z'

  /** 文字里出现的笔记附件文件名（36 位 uuid + . + 1~8 位扩展名）。宁多勿少：扩展名后面还连着字母数字时，各种长度都算上 */
  fun assetNamesIn(text: String, out: MutableSet<String>) {
    for (i in 36 until text.length) {
      if (text[i] != '.') continue
      var ok = true
      for (k in i - 36 until i) if (!isHexOrDash(text[k])) { ok = false; break }
      if (!ok) continue
      var j = i + 1
      while (j < text.length && j - i - 1 < 8 && isAlnum(text[j])) j++
      for (end in (i + 2)..j) out.add(text.substring(i - 36, end).lowercase())
    }
  }

  fun snippet(content: String): String {
    val rest = if (content.startsWith("[图片:")) {
      val r = content.removePrefix("[图片:")
      val end = r.indexOf(']')
      if (end < 0) "" else r.substring(end + 1)
    } else content
    val text = rest.split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    val cps = text.codePointCount(0, text.length)
    if (cps <= 24) return text
    return text.substring(0, text.offsetByCodePoints(0, 24)) + "…"
  }

  fun chatOwnerLabel(title: String, content: String?): String {
    val t = title.trim().ifEmpty { "（没有标题）" }
    val s = content?.let { snippet(it) }.orEmpty()
    return if (s.isEmpty()) "「$t」" else "「$t」· $s"
  }

  private val LOCAL_FORMAT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss")

  /** 消息时间 → 毫秒。ISO（带时区）、本地「yyyy-MM-dd HH:mm:ss」、毫秒数都认 */
  fun parseTimeMs(ts: String): Long? {
    val s = ts.trim()
    runCatching { return OffsetDateTime.parse(s).toInstant().toEpochMilli() }
    runCatching { return LocalDateTime.parse(s, LOCAL_FORMAT).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli() }
    return s.toLongOrNull()
  }

  fun olderThan(files: List<Entry>, cutoffMs: Long): List<Entry> =
    files.filter { it.here && it.locked == null && it.time < cutoffMs }

  /** 要删的聊天文件里有消息引用的，按会话分好（删之前先记进 chat_media_cleared）。items = (kind, key, 会话 id) */
  fun planMarks(items: List<Triple<String, String, String?>>): List<Pair<String, ChatMedia.Refs>> {
    val bySession = sortedMapOf<String, Pair<LinkedHashSet<String>, LinkedHashSet<String>>>()
    for ((kind, key, session) in items) {
      if (session == null) continue
      val refs = bySession.getOrPut(session) { LinkedHashSet<String>() to LinkedHashSet() }
      if (kind == ChatMedia.KIND_IMAGE) refs.first.add(key) else refs.second.add(key)
    }
    return bySession.map { (s, r) -> s to ChatMedia.Refs(r.first.toList(), r.second.toList()) }
  }

  /** 更新安装包已经装上了（读不出版本的也算） */
  fun isLeftoverApk(apkVersionCode: Long?, installedVersionCode: Long): Boolean =
    apkVersionCode == null || apkVersionCode <= installedVersionCode

  // ── 列文件 ──

  data class ChatOwner(val sessionId: String, val label: String, val time: Long?)
  data class ChatOwners(val images: Map<String, ChatOwner>, val audio: Map<String, ChatOwner>)

  private fun stray(e: Entry, now: Long, temp: Boolean): Entry {
    val grace = if (temp) TEMP_GRACE_MS else ORPHAN_GRACE_MS
    return if (now - e.time >= grace) e.orphan(if (temp) "没写完的临时文件" else "不认识的文件，没有地方用到")
    else e.owned("app", null, "刚写进来的文件").lock("刚写进来，过一阵再看")
  }

  private fun fileEntry(category: String, key: String, f: File) =
    Entry(category, key, f.name, f.length(), f.lastModified(), paths = listOf(f))

  fun listChatImages(root: File, owners: ChatOwners, now: Long): List<Entry> =
    (root.listFiles() ?: emptyArray()).filter { it.isFile }.map { f ->
      val e = fileEntry(CAT_CHAT_IMAGES, f.name, f)
      val id = f.name.removeSuffix(".jpg").takeIf { f.name.endsWith(".jpg") && SyncProtocol.isChatImageId(it) }
      if (id == null) return@map stray(e, now, isTempName(f.name))
      val o = owners.images[id]
      when {
        o != null -> e.owned("chat", o.sessionId, o.label).copy(time = o.time ?: e.time)
        now - e.time >= ORPHAN_GRACE_MS -> e.orphan("没有消息用到（会话删掉了）")
        else -> e.owned("chat", null, "刚选的图，还没发出去")
      }
    }

  fun listChatAudio(root: File, owners: ChatOwners, now: Long): List<Entry> {
    val out = ArrayList<Entry>()
    for (dir in root.listFiles() ?: emptyArray()) {
      if (!dir.isDirectory) {
        out.add(stray(fileEntry(CAT_CHAT_AUDIO, dir.name, dir), now, isTempName(dir.name)))
        continue
      }
      for (f in dir.listFiles() ?: emptyArray()) {
        if (!f.isFile) continue
        val rel = "${dir.name}/${f.name}"
        val e = fileEntry(CAT_CHAT_AUDIO, rel, f)
        if (!SyncProtocol.isChatAudioPath(rel)) {
          out.add(stray(e, now, isTempName(f.name)))
          continue
        }
        val o = owners.audio[rel]
        out.add(
          when {
            o != null -> e.owned("chat", o.sessionId, o.label).copy(time = o.time ?: e.time)
            now - e.time >= ORPHAN_GRACE_MS -> e.orphan("没有消息用到（会话删掉了）")
            else -> e.owned("chat", null, "刚录的音，还没存进消息")
          },
        )
      }
    }
    return out
  }

  /** 笔记附件缓存表的一行（NotesMirrorModule.kt 表 assets） */
  data class CacheRow(val key: String, val file: String, val size: Long, val usedAt: Long, val pinned: Boolean)

  /** 缓存地址说的是哪一页 / 什么 */
  fun cacheOwnerLabel(keys: List<String>, pageTitles: Map<String, String>): String {
    for (k in keys) {
      val names = HashSet<String>()
      assetNamesIn(k, names)
      val title = names.firstNotNullOfOrNull { pageTitles[it] }
      if (title != null) return "「${title.trim().ifEmpty { "（没有标题）" }}」"
    }
    if (keys.any { it.startsWith("/api/bilibili/cover") }) return "B 站视频封面"
    if (keys.any { it.startsWith("/api/notes/assets/") }) return "笔记图片"
    return keys.firstOrNull() ?: "笔记图片"
  }

  /**
   * 手机上的笔记附件缓存。rows = null：读不到缓存表，全部先不让删。
   * pageTitles = 附件文件名 → 用到它的页面标题（从笔记库的正文里找）
   */
  fun listNotesCache(dir: File, rows: List<CacheRow>?, pageTitles: Map<String, String>, now: Long): List<Entry> {
    val byFile = rows?.groupBy { it.file }
    return (dir.listFiles() ?: emptyArray()).filter { it.isFile }.map { f ->
      val e = fileEntry(CAT_NOTES, f.name, f).copy(ownerKind = "cache")
      if (byFile == null) return@map e.copy(owner = "笔记图片").lock("读不到缓存记录，先不删")
      val mine = byFile[f.name]
      if (mine.isNullOrEmpty()) {
        return@map if (now - e.time >= TEMP_GRACE_MS) e.orphan("缓存表里没有记录的文件") else e.owned("cache", null, "刚写进来的缓存").lock("刚写进来，过一阵再看")
      }
      val keys = mine.map { it.key }
      val entry = e.copy(
        owner = cacheOwnerLabel(keys, pageTitles),
        time = mine.maxOf { it.usedAt }.takeIf { it > 0 } ?: e.time,
        cacheKeys = keys,
      )
      if (mine.any { it.pinned }) entry.lock("手机上新加的，还没传到电脑，不能删") else entry
    }
  }

  /** 这一组文件的大小、个数、最新修改时间 */
  fun totals(roots: List<File>): Triple<Long, Int, Long> {
    var bytes = 0L
    var files = 0
    var newest = 0L
    val stack = ArrayDeque<File>()
    roots.forEach { stack.add(it) }
    while (stack.isNotEmpty()) {
      val d = stack.removeLast()
      if (java.nio.file.Files.isSymbolicLink(d.toPath())) continue
      if (d.isFile) {
        bytes += d.length()
        files++
        newest = maxOf(newest, d.lastModified())
        continue
      }
      d.listFiles()?.forEach { stack.add(it) }
    }
    return Triple(bytes, files, newest)
  }

  fun groupEntry(category: String, key: String, name: String, roots: List<File>): Entry {
    val (bytes, files, newest) = totals(roots)
    return Entry(category, key, name, bytes, newest, files = files, paths = roots)
  }
}
