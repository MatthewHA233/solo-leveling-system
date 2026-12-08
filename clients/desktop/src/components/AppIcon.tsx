// 应用图标：感知层存着每个见过的 exe 的图标（GET /api/perception/app-icon?name=<exe 名>，按名字原样找）。
//   那份只有 32 像素；显示得比 24 像素大的（锁屏上）按屏幕倍率要大图（&size=，后端从程序文件里现取）。
//   没见过、取不到的退回 fallback（一般是写着字的小牌）。

import { useState, type ReactNode } from 'react'
import { API_BASE } from '../lib/local-api'

/** 后端取大图标的几档 */
const LARGE_SIZES = [48, 64, 96, 128, 256] as const
const SMALL_MAX = 24

function iconUrl(app: string, size: number): string {
  const base = `${API_BASE}/api/perception/app-icon?name=${encodeURIComponent(app)}`
  if (size <= SMALL_MAX) return base
  const need = Math.ceil(size * (window.devicePixelRatio || 1))
  const pick = LARGE_SIZES.find((s) => s >= need) ?? LARGE_SIZES[LARGE_SIZES.length - 1]
  return `${base}&size=${pick}`
}

export default function AppIcon({ app, size, fallback, className }: {
  app: string
  size: number
  fallback: ReactNode
  className?: string
}) {
  const [failedFor, setFailedFor] = useState<string | null>(null)
  if (!app || failedFor === app) return <>{fallback}</>
  return (
    <img
      className={className}
      src={iconUrl(app, size)}
      width={size}
      height={size}
      alt=""
      draggable={false}
      style={{ flexShrink: 0, objectFit: 'contain' }}
      onError={() => setFailedFor(app)}
    />
  )
}
