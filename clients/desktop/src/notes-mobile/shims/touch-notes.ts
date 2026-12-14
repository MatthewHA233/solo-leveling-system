// 手机里的笔记网页：没有键盘快捷键（顶替 components/notes/touch-notes.ts）
export const TOUCH_NOTES: boolean = true

export function keyHint(_desktop: string, touch: string): string {
  return touch
}
