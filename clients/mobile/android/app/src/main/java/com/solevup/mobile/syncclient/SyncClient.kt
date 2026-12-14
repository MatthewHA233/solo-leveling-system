package com.solevup.mobile.syncclient

import android.util.Log
import com.solevup.mobile.solevupdb.SolevupDb
import com.solevup.mobile.solevupdb.SyncJson
import com.solevup.mobile.storage.ChatMedia
import com.solevup.mobile.storage.ChatMediaStore
import com.solevup.mobile.sync.SyncPairing
import com.solevup.mobile.sync.SyncProtocol
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap

/**
 * Mobile 主动 HTTP client，跟 desktop sync_engine.rs bidirectional_sync 同形态：
 *   1) GET <peerBase>/api/sync/export[?since=]  → 拉对端 export
 *   2) 本地 importSync()                → LWW 合并
 *   3) 本地 exportSync(since)           → 本端快照
 *   4) POST <peerBase>/api/sync/import  → 推给对端
 *   5) /api/sync/chat                   → 聊天记录按序号增量分页；失败不影响前面的结果
 *
 * 只传变过的（规则见 desktop sync_engine.rs 文件头，两端一致，改要一起改）：
 *   每台对端存一对游标，一轮只拉、只推游标之后变过的，各往回多带 ROUND_OVERLAP_S；
 *   没有游标时整份传一次，之后每 FULL_ROUND_EVERY_MS 在后台整份对一次。
 *   本机一有写入，pushChanges 把 push 游标之后的变化直接推给对端的 import。
 *   聊天一有写入，pushChat 把聊天推游标之后的页直接推给对端的 /api/sync/chat；
 *   对端直推来带图的消息，pullChatImagesFrom 马上回头拉图片文件；带录音的，pullChatAudioFrom 拉录音文件。
 *
 * 不依赖 OkHttp，纯 java.net.HttpURLConnection 加 UTF-8 编解码。对端都在局域网，不走系统代理（对齐 desktop no_proxy）。
 * 任意 step 失败抛 SyncException，调用方负责打日志或记录到 linked_devices。
 */
object SyncClient {
  private const val TAG = "SyncClient"
  private const val CONNECT_TIMEOUT_MS = 5_000
  private const val READ_TIMEOUT_MS = 30_000
  private const val MAX_BODY_LEN = 32 * 1024 * 1024  // 32MB 安全上限
  private const val CHAT_PAGE_BYTES = 1_500_000
  private const val CHAT_MAX_PAGES = 200
  private const val CHAT_IMAGE_MAX_BYTES = 16 * 1024 * 1024
  private const val CHAT_IMAGE_BATCH = 32
  private const val CHAT_IMAGE_RETRY_MS = 600_000L // 对端也没有的图片（可能是第三台设备发的），隔这么久再问
  private const val CHAT_AUDIO_MAX_BYTES = 64L * 1024 * 1024 // desktop chat_audio.rs CHAT_AUDIO_MAX_BYTES
  private const val CHAT_AUDIO_BATCH = 32
  private const val CHAT_AUDIO_RETRY_MS = 600_000L // 对端也没有的录音（第三台设备录的、对端是旧版本、文件被清掉了），隔这么久再问
  private const val PAIRING_REJECTED = "对方不认这次配对了，可能已经解除。请解除链接后重新配对"
  // 增量的一轮往回多带这么久：盖住 UTC 存的那几张表和本地时间游标之间的时区差（最大 ±14 小时）
  private const val ROUND_OVERLAP_S = 26L * 3600L
  // 写入后直推往回多带这么久：盖住同一秒内的写入
  private const val PUSH_OVERLAP_S = 5L
  private const val FULL_ROUND_EVERY_MS = 24L * 3600L * 1000L
  private const val PUSH_TIMEOUT_MS = 5_000

  /** 一轮同步能不能整份传 */
  enum class RoundMode {
    /** 有游标就只传变过的（启动、回前台、手动） */
    FAST,
    /** 到了该整份对一次的时候就整份传（后台的发现和定时任务） */
    ALLOW_FULL,
  }

