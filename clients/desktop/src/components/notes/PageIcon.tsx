// 页面图标：emoji，或者一张图（note-asset://… 是笔记附件，图标选择器上传的、从网上取来的都存成附件）。
//   图片按所在位置的字号定大小（1.15em 的方块，裁成正方形），所以侧栏、面包屑、标题、树状图里各自跟着原来的 emoji 大小走。
//   手机端的笔记镜像还不会画图片图标，退成一个图片符号（mobile lib/notes/page-icon.ts）。

import type { ReactNode } from 'react'
import { resolveNoteAssetUrl } from '../../lib/notes-api'
import { isImageIcon } from './page-icon'

export default function PageIcon({ icon, fallback = null }: {
  readonly icon: string | null | undefined
  /** 没有图标时画什么 */
  readonly fallback?: ReactNode
}) {
  if (!icon) return <>{fallback}</>
  if (isImageIcon(icon)) {
    return <img className="nt-icon-img" src={resolveNoteAssetUrl(icon)} alt="" draggable={false} />
  }
  return <>{icon}</>
}
