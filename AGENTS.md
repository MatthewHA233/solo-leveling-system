# Solo Leveling System — 智能体项目指南

## 仓库结构

- `clients/desktop/` — Tauri 桌面端（Windows + macOS 跨平台），主开发目标
- `clients/mobile/` — React Native 0.85（Android 主，iOS 后续），开发分支 `feat/mobile`，预留 LAN/HTTP 接入 desktop 共享 DB
- `clients/mac_old/` — 早期纯 Swift / MenuBarExtra 原型，已归档不再维护

## Git 习惯

- **提交前先 `git pull --rebase`**（养成好习惯）。远端有 Windows 侧 Codex 智能体并行推送，本地直接 commit/push 容易和远端交错或冲突。工作区有未提交改动时先 `git stash` → `git pull --rebase` → `git stash pop`。
- commit/push 前先和用户打招呼（用户说提交时才提交）。

## 自动化审查修复交接

项目里有 Codex 自动化会定期审查提交，并把中文报告写到 `docs/自动化监控报告/提交风险监控/`。修复这些报告里的问题时，智能体按下面规则处理。

- 先读 `docs/自动化监控报告/提交风险监控/审查清单.md`，以其中的“问题追踪”为准；不要只凭某一份历史报告判断问题状态。
- 修复前明确问题 ID，例如 `AUDIT-005`，并确认当前 HEAD 是否仍存在。若问题已经被后续代码解决，只更新追踪状态或说明，不再改源码。
- 一次只修对应问题的最小范围，优先修根因；不要顺手重构无关模块、调整 UI、格式化大文件或改动未关联路径。
- 提交信息建议引用问题 ID 或来源提交 hash，例如 `fix(mobile): normalize sync timestamps (AUDIT-005)`，方便自动化下一轮识别修复提交并复审。
- 修复后必须运行或记录报告建议的最小验证步骤；无法验证时，在报告或提交说明里写清未验证项和原因。
- 修复提交本身会被下一轮自动化审查。若修复不完整或引入新问题，自动化会保留原问题为“当前仍存在/部分修复”，并另开追踪项。

## 构建

### Desktop 客户端（Tauri）

位于 `clients/desktop/`。Tauri 2 + React + Rust，跨平台共享主配置 + 平台特定叠加。

**正式打包（推荐用 npm 脚本）：**

```bash
cd clients/desktop

# Windows：cargo-xwin 跨编译，任意平台均可跑
npm run tauri:build:win

# macOS：需在 Mac 上跑
npm run tauri:build:mac
```

**配置文件分工：**
- `src-tauri/tauri.conf.json` — 共享主配置（productName / identifier `com.solo-leveling.system` / 版本 / 窗口）
- `src-tauri/tauri.windows.conf.json` — Windows 叠加：MSI + NSIS targets + FFmpeg 资源
- `src-tauri/tauri.macos.conf.json` — macOS 叠加：APP + DMG targets + `macOSPrivateApi` + FFmpeg 资源

**产物路径：**
- Windows：`src-tauri/target/x86_64-pc-windows-msvc/release/bundle/{msi,nsis}/`
- macOS：`src-tauri/target/release/bundle/{macos,dmg}/`

#### Windows 开发工作流

**无 Visual Studio，使用 `cargo-xwin` 交叉编译。**

**绝对禁止的操作：**

| 操作 | 原因 |
|------|------|
| `cargo check` / `cargo xwin check` | 生成 ~5.5 GB 无用 debug 产物，且不产出可执行文件 |
| `cargo build` | 没有 VS 工具链会失败 |
| 自动运行 `npm run dev` | 用户自行启动 |
| 自主使用 release 编译（`npm run tauri:build:win`） | 除非用户明确要求 |

**开发模式（两个终端分开跑）：**

```bash
# 终端 1：前端 Vite 热更新（用户自己启动）
npm run dev

# 终端 2：Rust 后端 debug 编译
cd clients/desktop/src-tauri && cargo xwin build
```

**产物：** `target/x86_64-pc-windows-msvc/debug/solo-leveling-system.exe`（**不是** `target/debug/`，那是 host target 残留无用）

#### Windows Rust 修改后的开发工作流

只要改了 `clients/desktop/src-tauri/src/**/*.rs`，按下面顺序处理。不要直接在应用运行时编译，因为 `solo-leveling-system.exe` 会占用 debug 产物。

```powershell
# 1. 关闭当前运行的应用进程
Get-Process solo-leveling-system -ErrorAction SilentlyContinue | Stop-Process -Force

# 2. 编译纯后端 debug 产物（用绝对路径，避免终端工作目录漂移）
cd D:\my_pro\GitHub\solo-leveling-system\clients\desktop\src-tauri
cargo xwin build

# 3. 如需调试 WebView2/MCP，用远程调试端口重启 exe
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
D:\my_pro\GitHub\solo-leveling-system\clients\desktop\src-tauri\target\x86_64-pc-windows-msvc\debug\solo-leveling-system.exe
```

注意：前端 Vite dev server 由用户自己保持运行，智能体不要自动运行 `npm run dev` 或 `npm run build`，除非用户明确要求。

#### macOS 开发工作流

**原生 cargo + Tauri CLI，跟 Windows 不一样：mac 上 `npm run dev` 由智能体自己后台跑**，因为 `tauri dev` 在两端工具链都装齐的 mac 上能稳定起，没有 Windows 那种"vite 长跑 + cargo xwin build 单次"的拆分需求。

**绝对禁止的操作：**

| 操作 | 原因 |
|------|------|
| `cargo build` / `cargo check` | `tauri features ↔ conf.json allowlist 不匹配` — `app.macOSPrivateApi: true` 只在 `tauri.macos.conf.json` overlay 里声明，cargo 不读 overlay。**只有** `tauri dev` / `tauri build` 会 merge overlay |
| 自主使用 release 打包（`npm run tauri:build:mac`） | 除非用户明确要求 |
| 用 `TAURI_CONFIG` env 绕开 conf overlay | build script 不读 runtime env，绕不过去 |

**开发模式（两个后台进程，都由智能体起）：**

```bash
# 终端 1：前端 Vite（tauri.conf.json 配置的 devUrl 是 http://localhost:5172）
cd clients/desktop && npm run dev

# 终端 2：Tauri dev（合 mac overlay → cargo run → 启 .app 窗口）
cd clients/desktop && PATH="$HOME/.cargo/bin:$PATH" npx tauri dev
```

**关键细节：**
- `tauri.conf.json` **没**设 `beforeDevCommand`，所以 `tauri dev` 自己不起 vite —— 必须先起 vite（或并行），不然会一直 `Warn Waiting for your frontend dev server to start on http://localhost:5172/...`
- 启动顺序：vite 起到监听 5172 → tauri dev 探测到 → cargo run 增量编译 rust → `[App] SOLO LEVELING SYSTEM 启动完成` → .app 窗口弹出

**产物：** `target/debug/solo-leveling-system`（native binary，tauri dev 自动启动 `.app` 窗口、按 ctrl-C 退出会自动清理）

**Rust 修改后重启：**
```bash
# kill 全部 dev 进程
pkill -f "tauri dev|solo-leveling-system|target/debug/Solevup|cargo run|vite"   # 可执行文件现在叫 Solevup

# 重新按上面 2 个终端的顺序起
```

**⚠️ Cargo.toml 被 tauri dev 自动污染的坑：**

mac 上跑 `tauri dev` / `tauri build` 时，Tauri CLI 的"修复辅助"会**自动把 `macos-private-api` 加到 base `[dependencies].tauri.features`**，让 cargo run 不报 `tauri features ↔ conf.json allowlist 不匹配`。但这违反 03e43e0 commit 设计的"macOS-only 特性隔离"，会让 Windows `cargo xwin build` 报反向错误。

**所以：mac 上 `tauri dev` 跑过后，commit 前必须 revert `Cargo.toml`：**

```bash
git diff clients/desktop/src-tauri/Cargo.toml   # 应该只看到 base features 多了 macos-private-api
git checkout -- clients/desktop/src-tauri/Cargo.toml
```

`grep` 验证 base 应该是 `["protocol-asset", "tray-icon"]`、target 块才有 `["macos-private-api"]`。

#### 跨平台特性配置（Cargo.toml）

`tauri` 的 `macos-private-api` 特性**只在 macOS 启用**（透明 Fairy 窗口需要）。Cargo.toml 已用 target-specific 依赖块隔离：

```toml
[dependencies]
tauri = { version = "...", features = ["protocol-asset", "tray-icon"] }

[target.'cfg(target_os = "macos")'.dependencies]
tauri = { version = "...", features = ["macos-private-api"] }
```

如果给 base `[dependencies]` 加 macOS-only 的特性，Windows 编译会报 `tauri features ↔ conf.json allowlist 不匹配` 错误。

#### WebView2 DevTools MCP 调试

用于调试 Tauri 内嵌 WebView2 页面，例如 `bailian-login`。Chrome DevTools MCP 可以连接到 WebView2 暴露出来的远程调试端口，这样智能体就能直接查看真实 DOM、页面文本、控制台和截图，不必靠猜测页面结构。

CC Switch 里新增 MCP 时，完整 JSON 配置如下：

```json
{
  "type": "stdio",
  "command": "cmd",
  "args": [
    "/c",
    "npx",
    "-y",
    "chrome-devtools-mcp@latest",
    "--browser-url=http://127.0.0.1:9222",
    "--no-usage-statistics"
  ],
  "env": {
    "SystemRoot": "C:\\Windows",
    "PROGRAMFILES": "C:\\Program Files"
  }
}
```

启动开发版应用时，需要先打开 WebView2 远程调试端口：

```powershell
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222"
D:\my_pro\GitHub\solo-leveling-system\clients\desktop\src-tauri\target\x86_64-pc-windows-msvc\debug\solo-leveling-system.exe
```

使用 MCP 前，先确认端口已经可访问：

```text
http://127.0.0.1:9222/json/version
```

正常情况下，MCP 能看到主 Vite 页面、`bili-login`、`bailian-login` 和 `#fairy` 等 WebView 页面。智能体可先用 `chrome devtools` 搜索工具，然后调用 `list_pages`、`select_page`、`take_snapshot`、`list_console_messages` 或截图工具来调试当前 WebView2 会话。

### Mobile 客户端

位于 `clients/mobile/`。React Native 0.85，自家 native module（SolevupDb / SyncServer / SyncClient / Updater / Perception / Omni / Voice / FairyFs / ChatImage / Network），不引第三方"非必要"的 native 包；可视化基础设施类的（`react-native-svg`、`react-native-safe-area-context` 等）按需引入，放视频用 `react-native-video`（6.20.0，钉死版本；新架构下走 Interop Layer）。Android + iOS 共享 TS 代码。开发分支 `feat/mobile`，主开发目标先做 Android，iOS 后续补。

**包名：** `com.solevup.mobile`（入口 `MainActivity`）

#### 开发环境

- Node ≥ 20，JDK 17，Android SDK + emulator。`minSdk` 是 30（Android 11），更低的设备装不上
- 调试用 **MuMu 模拟器**（用户本机已装，adb 自动检测）— `adb devices` 应能看到一台 `127.0.0.1:xxxx`
- 屏幕已锁竖屏：`android/app/src/main/AndroidManifest.xml` 的 `MainActivity` 加了 `android:screenOrientation="portrait"`，改了要重新 `assembleDebug`

#### 启动开发（智能体自己管 Metro + APK 安装）

跟 desktop 不一样，mobile 这边 Metro 由**智能体后台跑**比较方便，用户只需要让模拟器开着即可。

```bash
# Metro：后台启动（用终端工具的后台模式）
cd clients/mobile && npm start
# 如果端口 8081 被占，先：lsof -ti:8081 | xargs kill -9

# 装 debug APK 到模拟器并启动（首次 / native 改动后）
cd clients/mobile && npx react-native run-android
```

之后改 RN/TS 代码靠 Fast Refresh 或 reload（见下），不用再跑 `run-android`。

只有这些情况要重跑 `run-android`：
- 改了 `android/` 下的 native 配置（AndroidManifest、build.gradle、icons）
- 加了带 native module 的 npm 包
- 重启了模拟器或 app 卸载后

如果 `run-android` 报 `Permission denied: gradlew`：
```bash
chmod +x clients/mobile/android/gradlew
```

启动 Metro 后用户开模拟器即可看到 app；智能体通过 adb 截图验证 UI。

#### Fast Refresh / Reload

- 改 RN 组件 / 样式 → Metro Fast Refresh 自动生效，不用 reload
- 改 `useRef(PanResponder.create(...))` 这种闭包捕获的内部 ref → Fast Refresh 不会重建 ref，**必须 reload** 才能看到新逻辑
- 改 `mock.ts` module-level state（如 `overrides` Map）→ reload 会清空

