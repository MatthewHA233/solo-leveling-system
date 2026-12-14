// jest 里没有 WebView 的原生模块：换成一个空的 View（洪流域的笔记网页只在真机上跑，见 src/screens/NotesScreen.tsx）
const React = require('react')
const { View } = require('react-native')

class WebView extends React.Component {
  injectJavaScript() {}
  reload() {}
  goBack() {}
  postMessage() {}
  render() {
    return React.createElement(View, this.props)
  }
}

module.exports = { __esModule: true, default: WebView, WebView }
