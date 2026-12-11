const path = require('node:path');
const fs = require('node:fs');
const {
  app,
  BrowserWindow,
  screen,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
} = require('electron');
const { createLocalServer } = require('./server.cjs');
const { summonGeminiAtScythe } = require('./geminiBridge.cjs');
const { openOrShowChrome } = require('./chromeBridge.cjs');
const { AgentMonitor, focusAgentApp } = require('./agentMonitor.cjs');

// Allow Web Audio alert chimes to play immediately even before clicking the transparent pet window
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const IS_BENCHMARK = process.env.PET_BENCHMARK === '1';

let mainWindow = null;
let tray = null;
let localServer = null;
let agentMonitor = null;
let cursorTimer = null;
let currentScale = 1.0;
let clickThroughEnabled = true;
let hoverGestureEnabled = true;
let agentMonitorEnabled = true;
let agentSoundEnabled = true;

const BASE_SIZE = 440;

function getSpriteManifest() {
  const spritesDir = path.resolve(__dirname, '../../assets/sprites');
  const exists = (name) => fs.existsSync(path.join(spritesDir, name));
  return {
    baseIdle: exists('base_idle.png') ? '../../assets/sprites/base_idle.png' : '../../assets/sprites/vision_cutout.png',
    baseDepth: exists('base_depth.png') ? '../../assets/sprites/base_depth.png' : null,
    lantern: exists('lantern.png') ? '../../assets/sprites/lantern.png' : null,
    taskVideo: exists('task_lantern.webm') ? '../../assets/sprites/task_lantern.webm' : null,
    expressions: {
      giggle: exists('expr_giggle.png') ? '../../assets/sprites/expr_giggle.png' : null,
      confused: exists('expr_confused.png') ? '../../assets/sprites/expr_confused.png' : null,
      rest: exists('expr_rest.png') ? '../../assets/sprites/expr_rest.png' : null,
      stretch: exists('expr_stretch.png') ? '../../assets/sprites/expr_stretch.png' : null,
      angry: exists('expr_angry.png') ? '../../assets/sprites/expr_angry.png' : null,
    },
  };
}

function sendCommand(command, payload = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('pet-command', { command, payload });
  }
}

function resizeWindow(scale) {
  currentScale = Math.max(0.6, Math.min(1.6, scale));
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const size = Math.round(BASE_SIZE * currentScale);
  const [x, y] = mainWindow.getPosition();
  const [oldW, oldH] = mainWindow.getSize();
  const nx = Math.round(x + (oldW - size) / 2);
  const ny = Math.round(y + (oldH - size) / 2);
  mainWindow.setBounds({ x: nx, y: ny, width: size, height: size });
}

