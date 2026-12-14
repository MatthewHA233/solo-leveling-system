// 手机里的笔记网页：替换 lib/model-audit.ts（vite.notes-mobile.config.ts 里换）。
//   笔记只用它查「这个功能绑了哪个模型」。手机 App 答模型调用时会按手机上的绑定再挑一次
//   （手机端的绑定跟着局域网同步过来，和电脑一样），所以这里原样给回默认的那个。

export async function getFeatureModel(_feature: string, fallback: string): Promise<string> {
  void _feature
  return fallback
}