**Reload 命令：**
```bash
# 弹出 RN Dev Menu（在 MuMu 上等同于摇晃手机）
adb shell input keyevent 82

# 在 MuMu 默认分辨率 1440x2560 下，Reload 菜单项约在 (720, 1031)
adb shell input tap 720 1031
```

或者用户在 Metro 终端按 `r`。

#### adb 调试套路

MuMu 默认 1440×2560，density 360。调试 UI 主要靠截图回看（uiautomator 在 MuMu 上没有，dump 不出 view tree）。

```bash
# 屏幕分辨率
adb shell wm size && adb shell wm density

# 截图（推荐流程：先截到设备，再 pull 到本地 /tmp）
adb shell screencap -p /sdcard/shot.png
adb pull /sdcard/shot.png /tmp/shot.png
# 然后用读文件工具读 /tmp/shot.png 看图

# 点击 / 滑动
adb shell input tap <x> <y>
adb shell input swipe <x1> <y1> <x2> <y2> <duration_ms>
# 注意 swipe 偶尔会报 SecurityException INJECT_EVENTS，
# 一般是模拟器临时状态，过会儿就好

# 看 JS console.log 输出
adb logcat -c                      # 先清掉旧日志
# 触发要观察的操作
adb logcat -d -s ReactNativeJS:V   # 倒出本次日志

# 重启 app（保留模拟器，不清前端 Metro）
adb shell am force-stop com.solevup.mobile
adb shell am start -n com.solevup.mobile/.MainActivity

# 查看包名
adb shell pm list packages | grep solo
```

#### MuMu / RN Fabric 已知渲染瑕疵

新架构 `newArchEnabled=true`（Fabric）下，MuMu 模拟器偶尔会把 absolute Text 在屏幕另一处复绘出"ghost"灰字，位置稳定但和实际渲染元素无关。

**诊断方法：** 把怀疑 Text 的 `color` 临时改成 `#FF0000`。如果 ghost 仍是深色（不是红），说明它不是该 Text 元素 → MuMu 渲染 bug，真机不会出现，可以忽略。

#### LSP 误报

`Cannot find name 'Map' / 'Set'` 之类是 false positive（`node_modules` 没装 TS lib types 时），实际 Metro 编译 + 运行都正常。已用 `tsc --noEmit` 验证过。看到这类 diagnostics 直接忽略。

#### 打包 APK

```bash
cd clients/mobile/android
./gradlew assembleRelease
# 产物：app/build/outputs/apk/release/app-release.apk
```

iOS 打包待补（需要 macOS + Xcode 真机签名）。

#### 版本号 + OSS 发布 + 自更新

**版本号手动维护**：`clients/mobile/VERSION` 两行 properties，gradle 读取 → BuildConfig 注入：

```
versionName=0.0.0.1
versionCode=1
```

四位号 `a.b.c.d`，`versionCode` 单调递增即可（OSS latest.json 用 versionCode 整数比较新旧）。

**OSS 端点配置**：`clients/mobile/sls.properties`（已 gitignore，模板见 `sls.properties.example`）：

```
ossEndpoint=oss-cn-heyuan.aliyuncs.com
ossBucket=horizn
ossPathPrefix=solo-leveling
ossCustomDomain=                   # 留空走原生 https://{bucket}.{endpoint}；配了优先 CDN
```

gradle 自动拼 `SLS_UPDATE_MANIFEST_URL = {base}/{prefix}/android/latest.json` 注入 BuildConfig；
`Updater.getUpdateManifestUrl()` 暴露给 JS，**TS / Kotlin 都不能再硬编码 URL**。

**OSS 路径布局**（覆盖式 — 测试期间只保留 latest）：

```
solo-leveling/android/
  latest.json                       # version_name / version_code / url / sha256 / changelog
  releases/sls-{name}-vc{code}-{sha12}.apk  # 文件名带 sha256 前 12 位，每次发布永远是新 URL → 绕开 CDN 旧缓存；OSS 仍只保留 latest 一份
```

**OSS AK/SK** 从 `~/Projects/Github/MW_ActivityMonitor/.env` 复用（`OSS_ACCESS_KEY_ID/SECRET`，同一台机器一套钥匙）。
**绝对禁止**把 AK/SK 写进 sls 仓库的任何文件。

**标准发布流程（双击 .command，智能体不直接跑 python）**：

`clients/mobile/release.command` 是 mac Finder 双击入口（已 chmod +x）。智能体的角色，**严格按顺序，每一步都不可省略**：

1. 改 `clients/mobile/VERSION`（手动 bump 两个值 versionName + versionCode）
2. 写本次 changelog 到 `clients/mobile/CHANGELOG.next.md`
3. **commit 所有相关改动**（VERSION、源码等）—— commit 后工作区 clean，stamp 会记录干净 HEAD；否则脚本第 [3/8] 步会判 dirty 强制重 build
4. **🚨 智能体跑 `python3 scripts/release_mobile.py --build-only`**（background，3~8 分钟首次 / ~30s 增量）—— 这会 build APK 并写新鲜度 stamp（git HEAD + dirty 状态）；`--build-only` 不走 OSS 网络，不怕 Clash 代理
5. build 完成后用 `aapt dump badging app-release.apk` 校验内嵌 versionCode/versionName == VERSION（必做，结果必须出现在对话里给用户看到）
6. **校验通过后**才 `open -R clients/mobile/release.command` 用 Finder 选中显示
7. **由用户双击 .command** 启动 Terminal 跑上传；脚本会清 Clash 代理 env、读 changelog、校验 APK 版本 + stamp HEAD 匹配后上传（一般不出错，无需用户回贴日志，除非用户主动说有问题）

> 🚨🚨🚨 **第 4 步绝不可省略 —— 惨痛血泪教训**：
>
> 0.0.0.8 那次发布事故的真实根因 = 智能体**直接跳到第 6 步**让用户双击 .command，没预 build。脚本里有 fallback build，但当时 release.command 不带 `--build`，python 脚本看到 `app-release.apk` 已存在（vc7 的旧产物）就**复用上传**了，于是 manifest 写 vc8 / APK 内部还是 vc7，手机检测到更新但装的是旧版，CDN 还缓存 4~8 小时无法刷新，排查耗了一整下午。
>
> **三层防护（不要因此放松第 4 步）**：
> - **`--build-only` 写 stamp**：APK 旁边写 `app-release.apk.stamp.json` 记录 `git_head + git_dirty + built_at`
> - **脚本 [3/8] 复用条件（任一不满足都重 build）**：APK 存在 + 内嵌版本 == VERSION + stamp 存在 + stamp.git_head == 当前 HEAD + stamp.git_dirty == false + 当前工作区 clean
> - **上传前 verify_apk_version 兜底**：aapt 再读一次内嵌版本
>
> 这三层中只要 stamp 校验是核心 —— 它捕获"VERSION 没变但源码变了"的场景（AUDIT-023）。智能体必须先 commit 再 build，让 stamp 锚定干净 HEAD。
>
> **强制 clean build**：`cd clients/mobile/android && ./gradlew clean` 然后再跑 `--build-only`（缓存出问题时用）
>
> **绝对禁止智能体自己直接跑 `python3 release_mobile.py`（不带 --build-only）走正常上传** —— 智能体的后台终端继承 Clash 代理，OSS 国内域会 502 / 超慢；上传必须由用户双击 .command 走（脚本里 unset 了代理 env）

**为什么不让智能体直接 `python3 scripts/release_mobile.py`：**
- 智能体的后台终端继承 mac 全局代理（Clash 等），OSS 国内域被代理走会 502 / 超慢
- 用户的全局代理是 codex/其他工具需要的，不能关
- `.command` 里 `unset http_proxy https_proxy ...` 干净绕开

`release.command` 还会在发布成功后问"是否清空 `CHANGELOG.next.md`"，下一版本重新写。

**发布脚本** `scripts/release_mobile.py`（依赖 `oss2 python-dotenv`）的细节，**仅供调试/绕路时直接调用**：
- 上传走 `oss2.resumable_upload` 4 线程 multipart，4MB part_size，> 10MB 自动分片（50MB APK 实测 11s ≈ 4.5MB/s；单流模式被国内 ISP 限速到 80KB/s）
- 上传前用 `aapt dump badging` 校验 APK 内嵌 `versionName/versionCode` 必须等于 `clients/mobile/VERSION`，避免旧 APK 被新 manifest 发布
- 阶段化打印 `[n/8]` 进度 + 每步耗时 + 实时进度条/速度
- 默认覆盖式：先清 `solo-leveling/android/releases/` 下旧 `.apk` 再传新的；`latest.json` 直接 PUT 覆盖

```bash
# 紧急 / 调试用法（绕过 .command）：
unset http_proxy https_proxy && \
python3 scripts/release_mobile.py --changelog "..." [--build] [--dry-run] [--min-supported N]
```

发布前自己改 `clients/mobile/VERSION` 两个值；脚本不会自动 bump。

**自更新流程（mobile 端）**：
- `Updater` NativeModule（`clients/mobile/android/.../updater/`）+ `src/lib/updater.ts`
- 启动 PerceptionScreen 时静默 `checkForUpdate()` 拉 latest.json 对比 BuildConfig.SLS_VERSION_CODE
- 有新版本弹 ConfirmDialog（用户可"稍后"）；手动按"检查更新"也走同一路径
- 点确认 → `DownloadManager` 下到 `getExternalFilesDir("updates")/{远端APK文件名}`，不要固定 `sls-latest.apk`，否则部分 OEM 安装器会按 FileProvider `content://` URI 缓存旧 APK 元数据
- 完成后 FileProvider 包装 → `ACTION_VIEW application/vnd.android.package-archive` 拉系统安装器
- 用户首次需要在系统设置允许"未知来源安装"；Android 不允许完全无感更新
- 权限：manifest 加了 `REQUEST_INSTALL_PACKAGES`，FileProvider authorities=`${applicationId}.fileprovider`，paths 配 `external-files-path name="updates" path="updates/"`

#### 局域网同步

同步服务随进程启动（`android/.../sync/SyncRuntime.kt`），不依赖打开感知层页面；感知层页面只做配对（`src/components/sync/PairingCard.tsx`）。端口 `39733`，和 desktop 一致（`clients/desktop/src-tauri/src/api.rs`）。

- 常驻：前台服务 `sync/SyncService.kt`（通知栏一条低优先级通知），打开应用、开机、应用更新后拉起。
- 后台放慢：一轮要双向传整份数据，手机不在前台时广播带 `sync_after_s=300`，两端都按 5 分钟一轮；回到前台立刻同步。规则两端各有一份（`SyncRuntime.kt`、`sync_engine.rs maybe_sync_on_discover`），改规则要同时改两端。

