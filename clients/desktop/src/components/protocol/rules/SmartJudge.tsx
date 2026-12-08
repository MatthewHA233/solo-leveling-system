// 监督规则 · 「智能弹性 AI 管控」那一项下面的判断模型。
//   原来是协议左栏单独一页「灰色地带 · AI 判断」，并到这里（主人：「这个是时候合并进来了」）。
//   一行状态：用哪个判断模型、Key 填没填；「设置」就地换 Key、换渠道（模型在模型库的「决策判断」里换）。
//   试判：拿一个窗口标题，照这一项的初衷判一次，看判成什么、会怎么处理。
//   后端判的时候也是按这一项自己的初衷（protocol_gray.rs）；Key 只存本机数据库，读回来只有后四位。

import { useEffect, useState } from 'react'
import {
  fetchJevConfig, testJev, updateJevConfig, type JevConfig, type JevConfigPatch, type JevVerdict,
} from '../../../lib/protocol-api'
import { decisionModelName } from '../lock/lock-model'

const SAMPLE_TITLE = 'Tauri 2 无边框透明窗口完整教程 - 哔哩哔哩'
/** 有把握的门槛，和后端 protocol_gray.rs 的 SURE_PROBABILITY / SURE_CONFIDENCE 一致 */
const SURE_PROBABILITY = 0.8
const SURE_CONFIDENCE = 0.75

/** 那道题的选项（和后端 jev.rs 的 RELATION_CRITERIA 对应） */
const CHOICE_TEXT: Readonly<Record<string, string>> = {
  on_task: '符合初衷',
  adjacent: '沾边，偏放松',
  off_task: '和初衷无关',
}

/** 判成这样以后会怎么处理（规则同 protocol_gray.rs） */
function consequence(v: JevVerdict): string {
  const p = v.probabilities[v.choice] ?? 0
  if (p < SURE_PROBABILITY || v.confidence < SURE_CONFIDENCE) return '没把握：照常放行，不记它的账'
  if (v.choice === 'off_task') return '有把握是无关的：连着两次会提醒，连着四次把窗口收起来'
  if (v.choice === 'on_task') return '放行，之前记的账清掉'
  return '放行，不记账'
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export default function SmartJudge({ intent, app }: { intent: string; app?: string }) {
  const [cfg, setCfg] = useState<JevConfig | null>(null)
  const [open, setOpen] = useState(false)
  const [keyDraft, setKeyDraft] = useState('')
  const [title, setTitle] = useState('')
  const [verdict, setVerdict] = useState<JevVerdict | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchJevConfig()
      .then((c) => { if (alive) { setCfg(c); if (!c.hasKey) setOpen(true) } })
      .catch((e) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [])

  const run = async (work: () => Promise<void>): Promise<boolean> => {
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const save = (patch: JevConfigPatch) => run(async () => { setCfg(await updateJevConfig(patch)) })
  const saveKey = () => {
    const key = keyDraft.trim()
    if (!key) return
    void save({ apiKey: key }).then((ok) => { if (ok) setKeyDraft('') })
  }
  const test = () => run(async () => {
    setVerdict(null)
    setVerdict(await testJev({ intent, app, title: title.trim() || SAMPLE_TITLE }))
  })

  const ranked = verdict ? Object.entries(verdict.probabilities).sort((a, b) => b[1] - a[1]) : []

  return (
    <div className="wr-judge">
      <div className="wr-row">
        <span className="pl-hint">判断模型</span>
        {cfg && (
          <span className="wr-judge-model">
            {decisionModelName(cfg.model)}<span className="pl-hint">　看图 </span>{decisionModelName(cfg.visionModel)}
          </span>
        )}
        <span className="pl-hint" data-warn={cfg && !cfg.hasKey ? '1' : undefined}>
          {!cfg ? '' : cfg.hasKey ? `Key 尾号 ${cfg.keyTail}` : '还没填 Key：这一项现在只放行、不判断'}
        </span>
        <button type="button" className="wr-judge-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? '收起' : '设置'}
        </button>
      </div>

      {open && cfg && (
        <div className="wr-judge-settings">
          <div className="wr-row">
            <input
              className="pl-input"
              style={{ flex: 1, minWidth: 180 }}
              type="password"
              autoComplete="off"
              value={keyDraft}
              placeholder={cfg.hasKey ? '换一个 Key' : 'Vercel AI Gateway 的 Key（vck_…）'}
              aria-label="判断模型的 Key"
              onChange={(e) => setKeyDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') saveKey() }}
            />
            <button type="button" className="ti-key" disabled={busy || !keyDraft.trim()} onClick={saveKey}>保存</button>
            {cfg.hasKey && <button type="button" className="ti-key" disabled={busy} onClick={() => void save({ apiKey: '' })}>清掉</button>}
          </div>
          <div className="wr-row">
            <span className="pl-hint">渠道</span>
            <input
              key={`url-${cfg.baseUrl}`}
              className="pl-input"
              style={{ flex: 1, minWidth: 180 }}
              defaultValue={cfg.baseUrl}
              aria-label="判断模型的渠道地址"
              onBlur={(e) => { if (e.target.value.trim() !== cfg.baseUrl) void save({ baseUrl: e.target.value }) }}
            />
          </div>
          <div className="pl-hint" style={{ lineHeight: 1.6 }}>
            Key 只存在这台电脑上。默认走 Vercel AI Gateway；兼容同一套接口（System One）的渠道都能填，比如 TypeSafe 官方 https://api.typesafe.ai。
            换模型在模型库的「决策判断」里。判断模型只做选择题，一次几百毫秒、不到十万分之一美元；只有这一项在前台时，窗口标题才会发出去。
          </div>
        </div>
      )}

      <div className="wr-row">
        <input
          className="pl-input"
          style={{ flex: 1, minWidth: 180 }}
          value={title}
          placeholder={`试判：拿一个窗口标题照这句初衷判一次（不填用「${SAMPLE_TITLE}」）`}
          aria-label="试判用的窗口标题"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && cfg?.hasKey) void test() }}
        />
        <button type="button" className="ti-key ti-key-primary" disabled={busy || !cfg?.hasKey || !intent.trim()} onClick={() => void test()}>
          试判
        </button>
      </div>

      {verdict && (
        <div className="wr-judge-verdict">
          <div>
            判成<b>「{CHOICE_TEXT[verdict.choice] ?? verdict.choice}」</b>
            <span className="pl-hint">　{consequence(verdict)}</span>
          </div>
          {ranked.map(([key, p]) => (
            <div key={key} className="pl-prob">
              <span>{CHOICE_TEXT[key] ?? key}</span>
              <span className="pl-prob-track"><span className="pl-prob-fill" style={{ display: 'block', width: `${Math.round(p * 1000) / 10}%` }} /></span>
              <span className="pl-prob-num">{(p * 100).toFixed(1)}%</span>
            </div>
          ))}
          <div className="pl-hint">把握度 {(verdict.confidence * 100).toFixed(0)}% · {verdict.latencyMs} ms · {decisionModelName(verdict.model)}</div>
        </div>
      )}
      {error && <div className="pl-error">{error}</div>}
    </div>
  )
}
