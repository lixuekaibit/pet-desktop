# Pet Desktop 桌面浮动助手

基于 Electron 与 Three.js 构建的桌面透明置顶浮动助手，保留原画人物、镰刀与绿色灯笼，支持实时全局眼球鼠标跟随、4 种真实手绘表情、Flow 透明视频把玩灯笼任务动画，以及预留的摄像头人像情绪与外部 Agent 驱动接口。

## 快速启动

```bash
npm install
npm start
```

运行自动化流畅性与稳定性基准测试：

```bash
npm run benchmark
```

## 交互说明

- 全局眼球跟随：鼠标在屏幕任意位置移动时，人物双眼实时跟随并自然眨眼，身体保持稳重。
- 位置与穿透：按住人物可拖拽定位，透明空白区支持点击穿透不遮挡下层应用。
- 互动彩蛋：轻点人物触发捂嘴笑，连续快速戳 4 次触发生气，长时间无操作自动进入休息。
- 任务执行：双击人物或按 Cmd+Shift+P 打开任务面板，可执行内置演示或配置 OpenAI 兼容接口；任务期间播放灯笼飞入手中把玩的透明动画。
- 菜单控制：右键人物或点击顶部状态栏灯笼图标，可切换表情、调整窗口尺寸（75% 至 150%）、开关点击穿透或打开调试与摄像头模拟面板。

## 预留接口文档

应用启动后默认监听本地 17890 端口（HTTP + WebSocket）。

### 1. 摄像头人像情绪推送（HTTP）

适用于外部 Python（OpenCV / MediaPipe / DeepFace）脚本实时推送检测结果：

```bash
curl -X POST http://127.0.0.1:17890/api/camera/emotion \
  -H "Content-Type: application/json" \
  -d '{"emotion":"happy","confidence":0.92,"provider":"mediapipe-py"}'
```

默认情绪映射：
- happy / smile / laugh / joy -> giggle（捂嘴笑）
- confused / surprised / puzzled / thinking -> confused（困惑）
- tired / sleepy / yawn / drowsy -> rest（休息）
- angry / annoyed / frown / disgust -> angry（生气）
- neutral -> idle（待机）

内置置信度阈值（0.65）、防抖（550ms）与冷却（2500ms）保护，防止摄像头识别抖动导致表情频繁闪烁。

### 2. 前端摄像头插件接口（JS / WebRTC）

后续如需在渲染进程直接接入摄像头，可通过 `window.PetEmotionBridge.registerProvider(...)` 注册插件：

```js
window.PetEmotionBridge.registerProvider({
  name: 'webcam-mediapipe',
  start(emit) {
    // 检测到人像情绪时调用 emit({ emotion: 'happy', confidence: 0.9 })
  },
  stop() {
    // 释放摄像头流
  },
});
```

### 3. 外部 Agent 驱动任务动画（HTTP / WebSocket）

开始任务（触发灯笼把玩动画）：

```bash
curl -X POST http://127.0.0.1:17890/api/task \
  -H "Content-Type: application/json" \
  -d '{"action":"start","taskId":"job-1","label":"正在分析代码..."}'
```

完成任务（收回灯笼并展示结果）：

```bash
curl -X POST http://127.0.0.1:17890/api/task \
  -H "Content-Type: application/json" \
  -d '{"action":"complete","taskId":"job-1","result":"代码分析已完成"}'
```

WebSocket 地址：`ws://127.0.0.1:17890/events`，支持双向收发同格式 JSON 事件。
