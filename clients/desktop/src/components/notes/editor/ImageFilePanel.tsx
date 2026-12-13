// 正文里图片块的上传面板（换掉 BlockNote 自带的「上传 / 嵌入」两页）：
//   就是 ImageDropZone 那一块，拖进来、Ctrl+V、点选、贴地址都行；视频、音频、文件块还用自带的面板。
//   直接往正文里粘贴图片不经过这里：BlockNote 自己接住剪贴板里的文件，走编辑器的 uploadFile 建图片块。

import { FilePanel, useBlockNoteEditor, type FilePanelProps } from '@blocknote/react'
import ImageDropZone from '../ImageDropZone'

export function makeImageFilePanel(pageId: string) {
  return function ImageFilePanel({ blockId }: FilePanelProps) {
    const editor = useBlockNoteEditor()
    const block = editor.getBlock(blockId)
    if (!block) return null
    if (block.type !== 'image') return <FilePanel blockId={blockId} />
    return (
      <div className="nt-float nt-file-panel" style={{ width: 380 }}>
        <div className="nt-emoji-head"><span className="nt-float-title">放一张图</span></div>
        <ImageDropZone
          pageId={pageId}
          onDone={(asset) => {
            if (!editor.getBlock(blockId)) return
            editor.updateBlock(blockId, { props: { name: asset.originalName, url: asset.url } } as never)
            editor.focus()
          }}
        />
      </div>
    )
  }
}
