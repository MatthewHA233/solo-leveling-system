import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8'))

/**
 * 去掉 BlockNote 自带样式里「修订建议」那几条规则（.bn-suggestion-node…:has(…) > *）。
 * 这个功能我们没用，但这几条规则的写法是「某个 :has(…) 的元素的任意子元素」，浏览器没法知道哪些元素会被它影响，
 * 于是页面上任何地方增减一个结点（包括改一个字），都要把整页 5000 多个元素的样式重算一遍。
 * 2026-12-08 实测：有它时改一个字 22～30 毫秒（一帧只有 16 毫秒），去掉后 0.2 毫秒。
 * 表现是：凡是每帧改字的地方都卡（聊天栏流式出字、打字、缩放时的读数）。
 */
export const dropBlockNoteSuggestionRules = {
  postcssPlugin: 'drop-blocknote-suggestion-rules',
  Rule(rule: { selector: string; remove: () => void }) {
    if (rule.selector.includes('.bn-suggestion-node') && rule.selector.includes(':has(')) rule.remove()
  },
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  css: { postcss: { plugins: [dropBlockNoteSuggestionRules] } },
  base: './',
  server: {
    port: 5172,
    strictPort: true,
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
})
