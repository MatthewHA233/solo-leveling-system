// 条文的执行方式图标：电子设备监督 / AI 主动干预；靠自己的没有图标，留一个很淡的小点对齐。

import { BellRing, MonitorSmartphone } from 'lucide-react'
import type { ClauseTool } from '../../../lib/protocol-charter-api'

const DEFAULT_SIZE = 14

export default function ToolIcon({ tool, size = DEFAULT_SIZE }: { tool: ClauseTool; size?: number }) {
  if (tool === 'device') return <MonitorSmartphone size={size} aria-hidden />
  if (tool === 'ai') return <BellRing size={size} aria-hidden />
  return <span className="pc-tool-none" aria-hidden />
}
