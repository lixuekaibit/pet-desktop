import { HybridPetScene } from './scene3d.js';
import { PetStateMachine } from './stateMachine.js';
import { CameraEmotionBridge } from './emotionBridge.js';
import { TaskRunner } from './taskRunner.js';
import { HoverGestureController } from './gestureRecognizer.js';
import {
  AgentAlertQueue,
  getAlertExpression,
  playAgentAlertSound,
} from './agentAlerts.js';
import {
  DEFAULT_GESTURE_ANIMATION,
  GESTURE_TASK_MAPPINGS,
  getGestureMappingByCommand,
} from '../config/gestureMappings.js';

const stage = document.getElementById('stage');
const gestureTrail = document.getElementById('gesture-trail');
const statusBubble = document.getElementById('status-bubble');
const statusText = document.getElementById('status-text');
const taskPanel = document.getElementById('task-panel');
const taskForm = document.getElementById('task-form');
const taskInput = document.getElementById('task-input');
const debugPanel = document.getElementById('debug-panel');
const agentAlertCard = document.getElementById('agent-alert-card');
const agentAlertType = document.getElementById('agent-alert-type');
const agentAlertAgent = document.getElementById('agent-alert-agent');
const agentAlertCount = document.getElementById('agent-alert-count');
const agentAlertTitle = document.getElementById('agent-alert-title');
const agentAlertSummary = document.getElementById('agent-alert-summary');
const btnAgentAlertFocus = document.getElementById('btn-agent-alert-focus');
const btnAgentAlertDismiss = document.getElementById('btn-agent-alert-dismiss');
const btnAgentAlertClear = document.getElementById('btn-agent-alert-clear');
const btnAgentAlertClose = document.getElementById('btn-agent-alert-close');

const mFps = document.getElementById('m-fps');
const mMs = document.getElementById('m-ms');
const mState = document.getElementById('m-state');
const apiHint = document.getElementById('api-hint');

let bubbleTimer = null;
function hideBubble() {
  if (bubbleTimer) {
    clearTimeout(bubbleTimer);
    bubbleTimer = null;
  }
  statusBubble.classList.add('hidden');
}

function showBubble(text, autoHideMs = 3600) {
  if (!text) return;
  statusText.textContent = text;
  statusBubble.classList.remove('hidden');
  if (bubbleTimer) clearTimeout(bubbleTimer);
  if (autoHideMs > 0) {
    bubbleTimer = setTimeout(() => {
      statusBubble.classList.add('hidden');
    }, autoHideMs);
  }
}