function buildMenuTemplate() {
  return [
    { label: '下达任务 (Cmd+Shift+P)', click: () => sendCommand('toggle-task-panel') },
    { label: '在镰刀处打开 Gemini 面板', click: () => sendCommand('summon-gemini') },
    { label: '打开 / 展示 Chrome', click: () => sendCommand('open-chrome') },
    { label: '演示把玩灯笼任务', click: () => sendCommand('demo-task') },
    { type: 'separator' },
    {
      label: '切换表情',
      submenu: [
        { label: '待机 (Idle)', click: () => sendCommand('set-expression', { expression: 'idle' }) },
        { label: '捂嘴笑 (Giggle)', click: () => sendCommand('set-expression', { expression: 'giggle' }) },
        { label: '困惑 (Confused)', click: () => sendCommand('set-expression', { expression: 'confused' }) },
        { label: '休息 (Rest)', click: () => sendCommand('set-expression', { expression: 'rest' }) },
        { label: '伸懒腰 (Stretch)', click: () => sendCommand('set-expression', { expression: 'stretch' }) },
        { label: '生气 (Angry)', click: () => sendCommand('set-expression', { expression: 'angry' }) },
      ],
    },
    {
      label: '调整尺寸',
      submenu: [
        { label: '小 (75%)', type: 'radio', checked: Math.abs(currentScale - 0.75) < 0.05, click: () => resizeWindow(0.75) },
        { label: '标准 (100%)', type: 'radio', checked: Math.abs(currentScale - 1.0) < 0.05, click: () => resizeWindow(1.0) },
        { label: '大 (125%)', type: 'radio', checked: Math.abs(currentScale - 1.25) < 0.05, click: () => resizeWindow(1.25) },
        { label: '超大 (150%)', type: 'radio', checked: Math.abs(currentScale - 1.5) < 0.05, click: () => resizeWindow(1.5) },
      ],
    },
    { type: 'separator' },
    {
      label: '监视本地 Agents (AGY / Gemini CLI)',
      type: 'checkbox',
      checked: agentMonitorEnabled,
      click: (item) => {
        agentMonitorEnabled = item.checked;
        if (agentMonitor) agentMonitor.setEnabled(agentMonitorEnabled);
      },
    },
    {
      label: 'Agent 提醒提示音',
      type: 'checkbox',
      checked: agentSoundEnabled,
      click: (item) => {
        agentSoundEnabled = item.checked;
        sendCommand('set-agent-sound', { enabled: agentSoundEnabled });
      },
    },
    {
      label: '测试 Agent 提醒',
      submenu: [
        {
          label: '模拟 AGY 需要审批',
          click: () => {
            if (!agentMonitor) return;
            agentMonitor.ingestEvent(
              {
                agent: 'agy',
                eventType: 'approval_required',
                sessionId: `mock-agy-${Date.now()}`,
                title: 'Antigravity 命令审批',
                summary: '请求执行沙箱外命令，需要你的确认',
                source: 'mock',
                force: true,
              },
              { bypassEnabled: true }
            );
          },
        },
        {
          label: '模拟 Gemini CLI 任务完成',
          click: () => {
            if (!agentMonitor) return;
            agentMonitor.ingestEvent(
              {
                agent: 'gemini-cli',
                eventType: 'completed',
                sessionId: `mock-gemini-${Date.now()}`,
                title: 'Gemini CLI 任务',
                summary: '代码修改已完成并通过本地测试',
                source: 'mock',
                force: true,
              },
              { bypassEnabled: true }
            );
          },
        },
      ],
    },
    { type: 'separator' },
    { label: '调试与摄像头模拟面板', click: () => sendCommand('toggle-debug') },
    {
      label: '悬停手势 (画圆/画三角)',
      type: 'checkbox',
      checked: hoverGestureEnabled,
      click: (item) => {
        hoverGestureEnabled = item.checked;
        sendCommand('set-hover-gesture', { enabled: hoverGestureEnabled });
      },
    },
    {
      label: '透明区域点击穿透',
      type: 'checkbox',
      checked: clickThroughEnabled,
      click: (item) => {
        clickThroughEnabled = item.checked;
        if (!clickThroughEnabled && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setIgnoreMouseEvents(false);
        }
        sendCommand('set-click-through', { enabled: clickThroughEnabled });
      },
    },
    { type: 'separator' },
    { label: '退出助手', click: () => app.quit() },
  ];
}

function createTray() {
  if (IS_BENCHMARK) return;
  const lanternPath = path.resolve(__dirname, '../../assets/sprites/lantern.png');
  let icon = fs.existsSync(lanternPath)
    ? nativeImage.createFromPath(lanternPath).resize({ width: 18, height: 18 })
    : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('桌面浮动助手');
  tray.on('click', () => {
    tray.popUpContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
  });
  tray.on('right-click', () => {
    tray.popUpContextMenu(Menu.buildFromTemplate(buildMenuTemplate()));
  });
}

function createWindow() {
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workAreaSize;
  const size = BASE_SIZE;

  mainWindow = new BrowserWindow({
    width: size,
    height: size,
    x: Math.round(sw - size - 36),
    y: Math.round(sh - size - 24),
    transparent: true,
    frame: false,
    hasShadow: false,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  if (process.platform === 'darwin') {
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    mainWindow.setAlwaysOnTop(true, 'floating');
  }

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  // Poll global cursor at 60Hz, only send IPC when position changes
  let lastX = -99999;
  let lastY = -99999;
  cursorTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed() || mainWindow.webContents.isLoading()) {
      return;
    }
    const pt = screen.getCursorScreenPoint();
    if (pt.x === lastX && pt.y === lastY) return;
    lastX = pt.x;
    lastY = pt.y;
    const bounds = mainWindow.getBounds();
    const primary = screen.getPrimaryDisplay().bounds;
    try {
      mainWindow.webContents.send('cursor-move', {
        screenX: pt.x,
        screenY: pt.y,
        winX: bounds.x,
        winY: bounds.y,
        winW: bounds.width,
        winH: bounds.height,
        screenW: primary.width,
        screenH: primary.height,
      });
    } catch {
      // Ignore transient frame disposal during reload/shutdown
    }
  }, 16);

  mainWindow.on('closed', () => {
    if (cursorTimer) {
      clearInterval(cursorTimer);
      cursorTimer = null;
    }
    mainWindow = null;
  });
}

