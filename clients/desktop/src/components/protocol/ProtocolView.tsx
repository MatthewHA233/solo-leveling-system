// ══════════════════════════════════════════════
// 协议志：协议（每份协议的呈现和制定；监督规则在制定里、设备条文下面）/ 应用（每天各应用用了多久、挂哪些活动标签）/
//         清单（滴答清单式的任务树）/ 复盘（某一天换过几版安排、开过哪些小道、判断模型判了什么）/ 动机云（动机长出行动的蓝图）
//   面板标题「协议志」已在主面板凸台上，这里只放视图切换。
//   动机云逐帧跑膜模拟，不在它那页时卸载，省 CPU / 内存。
//   视图栏右侧「觉醒」：全幅播放开局时生成的觉醒片（AwakenFilm；本机有这部片子才出现）。
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { Play } from 'lucide-react'
import type { ActivityPalette } from '../../types'
import { PROTOCOL_FOCUS_EVENT } from '../../lib/protocol-api'
import { theme, ti } from '../../theme'
import Segmented from '../ui/Segmented'
import MotiveCloud from '../motive-cloud/MotiveCloud'
import ChecklistView from './checklist/ChecklistView'
import LockView from './lock/LockView'
import AppUsageView from './apps/AppUsageView'
import ReviewView from './review/ReviewView'
import AwakenFilm from './AwakenFilm'
import { useAwakenFilmAvailable } from './use-awaken-film'

type ProtocolSubview = 'lock' | 'apps' | 'checklist' | 'review' | 'motives'
const SUBVIEWS: readonly ProtocolSubview[] = ['lock', 'apps', 'checklist', 'review', 'motives']

const SUBVIEW_KEY = 'slu.protocol.subview'

function loadSubview(): ProtocolSubview {
  try {
    const saved = localStorage.getItem(SUBVIEW_KEY)
    return SUBVIEWS.find((v) => v === saved) ?? 'checklist'
  } catch {
    return 'checklist'
  }
}

export interface ProtocolViewProps {
  readonly palette: ActivityPalette
  readonly onPaletteChange: () => void
  readonly onPlanNodesChange?: () => void
}

export default function ProtocolView(props: ProtocolViewProps) {
  const [subview, setSubview] = useState<ProtocolSubview>(loadSubview)
  const filmAvailable = useAwakenFilmAvailable()
  const [filmOpen, setFilmOpen] = useState(false)

  const change = (v: ProtocolSubview) => {
    setSubview(v)
    try { localStorage.setItem(SUBVIEW_KEY, v) } catch { /* 本机存不了就算了 */ }
  }

  // Fairy 刚立了或改了一份协议：切到协议页并选中它（协议页可能还没挂上，所以选中哪份由这里往下传）
  const [focus, setFocus] = useState<{ id: string; seq: number } | null>(null)
  useEffect(() => {
    const onFocus = (e: Event) => {
      const id = (e as CustomEvent<string>).detail
      if (typeof id !== 'string' || !id) return
      setSubview('lock')
      setFocus((f) => ({ id, seq: (f?.seq ?? 0) + 1 }))
    }
    window.addEventListener(PROTOCOL_FOCUS_EVENT, onFocus)
    return () => window.removeEventListener(PROTOCOL_FOCUS_EVENT, onFocus)
  }, [])

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', position: 'relative', color: theme.textPrimary, fontFamily: theme.fontBody }}>
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, height: 30, flexShrink: 0, padding: '0 12px',
        position: 'relative', zIndex: 2,
        background: 'linear-gradient(180deg, rgba(158,216,242,0.055), rgba(158,216,242,0))',
      }}>
        <span style={{ fontSize: 11, color: theme.textMuted, letterSpacing: '0.2em', whiteSpace: 'nowrap' }}>视图</span>
        <Segmented<ProtocolSubview>
          value={subview}
          onChange={change}
          options={[
            { value: 'lock', label: '协议', led: ti.led, tip: '你立的每一份协议：从哪几句话来、立了哪几条' },
            { value: 'apps', label: '应用', led: ti.led, tip: '每天各应用用了多久，给应用挂活动标签（应用分类）' },
            { value: 'checklist', label: '清单', led: ti.led, tip: '任务清单：多层清单 + 无限子任务，和昼夜表的计划是同一份' },
            { value: 'review', label: '复盘', led: ti.led, tip: '某一天：安排换过几版、开过哪些小道、判断模型判了什么' },
            { value: 'motives', label: '动机云', led: ti.sys, tip: '动机长出行动方向的蓝图' },
          ]}
        />
        {filmAvailable && (
          <button
            type="button"
            className="ti-key"
            title="觉醒 · 责任之镜"
            onClick={() => setFilmOpen(true)}
            style={{ marginLeft: 'auto', height: 22, padding: '0 10px', display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, letterSpacing: '0.2em' }}
          >
            <Play size={11} aria-hidden />觉醒
          </button>
        )}
        <div className="ti-groove-h" style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }} />
      </div>
      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        {subview === 'lock' && <LockView palette={props.palette} focus={focus} />}
        {subview === 'apps' && <AppUsageView palette={props.palette} />}
        {subview === 'checklist' && (
          <ChecklistView palette={props.palette} onPaletteChange={props.onPaletteChange} onPlanNodesChange={props.onPlanNodesChange} />
        )}
        {subview === 'review' && <ReviewView />}
        {subview === 'motives' && <MotiveCloud />}
      </div>
      {filmOpen && <AwakenFilm onClose={() => setFilmOpen(false)} />}
    </div>
  )
}
