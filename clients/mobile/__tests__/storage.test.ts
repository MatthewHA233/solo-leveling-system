// 存储空间：文件排序、取回录音用的相对路径（原生层的规则测试在 android/.../storage/*Test.kt）
import { formatBytes, sortFiles, type StorageFile } from '../src/lib/storage'
import { chatAudioKey } from '../src/components/fairy/useAudioPlayback'

const file = (key: string, bytes: number, time: number): StorageFile => ({
  category: 'chatImages', key, name: key, bytes, files: 1, time, owner: '', ownerKind: 'chat', ownerId: null,
  orphan: false, locked: null, here: true, peer: null,
})

describe('storage', () => {
  it('按大小 / 按时间排，平手时看另一项', () => {
    const list = [file('a', 10, 3), file('b', 30, 1), file('c', 10, 5)]
    expect(sortFiles(list, 'size').map((f) => f.key)).toEqual(['b', 'c', 'a'])
    expect(sortFiles(list, 'time').map((f) => f.key)).toEqual(['c', 'a', 'b'])
  })

  it('取回录音用的相对路径：绝对路径取最后两段，形状不对的不要', () => {
    expect(chatAudioKey('/data/user/0/com.solevup.mobile/files/audio/s1/2030-01-02T03-04-05-678Z.wav'))
      .toBe('s1/2030-01-02T03-04-05-678Z.wav')
    expect(chatAudioKey('s1/2030-01-02T03-04-05-678Z.wav')).toBe('s1/2030-01-02T03-04-05-678Z.wav')
    expect(chatAudioKey('s1/../x.wav')).toBeNull()
    expect(chatAudioKey('x.wav')).toBeNull()
    expect(chatAudioKey('s1/abc.wav')).toBeNull()
  })

  it('大小的写法', () => {
    expect(formatBytes(12)).toBe('12 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
  })
})
