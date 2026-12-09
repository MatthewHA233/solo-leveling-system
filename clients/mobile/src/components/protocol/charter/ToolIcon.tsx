// 条文的执行方式图标（对应桌面端 components/protocol/charter/ToolIcon.tsx）：电子设备监督 / AI 主动干预；
//   靠自己的没有图标，留一个很淡的小点对齐。
//   差异：桌面端用 lucide-react，手机端用 react-native-svg 画同样的路径（MonitorSmartphone / BellRing）；颜色由调用方给。

import { StyleSheet, View } from 'react-native'
import Svg, { Path, Rect } from 'react-native-svg'
import type { ClauseTool } from '../../../lib/protocol/protocol-charter-api'
import { theme } from '../../../theme'

const DEFAULT_SIZE = 15

export default function ToolIcon({ tool, size = DEFAULT_SIZE, color = theme.accent }: { tool: ClauseTool; size?: number; color?: string }) {
  if (tool === 'none') {
    return <View style={styles.none} />
  }
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {tool === 'device' ? (
        <>
          <Path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8" />
          <Path d="M10 19v-3.96 3.15" />
          <Path d="M7 19h5" />
          <Rect width={6} height={10} x={16} y={12} rx={2} />
        </>
      ) : (
        <>
          <Path d="M10.268 21a2 2 0 0 0 3.464 0" />
          <Path d="M22 8c0-2.3-.8-4.3-2-6" />
          <Path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />
          <Path d="M4 2C2.8 3.7 2 5.7 2 8" />
        </>
      )}
    </Svg>
  )
}

const styles = StyleSheet.create({
  none: { width: 5, height: 5, borderRadius: 3, backgroundColor: theme.line },
})
