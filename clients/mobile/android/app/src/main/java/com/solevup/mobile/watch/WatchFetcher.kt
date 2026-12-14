package com.solevup.mobile.watch

import android.content.Context
import com.solevup.mobile.solevupdb.ProtocolStore
import com.solevup.mobile.solevupdb.SolevupDb
import org.json.JSONObject

// ══════════════════════════════════════════════
// 手机执行监督规则 · 取一份协议、章程、监督规则、预设（存盘格式见 WatchModel.kt WatchSnapshot.parse）
//   协议志现在手机上有自己的一份（solevupdb/ProtocolStore.kt，跟着局域网同步和电脑互推），这里直接读本机库，
//   不再经局域网拉电脑：电脑不在也照手机上最新的那份执行。
//   形状和以前从电脑接口拉的一样（{ fetched_at, protocols: [{ id, name, view }], rules, presets }），
//   fetched_at 现在是读库的时刻。WatchEnforcer 照旧把它存成 filesDir/watch/snapshot.json，
//   只当缓存：进程刚起来、还没读库时先用它。
// ══════════════════════════════════════════════

object WatchFetcher {
  fun fetch(context: Context): JSONObject =
    ProtocolStore.watchSnapshot(SolevupDb.shared(context).readableDatabase)
}
