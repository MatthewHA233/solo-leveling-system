// 当天方案的取数（src/lib/islands/day-plan-api.ts）：电脑可能不在身边，界面读取有时限、有缓存，Fairy 的 loadDay 一定读电脑上现在那份

jest.mock('../src/lib/desktop-api', () => {
  class DesktopUnreachableError extends Error {}
  class DesktopApiError extends Error {}
  return { desktopRequest: jest.fn(), DesktopUnreachableError, DesktopApiError }
})
jest.mock('../src/lib/islands/island-api', () => ({
  notifyDayNightChanged: jest.fn(),
  fetchIslands: jest.fn(async () => []),
  fetchIslandChecks: jest.fn(async () => new Map()),
  fetchActivityBlocksRange: jest.fn(async () => new Map()),
}))
jest.mock('../src/lib/api', () => ({ fetchBlocks: jest.fn(async () => []) }))
jest.mock('../src/lib/protocol/protocol-api', () => ({ fetchProtocols: jest.fn(async () => []) }))
jest.mock('../src/lib/protocol/protocol-charter-api', () => ({ fetchCharter: jest.fn() }))

import { desktopRequest, DesktopUnreachableError } from '../src/lib/desktop-api'
import { notifyDayNightChanged } from '../src/lib/islands/island-api'

const request = desktopRequest as jest.Mock
const notify = notifyDayNightChanged as jest.Mock

const planDoc = (reason: string) => ({ versions: [{ seq: 1, overrides: {}, reason, by: 'auto', atMinute: 600 }], autoOff: false })
const ok = (doc: unknown) => ({ success: true, data: { doc } })
const DAY = new Date(2026, 11, 9)

/** 每个用例拿一份全新的模块（模块里有缓存和「连不上」的计时） */
function freshApi(): typeof import('../src/lib/islands/day-plan-api') {
  let api!: typeof import('../src/lib/islands/day-plan-api')
  jest.isolateModules(() => { api = require('../src/lib/islands/day-plan-api') })
  return api
}

beforeEach(() => {
  jest.useFakeTimers()
  request.mockReset()
  notify.mockReset()
})
afterEach(() => jest.useRealTimers())

test('电脑及时回：用电脑上的那份', async () => {
  const api = freshApi()
  request.mockResolvedValueOnce(ok(planDoc('起晚了')))
  const plan = await api.fetchDayPlan(DAY)
  expect(plan.versions[0].reason).toBe('起晚了')
  expect(notify).not.toHaveBeenCalled()
})

test('没读到过、电脑又没及时回：抛错（use-islands 当它是 A）', async () => {
  const api = freshApi()
  request.mockReturnValueOnce(new Promise(() => {}))
  const pending = api.fetchDayPlan(DAY)
  jest.advanceTimersByTime(1_300)
  await expect(pending).rejects.toThrow()
})

test('读到过、这次没及时回：先用上次的，晚到的变了再叫昼夜表重算', async () => {
  const api = freshApi()
  request.mockResolvedValueOnce(ok(planDoc('第一次')))
  await api.fetchDayPlan(DAY)

  let resolveLate!: (v: unknown) => void
  request.mockReturnValueOnce(new Promise((r) => { resolveLate = r }))
  const pending = api.fetchDayPlan(DAY)
  jest.advanceTimersByTime(1_300)
  expect((await pending).versions[0].reason).toBe('第一次')

  resolveLate(ok(planDoc('第二次')))
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(notify).toHaveBeenCalledTimes(1)
  // 晚到的存下来了：下次连不上时用的是它
  request.mockRejectedValueOnce(new DesktopUnreachableError('连不上'))
  expect((await api.fetchDayPlan(DAY)).versions[0].reason).toBe('第二次')
})

test('读到过、这次很快就报连不上：用上次的；之后一分钟里不再问电脑', async () => {
  const api = freshApi()
  request.mockResolvedValueOnce(ok(planDoc('缓存')))
  await api.fetchDayPlan(DAY)

  request.mockRejectedValueOnce(new DesktopUnreachableError('连不上'))
  expect((await api.fetchDayPlan(DAY)).versions[0].reason).toBe('缓存')
  expect(request).toHaveBeenCalledTimes(2)

  expect((await api.fetchDayPlan(DAY)).versions[0].reason).toBe('缓存')
  expect(request).toHaveBeenCalledTimes(2)

  jest.advanceTimersByTime(61_000)
  request.mockResolvedValueOnce(ok(planDoc('恢复了')))
  expect((await api.fetchDayPlan(DAY)).versions[0].reason).toBe('恢复了')
})

test('loadDay 不用缓存：连不上就抛 DesktopUnreachableError，不拿旧的一版', async () => {
  const api = freshApi()
  request.mockResolvedValueOnce(ok(planDoc('缓存')))
  await api.fetchDayPlan(DAY)

  request.mockRejectedValueOnce(new DesktopUnreachableError('连不上'))
  await expect(api.loadDay(DAY, { categories: [], tags: [] })).rejects.toBeInstanceOf(DesktopUnreachableError)

  // 刚连不上过也照样去问电脑
  request.mockResolvedValueOnce(ok(planDoc('现在的')))
  const day = await api.loadDay(DAY, { categories: [], tags: [] })
  expect(day.plan.versions[0].reason).toBe('现在的')
})
