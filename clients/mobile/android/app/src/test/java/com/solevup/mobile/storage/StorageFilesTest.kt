package com.solevup.mobile.storage

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** 和 desktop src-tauri/src/storage_files.rs 的测试同一组情形 */
class StorageFilesTest {
  private val imgA = "0123456789abcdef"
  private val imgB = "fedcba9876543210"
  private val audioA = "s1/2030-01-02T03-04-05-678Z.wav"
  private val asset = "0f8e7d6c-1111-4222-8333-944455556666.png"

  private lateinit var root: File

  @Before
  fun setUp() {
    root = Files.createTempDirectory("solevup-storage-files-test").toFile()
  }

  @After
  fun tearDown() {
    root.deleteRecursively()
  }

  @Test
  fun tempNames() {
    assertTrue(StorageFiles.isTempName("$imgA.part"))
    assertTrue(StorageFiles.isTempName("x.wav.PART"))
    assertTrue(StorageFiles.isTempName("data-location.json.tmp"))
    assertFalse(StorageFiles.isTempName("$imgA.jpg"))
  }

  @Test
  fun assetNamesFromText() {
    val out = HashSet<String>()
    StorageFiles.assetNamesIn("{\"url\":\"note-asset://$asset\"} 还有 /api/notes/assets/${asset.uppercase()}", out)
    assertTrue(out.contains(asset))
    StorageFiles.assetNamesIn("没有附件 1234.png", out)
    assertFalse(out.any { it.contains("1234") })
    val out2 = HashSet<String>()
    StorageFiles.assetNamesIn("${asset}abc", out2)
    assertTrue("扩展名后面连着字时也认得出", out2.contains(asset))
  }

  @Test
  fun snippetsAndTimes() {
    assertEquals("看这个", StorageFiles.snippet("[图片:$imgA]\n看这个"))
    assertEquals("字".repeat(24) + "…", StorageFiles.snippet("字".repeat(30)))
    assertEquals("「（没有标题）」· 你好", StorageFiles.chatOwnerLabel("", "你好"))
    assertEquals(1893553445678L, StorageFiles.parseTimeMs("2030-01-02T03:04:05.678Z"))
    assertEquals(1893553445678L, StorageFiles.parseTimeMs("1893553445678"))
    assertNotNull(StorageFiles.parseTimeMs("2030-01-02 03:04:05"))
    assertNull(StorageFiles.parseTimeMs("不是时间"))
  }

  private fun entry(key: String, time: Long, locked: Boolean) =
    StorageFiles.Entry(StorageFiles.CAT_CHAT_AUDIO, key, key, 10, time, locked = if (locked) "不行" else null)

  @Test
  fun ageCleanupSkipsLockedAndNew() {
    val files = listOf(entry("old", 100, false), entry("old-locked", 100, true), entry("new", 10_000, false))
    assertEquals(listOf("old"), StorageFiles.olderThan(files, 5_000).map { it.key })
  }

  @Test
  fun marksGroupedBySession() {
    val marks = StorageFiles.planMarks(
      listOf(
        Triple(ChatMedia.KIND_IMAGE, imgA, "s1"),
        Triple(ChatMedia.KIND_AUDIO, audioA, "s1"),
        Triple(ChatMedia.KIND_IMAGE, imgA, "s1"),
        Triple(ChatMedia.KIND_IMAGE, imgB, "s2"),
        // 没有消息引用的不用记
        Triple(ChatMedia.KIND_IMAGE, "aaaaaaaaaaaaaaaa", null),
      ),
    )
    assertEquals(2, marks.size)
    assertEquals("s1", marks[0].first)
    assertEquals(ChatMedia.Refs(listOf(imgA), listOf(audioA)), marks[0].second)
    assertEquals(listOf(imgB), marks[1].second.images)
  }

  @Test
  fun leftoverApk() {
    assertTrue(StorageFiles.isLeftoverApk(7, 8))
    assertTrue(StorageFiles.isLeftoverApk(8, 8))
    assertTrue("读不出版本的也算", StorageFiles.isLeftoverApk(null, 8))
    assertFalse(StorageFiles.isLeftoverApk(9, 8))
  }

  @Test
  fun listingMarksOwnersAndOrphans() {
    val img = File(root, "chat-images").apply { mkdirs() }
    val audio = File(root, "audio").apply { mkdirs() }
    File(audio, "s1").mkdirs()
    File(img, "$imgA.jpg").writeBytes(ByteArray(100))
    File(img, "$imgB.jpg").writeBytes(ByteArray(7))
    File(img, "$imgB.part").writeBytes(ByteArray(3))
    File(audio, audioA).writeBytes(ByteArray(50))

    val o = StorageFiles.ChatOwner("s1", "「会话」· 看这个", 42)
    val owners = StorageFiles.ChatOwners(mapOf(imgA to o), mapOf(audioA to o))
    val later = System.currentTimeMillis() + 2 * StorageFiles.DAY_MS

    val images = StorageFiles.listChatImages(img, owners, later)
    val a = images.first { it.key == "$imgA.jpg" }
    assertEquals("s1", a.ownerId)
    assertEquals(42L, a.time)
    assertFalse(a.orphan)
    val b = images.first { it.key == "$imgB.jpg" }
    assertTrue(b.orphan && b.locked == null)
    assertTrue(images.first { it.key.endsWith(".part") }.orphan)
    // 刚放下的不算没人用
    assertFalse(StorageFiles.listChatImages(img, owners, System.currentTimeMillis()).any { it.orphan && !it.key.endsWith(".part") })

    val rec = StorageFiles.listChatAudio(audio, owners, later)
    assertEquals(listOf(audioA), rec.map { it.key })
  }

  @Test
  fun notesCacheNeverOffersPinned() {
    val dir = File(root, "notes-assets").apply { mkdirs() }
    File(dir, "aaa").writeBytes(ByteArray(10))
    File(dir, "bbb").writeBytes(ByteArray(20))
    File(dir, "ccc").writeBytes(ByteArray(5))
    val rows = listOf(
      StorageFiles.CacheRow("/api/notes/assets/$asset", "aaa", 10, 1000, pinned = false),
      StorageFiles.CacheRow("/api/notes/assets/new.png", "bbb", 20, 2000, pinned = true),
      // 传到电脑后换了名字：两个地址同一个文件，有一个还没传就不能删
      StorageFiles.CacheRow("/api/notes/assets/other.png", "bbb", 20, 2000, pinned = false),
    )
    val later = System.currentTimeMillis() + StorageFiles.DAY_MS
    val list = StorageFiles.listNotesCache(dir, rows, mapOf(asset to "读书"), later)
    val a = list.first { it.key == "aaa" }
    assertEquals("「读书」", a.owner)
    assertEquals(1000L, a.time)
    assertNull(a.locked)
    assertNotNull(list.first { it.key == "bbb" }.locked)
    assertTrue("表里没有记录的算没人用", list.first { it.key == "ccc" }.orphan)
    // 按时间清理也不会挑到还没传的
    assertFalse(StorageFiles.olderThan(list, Long.MAX_VALUE).any { it.key == "bbb" })
    // 读不到缓存表：全部先不让删
    assertTrue(StorageFiles.listNotesCache(dir, null, emptyMap(), later).all { it.locked != null })
  }
}
