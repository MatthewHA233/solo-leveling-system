// 页面图标：电脑上可以设成一张图（note-asset://… 附件或 http 地址，桌面端 components/notes/page-icon.ts、PageIcon.tsx），
//   手机镜像这一版还不画图片图标，显示一个图片符号；emoji 照字画。

const IMAGE_PLACEHOLDER = '🖼️'

export function iconText(icon: string | null | undefined): string | null {
  if (!icon) return null
  return icon.startsWith('note-asset://') || /^https?:\/\//i.test(icon) ? IMAGE_PLACEHOLDER : icon
}
