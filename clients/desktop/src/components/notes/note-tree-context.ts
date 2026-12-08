// 笔记那一棵页面树，给挂在编辑器里、拿不到它的东西用（比如锚点词的浮窗里要嵌一整页锚点页）。
// NotesView 在最外层提供；不在笔记里（比如别处嵌着的编辑器）拿到的是 null，用的地方要能退一步。

import { createContext } from 'react'
import type { NoteTree } from './use-note-tree'

export const NoteTreeContext = createContext<NoteTree | null>(null)