async function bootstrap() {
  const info = await window.petAPI.getAppInfo();
  apiHint.textContent = `HTTP/WS: http://127.0.0.1:${info.port}/api/camera/emotion`;

  const scene = new HybridPetScene(stage);
  await scene.init(info.sprites);

  const stateMachine = new PetStateMachine({
    onChange: (st) => {
      scene.setExpression(st.expression);
      mState.textContent = st.expression;
      if (st.expression === 'task_lantern' && st.activeTaskLabel) {
        showBubble(`执行中：${st.activeTaskLabel}`, 0);
      }
    },
  });

  const emotionBridge = new CameraEmotionBridge({
    stateMachine,
    confidenceThreshold: 0.65,
    debounceMs: 550,
    cooldownMs: 2500,
  });

  // Expose reserved JS plugin interface for future in-app WebRTC / MediaPipe camera modules
  window.PetEmotionBridge = emotionBridge;

  const taskRunner = new TaskRunner({
    stateMachine,
    onStatus: ({ phase, text }) => {
      showBubble(text, phase === 'running' ? 0 : 4200);
    },
  });

  // Hydrate task executor config UI
  const cfgMode = document.getElementById('cfg-mode');
  const cfgBaseUrl = document.getElementById('cfg-base-url');
  const cfgModel = document.getElementById('cfg-model');
  const cfgApiKey = document.getElementById('cfg-api-key');
  cfgMode.value = taskRunner.config.mode;
  cfgBaseUrl.value = taskRunner.config.baseUrl;
  cfgModel.value = taskRunner.config.model;
  cfgApiKey.value = taskRunner.config.apiKey;

  document.getElementById('btn-save-cfg').addEventListener('click', () => {
    taskRunner.saveConfig({
      mode: cfgMode.value,
      baseUrl: cfgBaseUrl.value.trim() || 'https://api.openai.com/v1',
      model: cfgModel.value.trim() || 'gpt-4o-mini',
      apiKey: cfgApiKey.value.trim(),
    });
    showBubble('执行器配置已保存', 2200);
  });

  const isBenchmark = Boolean(info.isBenchmark || window.petAPI.isBenchmark);
  let gestureTaskRunning = false;

  const gestureTaskExecutors = {
    'summon-gemini': () => window.petAPI.summonGeminiAtScythe(),
    'open-chrome': () => window.petAPI.openChrome(),
  };

  async function playGestureSummonAnimation(animationConfig = DEFAULT_GESTURE_ANIMATION) {
    hideBubble();
    taskPanel.classList.add('hidden');

    const cfg = { ...DEFAULT_GESTURE_ANIMATION, ...animationConfig };
    const videoDurationMs =
      scene.taskVideoEl && Number.isFinite(scene.taskVideoEl.duration) && scene.taskVideoEl.duration > 0
        ? Math.round(scene.taskVideoEl.duration * 1000)
        : cfg.fallbackDurationMs;

    if (stateMachine.activeTasks.size === 0) {
      stateMachine.setExpression(cfg.expression, {
        priority: cfg.priority,
        source: cfg.source || 'gesture_summon',
        durationMs: videoDurationMs,
      });
    }

    const summonDelayMs = Math.max(0, videoDurationMs - cfg.leadTimeMs);
    await new Promise((resolve) => setTimeout(resolve, summonDelayMs));
  }

  async function executeGestureTask(mapping) {
    if (!mapping || gestureTaskRunning) return;
    const executor = gestureTaskExecutors[mapping.taskId];
    if (!executor) {
      console.warn('[GestureTask]', `未找到任务执行器: ${mapping.taskId}`);
      return;
    }

    gestureTaskRunning = true;
    try {
      await playGestureSummonAnimation(mapping.animation);
      const res = await executor();
      hideBubble();
      if (!res || !res.ok) {
        console.warn(`[GestureTask:${mapping.taskId}]`, (res && res.message) || `${mapping.label}失败`);
      }
    } catch (err) {
      console.warn(
        `[GestureTask:${mapping.taskId}]`,
        err && err.message ? err.message : `${mapping.label}失败`
      );
    } finally {
      gestureTaskRunning = false;
    }
  }

  const gestureController = new HoverGestureController({
    canvas: gestureTrail,
    cooldownMs: 2200,
  });
  for (const mapping of GESTURE_TASK_MAPPINGS) {
    gestureController.registerGesture(mapping.gesture, () => {
      executeGestureTask(mapping);
    });
  }

  // Global mouse tracking (from Electron main process)
  let clickThroughEnabled = true;
  let lastHitCheck = 0;
  let ignoringMouse = false;
  let wasInsideAssistant = false;
  let isDragging = false;
  let dragStartScreenX = 0;
  let dragStartScreenY = 0;
  let dragMoved = false;

  const isOverlayOpen = () =>
    !taskPanel.classList.contains('hidden') ||
    !debugPanel.classList.contains('hidden') ||
    !agentAlertCard.classList.contains('hidden');

  const agentAlertQueue = new AgentAlertQueue();
  let agentSoundEnabled = true;

  if (window.petAPI.getAgentMonitorState) {
    window.petAPI.getAgentMonitorState().then((st) => {
      if (st && typeof st.soundEnabled === 'boolean') {
        agentSoundEnabled = st.soundEnabled;
      }
    }).catch(() => {});
  }

  function renderAgentAlert() {
    const { active, count } = agentAlertQueue.getSnapshot();
    if (!active) {
      agentAlertCard.classList.add('hidden');
      agentAlertCard.classList.remove('is-approval', 'is-failed');
      return;
    }

    const isApproval = active.eventType === 'approval_required';
    const isFailed = active.eventType === 'failed';

    agentAlertCard.classList.toggle('is-approval', isApproval);
    agentAlertCard.classList.toggle('is-failed', isFailed);
    agentAlertType.textContent = isApproval ? '需要审批' : isFailed ? '执行异常' : '任务完成';
    agentAlertAgent.textContent = active.agentLabel || active.agent || 'Agent';
    agentAlertTitle.textContent = active.title || '本地 Agent 通知';
    agentAlertSummary.textContent = active.summary || '';
    btnAgentAlertFocus.textContent = isApproval ? '去审批' : '去查看';

    if (count > 1) {
      agentAlertCount.textContent = `待处理 ${count}`;
      agentAlertCount.classList.remove('hidden');
      btnAgentAlertClear.classList.remove('hidden');
    } else {
      agentAlertCount.classList.add('hidden');
      btnAgentAlertClear.classList.add('hidden');
    }

    hideBubble();
    agentAlertCard.classList.remove('hidden');
    window.petAPI.setIgnoreMouseEvents(false);
    ignoringMouse = false;
  }

  function handleIncomingAgentAlert(alert) {
    if (!alert || isBenchmark) return;
    agentAlertQueue.enqueue(alert);
    renderAgentAlert();

    const expr = getAlertExpression(alert.eventType);
    stateMachine.setExpression(expr.expression, {
      priority: expr.priority,
      source: expr.source,
      durationMs: expr.durationMs,
    });

    if (agentSoundEnabled) {
      playAgentAlertSound(alert.eventType);
    }
  }

  btnAgentAlertFocus.addEventListener('click', async () => {
    const active = agentAlertQueue.getActive();
    if (!active) return;
    agentAlertQueue.dismiss(active.id);
    renderAgentAlert();
    if (window.petAPI.focusAgentApp) {
      const res = await window.petAPI.focusAgentApp({
        agent: active.agent,
        targetApp: active.targetApp,
      });
      if (res && !res.ok && res.message) {
        showBubble(res.message, 2600);
      }
    }
  });

  const dismissCurrentAlert = () => {
    const active = agentAlertQueue.getActive();
    if (!active) return;
    agentAlertQueue.dismiss(active.id);
    renderAgentAlert();
  };

  btnAgentAlertDismiss.addEventListener('click', dismissCurrentAlert);
  btnAgentAlertClose.addEventListener('click', dismissCurrentAlert);
  btnAgentAlertClear.addEventListener('click', () => {
    agentAlertQueue.dismissAll();
    renderAgentAlert();
  });

  if (window.petAPI.onAgentAlert) {
    window.petAPI.onAgentAlert((alert) => {
      handleIncomingAgentAlert(alert);
    });
  }

  if (window.petAPI.onAgentAlertResolve) {
    window.petAPI.onAgentAlertResolve((resolved) => {
      if (!resolved || !resolved.id) return;
      agentAlertQueue.dismiss(resolved.id);
      renderAgentAlert();
    });
  }

  window.petAPI.onCursorMove((pos) => {
    scene.setGlobalCursor(pos);

    const overlayOpen = isOverlayOpen();
    if (!isDragging && !overlayOpen && !isBenchmark) {
      gestureController.feedGlobalCursor(pos, performance.now());
    }

    if (isDragging || overlayOpen || !clickThroughEnabled) {
      if (ignoringMouse) {
        ignoringMouse = false;
        window.petAPI.setIgnoreMouseEvents(false);
      }
    }

    const localX = pos.screenX - pos.winX;
    const localY = pos.screenY - pos.winY;
    const insideWin = localX >= 0 && localY >= 0 && localX <= pos.winW && localY <= pos.winH;
    if (!insideWin) {
      wasInsideAssistant = false;
      return;
    }

    const now = performance.now();
    if (now - lastHitCheck < 32) return;
    lastHitCheck = now;

    const hit = scene.hitTest(localX, localY, pos.winW, pos.winH);
    if (hit && !wasInsideAssistant && !isBenchmark && !isDragging && !overlayOpen) {
      stateMachine.handleHoverWake();
    }
    wasInsideAssistant = hit;

    if (!isDragging && !overlayOpen && clickThroughEnabled) {
      const shouldIgnore = !hit;
      if (shouldIgnore !== ignoringMouse) {
        ignoringMouse = shouldIgnore;
        window.petAPI.setIgnoreMouseEvents(shouldIgnore);
      }
    }
  });

  // Dragging & Poke / Double-click task panel
  stage.addEventListener('mousedown', (e) => {
    if (e.button === 2) {
      window.petAPI.showContextMenu();
      return;
    }
    if (e.button !== 0) return;
    gestureController.reset();
    isDragging = true;
    dragMoved = false;
    dragStartScreenX = e.screenX;
    dragStartScreenY = e.screenY;
  });

  window.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    const dx = e.screenX - dragStartScreenX;
    const dy = e.screenY - dragStartScreenY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragMoved = true;
      dragStartScreenX = e.screenX;
      dragStartScreenY = e.screenY;
      window.petAPI.moveWindowBy(dx, dy);
    }
  });

  window.addEventListener('mouseup', () => {
    if (!isDragging) return;
    isDragging = false;
    if (!dragMoved) {
      stateMachine.handlePoke();
    }
  });

  stage.addEventListener('dblclick', () => {
    taskPanel.classList.toggle('hidden');
    if (!taskPanel.classList.contains('hidden')) {
      window.petAPI.setIgnoreMouseEvents(false);
      ignoringMouse = false;
      taskInput.focus();
    }
  });

  stage.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.petAPI.showContextMenu();
  });

  // Task form & buttons
  taskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = taskInput.value.trim();
    if (!val) return;
    taskInput.value = '';
    taskPanel.classList.add('hidden');
    taskRunner.runTask(val);
  });

  document.getElementById('btn-demo-task').addEventListener('click', () => {
    taskPanel.classList.add('hidden');
    taskRunner.runTask('整理桌面与日程摘要');
  });

  document.getElementById('btn-close-task').addEventListener('click', () => {
    taskPanel.classList.add('hidden');
  });

  document.getElementById('btn-close-debug').addEventListener('click', () => {
    debugPanel.classList.add('hidden');
  });

  debugPanel.querySelectorAll('[data-expr]').forEach((btn) => {
    btn.addEventListener('click', () => {
      stateMachine.setExpression(btn.dataset.expr, { priority: 60, source: 'debug' });
    });
  });

  document.getElementById('btn-dbg-task').addEventListener('click', () => {
    taskRunner.runTask('演示灯笼把玩任务');
  });

  debugPanel.querySelectorAll('[data-cam]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const res = emotionBridge.ingest({
        emotion: btn.dataset.cam,
        confidence: 0.95,
        provider: 'simulator',
        immediate: true,
      });
      if (res.accepted) {
        showBubble(`摄像头识别：${btn.dataset.cam} → ${res.mapped}`, 2200);
      }
    });
  });

  document.getElementById('btn-dbg-agent-approval').addEventListener('click', () => {
    handleIncomingAgentAlert({
      id: `dbg-approval-${Date.now()}`,
      agent: 'agy',
      agentLabel: 'Antigravity',
      eventType: 'approval_required',
      sessionId: `dbg-agy-${Date.now()}`,
      title: 'Antigravity 命令审批',
      summary: '请求执行沙箱外命令，需要你的确认',
      timestamp: Date.now(),
    });
  });

  document.getElementById('btn-dbg-agent-complete').addEventListener('click', () => {
    handleIncomingAgentAlert({
      id: `dbg-complete-${Date.now()}`,
      agent: 'gemini-cli',
      agentLabel: 'Gemini CLI',
      eventType: 'completed',
      sessionId: `dbg-gemini-${Date.now()}`,
      title: 'Gemini CLI 任务',
      summary: '代码修改已完成并通过本地测试',
      timestamp: Date.now(),
    });
  });

  // External HTTP / WebSocket server events
  window.petAPI.onServerEvent((evt) => {
    if (!evt || !evt.type) return;
    if (evt.type === 'expression') {
      stateMachine.setExpression(evt.expression, {
        priority: 55,
        source: evt.source || 'api',
        durationMs: evt.durationMs,
      });
    } else if (evt.type === 'camera_emotion') {
      emotionBridge.ingest({
        emotion: evt.emotion,
        confidence: evt.confidence,
        provider: evt.provider || 'http-camera',
        timestamp: evt.timestamp,
      });
    } else if (evt.type === 'task') {
      if (evt.action === 'start') {
        stateMachine.startTask(evt.taskId, evt.label || '外部任务执行中...');
      } else if (evt.action === 'progress' && evt.label) {
        showBubble(evt.label, 0);
      } else if (evt.action === 'complete') {
        stateMachine.completeTask(evt.taskId, { failed: false });
        if (evt.result) showBubble(evt.result, 3800);
      } else if (evt.action === 'fail') {
        stateMachine.completeTask(evt.taskId, { failed: true });
        showBubble(evt.result || '外部任务执行失败', 3800);
      }
    }
  });

  // Tray & menu commands
  window.petAPI.onCommand(({ command, payload }) => {
    if (command === 'toggle-task-panel') {
      taskPanel.classList.toggle('hidden');
      if (!taskPanel.classList.contains('hidden')) {
        window.petAPI.setIgnoreMouseEvents(false);
        ignoringMouse = false;
        taskInput.focus();
      }
    } else if (command === 'demo-task') {
      taskRunner.runTask('演示灯笼把玩任务');
    } else if (command === 'set-expression') {
      stateMachine.setExpression(payload.expression, { priority: 60, source: 'menu' });
    } else if (command === 'toggle-debug') {
      debugPanel.classList.toggle('hidden');
      if (!debugPanel.classList.contains('hidden')) {
        window.petAPI.setIgnoreMouseEvents(false);
        ignoringMouse = false;
      }
    } else if (command === 'set-hover-gesture') {
      gestureController.setEnabled(Boolean(payload.enabled));
    } else if (command === 'set-click-through') {
      clickThroughEnabled = Boolean(payload.enabled);
    } else if (command === 'set-agent-sound') {
      agentSoundEnabled = Boolean(payload.enabled);
    } else {
      const mapping = getGestureMappingByCommand(command);
      if (mapping) {
        executeGestureTask(mapping);
      }
    }
  });

  window.addEventListener('resize', () => {
    scene.resize(window.innerWidth, window.innerHeight);
    gestureController.resize(window.innerWidth, window.innerHeight);
  });

  // Main 60fps render loop + lightweight frame telemetry
  let lastFrameTime = performance.now();
  let fpsAccum = 0;
  let fpsFrames = 0;
  let lastFpsUpdate = lastFrameTime;

  const benchFrameDeltas = [];
  let benchStartTime = 0;
  let benchReported = false;

  if (isBenchmark) {
    benchStartTime = performance.now();
  }

  let benchFramesSeen = 0;
  function frame(now) {
    const dtMs = now - lastFrameTime;
    lastFrameTime = now;
    const dt = dtMs / 1000;

    stateMachine.tick(now);

    // Automated stress sequence in benchmark mode: sweeps cursor, cycles all 4 expressions + lantern task
    if (isBenchmark && !benchReported) {
      benchFramesSeen++;
      const elapsed = (now - benchStartTime) / 1000;
      // Record after initial 1.0s + 10 frames warmup so we measure steady-state runtime smoothness
      if (elapsed >= 1.0 && benchFramesSeen > 10) {
        benchFrameDeltas.push(dtMs);
      }
      // Synthetic 60Hz global mouse sweep across 1920x1080
      scene.setGlobalCursor({
        screenX: 960 + Math.cos(elapsed * 2.4) * 760,
        screenY: 540 + Math.sin(elapsed * 1.9) * 420,
        winX: 1400,
        winY: 580,
        winW: 440,
        winH: 440,
      });

      if (elapsed > 1.0 && elapsed < 2.2) stateMachine.setExpression('giggle', { priority: 60, source: 'bench' });
      else if (elapsed >= 2.2 && elapsed < 3.4) stateMachine.setExpression('confused', { priority: 60, source: 'bench' });
      else if (elapsed >= 3.4 && elapsed < 4.6) stateMachine.setExpression('rest', { priority: 60, source: 'bench' });
      else if (elapsed >= 4.6 && elapsed < 5.6) stateMachine.setExpression('angry', { priority: 60, source: 'bench' });
      else if (elapsed >= 5.6 && elapsed < 8.0 && stateMachine.activeTasks.size === 0) {
        stateMachine.startTask('bench-task', '性能压力测试任务');
      } else if (elapsed >= 8.0 && stateMachine.activeTasks.size > 0) {
        stateMachine.completeTask('bench-task', { failed: false });
      }

      if (elapsed >= 8.8) {
        benchReported = true;
        finishBenchmark(benchFrameDeltas, info.port);
      }
    }

    scene.update(dt);
    gestureController.update(now);

    fpsAccum += dtMs;
    fpsFrames++;
    if (now - lastFpsUpdate >= 500) {
      const avgMs = fpsAccum / Math.max(1, fpsFrames);
      const fps = Math.round(1000 / Math.max(1, avgMs));
      mFps.textContent = String(fps);
      mMs.textContent = avgMs.toFixed(1);
      fpsAccum = 0;
      fpsFrames = 0;
      lastFpsUpdate = now;
    }

    requestAnimationFrame(frame);
  }

  requestAnimationFrame(frame);
}