- 配对：一边显示 6 位配对码（5 分钟有效、用一次就失效、错 5 次作废），另一边用它调 `POST /api/sync/pair` 换长期令牌，两边都存进 `linked_devices.auth_token`。之后的请求带 `Authorization: Bearer`，发现到的新地址要通过挑战应答才用。只有 `hello`、`pair`（手机端还有 `ping`）不要令牌。流量仍是明文 HTTP。规则两端各有一份（`sync_auth.rs`、`SyncPairing.kt`），改规则要同时改两端。
- 只传变过的：每台对端存一对游标（桌面端表 `sync_cursors`，手机端存在 `sync_meta` 里），记上次拉到、推到哪个时刻。一轮只拉 `export?since=` 游标之后的、只推游标之后的，各往回多带 26 小时（有几张表存 UTC 时间，和本地时间的游标按字符串比会差出时区）；没有游标或重新配对后整份传一次，之后每 24 小时在后台整份对一次，不在刚启动的 10 分钟内做。协议没改，`export(since)` 和 `import` 本来就支持。规则两端各有一份（`sync_engine.rs` 文件头有完整说明、`SyncClient.kt` + `SyncCoordinator.kt`），改规则要同时改两端。
- 写入后直推：会同步的数据一写成功，攒 300 毫秒，把推游标之后的变化直接 POST 给对端的 `import`，不拉、不发界面事件；对端不在线就 30 秒后再试，期间的变化下次一起带。桌面端在 API 层挂了一层（`api.rs notify_daynight_change`，管 `/api/activities/*`、`/api/plans/*`、`/api/islands*`、`/api/island-checks`、`/api/sync/settings`；Key 和模型绑定走 Tauri 命令，不经过这层，等整轮带）；手机端在 `SolevupDbModule.kt` 各个写入方法里调 `SyncRuntime.notifyLocalChange()`，新加会同步的写入方法要补一行。发现触发的整轮只是兜底，两端都是一分钟冷却。
- 全量 `/api/sync/{hello,export,import}`：活动数据、Key、模型用量，按 LWW 合并。Fish Key 也在 Key 库里（`provider='fish'`、`id='fish-audio'`）。
- Key 启用：每个提供商一把。没有启用的就启用最近更新的一把，不改 `updated_at`，打开数据库和同步导入后都检查。规则两端各有一份（`db.rs ensure_provider_active_keys`、`SolevupDb.kt ensureProviderActiveKeys`），改规则要同时改两端。
- 设置：表 `synced_settings`，跟着全量同步，按 `updated_at` 取新。现在只有 Fish 音色和模型，其他配置每台设备各管各的。手动改才写表，同步进来的只更新配置，不写回。规则两端各有一份（两端 `lib/agent/synced-settings.ts`、`db.rs SYNCED_SETTING_KEYS`、`SolevupDb.kt SYNCED_SETTING_KEYS`），改规则要同时改两端。
- 模型库（`model_registry` + `model_pricing`）：跟着全量同步，两端都导出，收到后按行合并，`updated_at` 新的赢；删除留一行 `deleted_at` 标记传过去，种子、拉取或手动新增同一个 id 会恢复。规则两端各有一份（`db.rs import_sync` 的模型库一段、`SolevupDb.kt mergeModelCatalog`），改规则要同时改两端。
- 聊天增量 `/api/sync/chat`：触发器写 `chat_sync_log`，按对端存游标，不进全量导出。
- 聊天写入后直推：消息一落库（主人那句发出时、回复出完时，不等朗读），攒 80 毫秒，把聊天推游标之后的页直接 POST 给对端的 `/api/sync/chat`；对端收到就合进当前打开的会话和会话列表，不用重开。收到消息马上回头拉图片文件和录音文件。桌面端：`api.rs notify_daynight_change` 管 `/api/sessions*` → `sync_engine.rs note_chat_change / push_chat_to / pull_chat_files_from`，界面在 `App.tsx syncChatFromDb`（只有聊天的推送不重读昼夜表）；手机端：`SolevupDbModule.kt` 聊天写入方法调 `SyncRuntime.notifyChatChange()` → `SyncCoordinator.kt` → `SyncClient.pushChat / pullChatImagesFrom / pullChatAudioFrom`，界面在 `chat-sessions.ts syncCurrentFromDb`。规则两端各有一份，改规则要同时改两端。桌面端的消息行现在带界面定的 id，同一个 id 再写一次只补录音路径、时长、用量（`db.rs append_chat_messages`）；补上录音路径时登记同步日志，对端才知道来拉录音。
- 聊天里还有两种 `role='tool'` 的行跟着聊天增量走：`compact_summary`（压缩摘要）和 `tool_trace`（一轮的工具调用和结果）。格式和恢复规则两端各有一份（两端 `lib/agent/chat-history.ts`，逐字一致），改要同时改两端；搜索会话时两端都排除 tool 行。
- 合并规则两端各有一份（`db.rs chat_sync_import`、`SolevupDb.kt importChatPage`）。同一个 id 的消息只接受变长的版本；没变长但对面补上了录音路径、本地还没有的，只补录音路径和时长（朗读的录音落盘比回复晚）。改规则要同时改两端，并更新和运行 `python3 clients/mobile/alignment/chat_sync_sim.py`。
- 聊天图片文件在 `<数据目录>/chat-images/`，消息正文开头的 `[图片:id1,id2]` 标记随聊天同步。每轮同步后，发起方经 `GET /api/sync/chat-image/{id}`（要令牌）拉本机缺的文件，还没拉到时显示占位。标记规则两端各有一份（两端 `chat-images.ts`、`db.rs chat_image_ids`、`SolevupDb.kt chatImageIds`），拉取规则也是（`sync_engine.rs pull_chat_images`、`SyncClient.kt pullChatImages`），改规则要同时改两端。
- 聊天录音文件（语音气泡的 `.wav`）在 `<数据目录>/audio/<会话 id>/<文件名>.wav`，消息行的 `audio_path` 存的是 `<会话 id>/<文件名>.wav` 这个相对路径，两端一样，随聊天同步。文件和聊天图片一样另外拉：每轮同步后、收到聊天直推后，发起方经 `GET /api/sync/chat-audio?path=<相对路径>`（要令牌）拉本机缺的，一轮最多 32 个，新的先拉；对端也没有（404，或旧版本没有这个接口）的隔 10 分钟再问。相对路径会拼进本机路径，只收这个形状：正好两段，会话 id 只有字母、数字、`-`、`_`，文件名数字开头、只有字母、数字、`-`、`_`、`+`、以 `.wav` 结尾；收到的内容开头不是 WAV 的不存。文件没到之前：桌面端不给播放地址、只显示文字，到了补上（`lib/agent/chat-audio.ts`、`App.tsx attachArrivedAudio`）；手机端点播放提示「这条语音不在这台设备上」，到了可以再点（`useAudioPlayback.ts`）。规则两端各有一份（桌面端 `chat_audio.rs`、`sync_engine.rs pull_chat_audio`、`api.rs sync_chat_audio`、`db.rs chat_audio_paths`；手机端 `SyncProtocol.kt isChatAudioPath / isWavHeader`、`SyncClient.kt pullChatAudio`、`SyncHttpServer.kt handleChatAudio`、`SolevupDb.kt chatAudioPaths / chatAudioDir`），改规则要同时改两端。
- 清理聊天图片和录音只在本机（设置 → 存储空间，两端都有）：按会话清、点进「聊天图片 / 聊天录音」挑着删、按时间清（30 / 90 / 180 天前），只删这台设备上的文件，消息和文字留着，对端不动。有消息引用的删之前记进本机表 `chat_media_cleared`（不进同步），每轮同步和聊天直推后拉缺的文件时跳过它们，不然下一轮又拉回来。点占位（桌面端图片、手机端图片和语音的播放键）去已配对的设备取回，取到了才从表里拿掉；会话那一行的「取回」整个会话拿掉记录、马上拉一次。规则两端各有一份（桌面端 `chat_media.rs`、`storage_files.rs`、`sync_engine.rs pull_chat_images / pull_chat_audio / fetch_chat_media_from_peers`；手机端 `storage/ChatMedia.kt`、`ChatMediaStore.kt`、`StorageFiles.kt`、`SyncClient.kt pullChatImages / pullChatAudio / fetchOneChatFile`），改规则要同时改两端。
- 电脑上的视频下到手机（2026-12-15）：电脑上下载好的 B 站视频（`bili_video_assets` 下完的、文件还在的；转成 H.264 的那份写完了优先给它），id = BV 号，只按 id 找库里记着的文件。`GET /api/sync/videos` 给清单（标题、时长、大小、有没有转录、语境页 id、etag），`GET /api/sync/videos/{id}` 给文件，支持 Range 和 If-Range（etag 对不上整份重来），都要令牌（`sync_videos.rs`）。手机在 Fairy 设置 → 存储空间 → 视频里挑（`src/components/fairy/StorageVideos.tsx`）：「下到手机」选上，选了哪些存在 SharedPreferences `solevup_videos`（`videos/VideoStore.kt`），每轮同步完在后台下（`videos/VideoDownloads.kt`，`SyncRuntime` 同步完叫它），断了下次接着下（`.part` + etag）；默认只在不按流量计费的网络下（`isActiveNetworkMetered`），「用流量也下」打开才不管。文件在 `filesDir/videos/<id>.<扩展名>`，没下完的是 `<id>.<扩展名>.part`，不算没人用的文件；「从手机删掉」只删手机上这份。播放器是全屏的 `src/components/video/VideoPlayerHost.tsx`（挂在 `App.tsx`，`src/lib/video-player.ts` 叫出来，react-native-video）：手机上有放手机上的，没有就带令牌从电脑边下边放，都不行底下出一行「这个视频不在这台手机上」+「下到手机」；有语境页的画面下面跟着当前那句转录。笔记网页里点转录前面的时间：`NotePageView` 先发可取消的 `solevup:transcript-play-video`，手机的网页（`notes-mobile/host.ts`）拦下经桥接发 `playVideo`（`NotesScreen.tsx` 收），电脑上没人拦照旧开转录播放小窗。id 形状、文件名、续传规则两端各有一份（`sync_videos.rs` 文件头、`videos/VideoSync.kt` 文件头），改要两端一起改。
- 昼夜表的计划层（任务 `plan_nodes`、计划块 `planned_blocks`、浮岛 `plan_islands`、浮岛勾选 `plan_island_checks`）：跟着全量同步，`updated_at` 新的赢，删除是软删。本机每次改动的 `updated_at` 和上次同一秒就往后挪一秒；时间相同、对面是删除而本地还在，也采用（删除赢）。任务的截止日、优先级、备注、完成时间放在任务行可选的 `detail` 里，老版本不带就不覆盖本地。浮岛按 id、勾选按（日期, 浮岛, 事项）合并。规则两端各有一份（`islands.rs` 文件头、`PlanStore.kt` 文件头），改规则要同时改两端。
- 协议志（协议 `protocols`、章程 `protocol_charters`、章程各版 `protocol_charter_versions`、预设 `watch_presets`、监督规则 `watch_rules`、开局文档 `protocol_genesis`）：两端各存一份，跟着全量同步（`SyncExport.protocol_journal`，每张表一个数组，JSON 列原样当字符串传），写了就直推。按行 `updated_at` 新的赢，协议 / 预设 / 规则删除是软删；本机每次改动的 `updated_at` 和上次同一秒就往后挪一秒；时间相同、对面是删除而本地还在，也采用（删除赢）。章程按 `protocol_id` 合并、跟着协议走；章程各版只增不改，按 `uid` 去重（老库启动时补列补值）。电脑上的局 `protocol_sessions` 只从电脑单向给手机（整份带没结束的和最近 3 天的，手机存镜像、不导出，删协议的把关要看它）；拦截记录、灰色判断、小道、`watch_usage`、应用分类不同步。写入时的把关两端各一份（磨合期过了改条文 / 期限 / 循环要 `via = fairy` + 理由、还被调用的规则 / 还被用着的预设不让删、这一局靠着的协议不让删；手机多一条：手机正在执行的规则被它调用着也不让删），同步导入不做把关。电脑端 `protocol_sync.rs`（文件头有完整说明）+ `protocol_charter.rs charter_save` / `watch_rules.rs watch_preset_delete、watch_rule_delete` / `protocol.rs protocols_delete`；手机端 `solevupdb/ProtocolStore.kt`（同名函数，路径和返回形状照 `protocols_api.rs`，`src/lib/protocol/protocol-call.ts` 经 `SolevupDb.protocolCall` 调它）+ `ProtocolRules.kt`（校验和报错的话逐字照搬）+ `ProtocolJournal.kt`（线上格式）。规则两端各有一份，改规则要同时改两端；测试在 `protocol_sync.rs` 的 `#[cfg(test)]` 和 `app/src/test/.../solevupdb/ProtocolRulesTest.kt`。
- 浮岛 / 日程带的锁：规则文档里的 `lock`（应用按 `platform` 分 windows / mac / android，网站各端通用，条目可标灰色交给判断模型，`untilDone` = 做完才解开），跟着浮岛行同步。结构在两端的 `lib/islands/island-model.ts`（逐字一致）。执行现在只有桌面端 Windows：`lib/islands/use-island-lock.ts` 盯着今天的落点（位置确定、已开始、没做完才锁；估出来的位置不锁），调 `POST /api/island-lock/sync` 让后端开一局锁名单模式的协议（`protocol.rs island_lock_sync`，`protocol_id = island:<id>`，`rules.mode = block`），拦截和灰色判断复用协议那套（`protocol_watch.rs`、`protocol_gray.rs`、`focus_lock.rs`）。手机端和 Mac 还没有执行，手机端编辑浮岛时原样带回 `lock`。灰色项的判断标准是 `lock.intent`（一段话，最多 500 字，空 = 用名字），主人在浮岛编辑里手写，或 Fairy 用 `SaveIsland` 的 `lock_judge_prompt` 写；`SaveIsland` 还能定 `lock_apps`（只动这台设备平台的那几项，平台在两端各自的 `lib/islands/lock-platform.ts`）、`lock_sites`、`lock_gray`、`lock_until_done`。判断模型的三个选项是固定的。电脑上此刻正在执行的锁（手动开的协议或浮岛带的）每轮写进 Fairy 的实时背景（两端 `prompt-templates.ts` 的 D8 `lockState`；桌面端 `App.tsx refreshSystemPrompt` 读 `GET /api/protocol-session`，手机端 `lib/agent/chat-prompt.ts` 经局域网读同一个接口）。
- 当天的方案（A → B → C）：浮岛 / 日程哪一条到点没做上，桌面端自动出下一版把它往后安排，规则在 `lib/islands/day-plan.ts` 文件头（设计和取舍在 `docs/协议志梳理/07`）。一天一份 JSON 存在表 `day_plans`（`day_plan.rs`，`GET/PUT /api/day-plan`），只在这台电脑上，不进同步；取数和「属于协议的浮岛今天出不出现」的闸在 `lib/islands/day-plan-api.ts`（`loadDay` 给自动换方案 `use-day-plan-auto.ts`、锁 `use-island-lock.ts`、Fairy 的 `agent-tools-dayplan.ts` 共用）。浮岛规则里的 `fallback`（最短几分钟、保不保底）和 `protocolId` 跟着浮岛行同步，两端 `island-model.ts` 逐字一致。手机端：`day-plan.ts`、`use-islands.ts` 和桌面端逐字一致，`day-plan-api.ts` 同签名、经局域网读写电脑上的方案（界面读取每次最多等 1.2 秒，没等到先用上次读到的、晚到了再重算；Fairy 工具用的 `loadDay` 一定读电脑上现在那份，连不上就报连不上）；浮岛面板显示方案条、能退回 A，编辑里能改退路和所属协议，Fairy 有 `GetDayPlan` / `AdjustDayPlan`（`lib/agent/tools/dayplan-tools.ts`，导入之外和桌面端逐字一致）。手机端不自动换方案，换方案只在电脑上做。
- 标签说法：Fairy 记下的「主人这样说就是这个标签」存在标签行的 `aliases`（JSON 字符串数组），跟着标签行全量同步，`updated_at` 新的赢；老版本不带这个字段时不覆盖本地。Fairy 找标签先查它，对话背景里带最近用过的 30 条。规则两端各有一份（`db.rs set_activity_tag_aliases` 和 `import_sync` 的标签一段、`SolevupDb.kt setTagAliases` 和 `importSync`），改规则要同时改两端。
- 想法卡、锚点等表没有 `updated_at`，不在同步协议里，桌面端是唯一数据源。手机端经 `src/lib/desktop-api.ts` 直接读写已配对的桌面端，连不上时写入进待发送队列（`src/lib/ai/anchor-outbox.ts`）。
- 笔记变动通知：电脑上 `/api/notes/*`（和 `/api/context/cards*`、`/api/context/bindings*`）写成功后，攒 300 毫秒，向每台配对的设备 `POST /api/sync/notes-changed`（要令牌），body `{ "page_ids": [...] }`：`PATCH /api/notes/pages/{id}` 带那一页的 id，别的写入不知道改了哪页就是空数组，一批超过 200 个也当空数组。对端不在就算了（15 秒内不再试这台），手机前台有定时兜底。手机端收到发 JS 事件 `NotesChangedFromDesktop`（payload `{ pageIds: string[] }`，空 = 不知道哪几页；`DeviceEventEmitter.addListener` 订阅），不碰数据库。练习记录、附件、提到的静音、同步冲突的记录不算。桌面端 `api.rs notes_change_of` → `sync_engine.rs note_notes_change / push_notes_changed`，手机端 `SyncHttpServer.kt handleNotesChanged` → `SyncRuntime` → `SyncServerModule.onNotesChanged`。改规则要同时改两端。
- 笔记整页写入的版本守卫：`PATCH /api/notes/pages/{id}` 的 body 可以带 `base_updated_at`（读到的那一版的 `updated_at`）；和库里现在的不一样就不写，回 409 `{ success: false, data: { conflict: true, updated_at, page }, error }`，`page` 是现在那一版。写成了回 `{ vault, updated_at }`，`updated_at` 是写完以后的版本（同一把锁里读的，下一次当 `base_updated_at`）。不带照旧。电脑端整页存正文也带（编辑器、树状图、Fairy 建锚点这类读出来改完再存的，`components/notes/page-sync.ts`），撞上了用和手机同一份 `notes-merge.ts` 三方合并再存，最多三遍。笔记页的 `updated_at` 同一秒改两次也往后挪一秒，守卫才不会漏。`notes.rs notes_update_page_guarded`、`notes_api.rs update_page`。其他几样新的接口都兼容老手机：`POST /api/notes/pages` 认手机起的 `id`（uuid 写法，被占了报错），附件上传认 `client_name`（不合格或被占了照旧起名），`GET` 单页带 `block_times`（`note_blocks` 里每一块最后改内容的时刻，索引和正文对不上时不带），`GET /api/notes/mention-mutes` 列出屏蔽过的提到。
- 笔记（`note_pages` 和它的索引表）两端都能写，各存一份，后台实时对齐，不走全量同步。手机上的库文件是 `notes_mirror.db`（原生层 `android/.../notesmirror/NotesMirrorModule.kt` 只管存取，`src/lib/notes/notes-db.ts` 管怎么存、怎么改），手机里的笔记网页和 Fairy 的笔记工具只读写它，在线离线一个样，界面上不显示连没连上。对齐由 `src/lib/notes/notes-sync.ts` 经 `/api/notes/*`（带令牌）做，文件头写了完整规则：
  1. 推：手机上一写进库就推（攒 300 毫秒）。新建、挪、删、附件这类动作排队按先后推；改过的页先读电脑上现在那一版，没变就直接推，变了就三方合并（`notes-merge.ts`，基线 = 上次对齐时那一版；同一块两边都改了后改的赢，输的那一版放在页尾「另一边的版本」里），带版本守卫推，撞上 409 重合再推，最多三遍。
  2. 拉：电脑推来 `NotesChangedFromDesktop` 时拉那几页；前台每 15 秒比一次页面树，回到前台、每 5 分钟整轮。手机上改过的那页走上面的合并。
  3. 整轮时再拉想法卡片、电脑上屏蔽过的提到，补语境页（照桌面端 `context-autofill.ts`）。
  4. 电脑这一边：手机推上来的写入写成了，`api.rs access_guard` 发 Tauri 事件 `notes:remote-changed { page_ids }`（空 = 不知道哪几页），笔记界面重读页面树和索引，开着那几页的编辑器（主页面、右边那一栏、想法卡片里嵌着的、锚点浮窗里的）把手里没存的按块合到新正文上、存掉、再显示，滚动位置和光标所在的块留着（`NotePageView.tsx applyLatest`）。
  三方合并 `notes-merge.ts` 两端各一份、逐字一致（手机 `src/lib/notes/`，电脑 `components/notes/`），改要两份一起改，手机 jest 里有比对两份的测试。合并规则改了要跑 `npx jest __tests__/notes-merge.test.ts __tests__/notes-sync.test.ts`。`components/notes/note-model.ts`、`anchor-domains.ts`、`context-blocks.ts` 也和桌面端逐字一致。
