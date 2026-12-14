// jest 里没有视频播放器的原生组件：换成一个空的 View（播放器只在真机上跑，见 src/components/video/VideoPlayerHost.tsx）
const React = require('react')
const { View } = require('react-native')

const Video = React.forwardRef(function Video(props, ref) {
  React.useImperativeHandle(ref, () => ({ seek() {}, pause() {}, resume() {} }))
  return React.createElement(View, { style: props.style })
})

module.exports = { __esModule: true, default: Video, Video }
