// ══════════════════════════════════════════════
// 手机里的笔记网页（洪流域）：把电脑端的笔记界面另打一个入口（src/notes-mobile/），给手机 App 的 WebView 打开
//   npm run build:notes-web → clients/mobile/android/app/src/main/assets/notes-web/（不进仓库）
//   手机工程的 gradle 在合并 assets 之前会自己跑这一步（app/build.gradle 的 buildNotesWeb），平常不用手动跑。
//
//   · 跑不了的模块打包时换成垫片（src/notes-mobile/shims/）：Tauri 的三个包按包名换；
//     电脑上的模型调用（lib/llm/ask-once.ts、lib/model-audit.ts）、语境页自动生成（context-autofill.ts）和几处外观按文件换
//   · 从 file:///android_asset/ 打开：base 用相对路径；打成一个普通 <script>（不用 type="module"，
//     file:// 下模块脚本要过跨域检查），所有懒加载并进一个文件
//   · 沿用电脑端那个去掉 BlockNote 修订规则的 postcss 插件（原因见 vite.config.ts）
//   · 外观换成手机端的浅色、平面：电脑端样式表打包时转一遍（notes-mobile.light-theme.ts），
//     再由 src/notes-mobile/mobile-theme.css 逐条盖；编辑器用浅色（shims/editor-theme.ts），
//     悬浮说明、确认框这两个把样式写在代码里的组件整个换成手机版（shims/Tooltip.tsx、shims/ConfirmDialog.tsx）
// ══════════════════════════════════════════════

import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dropBlockNoteSuggestionRules } from './vite.config'
import { lightFlatTheme } from './notes-mobile.light-theme'

const here = path.dirname(fileURLToPath(import.meta.url))
const src = (p: string) => path.join(here, 'src', p)
const pkg = JSON.parse(readFileSync(path.join(here, 'package.json'), 'utf-8')) as { version: string }

/** 默认出到手机工程的 assets；gradle 或调试时可以用 NOTES_WEB_OUT_DIR 换地方 */
const OUT_DIR = process.env.NOTES_WEB_OUT_DIR ?? path.join(here, '../mobile/android/app/src/main/assets/notes-web')

/** 按包名换的：Tauri 的包 */
const PACKAGE_SHIMS = [
  { find: /^@tauri-apps\/api\/event$/, replacement: src('notes-mobile/shims/tauri-event.ts') },
  { find: /^@tauri-apps\/api\/core$/, replacement: src('notes-mobile/shims/tauri-core.ts') },
  { find: /^@tauri-apps\/plugin-dialog$/, replacement: src('notes-mobile/shims/tauri-dialog.ts') },
]

/** 按文件换的：不管从哪儿、用什么相对路径引进来，解析到这个文件就换成垫片 */
const FILE_SHIMS = new Map<string, string>([
  [src('lib/llm/ask-once.ts'), src('notes-mobile/shims/ask-once.ts')],
  [src('lib/model-audit.ts'), src('notes-mobile/shims/model-audit.ts')],
  [src('components/notes/editor/editor-theme.ts'), src('notes-mobile/shims/editor-theme.ts')],
  [src('components/notes/touch-notes.ts'), src('notes-mobile/shims/touch-notes.ts')],
  // 语境页只由 App 的后台同步补（手机端 notes-sync.ts），网页不再自己补一遍
  [src('components/notes/context-autofill.ts'), src('notes-mobile/shims/context-autofill.ts')],
  [src('components/Tooltip.tsx'), src('notes-mobile/shims/Tooltip.tsx')],
  [src('components/ConfirmDialog.tsx'), src('notes-mobile/shims/ConfirmDialog.tsx')],
])

function notesMobileShims(): Plugin {
  return {
    name: 'notes-mobile-shims',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      // 别名换过还剩下的 Tauri 包：笔记新用上了一个，要在这里加垫片，不然手机上一跑就崩
      if (source.startsWith('@tauri-apps/')) {
        this.error(`手机里的笔记网页用不了 ${source}（${importer ?? ''} 引的）：在 src/notes-mobile/shims/ 加一个垫片，再到 vite.notes-mobile.config.ts 里换`)
      }
      if (!importer || !source.startsWith('.')) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!resolved) return null
      return FILE_SHIMS.get(resolved.id.split('?')[0]) ?? resolved
    },
  }
}

/** 入口脚本改成普通脚本（defer），去掉 crossorigin：file:// 下这两样都会让脚本、样式加载不出来 */
function classicScript(): Plugin {
  return {
    name: 'notes-mobile-classic-script',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html) => html
        .replace(/<script\s+type="module"([^>]*)><\/script>/g, '<script defer$1></script>')
        .replace(/\s+crossorigin(?=[\s>])/g, ''),
    },
  }
}

export default defineConfig({
  root: src('notes-mobile'),
  base: './',
  // 电脑端 public/ 里是锁屏照片这些，笔记用不上
  publicDir: false,
  plugins: [notesMobileShims(), react(), classicScript()],
  resolve: { alias: PACKAGE_SHIMS },
  css: { postcss: { plugins: [dropBlockNoteSuggestionRules, lightFlatTheme(src(''), src('notes-mobile'))] } },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: OUT_DIR,
    emptyOutDir: true,
    modulePreload: false,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 10_000,
    reportCompressedSize: false,
    rolldownOptions: {
      output: {
        format: 'iife',
        codeSplitting: false,
      },
      // 普通脚本里没有 import.meta：打包器把它换成 {}，几个依赖里都有这种写法、换掉不影响，不用每次刷一屏提醒
      onwarn(warning, warn) {
        if (warning.code === 'EMPTY_IMPORT_META') return
        warn(warning)
      },
    },
  },
})
