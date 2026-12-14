// 两端各一份、逐字一致的笔记代码：三方合并（notes-merge.ts）、同步冲突的记录（notes-conflicts.ts）
// （手机 src/lib/notes/、电脑 clients/desktop/src/components/notes/）。改了一边忘了另一边，这里报出来。
declare const __dirname: string
const fs = require('fs') as { readFileSync(path: string, encoding: 'utf8'): string }

test.each(['notes-merge.ts', 'notes-conflicts.ts'])('手机和电脑的 %s 逐字一致', (name) => {
  const phone = fs.readFileSync(`${__dirname}/../src/lib/notes/${name}`, 'utf8')
  const desktop = fs.readFileSync(`${__dirname}/../../desktop/src/components/notes/${name}`, 'utf8')
  expect(desktop).toBe(phone)
})
