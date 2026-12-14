// 协议志的一次调用（src/lib/protocol/protocol-call.ts）：协议、章程、规则、预设读写手机本机库，
// 「这一局」、拦截记录、应用用时、应用分类、开局还在电脑上

jest.mock('../src/lib/desktop-api', () => {
  class DesktopUnreachableError extends Error {}
  class DesktopApiError extends Error {}
  return { desktopRequest: jest.fn(), DesktopUnreachableError, DesktopApiError }
})
jest.mock('../src/lib/solevupdb', () => ({ solevupProtocolCall: jest.fn() }))

import { desktopRequest } from '../src/lib/desktop-api'
import { solevupProtocolCall } from '../src/lib/solevupdb'
import { isLocalProtocolPath, protocolCall } from '../src/lib/protocol/protocol-call'

const remote = desktopRequest as jest.Mock
const local = solevupProtocolCall as jest.Mock

beforeEach(() => {
  remote.mockReset()
  local.mockReset()
})

test('协议、章程、规则、预设走本机，局和应用分类走电脑', () => {
  for (const p of [
    '/api/protocols', '/api/protocols/abc', '/api/protocols/abc/charter', '/api/protocols/abc/charter/versions',
    '/api/watch-presets', '/api/watch-presets/x/clone', '/api/watch-rules', '/api/watch-rules/y',
  ]) expect(isLocalProtocolPath(p)).toBe(true)
  for (const p of [
    '/api/protocols/abc/start', '/api/protocol-session', '/api/protocol-session/stop', '/api/protocol-sessions?date=2026-12-14',
    '/api/protocol-sessions/s1/intercepts', '/api/protocol-app-usage?days=7', '/api/app-tags', '/api/perception/spans',
  ]) expect(isLocalProtocolPath(p)).toBe(false)
})

test('本机库的信封照样拆开，失败抛出那句话', async () => {
  local.mockResolvedValueOnce({ success: true, data: [{ id: 'p1' }] })
  await expect(protocolCall('GET', '/api/protocols')).resolves.toEqual([{ id: 'p1' }])
  expect(local).toHaveBeenCalledWith('GET', '/api/protocols', undefined)
  expect(remote).not.toHaveBeenCalled()

  local.mockResolvedValueOnce({ success: false, error: '还有协议在调用它：早睡' })
  await expect(protocolCall('DELETE', '/api/watch-rules/r1')).rejects.toThrow('还有协议在调用它：早睡')
})

test('局还是问电脑', async () => {
  remote.mockResolvedValueOnce({ success: true, data: null })
  await expect(protocolCall('GET', '/api/protocol-session')).resolves.toBeNull()
  expect(remote).toHaveBeenCalledWith('GET', '/api/protocol-session', undefined)
  expect(local).not.toHaveBeenCalled()
})