- 同步冲突（2026-12-14，主人：「要有详细的同步冲突管理」，不要横幅、不弹窗）：笔记左栏置顶一页「同步冲突」（`components/notes/ConflictsView.tsx`，手机经网页用同一个），旁边的小数字是没处理的条数。三种记录，格式和处理的纯函数在两端的 `notes-conflicts.ts`（逐字一致）：
  - 合并撞上了（同一块两边都改了、一边删一边改、标题这类字段两边都改了）：每一处两边各是什么、谁赢、为什么。手机上合（`notes-sync.ts`、`notes-db.ts editPage`）、电脑上合（`page-sync.ts` 撞上 409、`NotePageView` 重读别处的改动）都记。处理：保留现在这版 / 换成另一版 / 两版都留。
  - 手机上没推上去、作废了的（电脑拒收三次、电脑上整页彻底删了）：手机上那一版整份记着。处理：重新推 / 恢复成一页 / 丢弃。
  - 被盖掉的改动：昼夜表计划层和协议志按行同步时，对面新的一行盖掉了本机还没推过去的改动（导入前后各拍一张本机「推游标之后改过」的行，变了的就是）。处理：恢复成我这版（电脑把被盖掉的那一版当成一次新改动写回去，再同步出去）/ 不用了。检测两端各一份（`sync_conflicts.rs`、手机 `solevupdb/SyncConflicts.kt`），改要两端一起改；没有推游标时不记，对面钟快时会多记。
  记录电脑存表 `sync_conflicts`（`GET/PUT /api/notes/conflicts`、`POST /api/notes/conflicts/{id}/reapply`），手机笔记记的存在笔记库的键值里（`notes-conflict-store.ts`，本地服务 `notes-server.ts` 答同样的接口），手机原生层记的跟着整份同步推给电脑（`SyncExport.sync_conflicts`）。按记录 id 合并，`updatedAt` 新的赢（一样时处理过的赢），一边处理了另一边跟着变；处理过的进「已处理」，留 30 天。测试：手机 `__tests__/notes-conflicts.test.ts`、`notes-sync.test.ts` 末尾一节，电脑 `sync_conflicts.rs` 的 `#[cfg(test)]`。
- 手机代理不走同步，每台设备自己的（Fairy 设置 → 网络，`android/.../net/AppProxy.kt`、`src/lib/network.ts`）。只有 Anthropic、Fish 和 models.dev（模型清单）走这个本机端口，留空时跟随系统代理或 VPN。

#### 桌面端对齐清单

Fairy 相关的桌面端源码按语法切成连续不重叠的段落，记录在 `clients/mobile/alignment/batches/`，每段有状态、手机端落点和内容哈希。规则见 `clients/mobile/alignment/README.md`。

```bash
node clients/mobile/alignment/tool.mjs check     # 桌面端改过的段落会报「桌面端已改动」，要重新核对
node clients/mobile/alignment/tool.mjs status    # 各批次进度
node clients/mobile/alignment/tool.mjs generate  # 桌面端增删代码后刷新行号，已填的状态会保留
```

拉取桌面端改动后先跑 `generate` 和 `check`，把报告的段落移植或标注后再继续。

### 归档：早期 macOS 原型

位于 `clients/mac_old/SoloLevelingSystem/`。纯 Swift / MenuBarExtra 时期的实现，已停止维护，仅保留参考。不要往里加新功能 —— 真正的 macOS 支持现在走 Tauri 路径。

## 参考文档

### 人升（LifeUp）Wiki

源仓库为 git submodule，转换产物供 Obsidian 阅读。

**更新 Wiki 并重新生成笔记：**
```bash
git submodule update --remote "docs/98借鉴对象/参考软件设计——人升/官方文档-zh-cn"
python "docs/98借鉴对象/参考软件设计——人升/convert_wiki.py"
```

- submodule 路径：`docs/98借鉴对象/参考软件设计——人升/官方文档-zh-cn`
- 转换脚本：`docs/98借鉴对象/参考软件设计——人升/convert_wiki.py`
- 输出目录：`docs/98借鉴对象/参考软件设计——人升/人升官方文档/`（已加入 .gitignore）

## Desktop 架构概览

### Tauri 主进程（Rust，`clients/desktop/src-tauri/src/`）