ipcMain.on('set-ignore-mouse', (_e, ignore) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!clickThroughEnabled) {
    mainWindow.setIgnoreMouseEvents(false);
    return;
  }
  mainWindow.setIgnoreMouseEvents(ignore, { forward: true });
});

ipcMain.on('move-window-by', (_e, { dx, dy }) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [x, y] = mainWindow.getPosition();
  mainWindow.setPosition(Math.round(x + dx), Math.round(y + dy));
});

ipcMain.on('show-context-menu', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  Menu.buildFromTemplate(buildMenuTemplate()).popup({ window: mainWindow });
});

ipcMain.handle('get-app-info', () => ({
  port: localServer ? localServer.port : 17890,
  sprites: getSpriteManifest(),
  isBenchmark: IS_BENCHMARK,
}));

ipcMain.handle('summon-gemini-at-scythe', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { ok: false, reason: 'no_window', message: '助手窗口未就绪' };
  }
  const petBounds = mainWindow.getBounds();
  const display = screen.getDisplayMatching(petBounds);
  return summonGeminiAtScythe({
    petBounds,
    workArea: display.workArea,
  });
});

ipcMain.handle('open-chrome', async () => openOrShowChrome());

ipcMain.handle('focus-agent-app', async (_e, opts) => focusAgentApp(opts || {}));

ipcMain.handle('get-agent-monitor-state', () => ({
  ...(agentMonitor ? agentMonitor.getStatus() : { enabled: agentMonitorEnabled, recentAlerts: [] }),
  soundEnabled: agentSoundEnabled,
}));

ipcMain.handle('get-memory-info', () => {
  const mem = process.memoryUsage();
  const appMetrics = app.getAppMetrics();
  let totalWorkingSetKB = 0;
  let totalCpuPercent = 0;
  for (const m of appMetrics) {
    totalWorkingSetKB += m.memory ? m.memory.workingSetSize : 0;
    totalCpuPercent += m.cpu ? m.cpu.percentCPUUsage : 0;
  }
  return {
    mainRssMB: +(mem.rss / 1048576).toFixed(1),
    totalMemoryMB: +(totalWorkingSetKB / 1024).toFixed(1),
    totalCpuPercent: +totalCpuPercent.toFixed(1),
    processCount: appMetrics.length,
  };
});

ipcMain.on('benchmark-report', (_e, report) => {
  console.log('BENCHMARK_RESULT:' + JSON.stringify(report));
  setTimeout(() => app.quit(), 150);
});

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock && !IS_BENCHMARK) {
    app.dock.hide();
  }

  agentMonitor = new AgentMonitor({
    onAlert: (alert) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('agent-alert', alert);
      }
      if (localServer) {
        localServer.broadcast({ type: 'agent_alert', ...alert });
      }
    },
    onResolve: (resolved) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('agent-alert-resolve', resolved);
      }
      if (localServer) {
        localServer.broadcast({ type: 'agent_alert_resolve', ...resolved });
      }
    },
  });

  localServer = await createLocalServer({
    port: IS_BENCHMARK ? 0 : 17890,
    onEvent: (evt) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('server-event', evt);
      }
    },
    onAgentEvent: (payload) => agentMonitor.ingestEvent(payload),
    getAgentStatus: () => agentMonitor.getStatus(),
  });

  if (!IS_BENCHMARK) {
    agentMonitor.start();
  }

  createWindow();
  createTray();

  if (!IS_BENCHMARK) {
    globalShortcut.register('CommandOrControl+Shift+P', () => {
      sendCommand('toggle-task-panel');
    });
  }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (cursorTimer) clearInterval(cursorTimer);
  if (agentMonitor) agentMonitor.stop();
  if (localServer) localServer.close();
});

app.on('window-all-closed', () => {
  app.quit();
});
