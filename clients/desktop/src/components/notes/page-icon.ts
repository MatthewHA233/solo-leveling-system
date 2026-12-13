// 页面图标是不是一张图：note-asset://… 是笔记附件（图标选择器上传的、从网上取来的都存成附件），http(s) 是外链。
//   别的（emoji）照字画。画法在 PageIcon.tsx。

const ASSET_SCHEME = 'note-asset://'

export function isImageIcon(icon: string | null | undefined): icon is string {
  return !!icon && (icon.startsWith(ASSET_SCHEME) || /^https?:\/\//i.test(icon))
}
