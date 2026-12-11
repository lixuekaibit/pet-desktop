const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  isBenchmark: process.env.PET_BENCHMARK === '1',
  onCursorMove: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('cursor-move', handler);
    return () => ipcRenderer.removeListener('cursor-move', handler);
  },
  onServerEvent: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('server-event', handler);
    return () => ipcRenderer.removeListener('server-event', handler);
  },
  onCommand: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('pet-command', handler);
    return () => ipcRenderer.removeListener('pet-command', handler);
  },
  onAgentAlert: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('agent-alert', handler);
    return () => ipcRenderer.removeListener('agent-alert', handler);
  },
  onAgentAlertResolve: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('agent-alert-resolve', handler);
    return () => ipcRenderer.removeListener('agent-alert-resolve', handler);
  },
  setIgnoreMouseEvents: (ignore) => {
    ipcRenderer.send('set-ignore-mouse', Boolean(ignore));
  },
  moveWindowBy: (dx, dy) => {
    ipcRenderer.send('move-window-by', { dx, dy });
  },
  showContextMenu: () => {
    ipcRenderer.send('show-context-menu');
  },
  getAppInfo: () => ipcRenderer.invoke('get-app-info'),
  summonGeminiAtScythe: () => ipcRenderer.invoke('summon-gemini-at-scythe'),
  openChrome: () => ipcRenderer.invoke('open-chrome'),
  focusAgentApp: (opts) => ipcRenderer.invoke('focus-agent-app', opts),
  getAgentMonitorState: () => ipcRenderer.invoke('get-agent-monitor-state'),
  reportBenchmark: (report) => ipcRenderer.send('benchmark-report', report),
  getMemoryInfo: () => ipcRenderer.invoke('get-memory-info'),
});