- `lib.rs` / `main.rs` — Tauri 命令注册、应用入口、single-instance
- `db.rs` — SQLite 持久化。数据目录默认 `%LOCALAPPDATA%\solevup\`（mac `~/Library/Application Support/solevup`），可以在设置 → 存储空间里换位置：拼数据目录下的路径一律走 `Database::default_data_dir()`（= `data_dir.rs current()`）
- `data_dir.rs` — 数据目录换位置（规则在文件头）：整个文件夹复制过去（库用 `VACUUM INTO`，复制完核对文件和 `integrity_check`），在默认位置写一个指针 `data-location.json` 再重启；启动时先读指针，指过去的文件夹打不开就回到默认位置并弹窗说明，不在那里建空库。旧文件夹留着，等主人在同一页删。下载的视频、屏幕截图有自己的设置，不跟着搬。测试只用临时文件夹
- `storage.rs`、`storage_files.rs`、`chat_media.rs` — 设置 → 存储空间（界面 `components/settings/StorageSettings.tsx`、`StorageFileBrowser.tsx`，数据 `lib/storage-api.ts`）：各类占多少、盘里还剩多少；点进一类看一个个文件（大小、日期、属于哪个会话 / 页面 / 视频），按大小 / 时间排、勾选删、按时间清；「没人用的文件」先列再删（没有消息用的聊天文件、没有页面用的笔记附件、没写完的临时文件，放够时间的才算）；按会话清理聊天文件。笔记附件有页面在用的不能在这里删，视频列出来但要去 B 站面板删。规则在 `storage_files.rs` 文件头，和手机端 `StorageFiles.kt` 一起改
- `perception.rs` + `perception_windows.rs` — 自研感知层（替代 ManicTime），Windows 走 `_windows.rs`
- `api.rs` — 本地 HTTP API 端点（端口 39733）
- `notes.rs` / `notes_index.rs` / `notes_api.rs` — 笔记，所有文字的底座。页面在表 `note_pages`（`kind`：page 普通页 / anchor 锚点页，标题就是那个词；顶层的锚点里底下挂着东西的、或没被任何原文用到的算领域 / thought 单独写的想法卡片 / context 语境页，从某个来源生成 / alias 锚点的分身，`source_id` 指向那个锚点，锚点彻底删掉时跟着删。「结点」这个种类去掉了，启动时老的原地改成锚点），整页正文原样存在 `content` 里，打开页面读的是它。普通页面可以标成「自己写的文章」（`authored_at` 记标上的时刻，`summary` 是模型写的梗概），标了就出现在想法卡片里。每次存正文，`notes_index.rs` 把它对进四张索引表：`note_blocks`（每块一行，带创建和更新时间）、`note_refs`（原文里哪一块的哪几个字标成了哪个锚点、点没点到其中一句；`word` 是被标的那几个字，可以和锚点的名字不一样）、`note_thoughts`（批注 = 想法卡片：你的话）、`note_sentence_versions`（锚点句的各版，隔十分钟以上再改才算新的一版）。`note_pages.blocks_stamp` 记着索引是照哪一份正文对的：旧版本的应用只改正文不动索引，启动时发现对不上就重对。表 `note_practice` 记练习（recall 先回忆 / challenge 考我一下，各自的结果），`POST /api/notes/practice` 写。只在这台电脑上，不进同步。正文里的块名、行内件名、样式名（`anchorSentence`、`anchorHl`、`intent`、`thought`、`transcriptLine`；老的 `anchorRef`、`thoughtHl` 还认但不再产生）前端 `components/notes/editor/note-schema.tsx` 和后端 `notes_index.rs` 各有一份，改名要两边一起改。`POST /api/notes/import-legacy` 是迁旧想法卡 / 旧锚点句用的一次性接口（带着原来的 id 和时间建页），旧表清掉以后连它一起删
- 改笔记功能时不用关正在跑的应用：`cargo xwin build --example notes_dev` 编出一个只有笔记端点的小服务（`examples/notes_dev.rs`），`target/x86_64-pc-windows-msvc/debug/examples/notes_dev.exe <临时数据目录> [端口，默认 39799]`，它拒绝在真实数据目录上跑。界面测试用一个临时入口页，把发往 `http://localhost:39733` 的请求改指到它，再用无头浏览器点
- `protocol_charter.rs` — 协议的章程（设计见 `docs/协议志梳理/05`）：来路（关联的锚点句，三种角色：来源愿景 = 动机锚点句、支持观点 = 观点锚点句、行动指南 = 实践锚点句）、条文（一句短话 + 靠什么执行：电子设备监督 / AI 主动干预 / 靠自己）、期限、循环。和协议本身（`protocol.rs` 的名字、白名单、强度）分开存，表 `protocol_charters`，每次改动留一版在 `protocol_charter_versions`；端点 `GET/PUT /api/protocols/{id}/charter`、`…/charter/versions`。磨合期 = 第一次写下条文起 3 天，过了以后改条文、期限、循环要 `via = fairy` 加理由，后端把关（手机端 `ProtocolStore.kt charterSave` 照搬了一份）。协议没写用意时，开局拿来源愿景当灰色地带的判断标准。跟着局域网同步，手机上有一份（见「局域网同步」的协议志一条）
- `watch_rules.rs` — 监督规则和预设，两张全局的单子，不属于任何一份协议（设计见 `docs/协议志梳理/10`）。预设（表 `watch_presets`）= 一套黑名单或白名单，条目是应用 / 网站 / 应用分类（活动标签 id），每项可带限制；监督规则（表 `watch_rules`）= 名字 + 开关 + 时段 + 哪些天 + 监控强度 + 用哪个预设。应用条目带 `platform`（windows / mac / android，不写 = windows）和 `label`（显示名，手机应用的包名不好认），每台设备只执行自己平台的应用（`watch_schedule.rs LOCAL_PLATFORM`，手机端 `watch/WatchPlan.kt` 只认 android），网站电脑上各平台通用、手机这一版不管。协议章程里电子设备监督的条文用 `rule_ids` 调用规则。还有协议在调用的规则、还有规则在用的预设不让删（手机端 `ProtocolStore.kt` 照搬了一份）。两张单子跟着局域网同步，手机上有一份（见「局域网同步」的协议志一条）。端点 `/api/watch-presets`、`/api/watch-rules`（增改删 + `/{id}/clone`），挂在 `protocols_api.rs`。执行在 `watch_schedule.rs`：每 20 秒把此刻在时段里的规则（开着 + 有协议调用）合成一局，经 `protocol.rs rule_lock_sync`（`protocol_id = rule:<ids>`，和浮岛的锁共用 `scheduled_lock_sync`，`IslandLockWant.mode` 不给就是锁名单）交给原来的拦截。普通强度 = 黑名单预设里的拦；锁屏强度选了白名单预设 = 这一局是白名单模式，只许用白名单里的（几条的白名单取并集，黑名单里直接拦的拿掉，白名单有网站时浏览器放行），这一局还盖满屏幕（`lock_screen.rs`：每块屏一个置顶、关不掉的窗口，页面是前端 `#lockscreen` 的 `LockScreenWindow.tsx`，照片按时段挑、在 `public/lockscreen/`；用白名单里的应用时锁屏退到它后面当底，点回锁屏再盖上；应用名和大图标走 `GET /api/lock-screen/apps`、`/api/perception/app-icon?size=`，打开应用走 `POST /api/lock-screen/open-app`，只限本机）；轻度 = 不开局，名单里的到了前台发通知（10 分钟一次）。没带限制的项黑名单里直接拦，`smart` 的走灰色判断（按那一项自己写的初衷判，判断模型的 Key、渠道和试判就长在这一项下面：`components/protocol/rules/SmartJudge.tsx`）。带次数 / 时长限制的项由 `watch_usage.rs` 每 2 秒看前台计时计次（表 `watch_usage`，一个条目一天一行，只在这台电脑上），没用完放行，用完才进拦截名单，用满那一下叫调度马上重算；`smart.max_minutes` 当天用满就不再交给 AI、直接拦。规则写在两个文件的文件头
- `protocol_pass.rs` — 开小道：锁着的时候主人跟 Fairy 说了理由，临时放行某一个应用 / 网站（设计和主人的原话在 `docs/协议志梳理/02`）。开 = 把这一局冻结的规则改一处（锁名单里那一项改成灰色、判断标准换成理由；白名单里加一项），收回时还原；表 `protocol_passes` 一条小道一行。开着的那一项由 `protocol_gray.rs` 照理由判，有把握是跑偏的发事件 `protocol:pass-event` 给前端（`lib/protocol-pass.ts usePassEvents` 给 Fairy 留后台通知），连着 4 次自动收回。监督规则名单里标了「硬」的项（`PresetEntry.hard` → `SessionRules.hard_apps / hard_sites`）不许开。端点 `/api/protocol-passes`（开只限本机）、`/api/protocol-judgments?date=`。Fairy 的工具在 `lib/agent/agent-tools-pass.ts`（`OpenSidePath`、`CloseSidePath`、`GetSidePaths`，只有桌面端），记录在协议志「复盘」视图看（`components/protocol/review/ReviewView.tsx`）
- `qwen_asr.rs` / `qwen_omni.rs` / `qwen_video.rs` — 阿里百炼语音/多模态
- `anthropic.rs` / `anthropic_stream.rs`、`gemini.rs` / `gemini_stream.rs` — Claude 和 Gemini 的官方接口，都走「网络代理」的端口
- `fish_tts.rs` — Fish Audio TTS
- `bili_download.rs` — B 站视频下载/转录
- `ffmpeg.rs` — 资源 FFmpeg 调用（LGPL 共享库打包）
- `hotkey.rs` — 全局热键
- `gpu_pref.rs` — 独显高性能偏好（注册表）

### 前端（React + Vite，`clients/desktop/src/`）