  data class SyncRoundResult(
    val pulled: SolevupDb.ImportResult,
    val pushed: SolevupDb.ImportResult,
    val peerDeviceId: String,
    val peerAlias: String,
  )

  class SyncException(msg: String, cause: Throwable? = null) : Exception(msg, cause)

  private val chatImageMisses = ConcurrentHashMap<String, Long>()
  private val chatAudioMisses = ConcurrentHashMap<String, Long>()
  // 正在拉的录音路径：整轮同步和直推后的拉取在两个线程上，同一个文件不要两边同时写
  private val chatAudioInFlight: MutableSet<String> = ConcurrentHashMap.newKeySet()

  data class PairedPeer(val token: String, val deviceId: String, val alias: String)

  /** 拿对方屏幕上的配对码换令牌。两边都把对方记成已链接 */
  fun pair(peerBase: String, code: String, selfId: String, selfAlias: String): PairedPeer {
    val base = SyncProtocol.normalizeBase(peerBase)
    val payload = JSONObject().apply {
      put("code", code)
      put("device_id", selfId)
      put("alias", selfAlias)
    }
    val envelope = httpPostJson("$base/api/sync/pair", payload, null)
      ?: throw SyncException("配对失败: 空响应")
    if (!envelope.optBoolean("success")) {
      throw SyncException(envelope.optString("error", "配对失败"))
    }
    val data = envelope.optJSONObject("data") ?: throw SyncException("对端配对结果为空")
    return PairedPeer(data.getString("token"), data.getString("device_id"), data.getString("alias"))
  }

  /** 解除链接时顺手告诉对方；对方连不上也没关系，它下次同步会校验失败，提示主人解除 */
  fun notifyUnpair(peerBase: String, token: String) {
    try {
      httpPostJson("${SyncProtocol.normalizeBase(peerBase)}/api/sync/unpair", JSONObject(), token)
    } catch (t: Throwable) {
      Log.i(TAG, "notify unpair failed: ${t.message}")
    }
  }

  /**
   * 发现广播和地址都可能是假的：对面算得出应答，才说明它持有同一个令牌。
   * 这一步不带令牌。返回 hello 内容
   */
  fun verifyPeer(peerBase: String, selfId: String, deviceId: String, token: String): JSONObject {
    val challenge = SyncPairing.newChallenge()
    val query = "peer=${URLEncoder.encode(selfId, "UTF-8")}&challenge=$challenge"
    val hello = fetchHello(peerBase, query)
    // 地址可能已被 DHCP 分给别的设备
    if (hello.optString("device_id") != deviceId) {
      throw SyncException("地址 $peerBase 已不是这台设备")
    }
    val proof = hello.optString("proof")
    if (proof.isEmpty() || !SyncPairing.verifyProof(token, challenge, deviceId, proof)) {
      throw SyncException(PAIRING_REJECTED)
    }
    return hello
  }

