// 锚点句的专用图标：所有和锚点句有关的地方都用它（意图的把手、跟着光标的插入键、锚点页里的句子、指到某一句的引用）。
//   构成「交汇」：两道弧在一点相交，交点是实心的——原文和你的话碰上的地方。一道弧实、一道弧淡。
//   只在这一个文件里画，换图标只改这里。

/** size 不给 = 和旁边的字一样大（1em） */
export function AnchorMark({ size = '1em', className }: { readonly size?: number | string; readonly className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true"
      style={{ display: 'inline-block', flexShrink: 0 }}>
      <path d="M2 3.2C5.5 3.2 8 5.6 8 8s2.5 4.8 6 4.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M2 12.8C5.5 12.8 8 10.4 8 8s2.5-4.8 6-4.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.55" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  )
}
