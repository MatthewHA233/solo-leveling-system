package com.solevup.mobile.watch

import android.content.Intent
import android.content.pm.PackageManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.text.Collator
import java.util.Locale
import java.util.concurrent.Executors

// 手机执行监督规则 · JS 的桥（src/lib/watch-native.ts）：开关、状态、叫原生重拉规则、列出手机上的应用。
class WatchModule(private val reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {
  private val io = Executors.newSingleThreadExecutor { r -> Thread(r, "solevup-watch-bridge").apply { isDaemon = true } }

  init {
    WatchEnforcer.init(reactContext)
    WatchEnforcer.statusListener = {
      if (reactContext.hasActiveReactInstance()) {
        reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("WatchStatusChanged", null)
      }
    }
  }

  override fun getName(): String = "Watch"

  @ReactMethod
  fun addListener(eventName: String) {}

  @ReactMethod
  fun removeListeners(count: Double) {}

  @ReactMethod
  fun getStatus(promise: Promise) {
    io.execute {
      try {
        promise.resolve(WatchEnforcer.statusJson(reactContext))
      } catch (t: Throwable) {
        promise.reject("WATCH_STATUS_FAILED", t.message, t)
      }
    }
  }

  @ReactMethod
  fun setEnabled(on: Boolean, promise: Promise) {
    try {
      WatchEnforcer.setEnabled(reactContext, on)
      promise.resolve(null)
    } catch (t: Throwable) {
      promise.reject("WATCH_ENABLE_FAILED", t.message, t)
    }
  }

  @ReactMethod
  fun refresh() {
    WatchEnforcer.refresh(reactContext)
  }

  /** 能从桌面打开的应用（不含自己），按名字排 */
  @ReactMethod
  fun listInstalledApps(promise: Promise) {
    io.execute {
      try {
        val pm = reactContext.packageManager
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val seen = HashMap<String, String>()
        for (ri in pm.queryIntentActivities(launcher, PackageManager.MATCH_ALL)) {
          val pkg = ri.activityInfo?.packageName ?: continue
          if (pkg == reactContext.packageName || seen.containsKey(pkg)) continue
          seen[pkg] = try { ri.activityInfo.applicationInfo.loadLabel(pm).toString() } catch (_: Throwable) { pkg }
        }
        val collator = Collator.getInstance(Locale.CHINA)
        val arr = Arguments.createArray()
        for ((pkg, label) in seen.entries.sortedWith { a, b -> collator.compare(a.value, b.value) }) {
          arr.pushMap(Arguments.createMap().apply {
            putString("pkg", pkg)
            putString("label", label)
          })
        }
        promise.resolve(arr)
      } catch (t: Throwable) {
        promise.reject("WATCH_APPS_FAILED", t.message, t)
      }
    }
  }
}
