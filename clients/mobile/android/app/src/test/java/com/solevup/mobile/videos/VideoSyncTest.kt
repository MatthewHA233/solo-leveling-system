package com.solevup.mobile.videos

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 视频同步的纯规则（id、文件名、续传、列表）；电脑那头的同一组情形在 desktop src-tauri/src/sync_videos.rs 的测试里 */
class VideoSyncTest {
  private fun remote(id: String, bytes: Long = 100, time: Long = 1, device: String = "pc", etag: String = "\"e1\"") =
    VideoSync.RemoteVideo(id, "标题$id", bytes, "mp4", etag, time, 61, true, "page-$id", id, device)

  @Test
  fun ids() {
    assertTrue(VideoSync.isVideoId("BV1xx411c7mD"))
    assertTrue(VideoSync.isVideoId("a-b_c"))
    assertFalse(VideoSync.isVideoId(""))
    assertFalse(VideoSync.isVideoId("../x"))
    assertFalse(VideoSync.isVideoId("a.mp4"))
    assertFalse(VideoSync.isVideoId("x".repeat(65)))
  }

  @Test
  fun fileNamesMapBackToIds() {
    assertEquals("BV1.mp4", VideoSync.fileName("BV1", "mp4"))
    assertEquals("BV1.mp4.part", VideoSync.partName("BV1", "mp4"))
    assertEquals(VideoSync.ParsedName("BV1", "mp4", false), VideoSync.parseFileName("BV1.mp4"))
    assertEquals(VideoSync.ParsedName("BV1", "mkv", true), VideoSync.parseFileName("BV1.mkv.part"))
    assertNull(VideoSync.parseFileName("BV1"))
    assertNull(VideoSync.parseFileName(".mp4"))
    assertNull(VideoSync.parseFileName("a b.mp4"))
    assertNull(VideoSync.parseFileName("BV1.MP4"))
  }

  @Test
  fun resumePlans() {
    // 没有 .part / 版本对不上 / 比电脑上的还大：从头来
    assertEquals(VideoSync.ResumePlan.Restart, VideoSync.planResume(0, null, "\"e1\"", 100))
    assertEquals(VideoSync.ResumePlan.Restart, VideoSync.planResume(40, "\"e0\"", "\"e1\"", 100))
    assertEquals(VideoSync.ResumePlan.Restart, VideoSync.planResume(40, null, "\"e1\"", 100))
    assertEquals(VideoSync.ResumePlan.Restart, VideoSync.planResume(140, "\"e1\"", "\"e1\"", 100))
    assertEquals(VideoSync.ResumePlan.Resume(40), VideoSync.planResume(40, "\"e1\"", "\"e1\"", 100))
    assertEquals(VideoSync.ResumePlan.Complete, VideoSync.planResume(100, "\"e1\"", "\"e1\"", 100))
  }

  @Test
  fun contentRange() {
    assertEquals(VideoSync.ContentRange(40, 99, 100), VideoSync.parseContentRange("bytes 40-99/100"))
    assertEquals(VideoSync.ContentRange(0, 9, -1), VideoSync.parseContentRange("bytes 0-9/*"))
    assertNull(VideoSync.parseContentRange("bytes */100"))
    assertNull(VideoSync.parseContentRange("bytes 9-0/100"))
    assertNull(VideoSync.parseContentRange(null))
  }

  @Test
  fun writeModes() {
    // 206 从要的地方接上：接在后面写
    assertEquals(VideoSync.WriteMode.Append, VideoSync.writeModeFor(206, "bytes 40-99/100", 40, 40, 100))
    // 200 = 文件换过（If-Range 没对上）或没带 Range：从头写
    assertEquals(VideoSync.WriteMode.Truncate, VideoSync.writeModeFor(200, null, 40, 40, 100))
    assertEquals(VideoSync.WriteMode.Truncate, VideoSync.writeModeFor(200, null, 0, 0, 100))
    // 206 却是从头给的：从头写
    assertEquals(VideoSync.WriteMode.Truncate, VideoSync.writeModeFor(206, "bytes 0-99/100", 40, 40, 100))
    // 接不上的分段：不写
    assertTrue(VideoSync.writeModeFor(206, "bytes 50-99/100", 40, 40, 100) is VideoSync.WriteMode.Fail)
    assertTrue(VideoSync.writeModeFor(206, null, 40, 40, 100) is VideoSync.WriteMode.Fail)
    // 416：已有的和电脑上一样大就算下完
    assertEquals(VideoSync.WriteMode.AlreadyComplete, VideoSync.writeModeFor(416, "bytes */100", 100, 100, 100))
    assertTrue(VideoSync.writeModeFor(416, "bytes */100", 120, 120, 100) is VideoSync.WriteMode.Fail)
    assertTrue(VideoSync.writeModeFor(404, null, 0, 0, 100) is VideoSync.WriteMode.Fail)
  }

