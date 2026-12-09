// ══════════════════════════════════════════════
// 协议志（手机）· 协议：对齐桌面端协议志的「协议」页（components/protocol/lock/LockView.tsx）。
//   数据只在电脑上（协议、章程、监督规则、预设、这一局都不进同步），经局域网直接读写已配对的电脑（lib/protocol/）。
//   首页：电脑上进行中的这一局（SessionCard）→ 手机这边执行的状态（PhoneWatchCard）→ 协议列表（ProtocolList，最下面新建）。
//   点一份协议进它的页面（ProtocolDetail：呈现 / 制定 / 删除），系统返回键退回首页。新建的那一份一进去就在制定。
//   Fairy 立了或改了一份协议（PROTOCOL_FOCUS_EVENT）：切到那一份。这一页没挂上时收到的，等挂上再切。
//   差异：桌面端左栏列表 + 右边主舞台，手机上是首页和协议页两层；
//     桌面端有局在进行且选的是它时右边是「这一局」面板，手机上「这一局」一直放在首页最上面；
//     「开局 · 以终为始」（genesis）和觉醒片手机不做；连不上电脑时首页显示「电脑连不上」和重试，读到过的列表留着。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { BackHandler, DeviceEventEmitter, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native'
import { fetchPalette } from '../lib/api'
import { PROTOCOL_FOCUS_EVENT } from '../lib/protocol/protocol-api'
import { refreshWatch } from '../lib/watch-native'
import type { ActivityPalette } from '../types'
import { theme } from '../theme'
import PhoneWatchCard from '../components/protocol/PhoneWatchCard'
import ProtocolDetail from '../components/protocol/ProtocolDetail'
import ProtocolList from '../components/protocol/ProtocolList'
import SessionCard from '../components/protocol/SessionCard'
import { sessionOrigin } from '../components/protocol/lock-model'
import { Banner, offlineText } from '../components/protocol/protocol-ui'
import { useProtocolLock } from '../components/protocol/use-protocol-lock'

const EMPTY_PALETTE: ActivityPalette = { categories: [], tags: [] }

/** 这一页没挂上时 Fairy 要切过去的那份协议：挂上时取走 */
let pendingFocus: string | null = null
DeviceEventEmitter.addListener(PROTOCOL_FOCUS_EVENT, (id: unknown) => {
  if (typeof id === 'string' && id) pendingFocus = id
})

function agoText(ms: number | null): string {
  if (ms === null) return '还没读到电脑上的协议'
  const min = Math.floor((Date.now() - ms) / 60_000)
  if (min < 1) return '刚从电脑读到'
  if (min < 60) return `${min} 分钟前从电脑读到`
  return `${Math.floor(min / 60)} 小时前从电脑读到`
}

interface Opened {
  readonly id: string
  /** 刚新建的：一进去就在制定 */
  readonly edit: boolean
}

