// 上传图片的那一块：一个凹下去的槽，图可以拖进来、Ctrl+V 粘贴、点一下选文件，或者贴一个地址取图。
//   页面图标（EmojiPicker 的「图片」页）和正文的图片块（ImageFilePanel.tsx）共用。
//   贴的地址交给后端取（notes_web_image.rs）：图片地址直接下，网页取它的主图；取来的图也存成笔记附件，不外链。
//   粘贴：这一块开着时，整个窗口里按 Ctrl+V，剪贴板里是图就收下；是一个网址、焦点又不在输入框里，就当地址去取。

import { useCallback, useEffect, useRef, useState } from 'react'
import { ImageUp, Link2, LoaderCircle } from 'lucide-react'
import { fetchWebImage, uploadNoteAsset, type NoteAsset } from '../../lib/notes-api'

const URL_RE = /^https?:\/\/\S+$/i

/** 剪贴板 / 拖进来的东西里第一张图 */
function firstImage(list: FileList | DataTransferItemList | null | undefined): File | null {
  if (!list) return null
  for (const it of Array.from(list as ArrayLike<File | DataTransferItem>)) {
    const file = it instanceof File ? it : it.kind === 'file' ? it.getAsFile() : null
    if (file && file.type.startsWith('image/')) return file
  }
  return null
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
    || (target instanceof HTMLElement && target.isContentEditable)
}

export default function ImageDropZone({ pageId, onDone, size = 'regular', autoFocusUrl = false }: {
  readonly pageId: string | null
  readonly onDone: (asset: NoteAsset) => void
  /** compact：图标选择器里那一小块 */
  readonly size?: 'regular' | 'compact'
  readonly autoFocusUrl?: boolean
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [busy, setBusy] = useState<{ preview: string | null; label: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [url, setUrl] = useState('')
  const busyRef = useRef(false)

  const run = useCallback(async (label: string, preview: string | null, job: () => Promise<NoteAsset>) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy({ preview, label })
    setError(null)
    try {
      onDone(await job())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      busyRef.current = false
      setBusy(null)
      if (preview) URL.revokeObjectURL(preview)
    }
  }, [onDone])

  const takeFile = useCallback((file: File | null) => {
    if (!file) return
    if (!file.type.startsWith('image/')) { setError('只收图片'); return }
    void run('上传中', URL.createObjectURL(file), () => uploadNoteAsset(file, pageId))
  }, [pageId, run])

  const takeUrl = useCallback((raw: string) => {
    const u = raw.trim()
    if (!URL_RE.test(u)) { setError('要 http(s):// 开头的完整地址'); return }
    void run('正在取图', null, () => fetchWebImage(u, pageId))
  }, [pageId, run])

  // 开着时整个窗口的 Ctrl+V 都归这里
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = firstImage(e.clipboardData?.items)
      if (file) {
        e.preventDefault()
        e.stopPropagation()
        takeFile(file)
        return
      }
      if (isTyping(e.target)) return
      const text = e.clipboardData?.getData('text/plain').trim() ?? ''
      if (URL_RE.test(text)) {
        e.preventDefault()
        setUrl(text)
        takeUrl(text)
      }
    }
    window.addEventListener('paste', onPaste, true)
    return () => window.removeEventListener('paste', onPaste, true)
  }, [takeFile, takeUrl])

  return (
    <div className="nt-drop" data-size={size}>
      <button
        type="button"
        className="nt-drop-well"
        data-over={over ? '1' : undefined}
        data-busy={busy ? '1' : undefined}
        disabled={!!busy}
        onClick={() => fileRef.current?.click()}
        onDragEnter={(e) => { e.preventDefault(); setOver(true) }}
        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' }}
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false) }}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          const file = firstImage(e.dataTransfer.files)
          if (file) { takeFile(file); return }
          // 从网页上直接拖一张图过来：拿到的是它的地址
          const dropped = e.dataTransfer.getData('text/uri-list').split('\n').find((l) => URL_RE.test(l.trim()))
          if (dropped) { setUrl(dropped.trim()); takeUrl(dropped) }
        }}
      >
        {busy ? (
          <>
            {busy.preview && <img className="nt-drop-preview" src={busy.preview} alt="" />}
            <span className="nt-drop-status"><LoaderCircle size={14} className="nt-spin" />{busy.label}…</span>
            <span className="nt-drop-scan" />
          </>
        ) : (
          <>
            <span className="nt-drop-icon"><ImageUp size={size === 'compact' ? 20 : 26} strokeWidth={1.6} /></span>
            <span className="nt-drop-text">{over ? '松手放进来' : '拖进来，或点这里选图'}</span>
            <span className="nt-drop-hint"><kbd>Ctrl</kbd><kbd>V</kbd> 直接粘贴</span>
          </>
        )}
      </button>
      <input ref={fileRef} type="file" accept="image/*" hidden
        onChange={(e) => { takeFile(e.target.files?.[0] ?? null); e.target.value = '' }} />
      <form className="nt-drop-url" onSubmit={(e) => { e.preventDefault(); takeUrl(url) }}>
        <Link2 size={13} className="nt-drop-url-icon" />
        <input
          className="nt-inline-input"
          value={url}
          autoFocus={autoFocusUrl}
          placeholder="贴图片或网页地址（网页取它的主图）"
          spellCheck={false}
          disabled={!!busy}
          onChange={(e) => { setUrl(e.target.value); setError(null) }}
        />
        <button type="submit" className="ti-key nt-mini-key" disabled={!!busy || !url.trim()}>取图</button>
      </form>
      {error && <div className="nt-float-error">{error}</div>}
    </div>
  )
}
