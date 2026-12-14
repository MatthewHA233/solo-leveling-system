package com.solevup.mobile.storage

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** 和 desktop src-tauri/src/chat_media.rs 的测试同一组情形 */
class ChatMediaTest {
  private val imgA = "0123456789abcdef"
  private val imgB = "fedcba9876543210"
  private val audioA = "s1/2030-01-02T03-04-05-678Z.wav"

  private lateinit var root: File

  @Before
  fun setUp() {
    root = Files.createTempDirectory("solevup-chat-media-test").toFile()
  }

  @After
  fun tearDown() {
    root.deleteRecursively()
  }

  @Test
  fun refsFromMessages() {
    val refs = ChatMedia.collect(
      listOf(
        "[图片:$imgA,$imgB]\n看这个" to null,
        "[图片:$imgA]" to null,
        "[图片:../../etc]" to null,
        "普通的话" to audioA,
        null to audioA,
        null to "../escape.wav",
      ),
    )
    assertEquals(listOf(imgA, imgB), refs.images)
    assertEquals(listOf(audioA), refs.audio)
    assertTrue(ChatMedia.collect(listOf("没有图" to null)).isEmpty)
  }

  @Test
  fun pullSkipsCleared() {
    val cleared = setOf(imgA, audioA)
    assertEquals(listOf(imgB), ChatMedia.skipCleared(listOf(imgA, imgB), cleared))
    assertTrue(ChatMedia.skipCleared(listOf(audioA), cleared).isEmpty())
    assertEquals(listOf(imgB), ChatMedia.skipCleared(listOf(imgB), emptySet()))
  }

  @Test
  fun usageDeleteAndOrphans() {
    val img = File(root, "chat-images").apply { mkdirs() }
    val audio = File(root, "audio").apply { mkdirs() }
    File(audio, "s1").mkdirs()
    File(img, "$imgA.jpg").writeBytes(ByteArray(100))
    File(audio, audioA).writeBytes(ByteArray(50))
    // 别的会话（删掉了）留下的
    File(img, "$imgB.jpg").writeBytes(ByteArray(7))

    val refs = ChatMedia.Refs(listOf(imgA, "aaaaaaaaaaaaaaaa"), listOf(audioA))
    assertEquals(ChatMedia.Usage(1, 100, 1, 50), ChatMedia.usage(img, audio, refs))

    val now = System.currentTimeMillis()
    // 刚放下的不算留下的
    assertTrue(ChatMedia.orphanFiles(img, audio, setOf(imgA), setOf(audioA), now, ChatMedia.ORPHAN_GRACE_MS).isEmpty())
    val later = now + 2 * ChatMedia.ORPHAN_GRACE_MS
    val orphans = ChatMedia.orphanFiles(img, audio, setOf(imgA), setOf(audioA), later, ChatMedia.ORPHAN_GRACE_MS)
    assertEquals(1, orphans.size)
    assertEquals(7L, orphans[0].bytes)
    assertTrue(orphans[0].isImage)

    assertEquals(ChatMedia.CleanResult(2, 150), ChatMedia.deleteFiles(img, audio, refs))
    assertFalse(File(img, "$imgA.jpg").exists())
    assertFalse("会话的录音文件夹删空了顺手删掉", File(audio, "s1").exists())
    assertTrue("别的不动", File(img, "$imgB.jpg").exists())
    assertTrue(audio.exists())
  }
}