- `components/` — UI 组件（DayNightChart、FairyWindow、ChatPanel、BiliVideoPanel、ModelDialog 等）
- `components/notes/` — 笔记，主舞台上和昼夜表平级（`NotesPanel.tsx`，第一次切过去才加载编辑器）。左栏两节（同一棵树）：锚点（领域 = 顶层锚点，规则在 `anchor-domains.ts`；「全部领域」和每个领域的树状图是 `DomainView.tsx`，还没归领域的锚点可以拖、也可以让模型提议挂到哪，一条条认：`LoosePlacement.tsx` + `anchor-placement.ts`）和页面。「页面」最上面置顶两张特殊的页面：想法卡片（`ThoughtsView.tsx`：热力图 + 全部卡片按时间倒序，可以直接写。三种卡：批注，点箭头回原处；单独写的，没有标题和自己的页面，就在这里用嵌入模式的 `NotePageView`（`embedded`）看、改、标锚点，滚到眼前才装编辑器；标成自己写的文章的页面，显示标题 + 梗概，梗概由 `article-summary.ts` 让模型写）、语境库·B站（`ContextLibraryView.tsx`：转录过的视频一张表；语境页由 `context-autofill.ts` 在后台自动生成）。编辑器里：选中一个词按 Ctrl+Shift+R 把它标成锚点（`editor/anchor-highlight.ts`，样式 `anchorHl`，值 =「锚点 id」或「锚点 id + 句子块 id」，没写句子的是空心）；锚点句写在右侧栏（`NoteSideColumn.tsx`，每组贴着它那一段）或悬浮面板（`editor/AnchorHoverPanel.tsx`，栏收起时和嵌入的卡片里用）；批注是插在原文里的一个小图标加你的话（`editor/intent-chip.tsx`、`editor/thought-marks.ts`，Ctrl+Shift+M）。右侧栏里再遇到写过句子的锚点先让你凭记忆说一遍再对照（`SideRecall.tsx`），写好的句子可以「考我一下」，模型只出题不评价（`SideChallenge.tsx` + `anchor-challenge.ts`）。笔记里一次性的模型调用都走 `notes-llm.ts`，功能名在模型中心里绑。锚点页里是锚点句块（三类之一、能看各版），正文下面列谁引用了它（`AnchorBacklinks.tsx`）。提示菜单（/ @）的滚动监听换成了带闸的（`editor/suggestion-scroll-guard.ts`）：库自带的那个在窗口里任何地方滚动都会重算菜单，节点多时会卡死。悬浮说明不用原生 `title`：元素上写 `data-tip="…"`，由 `components/Tooltip.tsx` 的 `TipLayer`（挂在笔记最外层）统一出；钛片先量出自己多大再摆，左右上下都夹在屏幕里，长的折行。洪流域里旧的想法卡片、语境库、锚点域三个视图还在；旧数据 2026-12-01 已经迁进笔记，旧表没删，两边不互相更新（见 `docs/洪流域梳理/`）
- 锚点页（2026-12-08 改过一轮，设计和主人的原话在 `docs/洪流域梳理/12`）：标题下面是上下级（`AnchorKin.tsx`，下级那一行末尾能就地添一个下级锚点）；正文有两种看法，文档和星图（`AnchorStarMap.tsx`，照正文的块树画成从左往右的一棵树，只看不改，不另存数据）。锚点底下挂话题：`topic` 块（`editor/topic-block.tsx`）是一个问句，回答它的锚点句和更细的问句都是它的子块；锚点句底下可以放一张图当它的画面（`image` 子块）。最下面两节：引用（亲手标过的）和提到（`AnchorMentions.tsx`，全部页面里按字找到的，不用标；`GET /api/notes/anchors/{id}/mentions`，按 `note_blocks.text` 找锚点的名字和别的说法，一个字的不找）。别的说法存在 `note_pages.aliases`（JSON 数组，`PATCH` 页面时带 `aliases` 整份换），和「分身」（`kind = alias`，目录里的另一格）不是一回事
- 领域的树状图（`DomainView.tsx`）是锚点这一套的主操作界面，主人要的是「在这张图上能做完所有设想里的操作」：画布能拖着挪、滚轮滚、Ctrl + 滚轮缩放，连线是量出来的曲线（`use-map-stage.ts`），结点能收起（记在本机）。图上除了锚点，还画着每个锚点底下的话题和锚点句，能直接问问题（Q）、把问题拆细（Tab）、在问题底下写一句（回车）、双击改字、Delete 删掉；这些不开编辑器，读出整页正文、动一块、整页存回去（`anchor-outline.ts`）。每个结点能做的事都在一个菜单里：右键结点，或点结点头上的四个点；空白处右键是整张图的菜单（新建锚点、整棵放进来、回到 100%、全部展开 / 收起），空白处双击新建锚点；浏览器自带的右键菜单全局关掉了（`main.tsx`，输入框和正文里除外）。拖动是自己做的（`map-drag.ts`，不用浏览器的拖放）：影子跟手，落点找离鼠标最近的结点，前 / 后 / 挂到底下；锚点按上下级规则挪；话题和锚点句能在自己那个锚点里挪，也能拖到别的锚点里（话题只排在话题之间，句子能挂到话题底下；挪到别的锚点后句子 id 不变，原文里点到这几句的标记跟着改指新锚点，`anchor-ref-repoint.ts`）。Ctrl+点击锚点 = 在右边那一栏打开它的页面，Ctrl+点击话题或句子 = 打开并跳到那一块。还没搬进图里的：看「提到」、添别的说法、给锚点句标类别和配画面
- 右边那一栏（`NotesView.tsx` 的 `split`，照 wolai 的分栏）：看着树状图时打开的页面、按着 Ctrl 点开的页面放在右边一栏，图或原来的页面留在左边。主人的话（2026-12-09）：「右侧栏的任何页面打开行为都要在右侧栏再次更替式打开」，所以按的是「主人在哪边操作」：最近一次在笔记里按鼠标是在那一栏里，之后打开的页面都换掉那一栏（那一栏弹出来的菜单、悬浮面板挂在页面最外层，在它们里面点不算换边）。那一栏有自己的上一个 / 下一个
- 锚点回溯（`AnchorTimelineView.tsx` + `DayGrowth.tsx`，左栏的一项，原来叫时间锚点域）：某一天问了哪些问题、写了哪些锚点句、改到第几版（`GET /api/notes/anchor-timeline`，后端 `notes_index.rs anchor_timeline`）。一天一整个界面，画的是那时候的树，滚轮一步步看这一天长出来的（底下一行字幕和时间），滚过一天的头尾接到前一天 / 后一天；当天新加的字是绿的、当天改过的是橙的、别的暗。看哪一天由顶栏的日历说了算（和昼夜表共用一个日期，`lib/selected-day.ts`），在这一页时日历格子里写「问 x 句 x」。特殊页面（想法卡片、语境库、本地笔记、锚点回溯）的名字都放在共用的顶栏里，页面里不再放大标题
- 锚点意图（`editor/anchor-intent.ts` + `intent-chip.tsx` 的 `AnchorIntentChip`，设计在「锚点意图」这个锚点里）：原文里没有这个词时，在任意地方放一个紫色的锚点词，点它进画线模式，选中句子就画上线，句子就指到这个锚点；后端存正文时把它当成对那个锚点的一处引用。和批注是两样东西：批注是小图标加你的话（Ctrl+Shift+M），会成想法卡片；锚点意图没有话。顶栏那颗键、斜杠菜单、正文右键都能插，放下就先挑锚点。画的线是手画的样子（`editor/intent-ink.tsx`，叠在正文上的一层 SVG）：字底下带一点紫，线有波浪 / 连圈 / 锯齿 / 双划几种（默认按 id 挑，右键那个词能换，存在 intent 的 `ink`），每段话拉一支箭头指到那个词，鼠标停在词或句子上整组亮起来。右键菜单里能给它挑一句锚点句（intent 的 `sentenceId`，后端记成点到那一句的引用）；换锚点时挑过的句子清掉。那个词和原文里的锚点词一个样子（挂了锚点句是蓝紫实心，没挂是空心一圈），不挂说明文字；停上去出和锚点词同一个锚点浮窗；点它进画线模式，Ctrl+点击去锚点页
- 原文里的锚点词（`editor/AnchorHoverPanel.tsx`）：停上去马上出锚点浮窗（留 0.12 秒，划过去不乱闪），鼠标是手指，点一下进锚点页、挂了句子的跳到那一句（以前停上去会让原文当场拼成那句锚点句，2026-12-09 去掉了：窄栏里整段重排、锚点词被挤走；主人：「要不取消掉原文中冒出锚点句那种其实有点奇怪的功能」；主人：「现在悬浮窗口立刻探出来，并且鼠标在锚点上面要变成手指，可以点击进锚点页面」）。浮窗学 wolai 双向链接的悬浮窗（主人：「顶部是别名以及锚点页面该有的顶部栏，然后下面就是锚点页面」「悬浮窗应该在上面类似wolai那样」）：摆在词的上面，上面放不下、下面更宽敞才翻下去，高度压到屏幕里（`Floating.tsx` 的 `top-start` + `fit`）；顶栏是别的说法（能添）、右侧打开、更多；中间是这个词在这里的锚点句（能写、用这句原文、从这个锚点已有的句子里挑一句，挑句子的浮层是 `SentenceChooser.tsx`，锚点意图也用它）；下面是整个锚点页（嵌入的 `NotePageView`，靠 `note-tree-context.ts` 拿到页面树）。浮窗鼠标离开就收，在里面点过、打过字就留着，点外面或 Esc 关。从浮窗里再弹出来的菜单、列表里点不算「点外面」（`Floating.tsx`）
- 批注那种想法卡片下面的锚点句：批注自己的话里点到的，加上它所在那一块、它涂过的那几块原文里标的（`notes_loose.rs card_sentences`；迁过来的批注都是后一种，锚点句标在旁边的原文上）
- 想法卡片能删（卡片右上角停上去出垃圾桶，先确认）：批注从原文里去掉（`thought-remove.ts`，读出那一页的正文、去掉小图标、那句话和涂过的底色，整页存回）；单独写的卡片进回收站；标成文章的页面只是不再算文章
- 本地笔记（`components/notes/DocLibraryView.tsx`，左栏置顶的特殊页面；设计和主人的原话在 `docs/洪流域梳理/13`）：硬盘上一个文件夹里的 `.md`，每个文件一页（像 Obsidian 的仓库目录），页面 `kind = context`、`source_kind = ai-doc`、`source_id = <文件夹名>/<相对路径>`。后端 `notes_vault.rs`：文件夹存在表 `note_vault`，`POST /api/notes/vault/scan` 扫一遍（只读文件：新文件建页，修改时间或大小变了的重读），`GET /api/notes/vault/files` 给列表和文件真实的修改时间。Markdown ↔ 块在 `notes_md.rs`：**按块保留原文**（每个顶层块记着它在文件里的原样文字和指纹，表 `note_vault_blocks`），没改过的块写回时逐字节不变，不认识的块级写法是 `rawMd` 块、行内的当普通字。锚点的标记只存在库里、不进 md；重读文件时按「块类型 + 纯文字」把旧块的 id 和标记带到新块上，带不过去的在扫描报告的 `marks_lost` 里。在应用里改这些页面会写回文件（`notes_vault.rs` 写回那一段）：存页面时 `PATCH` 的结果带 `vault`（`written` / `same` 没变 / `external-change` 文件在外面被改过就不写、等下次扫描 / `needs-rescan`）；只有改过的块重新生成文字，表格只重写改过的那几行（`notes_md.rs patch_table`）；每个文件第一次被写之前留一份备份在 `<数据目录>\vault-backups\`。只在库里的标记（锚点、句子、批注、锚点意图的线）写回时去掉。测试写回只拿副本放在单独的文件夹里试，不碰真的 `docs/`。`scripts/import_ai_docs.py` 灌文档的功能已停用（它的转法不同，再跑会把块 id 全换掉），只留 `--anchors-only` 建锚点
- `components/protocol/apps/AppUsageView.tsx` — 协议志「应用」页：某一天各应用在前台用了多久（感知层应用轨道，`group_name` 是 exe 名、`title` 是窗口标题），每个应用挂哪几个活动标签（应用分类）。分类存在表 `app_tag_links`（`protocol.rs`，`GET/PUT /api/app-tags`），只在这台电脑上、不进同步；Fairy 用 `GetAppUsageByDay`、`ClassifyApps`（`lib/agent/agent-tools-apps.ts`，只有桌面端）读和分，它分的标成待确认，主人在页面上认下或改
- `components/protocol/charter/` — 协议页里的章程一节（`CharterSection.tsx`：来路三栏、带图标的条文、期限和循环、改动记录），数据和文字规则在 `lib/protocol-charter-api.ts`。来路从笔记的锚点句里挑（`GET /api/notes/sentences?category=&q=`，跨锚点找），只记句子的 id，显示时取笔记里现在的字
- 协议页（`components/protocol/lock/ProtocolEditor.tsx`）一份协议两个界面，同一个版式：呈现（`charter/CharterDocument.tsx`，只读）和制定（`charter/CharterSection.tsx`，直接在文档上改）。删除键在两个界面的顶栏都有（删掉是藏起来，历史局还在；正在进行的那一份要先结束这一局）。监督规则没有单独的页面：长在制定里设备条文的下面（`charter/ClauseRules.tsx`），卡片和就地展开的编辑在 `components/protocol/rules/`（`RuleCard.tsx`、`RulePanel.tsx`、`EntryBoard.tsx` 名单里的小牌和挑选面板、`LimitsForm.tsx`），数据在 `lib/watch-rules-api.ts`。规则的名单第一次加东西时自动建一个预设。专注锁页和旧版白名单锁的界面已经删掉（后端的拦截和「这一局」面板还在，浮岛带的锁靠它）。界面测试用 `clients/desktop/charter-harness.html`（虚构数据 + 假接口，不进仓库），在应用的 webview 里打开看
- 今天生效的协议每轮写进 Fairy 的实时背景（`lib/protocol-brief.ts` 取数，两端 `prompt-templates.ts` 的 D9；手机端在 `lib/agent/chat-prompt.ts` 经局域网取）：条文、来源愿景、调用的规则名。靠自己的条文隔半小时以上随机挑一条让 Fairy 顺口提
- Fairy 读笔记、立协议（两端都有，见下）：`lib/agent/agent-tools-notes.ts`（`SearchNotes`、`ReadNotePage`、`FindAnchorSentences`、`UpdateAnchorSentence`、`ProposeNote`）、`lib/agent/agent-tools-protocol.ts`（`GetProtocols`、`GetWatchRules`、`SaveProtocol`、`SaveWatchRule`、`SaveWatchPreset`；Fairy 能让条文按规则名调用监督规则，也能照主人说的建规则、改规则的开关 / 时段 / 哪些天 / 强度 / 预设，往预设名单里加减应用和网站，条目的限制不动。规则和预设后端不分磨合期，把关在这个文件里：被过了磨合期的协议调用着的，改要带 reason）。Fairy 不直接写笔记：`ProposeNote` 在聊天栏输入坞上面摆一道选择题（`components/NoteProposalCards.tsx`，数据在 `lib/agent/note-proposals.ts`，只在界面上、不存库），主人认下 / 不记 / 自己写一句，点了以后由界面写进笔记，结果用后台通知告诉 Fairy。立协议要主人开口。想法卡片的工具在 `lib/agent/agent-tools-thoughts.ts`（`GetThoughtCards`、`CreateThoughtCard`、`UpdateThoughtCard`），读写的都是笔记里的想法卡片（2026-12-09 起；以前读写洪流域的旧表）：查到的有批注、单独写的、标成文章的三种，带着卡片下面的锚点句；改批注改的是原文那一页里那句话（`thought-remove.ts rewriteThoughtOnPage`）；记卡还走旧的记卡入口，后端转进笔记，可以带一段引用（`quote`，放成卡片最上面的引用块，改卡片时留着）。主人明确让它改某句锚点句时用 `UpdateAnchorSentence` 直接改（归了锚点的改锚点页里那一块，游离的走 `PATCH /api/notes/loose-sentences/{id}`）。旧锚点表的 `GetAnchors` / `UpdateAnchor` 和断链修复那三个工具去掉了。聊天后台沉淀贴着视频时，卡片关联到那个视频的语境页、触发它的那段原文作引用，不再往旧视频卡上建高亮。手机端（2026-12-09 起）：想法卡片和笔记工具一样读写笔记（`lib/agent/tools/thought-tools.ts`、`note-tools.ts`，选择题在 `lib/agent/note-proposals.ts` + `components/fairy/NoteProposalCards.tsx`，改批注在 `components/notes/thought-remove.ts`）；读的几个连不上电脑时读手机上的笔记镜像，结果里写明是副本；`ProposeNote` 不带协议；认下时连不上电脑，想法卡片和挂到镜像里已有锚点的句子先记在手机上排队。协议的五个工具手机端也有（`lib/agent/tools/protocol-tools.ts`，2026-12-09 起，经局域网读写电脑上的协议和规则；和桌面端的差异写在文件头，改工具要两端一起改）。`GetAppUsageByDay`、`ClassifyApps` 只在桌面端
- Fairy 自己整理原文、建锚点（只有桌面端，2026-12-13 起；主人：「都能让 fairy 在调用工具的过程中自主做完所有事」）：`lib/agent/agent-tools-anchors.ts`（`ReadPageBlocks` 按块读一页、带块 id 和已标的锚点；`GetAnchorTree` 看一个锚点底下的树；`SaveAnchors` 成批建锚点 + 锚点句 + 把原文的词标到那一句；`UpdateAnchor` 改名 / 别的说法 / 挪位置；`LinkAnchorInText`；`ReplaceInPage` 改原文里转错的字，标记跟着字走）。写的逻辑在 `components/notes/anchor-build.ts`、`anchor-cite.ts citeMentions`（一页读一次存一次）、`page-replace.ts`。原文写法和锚点名不一样时（原文「C分级」、锚点「Rank C角色」）那个写法记成锚点的别的说法；同一个上级底下同名锚点、一模一样的句子不重复建。主人让它整理时直接写，不走 `ProposeNote` 的选择题。联网搜索 `WebSearch`（`lib/agent/agent-tools-web.ts`）走后端 `POST /api/gemini/search`（`gemini.rs`，Gemini 自带的 Google 搜索一问一答，要 Google AI Studio 的 Key，模型 `gemini-flash-latest`，调用日志 feature = `web_search`）
- 笔记里的图片（2026-12-13）：页面图标可以是一张图，`note_pages.icon` 存 `note-asset://…`（和封面一样是这一页的附件，附件清理也认图标），各处由 `components/notes/PageIcon.tsx` 画（裁成方块，按所在位置的字号定大小；侧栏、面包屑、标题、锚点树状图都是它），判断在 `page-icon.ts`。上传那一块是 `ImageDropZone.tsx`（拖进来、Ctrl+V、点选、贴地址取图），图标选择器的「图片」页和正文图片块的上传面板（`editor/ImageFilePanel.tsx`，换掉了 BlockNote 自带的）共用；正文里直接粘贴图片走 BlockNote 自带的处理（编辑器的 `uploadFile`）。贴的地址交给 `POST /api/notes/assets/from-url`（`notes_web_image.rs`：图片地址直接下，网页取主图 og:image，先走网络代理、连不上再直连，拒绝本机和内网地址），取来的图也存成附件，不外链。转录回放小窗上的截图键（`TranscriptPlayerWindow.tsx` → `components/notes/video-shot.ts` → Tauri 命令 `capture_video_frame`，`video_frame.rs` 用 ffmpeg 截原文件那一秒）把画面放进视频的语境页、那一段转录后面（同一段的几张按时间排），图注是时间。Fairy 用 `SetPageIcon`（`lib/agent/agent-tools-icons.ts`，只有桌面端）成批给页面、锚点配图标，配合 WebSearch 找角色的 wiki 页面；角色一览这种列表页用 `ReadWebPage`（`lib/agent/agent-tools-webpage.ts` → Tauri 命令 `read_web_page`，`web_read.rs`，只有桌面端）先读出每张图的地址和名字：开一个看不见的窗口把网页真正打开（脚本照跑，脚本画出来的内容也读得到），读出标题、正文、图片、链接；结果由注入的脚本跳到 `solevup-read.invalid` 带回来，在 `on_navigation` 里拦下；不读本机和内网地址（中途跳过去也拦），不开新窗口，读完销毁窗口。手机端镜像还不画图片图标，显示一个图片符号（`lib/notes/page-icon.ts`）
- `components/chat-window.ts` — 聊天栏只画最近 60 条，往上滚到头再接更早的。要跳到某一条消息（按 `data-msg-ts` 找元素）之前先调 `revealChatMessage(时间戳)`，否则目标可能还没画出来
- `components/hud/` — 像素 HUD 框架视觉（HudFrame、HudCommandStrip、NeonRule 等）
- `lib/agent/` — Agent 逻辑（memory / config / tools）
- `lib/llm/` — LLM 流式调用层（stream / retry / normalize）
- `lib/bilibili/` — B 站 API + 历史
- `lib/qwen-omni/` — Omni 多模态转录（音视频合并）
- `lib/voice/` — Fish TTS + 录音
- `lib/game/` — 游戏逻辑（经验、任务、事件总线、规则分类器）

