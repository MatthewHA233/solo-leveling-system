// 页面图标 / 提示框图标的选择浮层：分组 emoji 网格 + 随机 + 移除（可选再带一排色调键）
//   页面图标还多一页「图片」（imagePageId 给了才有）：上传、粘贴、拖进来或贴地址取图，选中的是 note-asset://… 地址（PageIcon.tsx 画）

import { useState, type ReactNode } from 'react'
import { Dices, X } from 'lucide-react'
import Floating, { type FloatingAnchor } from './Floating'
import ImageDropZone from './ImageDropZone'
import { EMOJI_GROUPS, randomEmoji } from './note-visuals'
import { isImageIcon } from './page-icon'

export default function EmojiPicker({ anchor, onPick, onRemove, onClose, footer, imagePageId, current }: {
  readonly anchor: FloatingAnchor
  /** emoji，或者（图片页里）note-asset://… */
  readonly onPick: (icon: string) => void
  readonly onRemove?: () => void
  readonly onClose: () => void
  /** 额外的一排设置（提示框的色调） */
  readonly footer?: ReactNode
  /** 给了 = 多一页「图片」，上传的图挂在这个页面名下 */
  readonly imagePageId?: string
  /** 现在的图标：是图片时打开直接在图片页 */
  readonly current?: string | null
}) {
  const [tab, setTab] = useState<'emoji' | 'image'>(imagePageId && isImageIcon(current) ? 'image' : 'emoji')
  const pick = (icon: string) => {
    onPick(icon)
    onClose()
  }
  return (
    <Floating anchor={anchor} onClose={onClose} width={332} className="nt-emoji">
      <div className="nt-emoji-head">
        {imagePageId ? (
          <div className="nt-pick-tabs">
            <button type="button" className="nt-pick-tab" data-on={tab === 'emoji' ? '1' : undefined} onClick={() => setTab('emoji')}>表情</button>
            <button type="button" className="nt-pick-tab" data-on={tab === 'image' ? '1' : undefined} onClick={() => setTab('image')}>图片</button>
          </div>
        ) : (
          <span className="nt-float-title">选择图标</span>
        )}
        <span style={{ flex: 1 }} />
        {tab === 'emoji' && (
          <button type="button" className="ti-key nt-mini-key" onClick={() => pick(randomEmoji())}>
            <Dices size={12} />随机
          </button>
        )}
        {onRemove && (
          <button type="button" className="ti-key nt-mini-key" onClick={() => { onRemove(); onClose() }}>
            <X size={12} />移除
          </button>
        )}
      </div>
      {tab === 'image' && imagePageId ? (
        <>
          <ImageDropZone size="compact" pageId={imagePageId} onDone={(asset) => pick(asset.url)} />
          <div className="nt-pick-note">图会裁成方块。网页地址（比如角色的 wiki 页）会取它的主图。</div>
        </>
      ) : (
        <div className="nt-emoji-scroll">
          {EMOJI_GROUPS.map((g) => (
            <div key={g.label}>
              <div className="nt-emoji-group">{g.label}</div>
              <div className="nt-emoji-grid">
                {g.items.map((e) => (
                  <button key={e} type="button" className="nt-emoji-cell" onClick={() => pick(e)}>{e}</button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      {footer && <div className="nt-emoji-foot">{footer}</div>}
    </Floating>
  )
}