  @Test
  fun catalogParsing() {
    val text = """{"success":true,"data":[
      {"id":"BV1","source":"bili","bvid":"BV1","title":"一","duration_sec":61,"bytes":100,"ext":"mp4","etag":"\"e1\"","time":5,"transcribed":true,"context_page_id":"p1"},
      {"id":"../x","bytes":100,"ext":"mp4","etag":"\"e\""},
      {"id":"BV2","title":"","duration_sec":null,"bytes":0,"ext":"mp4","etag":"\"e\""},
      {"id":"BV3","title":"","duration_sec":null,"bytes":7,"ext":"mkv","etag":"\"e3\"","context_page_id":null}
    ]}"""
    val list = VideoSync.parseCatalog(text, "pc")!!
    assertEquals(listOf("BV1", "BV3"), list.map { it.id })
    assertEquals(61L, list[0].durationSec)
    assertEquals("p1", list[0].contextPageId)
    assertEquals("BV3", list[1].title)
    assertNull(list[1].durationSec)
    assertNull(list[1].contextPageId)
    // 对面不是电脑 / 回得不对
    assertNull(VideoSync.parseCatalog("""{"success":false,"error":"x"}""", "pc"))
    assertNull(VideoSync.parseCatalog("not json", "pc"))
    // 存下来再读回来一样
    assertEquals(list, VideoSync.catalogFromJson(VideoSync.catalogToJson(list)))
  }

  @Test
  fun catalogsMergeKeepNewest() {
    val merged = VideoSync.mergeCatalogs(listOf(listOf(remote("A", time = 1, device = "pc1")), listOf(remote("A", time = 3, device = "pc2"), remote("B", time = 2))))
    assertEquals(listOf("A", "B"), merged.map { it.id })
    assertEquals("pc2", merged[0].deviceId)
  }

  @Test
  fun rowsAndTodo() {
    val catalog = listOf(remote("A", bytes = 100, time = 10), remote("B", bytes = 200, time = 20), remote("C", bytes = 300, time = 30))
    val local = listOf(
      VideoSync.LocalFile("A.mp4", 100, 50),
      VideoSync.LocalFile("B.mp4.part", 80, 60),
      // 电脑上已经没有了、也没选的半截：列出来让主人删
      VideoSync.LocalFile("Z.mp4.part", 5, 70),
      VideoSync.LocalFile("junk.txt.tmp", 1, 1),
    )
    val known = mapOf("Y" to VideoSync.Known("Y", "选过的", 30, null, "Y", false))
    val rows = VideoSync.rows(catalog, local, setOf("A", "B", "Y"), known)
    // 下完的在前；再是选了的（按时间从新到旧：B 用电脑上的时间，Y 不知道）；最后只在电脑上的 / 剩半截的
    assertEquals(listOf("A", "B", "Y", "Z", "C"), rows.map { it.id })
    val byId = rows.associateBy { it.id }
    assertEquals(VideoSync.Status.HERE, byId.getValue("A").status)
    assertEquals(true, byId.getValue("A").peer)
    assertEquals(VideoSync.Status.QUEUED, byId.getValue("B").status)
    assertEquals(80L, byId.getValue("B").partBytes)
    assertEquals(200L, byId.getValue("B").bytes)
    assertEquals(VideoSync.Status.DESKTOP, byId.getValue("C").status)
    assertFalse(byId.getValue("C").here)
    // 选了但电脑清单里没有：认得名字，peer = false
    assertEquals("选过的", byId.getValue("Y").title)
    assertEquals(false, byId.getValue("Y").peer)
    assertEquals(listOf("Z.mp4.part"), byId.getValue("Z").files)
    // 认不出来的文件不进视频列表
    assertFalse(byId.containsKey("junk"))
    assertEquals(listOf(VideoSync.Status.HERE, VideoSync.Status.QUEUED, VideoSync.Status.QUEUED, VideoSync.Status.DESKTOP, VideoSync.Status.DESKTOP), rows.map { it.status })

    // 还没拿到过电脑清单：peer = null
    assertNull(VideoSync.rows(null, local, emptySet(), emptyMap()).first { it.id == "A" }.peer)

    // 要下的：选了、手机上没有、清单里有
    assertEquals(listOf("B"), VideoSync.todo(catalog, local, setOf("A", "B", "Y")).map { it.id })
  }

  @Test
  fun meteredPolicy() {
    assertTrue(VideoSync.networkAllowed(metered = false, allowMetered = false))
    assertFalse(VideoSync.networkAllowed(metered = true, allowMetered = false))
    assertTrue(VideoSync.networkAllowed(metered = true, allowMetered = true))
  }
}