## Mobile 架构概览

`clients/mobile/`（RN + TS，自家 native module + `react-native-svg` / `react-native-safe-area-context` 等可视化基础包）

- `App.tsx` — SafeAreaProvider + StatusBar + TabBar，切换 `DayNightScreen` / `NotesScreen`（洪流域）/ `ProtocolScreen` / `PerceptionScreen`；Fairy 是全局层（`AgentPanel` + `VoiceGestureOverlay`），不占页面
- 洪流域现在放笔记，用的就是电脑端那套笔记界面（2026-12-14 起）：
  - 电脑端工程里另有一个入口 `clients/desktop/src/notes-mobile/`（配置 `vite.notes-mobile.config.ts`，`npm run build:notes-web`），把 `components/notes/` 整套打成一个网页，出到 `clients/mobile/android/app/src/main/assets/notes-web/`（不进仓库）。gradle 的 `buildNotesWeb` 任务在合并 assets 前自动打，所以 assembleRelease 和发布脚本都会带上最新的。
  - 手机端 `src/screens/NotesScreen.tsx` 用 `react-native-webview` 全屏打开它。网页里发往 `localhost:39733` 的请求经桥接交给 `src/lib/notes/notes-bridge.ts`（`handleNotesRequest`；协议在两端的 `notes-bridge-protocol.ts` / `bridge-protocol.ts`，逐字一致），附件图片经桥接取成 data URL，一次性的模型调用走手机的模型。Tauri 命令和跑不了的模块在 `notes-mobile/shims/` 里换成垫片，给中文提示。
  - 外观照手机端：打包时 `notes-mobile.light-theme.ts` 把电脑端样式转成浅色、去掉拟物（阴影、高光、渐变），`notes-mobile/mobile-theme.css` 再按 `theme.ts` 覆盖；版式在 `mobile.css`，窄屏上左栏是抽屉（点开一页自动收、先出骨架屏），浮层一律贴底整宽，快捷键小字不显示。电脑端组件里只留了几个小口子：`NotesView` 的 `compact`、`NoteSidebar` 的 `onClose`、`touch-notes.ts`（`TOUCH_NOTES` / `keyHint`，手机入口换成 true）、`editor/editor-theme.ts`。
  - 电脑端笔记组件一改，手机下次打包就跟着变；改 `.nt-*` 类名要看 `notes-mobile/host.ts`、`sheet-dismiss.ts` 和两份手机样式。
  - 网页的请求由 `notes-bridge.ts handleNotesRequest` 交给 `notes-server.ts`，照电脑端的样子用手机上的库答（读写都在本地，离线照常用，写完后台推给电脑）；电脑上才有的几样（锚点回溯、本地笔记文件夹、B 站转录这类）转给电脑，连不上时在那一处写「要连上电脑才能看 / 做」。
  - 原生的 `NotesHome.tsx` / `NotePageView.tsx` / `NoteBlocks.tsx` 不再是入口，先留着：笔记库、`notes-sync` 和 Fairy 的笔记工具（`note-model.ts` 等）还在用。
  - 原来的 B 站 / 微信内容还原（`TorrentScreen`）挪到感知层，入口是 `src/components/TorrentEntryCard.tsx`。抓取开关默认关，存在 `PerceptionDb.torrentCaptureEnabled`，关着时无障碍服务不读这两个 app 的屏幕。
- 存储空间（Fairy 设置 → 存储空间，`src/components/fairy/StorageSection.tsx`，桥接 `src/lib/storage.ts`，原生 `android/.../storage/StorageModule.kt`）：和桌面端同一套（各类占多少、点进一类挑着删、按时间清、没人用的文件、按会话清理聊天文件），算大小和删文件都在原生层的后台线程。笔记图片缓存（`filesDir/notes-assets`，300 MB 封顶）能清空，手机上新加、还没传到电脑的图片（pinned）不删。视频这一类点进去是单独一张单子（`StorageVideos.tsx`，见上面「电脑上的视频下到手机」）。规则在 `StorageFiles.kt` 文件头，和桌面端 `storage_files.rs` 一起改
- `src/theme.ts` — 浅色克制主题；`categoryColors` 给活动分类配色；`alpha()` 助手
- `src/types.ts` — `ActivityBlock` / `ActivityTag` / `ChatMessage` 等共享类型
- `src/components/TabBar.tsx` — 底部 Tab 极简栏
- `src/screens/DayNightScreen.tsx` — 鱼眼焦点网格：18 完整行（12×5min）+ 上下缩进行；编辑模式 PanResponder 区间拖拽涂色；色块按 horizontal run 绝对定位渲染（解决凹凸 / 列对齐）
- `src/lib/time.ts` — 日期/分钟格式化
- `src/lib/api.ts` — 昼夜表数据层，读写 SolevupDb（实际记录 + 计划任务 / 计划块，函数和 desktop `local-api.ts` 同名同签名）
- 昼夜表计划层（对应 desktop `components/daynight/`、`TodoListPanel`、`lib/islands/`）：原生在 `android/.../solevupdb/PlanStore.kt`；`src/lib/islands/` 的 `island-model.ts`、`use-islands.ts` 两端逐字一致，`island-api.ts` 同签名；底部弹窗 `src/components/daynight/PlanSheet.tsx`（浮岛与约束 / 计划安排）。DayNightScreen 实际和计划两层同屏，编辑时选一层涂

- 协议志（对应 desktop `components/protocol/`、`lib/protocol-*.ts`、`lib/watch-rules-api.ts`）：协议、章程、监督规则和预设手机上有自己的一份（原生 `solevupdb/ProtocolStore.kt`，跟着局域网同步和电脑互推，规则见「局域网同步」的协议志一条），电脑不在也能看能改；电脑上的这一局、拦截记录、应用用时、应用分类只在电脑上，经局域网读写。都走 `src/lib/protocol/protocol-call.ts`，按路径分本机 / 电脑（`src/lib/protocol/`：`protocol-api.ts`、`protocol-charter-api.ts`、`watch-rules-api.ts`、`app-tags-api.ts`，同名同签名；`protocol-brief.ts` 算协议今天算不算数，算法照桌面端）。界面在 `src/components/protocol/`：首页是电脑上进行中的这一局（`SessionCard.tsx`）、手机这边执行的状态（`PhoneWatchCard.tsx`）、协议列表（`ProtocolList.tsx`）；点进一份是呈现 / 制定（`ProtocolDetail.tsx`，`charter/`、`rules/` 照桌面端同名组件画）。连不上电脑时首页写「电脑连不上」，协议列表照常（本机的）。
- 手机上执行监督规则（`android/.../watch/`）：`WatchFetcher.kt` 从手机本机的协议志读一份协议、章程、规则、预设（`ProtocolStore.watchSnapshot`，形状同电脑端接口；每 5 分钟读一次，手机上改了或从电脑同步进来马上一次；存 `filesDir/watch/snapshot.json` 当缓存）；`WatchPlan.kt` 算此刻在时段里的规则（开着 + 有协议调用 + 协议今天算数），只认 `platform = android` 的应用；`WatchUsage.kt` 记前台计时计次（次数、时长、连续用多久歇多久，规则同桌面端 `watch_usage.rs`）；`WatchEnforcer.kt` 挂在无障碍服务（`perception/SolevupAccessibilityService.kt`）上：轻度发通知（10 分钟一次），普通强度回桌面并弹 `BlockActivity.kt`；锁屏强度 + 白名单预设 = 盖上一层关不掉的锁屏（`WatchCover.kt`，无障碍悬浮层，照桌面端 `lock_screen.rs`：照片、时间、锁到几点，底下是 Solevup、拨号和白名单里的应用，右下申请结束），桌面也盖住，名单外的到前台回桌面、锁屏盖上来；灭屏和系统锁屏没解开时让开。照片是桌面端 `public/lockscreen/` 裁成竖屏压过的（`res/drawable-nodpi/lock_*.jpg`），加照片两端一起加。系统界面、设置、输入法、电话一律放行；桌面只在锁屏强度下被盖住。总开关「在这台手机上执行」默认关；结束要点「申请结束」等 60 秒再确认，停到这一段结束。无障碍要主人在系统设置里手动打开（侧载的应用 adb 开不了）。交给 AI 管控的项（`smart`）手机上不判断、先放行，定了最长几分钟的当天用满才拦；开小道手机端没有。算法测试：`cd clients/mobile/android && ./gradlew :app:testReleaseUnitTest --tests 'com.solevup.mobile.watch.*'`（`app/src/test/.../watch/WatchPlanTest.kt`，照桌面端 `watch_schedule.rs`、`watch_usage.rs` 的测试搬的）

