// 右侧栏里就地写字的框：回车存，Shift+回车换行，Esc 不存；点到别处也算存

import { useEffect, useLayoutEffect, useRef, useState } from 'react'

export default function SideInput({ initial, placeholder, onDone, onCancel }: {
  readonly initial: string
  readonly placeholder: string
  readonly onDone: (text: string) => void
  readonly onCancel: () => void
}) {
  const [text, setText] = useState(initial)
  const ref = useRef<HTMLTextAreaElement>(null)
  const done = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [text])
  const finish = (save: boolean) => {
    if (done.current) return
    done.current = true
    if (save) onDone(text)
    else onCancel()
  }
  return (
    <textarea
      ref={ref}
      className="nt-side-input"
      rows={1}
      value={text}
      placeholder={placeholder}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true) }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false) }
      }}
    />
  )
}