  /**
   * 完整双向同步。对端 base 形如 "http://192.168.0.104:39733"。
   * 调用前先过 verifyPeer。失败任意一步立刻抛错并带上下文。
   */
  fun bidirectionalSync(db: SolevupDb, peerBase: String, token: String, deviceId: String, mode: RoundMode): SyncRoundResult {
    val base = SyncProtocol.normalizeBase(peerBase)

    // 这一轮传多少：两个游标都在、也没轮到整份对，就只传游标之后变过的
    val cursor = db.syncCursor(deviceId)
    val since = if (mode == RoundMode.ALLOW_FULL && fullRoundDue(cursor)) null else roundSince(cursor)
    Log.i(TAG, "bidirectionalSync start: $base (${if (since == null) "full" else "since ${since.first}"})")

    // 1) pull 对端 export
    val exportUrl = since?.let { "$base/api/sync/export?since=${URLEncoder.encode(it.first, "UTF-8")}" }
      ?: "$base/api/sync/export"
    val remoteEnvelope = httpGetJson(exportUrl, token)
      ?: throw SyncException("拉取对端 export 失败: 空响应")
    if (!remoteEnvelope.optBoolean("success")) {
      throw SyncException("对端 export 错误: ${remoteEnvelope.optString("error", "unknown")}")
    }
    val remoteData = remoteEnvelope.optJSONObject("data")
      ?: throw SyncException("对端 export 数据为空")
    val remoteSnapshot = SyncJson.jsonToExport(remoteData)
    val peerDeviceId = remoteSnapshot.deviceId
    val peerAlias = remoteData.optString("alias", peerDeviceId)  // export 里没 alias，先用 device_id 顶

    // 2) 本地 import
    val pulled = db.importSync(remoteSnapshot)
    Log.i(TAG, "pulled: $pulled")

    // 3) 本地 export
    val localSnapshot = db.exportSync(since?.second)

    // 4) push 对端 import
    val pushEnvelope = httpPostJson("$base/api/sync/import", SyncJson.exportToJson(localSnapshot), token)
      ?: throw SyncException("推送对端 import 失败: 空响应")
    if (!pushEnvelope.optBoolean("success")) {
      throw SyncException("对端 import 错误: ${pushEnvelope.optString("error", "unknown")}")
    }
    val pushed = SyncJson.jsonToImportResult(pushEnvelope.optJSONObject("data") ?: JSONObject())
    Log.i(TAG, "pushed: $pushed")

    // 两个方向都成功了才挪游标。对端的 exported_at 读不懂（不是约定的本地时间格式）就不记，下一轮整份拉
    db.saveSyncCursor(
      deviceId,
      SolevupDb.cursorBack(remoteSnapshot.exportedAt, 0),
      localSnapshot.exportedAt,
      if (since == null) SolevupDb.nowIso() else null,
    )

    // 5) 聊天记录走独立通道
    val (chatPulled, chatPushed) = syncChat(db, base, peerDeviceId, token)

    // 6) 消息同步过来了，图片文件也要有。失败不影响这一轮，下一轮再试
    val chatImages = pullChatImages(db, base, peerDeviceId, token)

    // 7) 语音消息的录音文件也一样
    val chatAudio = pullChatAudio(db, base, peerDeviceId, token)
    return SyncRoundResult(
      pulled.copy(
        chatSessions = chatPulled.chatSessions, chatMessages = chatPulled.chatMessages,
        chatImages = chatImages, chatAudio = chatAudio,
      ),
      pushed.copy(chatSessions = chatPushed.chatSessions, chatMessages = chatPushed.chatMessages),
      peerDeviceId,
      peerAlias,
    )
  }

  /** 拉和推各从哪个时刻起；任何一个游标没有或读不懂 = null（整份传） */
  private fun roundSince(cursor: SolevupDb.SyncCursor): Pair<String, String>? {
    val pull = cursor.pull?.let { SolevupDb.cursorBack(it, ROUND_OVERLAP_S) } ?: return null
    val push = cursor.push?.let { SolevupDb.cursorBack(it, ROUND_OVERLAP_S) } ?: return null
    return pull to push
  }

  private fun fullRoundDue(cursor: SolevupDb.SyncCursor): Boolean {
    val at = cursor.fullAt?.let { SolevupDb.cursorMillis(it) } ?: return true
    return System.currentTimeMillis() - at >= FULL_ROUND_EVERY_MS
  }

  /**
   * 本机刚有写入：把 push 游标之后的变化推给对端的 import，不拉。
   * 返回对端的导入结果；还没整份同步过（没有游标）返回 null，留给下一轮。
   * 地址用上次校验过的 lastBase，所以不再过 verifyPeer。
   */
  fun pushChanges(db: SolevupDb, peerBase: String, token: String, deviceId: String): SolevupDb.ImportResult? {
    val since = db.syncCursor(deviceId).push?.let { SolevupDb.cursorBack(it, PUSH_OVERLAP_S) } ?: return null
    val snapshot = db.exportSync(since)
    val url = "${SyncProtocol.normalizeBase(peerBase)}/api/sync/import"
    val envelope = httpPostJson(url, SyncJson.exportToJson(snapshot), token, PUSH_TIMEOUT_MS)
      ?: throw SyncException("推送失败: 空响应")
    if (!envelope.optBoolean("success")) {
      throw SyncException("对端 import 错误: ${envelope.optString("error", "unknown")}")
    }
    db.saveSyncCursor(deviceId, null, snapshot.exportedAt, null)
    return SyncJson.jsonToImportResult(envelope.optJSONObject("data") ?: JSONObject())
  }

