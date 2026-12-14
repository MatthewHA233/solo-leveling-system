// 手机里没有 Tauri：@tauri-apps/plugin-dialog 换成这个（vite.notes-mobile.config.ts 里换）。
//   笔记里只有「本地笔记」选文件夹用它：那是电脑硬盘上的文件夹，手机上选不了，明确告诉主人去电脑上设。

import { NotSupportedOnPhone } from './tauri-core'

export async function open(_options?: unknown): Promise<string | string[] | null> {
  void _options
  throw new NotSupportedOnPhone('选电脑上的文件夹，请在电脑上设')
}

export async function save(_options?: unknown): Promise<string | null> {
  void _options
  throw new NotSupportedOnPhone('存成电脑上的文件')
}

export async function message(text: string, _options?: unknown): Promise<void> {
  void _options
  window.alert(text)
}

export async function ask(text: string, _options?: unknown): Promise<boolean> {
  void _options
  return window.confirm(text)
}

export async function confirm(text: string, _options?: unknown): Promise<boolean> {
  void _options
  return window.confirm(text)
}
