// 锁屏的照片（public/lockscreen/，原图没压过，各种屏幕都清楚）：按时段挑，同一时段每天换一张。
//   全部来自维基共享资源，CC0 或公有领域，可以商用、不用署名；锁屏左下角还是写上作者。出处见 public/lockscreen/CREDITS.md。
//   加图：文件放进 public/lockscreen/，这里加一行，CREDITS.md 记上出处。

export type PhotoSlot = 'night' | 'dawn' | 'day' | 'dusk'

export interface LockPhoto {
  readonly file: string
  readonly slot: PhotoSlot
  readonly author: string
  readonly license: 'CC0' | '公有领域'
}

export const LOCK_PHOTOS: readonly LockPhoto[] = [
  { file: 'night-1.jpg', slot: 'night', author: 'Ryan Hutton', license: 'CC0' },
  { file: 'night-2.jpg', slot: 'night', author: 'Filip Wessman', license: 'CC0' },
  { file: 'night-3.jpg', slot: 'night', author: 'Johannes Groll', license: 'CC0' },
  { file: 'night-4.jpg', slot: 'night', author: 'Korney Violin', license: 'CC0' },
  { file: 'dawn-1.jpg', slot: 'dawn', author: 'George Chernilevsky', license: '公有领域' },
  { file: 'dawn-2.jpg', slot: 'dawn', author: 'Jingwei Ke', license: 'CC0' },
  { file: 'dawn-3.jpg', slot: 'dawn', author: 'Alex Shutin', license: 'CC0' },
  { file: 'day-1.jpg', slot: 'day', author: 'Sergei Akulich', license: 'CC0' },
  { file: 'dusk-1.jpg', slot: 'dusk', author: 'Denise Hoffmeister', license: 'CC0' },
]

/** 几点算哪个时段：夜里 21–5 点、清晨 5–9 点、白天 9–17 点、傍晚 17–21 点（傍晚还没有照片，从全部里挑） */
export function slotAt(hour: number): PhotoSlot {
  if (hour >= 21 || hour < 5) return 'night'
  if (hour < 9) return 'dawn'
  if (hour < 17) return 'day'
  return 'dusk'
}

const MS_PER_DAY = 86_400_000

export function photoFor(now: Date): LockPhoto {
  const list = LOCK_PHOTOS.filter((p) => p.slot === slotAt(now.getHours()))
  const pool = list.length > 0 ? list : LOCK_PHOTOS
  const day = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / MS_PER_DAY)
  return pool[day % pool.length]
}

export function photoUrl(photo: LockPhoto): string {
  return `${import.meta.env.BASE_URL}lockscreen/${photo.file}`
}