  /** 本机的聊天刚有写入：把聊天推游标之后的页推给对端，不拉。地址用上次校验过的 lastBase */
  fun pushChat(db: SolevupDb, peerBase: String, token: String, deviceId: String): SolevupDb.ImportResult =
    pushChatPages(db, SyncProtocol.normalizeBase(peerBase), deviceId, token, PUSH_TIMEOUT_MS)

  /** 对端刚把聊天消息直推过来：消息里引用的图片文件马上去它那里拉。返回拉到几张 */
  fun pullChatImagesFrom(db: SolevupDb, peerBase: String, token: String, deviceId: String): Int =
    pullChatImages(db, SyncProtocol.normalizeBase(peerBase), deviceId, token)

  /** 消息引用了、本机没有文件的图片，从这台对端拉（规则见 src/lib/agent/chat-images.ts） */
  private fun pullChatImages(db: SolevupDb, base: String, peerDeviceId: String, token: String): Int {
    val dir = db.chatImageDir
    var pulled = 0
    var tried = 0
    try {
      // 主人在这台设备上清理掉的不拉回来（规则见 storage/ChatMedia.kt）
      val cleared = ChatMediaStore.cleared(db, ChatMedia.KIND_IMAGE)
      for (id in ChatMedia.skipCleared(db.chatImageIds(), cleared)) {
        if (tried >= CHAT_IMAGE_BATCH) break
        if (!SyncProtocol.isChatImageId(id) || File(dir, "$id.jpg").exists()) continue
        val missKey = "$peerDeviceId:$id"
        val missedAt = chatImageMisses[missKey]
        if (missedAt != null && System.currentTimeMillis() - missedAt < CHAT_IMAGE_RETRY_MS) continue
        tried++
        val bytes = fetchChatImage("$base/api/sync/chat-image/$id", token)
        if (bytes == null) {
          chatImageMisses[missKey] = System.currentTimeMillis()
          continue
        }
        savePulledImage(dir, id, bytes)
        pulled++
      }
    } catch (t: Throwable) {
      Log.i(TAG, "拉图片中断 ($base): ${t.message}")
    }
    return pulled
  }

  /** null = 对端没有这张（旧版对端没有这个接口，也算没有） */
  private fun fetchChatImage(url: String, token: String): ByteArray? {
    val conn = (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = CONNECT_TIMEOUT_MS
      readTimeout = READ_TIMEOUT_MS
      setRequestProperty("Authorization", "Bearer $token")
      useCaches = false
    }
    return try {
      conn.connect()
      val code = conn.responseCode
      if (code == HttpURLConnection.HTTP_UNAUTHORIZED) throw SyncException(PAIRING_REJECTED)
      if (code !in 200..299) return null
      val bytes = conn.inputStream.use { it.readBytes() }
      val isJpeg = bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte()
      if (bytes.size > CHAT_IMAGE_MAX_BYTES || !isJpeg) null else bytes
    } finally {
      conn.disconnect()
    }
  }

  /** 先写临时文件再改名：中途断了不会留下半张图 */
  private fun savePulledImage(dir: File, id: String, bytes: ByteArray) {
    dir.mkdirs()
    val part = File(dir, "$id.part")
    part.writeBytes(bytes)
    if (!part.renameTo(File(dir, "$id.jpg"))) {
      part.delete()
      throw SyncException("保存图片失败")
    }
  }

