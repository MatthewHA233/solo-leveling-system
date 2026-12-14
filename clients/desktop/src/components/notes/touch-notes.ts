// 笔记是不是跑在手机里（手机里的笔记网页打包时把这个文件换成 src/notes-mobile/shims/touch-notes.ts）。
// 手机上没有键盘快捷键：讲快捷键的半句话用 keyHint 换个说法；键帽、菜单右边的快捷键那一列在手机的样式里藏掉。
export const TOUCH_NOTES: boolean = false

/** 讲快捷键的那半句：电脑上照原话，手机上换成不提快捷键的说法 */
export function keyHint(desktop: string, touch: string): string {
  return TOUCH_NOTES ? touch : desktop
}