async function finishBenchmark(deltas, port) {
  const sorted = [...deltas].sort((a, b) => a - b);
  const count = sorted.length || 1;
  const sum = sorted.reduce((a, b) => a + b, 0);
  const avgFrameMs = sum / count;
  const avgFps = 1000 / Math.max(0.1, avgFrameMs);
  const p95 = sorted[Math.min(count - 1, Math.floor(count * 0.95))] || 0;
  const p99 = sorted[Math.min(count - 1, Math.floor(count * 0.99))] || 0;
  const maxFrameMs = sorted[count - 1] || 0;
  const droppedOver33ms = sorted.filter((d) => d > 33.4).length;

  // Test HTTP local API round-trip latency
  const apiStart = performance.now();
  let apiOk = false;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/camera/emotion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emotion: 'happy', confidence: 0.94, provider: 'bench-cam' }),
    });
    apiOk = r.ok;
  } catch {
    apiOk = false;
  }
  const apiLatencyMs = +(performance.now() - apiStart).toFixed(2);

  const mem = await window.petAPI.getMemoryInfo();
  const jsHeapMB = performance.memory
    ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1)
    : null;

  window.petAPI.reportBenchmark({
    framesSampled: count,
    avgFps: +avgFps.toFixed(1),
    avgFrameMs: +avgFrameMs.toFixed(2),
    p95FrameMs: +p95.toFixed(2),
    p99FrameMs: +p99.toFixed(2),
    maxFrameMs: +maxFrameMs.toFixed(2),
    droppedOver33ms,
    apiOk,
    apiLatencyMs,
    jsHeapMB,
    ...mem,
  });
}

bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
  showBubble(`启动失败：${err.message}`, 0);
});