  /**
   * 点占位取回一个文件（StorageModule.fetchBack，规则见 storage/ChatMedia.kt；desktop sync_engine.rs fetch_chat_media_from_peers）。
   * true = 拉到并存好了；false = 对端也没有；连不上、令牌失效、本机存不下抛异常
   */
  fun fetchOneChatFile(db: SolevupDb, peerBase: String, token: String, kind: String, key: String): Boolean {
    val base = SyncProtocol.normalizeBase(peerBase)
    if (kind == ChatMedia.KIND_IMAGE) {
      if (!SyncProtocol.isChatImageId(key)) return false
      val bytes = fetchChatImage("$base/api/sync/chat-image/$key", token) ?: return false
      savePulledImage(db.chatImageDir, key, bytes)
      return true
    }
    if (!SyncProtocol.isChatAudioPath(key) || !chatAudioInFlight.add(key)) return false
    try {
      val url = "$base/api/sync/chat-audio?path=${URLEncoder.encode(key, "UTF-8")}"
      return fetchChatAudio(url, token, File(db.chatAudioDir, key)) ?: throw SyncException("录音存不下")
    } finally {
      chatAudioInFlight.remove(key)
    }
  }

  /** 对端刚把聊天消息直推过来：消息上挂着的录音文件马上去它那里拉。返回拉到几个 */
  fun pullChatAudioFrom(db: SolevupDb, peerBase: String, token: String, deviceId: String): Int =
    pullChatAudio(db, SyncProtocol.normalizeBase(peerBase), deviceId, token)

  /** 消息行上挂着、本机没有文件的录音，从这台对端拉（规则见 desktop chat_audio.rs，两端一致，改要一起改） */
  private fun pullChatAudio(db: SolevupDb, base: String, peerDeviceId: String, token: String): Int {
    val root = db.chatAudioDir
    var pulled = 0
    var tried = 0
    try {
      // 主人在这台设备上清理掉的不拉回来（规则见 storage/ChatMedia.kt）
      val cleared = ChatMediaStore.cleared(db, ChatMedia.KIND_AUDIO)
      for (path in ChatMedia.skipCleared(db.chatAudioPaths(), cleared)) {
        if (tried >= CHAT_AUDIO_BATCH) break
        // 形状不对的不问也不写；已经在本机的跳过
        if (!SyncProtocol.isChatAudioPath(path)) continue
        val target = File(root, path)
        if (target.exists()) continue
        val missKey = "$peerDeviceId:$path"
        val missedAt = chatAudioMisses[missKey]
        if (missedAt != null && System.currentTimeMillis() - missedAt < CHAT_AUDIO_RETRY_MS) continue
        if (!chatAudioInFlight.add(path)) continue
        try {
          tried++
          val url = "$base/api/sync/chat-audio?path=${URLEncoder.encode(path, "UTF-8")}"
          when (fetchChatAudio(url, token, target)) {
            true -> { pulled++ }
            false -> { chatAudioMisses[missKey] = System.currentTimeMillis() }
            // 本机存不下（改名失败）：不算对端没有，跳过这个接着拉，下一轮再试（desktop 同样只记日志）
            null -> { Log.w(TAG, "保存录音失败: $path") }
          }
        } finally {
          chatAudioInFlight.remove(path)
        }
      }
    } catch (t: Throwable) {
      Log.i(TAG, "拉录音中断 ($base): ${t.message}")
    }
    return pulled
  }