export default function ProtocolScreen() {
  const data = useProtocolLock()
  const { protocols, session } = data
  const [opened, setOpened] = useState<Opened | null>(() => {
    const id = pendingFocus
    pendingFocus = null
    return id ? { id, edit: false } : null
  })
  const [palette, setPalette] = useState<ActivityPalette>(EMPTY_PALETTE)
  const [refreshing, setRefreshing] = useState(false)
  const { reload } = data

  useEffect(() => {
    fetchPalette().then(setPalette).catch(() => { /* 没有标签就挑不了应用分类，别的照常 */ })
  }, [])

  // Fairy 立了或改了一份协议：切过去（列表里还没有就先重拉）
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(PROTOCOL_FOCUS_EVENT, (id: unknown) => {
      if (typeof id !== 'string' || !id) return
      pendingFocus = null
      setOpened({ id, edit: false })
      void reload()
    })
    return () => sub.remove()
  }, [reload])

  const back = useCallback(() => setOpened(null), [])

  useEffect(() => {
    if (!opened) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      back()
      return true
    })
    return () => sub.remove()
  }, [opened, back])

  const onRefresh = useCallback(async () => {
    setRefreshing(true)
    refreshWatch()
    await reload()
    setRefreshing(false)
  }, [reload])

  // 删成了直接回首页（和列表里去掉它同一轮画，不闪「找不到」）
  const remove = async (id: string) => {
    const failed = await data.remove(id)
    if (!failed) setOpened(null)
    return failed
  }

  const create = async (name: string) => {
    const p = await data.create(name)
    if (p) setOpened({ id: p.id, edit: true })
  }

  const selected = opened ? protocols.find((p) => p.id === opened.id) ?? null : null
  const sessionProtocol = session && sessionOrigin(session) === 'protocol' ? protocols.find((p) => p.id === session.protocolId) : undefined

  return (
    <View style={styles.root}>
      {/* 首页一直挂着，退回来时停在原来的位置 */}
      <View style={[styles.fill, opened && styles.hidden]}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} />}
        >
          <View style={styles.header}>
            <Text style={styles.h1}>协议志</Text>
            <Text style={styles.status}>{data.loading ? '正在读电脑上的协议…' : agoText(data.loadedAt)}</Text>
          </View>

          {data.error && (
            <Banner
              tone={data.offline ? 'offline' : 'error'}
              text={data.offline ? `${offlineText(data.error)}${data.loadedAt ? '。下面是上次读到的' : ''}` : data.error}
              actionLabel="重试"
              onAction={() => void onRefresh()}
              onClose={data.offline ? undefined : data.clearError}
            />
          )}

          {session && (
            <SessionCard
              session={session}
              todaySessions={data.todaySessions}
              onStop={data.stop}
              onCancel={data.cancel}
              onOpenProtocol={sessionProtocol ? () => setOpened({ id: sessionProtocol.id, edit: false }) : undefined}
            />
          )}

          <PhoneWatchCard />

          <ProtocolList
            protocols={protocols}
            session={session}
            loading={data.loading}
            offline={data.offline}
            onOpen={(id) => setOpened({ id, edit: false })}
            onCreate={create}
          />
        </ScrollView>
      </View>

      {opened && (
        <View style={styles.fill}>
          {selected ? (
            <ProtocolDetail
              key={selected.id}
              protocol={selected}
              palette={palette}
              startInEdit={opened.edit}
              live={session?.protocolId === selected.id}
              onBack={back}
              onRename={data.rename}
              onRemove={remove}
            />
          ) : (
            <MissingProtocol loading={data.loading} offline={data.offline} error={data.error} onBack={back} onRetry={() => void reload()} />
          )}
        </View>
      )}
    </View>
  )
}

/** 要打开的那份还不在列表里（Fairy 刚立的还没拉到、连不上、或者已经删了） */
function MissingProtocol({ loading, offline, error, onBack, onRetry }: {
  loading: boolean
  offline: boolean
  error: string | null
  onBack: () => void
  onRetry: () => void
}) {
  return (
    <View style={styles.missing}>
      <Text style={styles.back} onPress={onBack}>‹ 协议</Text>
      <View style={styles.missingBody}>
        {loading ? (
          <Text style={styles.status}>读取中…</Text>
        ) : (
          <Banner
            tone={offline ? 'offline' : 'error'}
            text={offline ? offlineText(error) : '没在电脑上找到这份协议：刚立的等一下再试，也可能已经删了'}
            actionLabel="重试"
            onAction={onRetry}
          />
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  fill: { ...StyleSheet.absoluteFill },
  hidden: { display: 'none' },
  content: { paddingHorizontal: 14, paddingBottom: 40, gap: 14 },
  header: { paddingHorizontal: 2, paddingTop: 12, gap: 3 },
  h1: { fontSize: 22, fontWeight: '700', color: theme.ink },
  status: { fontSize: 12, color: theme.inkSoft },
  missing: { flex: 1, backgroundColor: theme.surface, paddingHorizontal: 14, paddingTop: 14 },
  back: { fontSize: 15, color: theme.accent, fontWeight: '600', paddingVertical: 6, alignSelf: 'flex-start' },
  missingBody: { marginTop: 18 },
})