### Fairy（对应 desktop 的 `App.tsx` 聊天部分、`ChatPanel`、`FairyWindow`、`lib/agent`、`lib/ai`、`lib/llm`、`lib/voice`）

- `src/lib/agent/chat-controller.ts` — 全局单例，只做组装；流程在 `chat-core`（状态和订阅）、`chat-sessions`（会话）、`chat-prompt`（提示词取数）、`chat-send`（发送主流程）、`chat-distill`（想法沉淀）、`chat-voice`（按住说话）、`chat-omni`（实时语音）。React 侧用 `use-chat-controller.ts`
- `src/lib/agent/tools/` — 工具定义和实现，按领域分文件；提示词在 `src/lib/ai/prompt-templates.ts`。昼夜表工具 `daynight-tools.ts` 和 desktop `lib/agent/agent-tools-daynight.ts` 除导入外逐字一致，改要两端一起改。找标签分三档（有把握直接记；只对上一个但不完全一样就记上并提醒跟主人说；好几个都像或对不上就不写、先问主人），主人定了用 `RememberTagAlias` 记下说法
- `src/lib/llm/` — 流式调用、Anthropic 通道、`context-window`（静态前缀 + 每轮 reminder + 压缩）、`query-loop`（工具循环）
- 上下文压缩：`lib/llm/context-window.ts`（门槛和清理）、`lib/llm/compact.ts`（模型写摘要）、`lib/agent/chat-compaction.ts`（时机）、`lib/agent/chat-history.ts`（库行 ↔ 历史），两端逐字一致，改要两端一起改。方案见 `docs/AI系统/上下文压缩与长期记忆-调研交接.md` 第九节。什么时候能改历史照 Claude Code 的规则：缓存热着（离上一条回复不到一小时）历史只往后接，超门槛直接在后台压成摘要，不单独清旧工具结果；清旧工具结果、丢旧图只在缓存凉了以后、发送前做，凉了还超门槛就先压完再发。写摘要的请求在缓存热时带完整历史、断点标在和聊天共用的前缀末尾（`QueryOptions.cacheMark`），不往缓存里写自己的尾巴。读到的缓存量意外掉下去，`lib/llm/cache-watch.ts`（两端逐字一致）在控制台留一行带原因；自己改历史的地方要先调它的 `expectCacheDrop`。聊天里的痕迹：分界处一条压缩提示（模型写的摘要存库，点开看摘要）；清掉旧工具结果、压完摘要时，底部当时再加一行（清理那行点开看清了哪些，整理那行点它跳到分界那条），这一行只在界面上、不存库。都画成和工具调用同样的一行，文字规则在两端的 `lib/agent/tool-call-view.ts` 末尾
- 提示缓存（只有 Claude 走这条）：断点标在两端的 `lib/llm/anthropic-stream.ts`（`buildAnthropicBody`、`markCacheBreakpoints`，这一段逐字一致，改要两端一起改）。带工具的请求才开，system 末尾固定一个断点（1 小时，连工具定义一起缓存）。缓存是前缀匹配，所以工具定义的顺序和内容、系统提示词都不能每轮变，历史只能往后接、不能改；每轮都变的实时背景不能挪进 system。实时背景怎么带分两种（调用方问 `usesTurnReminder(模型)`，桌面端 `App.tsx handleSend`、手机端 `chat-send.ts`）：Claude 的新模型（Sonnet 5.5、Opus 5 / 5.5、Haiku 5.5、Fable、Mythos、Opus 4.8）把它放在消息的 `turnReminder` 字段上，发出去是紧跟在那条 user 消息后面、只在当轮有效的 system 消息（`clear_at`，测试版，请求头在 `anthropicBetas`），这条消息留在历史里不删，每批工具结果后面由 `query-loop.ts` 再附一份，断点只标在最后一条 user 消息上；别的模型照旧拼在当轮那句话前面、下一轮换回原话，断点标在这一轮开头那句话之前（1 小时）和工具循环的末尾（5 分钟）。接口拒收背景消息时这次运行里自动退回后一种。返回的缓存用量桌面端在 `anthropic_stream.rs` 读、手机端在 `anthropic-stream.ts` 读：调用日志里输入记整次请求的总量，读到的和两档写入的记在 `metadata`（`cacheReadTokens` / `cacheWrite5mTokens` / `cacheWrite1hTokens`），算钱时按倍率折（`db.rs compute_cost`、`SolevupDb.kt computeCost`，倍率两端各有一份）。改了组请求体的代码后看日志里的 `cacheReadTokens`：连着几轮都是 0 就是前缀被改坏了
- Gemini（Google AI Studio，模型 id 以 `gemini-` 开头）和 Claude 一样接：Key 在 Key 库里（`provider = google`），请求走「网络代理」的端口，模型清单和价目跟 Claude 一起从 models.dev 拉（`models-dev.ts` 只留能聊天的那些）。走原生的 generateContent 接口：两端的 `lib/llm/gemini-stream.ts` 组请求体（到 `buildGeminiBody` 为止逐字一致，改要两端一起改），桌面端由 `gemini_stream.rs` 发并解析流（`gemini.rs` 是测试连接 `POST /api/gemini/test`），手机端在同一个文件里用 XHR 发（代理域名名单在 `AppProxy.kt`）。Gemini 调工具时带一段思考签名，下一次请求必须原样带回去，否则 400：签名跟着工具调用存在 `ToolUseBlock.signature` 上（`query-loop.ts` 从 `toolCallDelta` 接过来），历史里没有签名的工具调用填官方给的占位串。工具参数的 schema 只认一个子集，`oneOf` 发出去时换成 `anyOf`。缓存是自动的（隐式缓存，按前缀命中，不用标断点）：命中的量记在 `metadata.cacheReadTokens`，算钱的倍率和 Claude 共用一张表（`db.rs cache_read_multiplier`、`SolevupDb.kt cacheReadMultiplier`）。实时背景按老办法拼在当轮那句话前面
- 消息队列（照 Claude Code 的 messageQueueManager）：模型正在回复时，主人再发的话不打断，先显示、落库，排进 `lib/agent/message-queue.ts`（两端逐字一致）；`query-loop.ts` 每批工具跑完调一次 `drainQueued` 把排队的接进这一轮；一轮收尾后队列里还有就再起一轮，主人的话排在后台通知前面。回复已经出完、只是还在朗读时不排队，停掉朗读起新的一轮；按住说话照旧打断。停止键（桌面端聊天栏的方块键和 Esc，手机端输入坞的方块键）停掉回复和朗读，主人排着的话也不再接着答（桌面端 `App.tsx stopReply`，手机端 `chat-controller.ts stopReply`）。接线：桌面端 `App.tsx submitTyped / pumpQueue`，手机端 `chat-send.ts createQueueFlow`，改规则要两端一起改
- 重发：一轮没答上（接口报错、连不上、被停掉、工具轮数到顶）时，报错那一行下面有「重试」，接着历史把这一轮重跑：主人那句换上这一刻的实时背景，这一轮已经跑过的工具调用和结果留着、不再执行一遍，报错行收掉；已经答过的那句点「重新发送」，就当主人又说了一遍。规则在两端的 `lib/agent/chat-retry.ts`（除了读回图片逐字一致，改要两端一起改）；接线桌面端 `App.tsx retryTurn / resendMessage`，复制和重新发送是气泡下面停上去才出的小键（`ChatPanel.tsx BubbleActions`）；手机端 `chat-controller.ts retryTurn / resendMessage`，复制和重新发送在长按菜单（`components/fairy/MessageActionSheet.tsx`）
- 后台任务通知：耗时的工具立刻返回，任务结束时调 `enqueueTaskNotice(taskId, 一句话)`，Fairy 空闲就由它起一轮、正忙就在工具批次之间读到。通知发给模型时包成 `<task-notification>`，库里存成 `role='tool'`、`name='task_notice'` 的行（`chat-history.ts`，旧版本读到 tool 行会跳过），界面画成一行「后台通知 · …」
- 转录工具（桌面端 `lib/agent/agent-tools-transcribe.ts`，手机端 `lib/agent/tools/transcribe-tools.ts`，文件头之外逐字一致）：`FindVideoTranscript` 按标题或内容在转录好的视频里找，不依赖语境卡（`GET /api/bilibili/transcripts/search`，一个视频有几份转录时读最近转的那份）；`TranscribeVideos` 让电脑下载并转录，默认听声音，`kind=visual` 按间隔截图读字（间隔默认用电脑设置里的 `ocrFrameIntervalSec`，流水线在 `lib/bilibili/visual-transcribe.ts`）。请求走 `POST /api/bilibili/transcribe-request`，后端只核对 BV 号再发事件 `bili:transcribe-request`，由主窗口的 `BiliJobsWidget` 排队执行，所以电脑上的应用要开着。工具每 15 秒看一次转好没有，转好或失败发后台通知，40 分钟没动静按失败通知。进度由任务面板每次变化报给后端（`POST /api/bilibili/job-status`，只放内存，应用重启就清空），`TranscribeProgress` 和上面的盯梢都读 `GET /api/bilibili/job-status`；已经在跑的视频再交一次不会重复下载
- 看视频画面（只有桌面端，2026-12-18）：`GetVideoFrames`（`lib/agent/agent-tools-frames.ts`）照转录里的时间点截原视频的画面给模型看，转录的话说不清、要看画面上是什么时用。给精确的时间点（一个或几个，秒数或 `12:34`），或者给一段（`start` + `end`，`count` 均匀截几张），一次最多 8 张；视频按 BV 号或标题找（转录查找的结果带电脑上的文件路径），每张用 ffmpeg 截原文件那一帧（Tauri 命令 `capture_video_frame`，和转录小窗的截图键同一个），长边压到 1280，配上那一刻在说的那句转录。图跟着工具结果给模型（工具可以回文字加图，`llm/types.ts` 的 `ToolOutput`、`toolResultImages`；图放在工具结果消息的 `content` 里，`toolUseResult` 仍是文字）：Claude 放进 `tool_result` 的 content，Gemini 放进 `functionResponse.parts`，OpenAI 格式在这一批 `role:tool` 后面另起一条 user 消息带上；当前模型看不了图、旧图被清掉时结果后面写一句。这几处两端逐字一致（types / query-loop / anthropic-stream / gemini-stream / api / normalize / context-window），改要两端一起改；手机端没有回图的工具。图不存库，重开会话后不在了；聊天里那一行只显示文字，实时语音只收文字（`agent-tools.ts toolOutputText`）
- 聊天里的工具调用：每次调用单独一行，点开看参数和结果、可以复制；重开会话时从 `tool_trace` 行还原。数据和文字规则在两端的 `lib/agent/tool-call-view.ts`（逐字一致，改要同时改两端），工具的中文名也在里面，新加工具要补一行；样子各画各的（桌面端 `components/ToolCallRow.tsx`，手机端 `components/fairy/ToolCallRow.tsx`）
- `src/lib/models/registry.ts` — 模型库种子，和 `db.rs seed_model_registry` 结构一一对应，桌面端改种子要同步
- Anthropic 的模型清单和价目不写在代码里：两端各自从 models.dev 拉（两端的 `lib/models/models-dev.ts`，逐字一致，改要同时改两端），启动时拉一次，模型库里的「更新 Claude 模型」可以手动拉。请求和 Anthropic 一样走「网络代理」的端口（桌面端 `anthropic.rs fetch_models_dev`，手机端 `AppProxy.kt`）。写库桌面端走 `upsert_model`，手机端走 `SolevupDb.upsertModelCatalogRows`
- `src/lib/voice/` + `android/.../voice/` — 录音、流式识别、Fish TTS；`android/.../omni/` 是实时语音。`lib/voice/omni-turn.ts`（等回复的看门狗）桌面端有同一份，改要同步
- `src/components/fairy/` — 聊天面板、气泡、Markdown、会话选择器、设置；`src/components/models/` + `ModelCenter.tsx` — 模型中心

### 昼夜表设计要点

- 网格按"鱼眼"折叠：focusStart..+18 是 1 cell = 5min 的完整行；上下是 1 cell = 1hr 的缩进行（按每分钟段比例铺色 + 文字标签 + 不响应编辑）
- 拖拽涂色用"快照 + 区间"语义（PC Excel 式）：grant 时 snapshot 当前 blocks 并记起点 minute，move 每次基于 snapshot 重算 `[start, curr]` 区间，反向拖能自然回退
- 同色起点判定 erase 模式，异色/空格判定 paint 模式（覆盖）
- 色块按 horizontal run 绝对定位（不按 per-cell），整段一个 rect，标签在段中央居中、不省略
- 跨行段每行独立显示标签（避免 stair-step 凸起），同色相同 → 视觉理解为同事件
