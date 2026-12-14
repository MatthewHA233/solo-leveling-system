package com.solevup.mobile.storage

import com.solevup.mobile.sync.SyncProtocol
import java.io.File

/**
 * 聊天里的图片和录音：每个会话占多少地方、按会话清理（Fairy 设置 → 存储空间）。
 *
 * 规则两端各有一份，改要同时改（desktop src-tauri/src/chat_media.rs）：
 *   · 一个会话的图片 = 它的消息正文开头 [图片:id1,id2] 标记里的 id（文件 filesDir/chat-images/<id>.jpg）；
 *     录音 = 消息行的 audio_path（文件 filesDir/audio/<会话 id>/<文件名>.wav），规则见 chat-images.ts、desktop chat_audio.rs
 *   · 清理只删这台设备上的文件，消息和文字都留着；对端的文件不动（文件本来就不在同步协议里）
 *   · 清掉的记在本机表 chat_media_cleared（kind = image / audio，key = 图片 id / 录音相对路径，session_id = 从哪个会话清的），
 *     不进同步（ChatMediaStore.kt）。每轮同步后、收到聊天直推后去对端拉缺的文件时跳过这些
 *     （SyncClient.kt pullChatImages / pullChatAudio 用 skipCleared），不然下一轮同步又拉回来了
 *   · 界面上点占位取回某一个文件（StorageModule.fetchBack）：去已链接的设备拉，拉到了才从表里拿掉；对端也没有就留着记录。
 *     手机端点图片占位、点语音的播放键都会去取回；桌面端只有图片能点着取回
 *   · 整个会话「取回」（StorageModule.restoreSession）：把这个会话引用的记录全拿掉，马上去各台已链接的设备拉一次
 *   · 删掉的会话留下的文件（没有消息引用）单独算一行「已删除的会话」，清理时直接删，放了不到一天的不动
 *     （刚选还没发的图、还没落库的录音）
 *   · 存储空间里点进「聊天图片 / 聊天录音」一个个删、按时间清理（StorageFiles.kt）也记进同一张表，跳过规则一样
 *
 * 这里只放不碰安卓 API 的部分（JVM 单测在 app/src/test/.../storage/ChatMediaTest.kt）。
 */
object ChatMedia {
  const val KIND_IMAGE = "image"
  const val KIND_AUDIO = "audio"
  /** 没有消息引用的文件放了这么久才算留下的 */
  const val ORPHAN_GRACE_MS = 24L * 3600L * 1000L

  /** 消息正文开头 [图片:…] 里的图片 id，形状不对的不要 */
  fun imageIdsIn(content: String?): List<String> {
    if (content == null || !content.startsWith("[图片:")) return emptyList()
    val rest = content.removePrefix("[图片:")
    val end = rest.indexOf(']')
    if (end < 0) return emptyList()
    return rest.substring(0, end).split(',').filter { SyncProtocol.isChatImageId(it) }
  }

  /** 一个会话引用的图片和录音（去重、按出现顺序） */
  data class Refs(val images: List<String>, val audio: List<String>) {
    val isEmpty: Boolean get() = images.isEmpty() && audio.isEmpty()
  }

  /** rows = 消息的 (正文, audio_path) */
  fun collect(rows: List<Pair<String?, String?>>): Refs {
    val images = LinkedHashSet<String>()
    val audio = LinkedHashSet<String>()
    for ((content, path) in rows) {
      images.addAll(imageIdsIn(content))
      if (path != null && SyncProtocol.isChatAudioPath(path)) audio.add(path)
    }
    return Refs(images.toList(), audio.toList())
  }

  /** 去对端拉缺的文件时跳过本机清理过的（两端一样，改要一起改） */
  fun skipCleared(refs: Iterable<String>, cleared: Set<String>): List<String> = refs.filter { it !in cleared }

  /** 这台设备上有的那几个文件占多少 */
  data class Usage(val imageCount: Int = 0, val imageBytes: Long = 0, val audioCount: Int = 0, val audioBytes: Long = 0) {
    val bytes: Long get() = imageBytes + audioBytes
  }

  fun imageFile(imagesRoot: File, id: String): File = File(imagesRoot, "$id.jpg")

  fun audioFile(audioRoot: File, path: String): File? =
    if (SyncProtocol.isChatAudioPath(path)) File(audioRoot, path) else null

  fun usage(imagesRoot: File, audioRoot: File, refs: Refs): Usage {
    var u = Usage()
    for (id in refs.images) {
      val f = imageFile(imagesRoot, id)
      if (f.isFile) u = u.copy(imageCount = u.imageCount + 1, imageBytes = u.imageBytes + f.length())
    }
    for (p in refs.audio) {
      val f = audioFile(audioRoot, p) ?: continue
      if (f.isFile) u = u.copy(audioCount = u.audioCount + 1, audioBytes = u.audioBytes + f.length())
    }
    return u
  }

  data class CleanResult(val files: Int, val bytes: Long)

  /** 删掉 refs 里在本机的文件（只删文件）。会话的录音文件夹删空了顺手删掉 */
  fun deleteFiles(imagesRoot: File, audioRoot: File, refs: Refs): CleanResult {
    var files = 0
    var bytes = 0L
    val dirs = HashSet<File>()
    val targets = refs.images.map { imageFile(imagesRoot, it) } + refs.audio.mapNotNull { audioFile(audioRoot, it) }
    for (f in targets) {
      if (!f.isFile) continue
      val n = f.length()
      if (f.delete()) {
        files++
        bytes += n
        if (f.parentFile != null && f.parentFile != imagesRoot) dirs.add(f.parentFile!!)
      }
    }
    for (d in dirs) if (d != audioRoot) d.delete() // 不空就删不掉，正好
    return CleanResult(files, bytes)
  }

  data class Orphan(val file: File, val bytes: Long, val isImage: Boolean)

  /** 没有消息引用、放了超过 graceMs 的文件（删掉的会话留下的） */
  fun orphanFiles(
    imagesRoot: File,
    audioRoot: File,
    images: Set<String>,
    audio: Set<String>,
    nowMs: Long,
    graceMs: Long,
  ): List<Orphan> {
    val out = ArrayList<Orphan>()
    imagesRoot.listFiles()?.forEach { f ->
      if (!f.isFile || f.extension != "jpg" || f.nameWithoutExtension in images) return@forEach
      if (nowMs - f.lastModified() >= graceMs) out.add(Orphan(f, f.length(), true))
    }
    audioRoot.listFiles()?.forEach { dir ->
      if (!dir.isDirectory) return@forEach
      dir.listFiles()?.forEach { f ->
        val rel = "${dir.name}/${f.name}"
        if (!f.isFile || !SyncProtocol.isChatAudioPath(rel) || rel in audio) return@forEach
        if (nowMs - f.lastModified() >= graceMs) out.add(Orphan(f, f.length(), false))
      }
    }
    return out
  }
}
