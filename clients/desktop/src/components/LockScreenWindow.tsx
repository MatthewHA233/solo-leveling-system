// 协议志 · 锁屏页面（#lockscreen）：后端 lock_screen.rs 在每块显示器上开一个置顶、关不掉的窗口，装的就是它。
//   整屏一张照片（按时段挑，lib/lockscreen-photos.ts），上面：现在几点、几月几号、锁到几点还剩多久。
//   底下一排应用：白名单里的（点了打开：开着的拿到前面，没开着的启动），加上 Solevup 自己。
//   名字用程序文件里写的正式名称（GET /api/lock-screen/apps），读不到的把 exe 名拆开（WindowsTerminal → Windows Terminal）。
//   用白名单里的应用时，锁屏退到它后面当底（lock_screen.rs），点回锁屏它再盖上来。
//   右下：申请结束（和「这一局」面板同一套：先申请，冷却到了再按一次才结束，冷却中能撤回）。左下：照片的作者和许可。
//   每 2 秒问一次这一局；这一局没了，窗口会被后端收掉。

import { useCallback, useEffect, useState } from 'react'
import { cancelStop, fetchCurrentSession, requestStop, type LockSession } from '../lib/protocol-api'
import { API_BASE } from '../lib/local-api'
import { photoFor, photoUrl } from '../lib/lockscreen-photos'
import AppIcon from './AppIcon'
import solevupIcon from '../../src-tauri/icons/128x128@2x.png'
import './lockscreen.css'

const POLL_MS = 2000
const CLOCK_MS = 1000
const APP_ICON_SIZE = 52
const MS_PER_MIN = 60_000
/** Solevup 自己有单独的键，不再摆进应用里 */
const SELF_EXE = 'solevup.exe'
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const dateText = (d: Date) => `${d.getMonth() + 1}月${d.getDate()}日 星期${WEEKDAYS[d.getDay()]}`
const parseLocal = (s: string | null): Date | null => (s ? new Date(s.replace(' ', 'T')) : null)

function leftText(ms: number): string {
  const min = Math.max(0, Math.ceil(ms / MS_PER_MIN))
  if (min < 60) return `还有 ${min} 分钟`
  const rest = min % 60
  return `还有 ${Math.floor(min / 60)} 小时${rest ? ` ${rest} 分` : ''}`
}

function countdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`
}

/** 白名单里能点开的应用：写成 exe 名的那几项 */
function listedApps(session: LockSession): string[] {
  return session.apps
    .map((a) => a.rule.trim())
    .filter((r) => /\.exe$/i.test(r) && !/[\\/]/.test(r) && r.toLowerCase() !== SELF_EXE)
}

/** exe 名拆成好读的：去掉 .exe，连字符、下划线换空格，驼峰拆开 */
function readableName(app: string): string {
  return app
    .replace(/\.exe$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
}

async function fetchAppNames(): Promise<Record<string, string>> {
  const res = await fetch(`${API_BASE}/api/lock-screen/apps`)
  const json = (await res.json()) as { success: boolean; data?: { app: string; name: string }[] }
  const names: Record<string, string> = {}
  for (const { app, name } of json.data ?? []) {
    if (name.trim()) names[app.toLowerCase()] = name.trim()
  }
  return names
}

async function post(path: string, body?: unknown): Promise<string> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = (await res.json()) as { success: boolean; data?: string; error?: string }
  if (!json.success) throw new Error(json.error || '没成功')
  return json.data ?? ''
}

function Backdrop({ now }: { now: Date }) {
  // 换时段才换照片（一天之内同一时段是同一张，src 不变就不会重新加载）
  const photo = photoFor(now)
  const [loaded, setLoaded] = useState<string | null>(null)
  return (
    <>
      <img
        className="ls-photo"
        data-loaded={loaded === photo.file || undefined}
        src={photoUrl(photo)}
        alt=""
        draggable={false}
        onLoad={() => setLoaded(photo.file)}
      />
      <div className="ls-shade" />
      <div className="ls-credit">照片 · {photo.author} · {photo.license}</div>
    </>
  )
}

export default function LockScreenWindow() {
  const [session, setSession] = useState<LockSession | null | undefined>(undefined)
  const [now, setNow] = useState(() => new Date())
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [names, setNames] = useState<Record<string, string>>({})

  const refresh = useCallback(() => {
    fetchCurrentSession().then(setSession).catch(() => { /* 下一轮再问 */ })
  }, [])

  useEffect(() => {
    document.title = 'Solevup 锁屏'
    document.documentElement.style.background = '#000'
    document.body.style.background = '#000'
    refresh()
    const poll = window.setInterval(refresh, POLL_MS)
    const tick = window.setInterval(() => setNow(new Date()), CLOCK_MS)
    return () => { window.clearInterval(poll); window.clearInterval(tick) }
  }, [refresh])

  const run = async (job: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setNote(null)
    try {
      await job()
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
      refresh()
    }
  }

  const sessionId = session?.id ?? null
  useEffect(() => {
    if (!sessionId) return
    fetchAppNames().then(setNames).catch(() => { /* 用 exe 名 */ })
  }, [sessionId])

  const openApp = (app: string) => run(() => post('/api/lock-screen/open-app', { app }))
  const backToSolevup = () => run(() => post('/api/lock-screen/main'))

  if (session === undefined) return <div className="ls-root"><Backdrop now={now} /></div>

  const end = session ? parseLocal(session.plannedEndAt) : null
  const canStopAt = session ? parseLocal(session.canStopAt) : null
  const cooling = session !== null && session.stopRequestedAt !== null && canStopAt !== null && canStopAt > now
  const apps = session ? listedApps(session) : []

  return (
    <div className="ls-root">
      <Backdrop now={now} />

      {session && (
        <div className="ls-tag">
          <span className="ls-tag-dot" />
          {session.protocolName}
        </div>
      )}

      <div className="ls-center">
        <div className="ls-clock">{clock(now)}</div>
        <div className="ls-date">{dateText(now)}</div>
        <div className="ls-until">
          {!session ? '锁已经解开了' : end ? `锁到 ${clock(end)} · ${leftText(end.getTime() - now.getTime())}` : '做完才解开'}
        </div>
      </div>

      {session && (
        <div className="ls-bottom">
          {note && <div className="ls-note">{note}</div>}
          <div className="ls-dock-title">这段时间能用的</div>
          <div className="ls-dock">
            {apps.map((app) => (
              <button key={app} type="button" className="ls-app" disabled={busy} onClick={() => void openApp(app)}>
                <AppIcon
                  app={app}
                  size={APP_ICON_SIZE}
                  className="ls-app-icon"
                  fallback={<span className="ls-app-plate">{app.slice(0, 1).toUpperCase()}</span>}
                />
                <span className="ls-app-name">{names[app.toLowerCase()] ?? readableName(app)}</span>
              </button>
            ))}
            <button type="button" className="ls-app" disabled={busy} onClick={() => void backToSolevup()}>
              <img className="ls-app-icon ls-app-self" src={solevupIcon} width={APP_ICON_SIZE} height={APP_ICON_SIZE} alt="" draggable={false} />
              <span className="ls-app-name">Solevup</span>
            </button>
          </div>
        </div>
      )}

      {session && (
        <div className="ls-stop-area">
          {session.stopRequestedAt === null ? (
            <button type="button" className="ls-stop" disabled={busy} onClick={() => void run(requestStop)}>申请结束</button>
          ) : cooling ? (
            <>
              <span className="ls-stop-wait">{countdown(canStopAt.getTime() - now.getTime())} 以后才能结束</span>
              <button type="button" className="ls-stop" disabled={busy} onClick={() => void run(cancelStop)}>撤回</button>
            </>
          ) : (
            <button type="button" className="ls-stop ls-stop-now" disabled={busy} onClick={() => void run(requestStop)}>结束这一局</button>
          )}
        </div>
      )}
    </div>
  )
}