  /**
   * true = 拉到并存好了；false = 对端没有这个文件（旧版对端没有这个接口，也算没有：桌面端回 404，
   * 手机端回 200 + JSON；超过上限、不是 WAV 也算没有）；null = 收到了但本机存不下（改名失败）。
   * 连不上、令牌失效抛异常，调用方停下这一批（desktop fetch_chat_audio 返回 Err 同样 break）。
   * 录音可能有几十 MB，边收边写临时文件，收完再改名：不占内存，中途断了也不会留下半个文件
   */
  private fun fetchChatAudio(url: String, token: String, target: File): Boolean? {
    val conn = (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = CONNECT_TIMEOUT_MS
      readTimeout = READ_TIMEOUT_MS
      setRequestProperty("Authorization", "Bearer $token")
      useCaches = false
    }
    val part = File(target.parentFile, "${target.name}.part")
    try {
      conn.connect()
      val code = conn.responseCode
      if (code == HttpURLConnection.HTTP_UNAUTHORIZED) throw SyncException(PAIRING_REJECTED)
      if (code !in 200..299) return false
      // 对面先说了长度的，超过上限就不收（没说的 = -1，边收边数）
      if (conn.contentLengthLong > CHAT_AUDIO_MAX_BYTES) return false
      target.parentFile?.mkdirs()
      val head = ByteArray(12)
      var headLen = 0
      var total = 0L
      var tooBig = false
      conn.inputStream.use { input ->
        part.outputStream().use { out ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = input.read(buf)
            if (n < 0) break
            if (headLen < head.size) {
              val take = minOf(head.size - headLen, n)
              System.arraycopy(buf, 0, head, headLen, take)
              headLen += take
            }
            total += n
            if (total > CHAT_AUDIO_MAX_BYTES) {
              tooBig = true
              break
            }
            out.write(buf, 0, n)
          }
        }
      }
      if (tooBig || !SyncProtocol.isWavHeader(head, headLen)) {
        part.delete()
        return false
      }
      if (!part.renameTo(target)) {
        part.delete()
        return null
      }
      return true
    } catch (t: Throwable) {
      part.delete()
      throw t
    } finally {
      conn.disconnect()
    }
  }

  /** 旧版对端没有 /api/sync/chat：游标不前进，等它升级后补齐。 */
  private fun syncChat(
    db: SolevupDb,
    base: String,
    peerDeviceId: String,
    token: String,
  ): Pair<SolevupDb.ImportResult, SolevupDb.ImportResult> {
    var pulled = SolevupDb.ImportResult()
    var pushed = SolevupDb.ImportResult()
    try {
      val cursor = db.chatSyncCursor(peerDeviceId)
      val self = URLEncoder.encode(db.deviceId(), "UTF-8")
      var since = cursor.pullSeq
      for (i in 0 until CHAT_MAX_PAGES) {
        val envelope = httpGetJson("$base/api/sync/chat?since=$since&peer=$self&max_bytes=$CHAT_PAGE_BYTES", token)
          ?: throw SyncException("拉取聊天记录失败: 空响应")
        if (!envelope.optBoolean("success")) {
          throw SyncException(envelope.optString("error", "unknown"))
        }
        val page = SyncJson.jsonToChatPage(
          envelope.optJSONObject("data") ?: throw SyncException("聊天记录数据为空"),
        )
        val r = db.importChatPage(peerDeviceId, page.sessions, page.messages)
        pulled = pulled.copy(
          chatSessions = pulled.chatSessions + r.chatSessions,
          chatMessages = pulled.chatMessages + r.chatMessages,
        )
        db.saveChatPullSeq(peerDeviceId, page.seq)
        since = page.seq
        if (!page.more) break
      }

      pushed = pushChatPages(db, base, peerDeviceId, token, null)
    } catch (e: Throwable) {
      Log.w(TAG, "chat sync skipped: ${e.message}")
    }
    return pulled to pushed
  }

  /**
   * 把聊天推游标之后的页一页页 POST 给对端，每页成功就挪游标。整轮和写入后直推共用；
   * 两边偶尔同时推到同一页也没关系，对端按 id 合并。失败抛异常（游标停在最后成功的那页）。
   */
  private fun pushChatPages(
    db: SolevupDb,
    base: String,
    peerDeviceId: String,
    token: String,
    timeoutMs: Int?,
  ): SolevupDb.ImportResult {
    var pushed = SolevupDb.ImportResult()
    var since = db.chatSyncCursor(peerDeviceId).pushSeq
    for (i in 0 until CHAT_MAX_PAGES) {
      val page = db.exportChatPage(since, peerDeviceId, CHAT_PAGE_BYTES)
      if (page.sessions.isNotEmpty() || page.messages.isNotEmpty()) {
        val envelope = httpPostJson("$base/api/sync/chat", SyncJson.chatPageToJson(page), token, timeoutMs)
          ?: throw SyncException("推送聊天记录失败: 空响应")
        if (!envelope.optBoolean("success")) {
          throw SyncException(envelope.optString("error", "unknown"))
        }
        val r = SyncJson.jsonToImportResult(envelope.optJSONObject("data") ?: JSONObject())
        pushed = pushed.copy(
          chatSessions = pushed.chatSessions + r.chatSessions,
          chatMessages = pushed.chatMessages + r.chatMessages,
        )
      }
      db.saveChatPushSeq(peerDeviceId, page.seq)
      since = page.seq
      if (!page.more) break
    }
    return pushed
  }

  /** GET <url>/api/sync/hello → 拿对端 device_id + alias。这个接口公开，不带令牌。 */
  fun fetchHello(peerBase: String, query: String = "", timeoutMs: Int? = null): JSONObject {
    val base = SyncProtocol.normalizeBase(peerBase)
    val url = if (query.isEmpty()) "$base/api/sync/hello" else "$base/api/sync/hello?$query"
    val envelope = httpGetJson(url, null, timeoutMs)
      ?: throw SyncException("hello 失败: 空响应")
    if (!envelope.optBoolean("success")) {
      throw SyncException("hello 错误: ${envelope.optString("error", "unknown")}")
    }
    return envelope.optJSONObject("data")
      ?: throw SyncException("hello 数据为空")
  }

  private fun httpGetJson(url: String, token: String?, timeoutMs: Int? = null): JSONObject? {
    val conn = (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = timeoutMs ?: CONNECT_TIMEOUT_MS
      readTimeout = timeoutMs ?: READ_TIMEOUT_MS
      setRequestProperty("Accept", "application/json")
      if (token != null) setRequestProperty("Authorization", "Bearer $token")
      useCaches = false
    }
    return try {
      conn.connect()
      val code = conn.responseCode
      if (code == HttpURLConnection.HTTP_UNAUTHORIZED) throw SyncException(PAIRING_REJECTED)
      if (code !in 200..299) throw SyncException("GET $url -> HTTP $code")
      val bytes = conn.inputStream.use { it.readBytes() }
      if (bytes.size > MAX_BODY_LEN) throw SyncException("响应过大: ${bytes.size} bytes")
      JSONObject(String(bytes, Charsets.UTF_8))
    } finally {
      conn.disconnect()
    }
  }

  private fun httpPostJson(url: String, payload: JSONObject, token: String?, timeoutMs: Int? = null): JSONObject? {
    val bodyBytes = payload.toString().toByteArray(Charsets.UTF_8)
    val conn = (URL(url).openConnection(Proxy.NO_PROXY) as HttpURLConnection).apply {
      requestMethod = "POST"
      connectTimeout = timeoutMs ?: CONNECT_TIMEOUT_MS
      readTimeout = timeoutMs ?: READ_TIMEOUT_MS
      doOutput = true
      setRequestProperty("Accept", "application/json")
      setRequestProperty("Content-Type", "application/json; charset=UTF-8")
      if (token != null) setRequestProperty("Authorization", "Bearer $token")
      setFixedLengthStreamingMode(bodyBytes.size)
      useCaches = false
    }
    return try {
      conn.connect()
      conn.outputStream.use { it.write(bodyBytes) }
      val code = conn.responseCode
      if (code == HttpURLConnection.HTTP_UNAUTHORIZED) throw SyncException(PAIRING_REJECTED)
      if (code !in 200..299) throw SyncException("POST $url -> HTTP $code")
      val bytes = conn.inputStream.use { it.readBytes() }
      if (bytes.size > MAX_BODY_LEN) throw SyncException("响应过大: ${bytes.size} bytes")
      JSONObject(String(bytes, Charsets.UTF_8))
    } finally {
      conn.disconnect()
    }
  }
}
