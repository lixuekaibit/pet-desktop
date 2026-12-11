import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PetStateMachine } from '../src/renderer/stateMachine.js';
import {
  evaluateCircleCandidate,
  detectCircleInBuffer,
  evaluateTriangleCandidate,
  detectTriangleInBuffer,
  HoverGestureController,
} from '../src/renderer/gestureRecognizer.js';
import {
  AgentAlertQueue,
  getAlertExpression,
  getAlertPriority,
} from '../src/renderer/agentAlerts.js';
import {
  DEFAULT_GESTURE_ANIMATION,
  GESTURE_TASK_MAPPINGS,
  getGestureMapping,
  getGestureMappingByCommand,
} from '../src/config/gestureMappings.js';

const require = createRequire(import.meta.url);
const { CHROME_BUNDLE_ID, buildChromeAppleScript } = require('../src/main/chromeBridge.cjs');
const {
  AgentMonitor,
  classifyAgyEntry,
  classifyGeminiCliSession,
  parseAgyCliLogLine,
  buildFocusAgentAppleScript,
} = require('../src/main/agentMonitor.cjs');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

function samplePolygon(vertices, { pointsPerEdge = 12, durationMs = 750, startAt = 1000, noise = 0, startMidEdge = false } = {}) {
  const verts = vertices.slice();
  const edges = [];
  if (startMidEdge) {
    const mid = {
      x: (verts[0].x + verts[1].x) * 0.5,
      y: (verts[0].y + verts[1].y) * 0.5,
    };
    edges.push([mid, verts[1]]);
    for (let i = 1; i < verts.length; i++) {
      edges.push([verts[i], verts[(i + 1) % verts.length]]);
    }
    edges.push([verts[0], mid]);
  } else {
    for (let i = 0; i < verts.length; i++) {
      edges.push([verts[i], verts[(i + 1) % verts.length]]);
    }
  }

  const raw = [];
  let seed = 42;
  const pseudoRand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return (seed / 4294967296) * 2 - 1;
  };

  for (let e = 0; e < edges.length; e++) {
    const [a, b] = edges[e];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = Math.max(4, Math.round(pointsPerEdge * (segLen / 140)));
    for (let i = 0; i < steps; i++) {
      const f = i / steps;
      const jitterX = noise ? pseudoRand() * noise : 0;
      const jitterY = noise ? pseudoRand() * noise : 0;
      raw.push({
        x: a.x + (b.x - a.x) * f + jitterX,
        y: a.y + (b.y - a.y) * f + jitterY,
      });
    }
  }
  const endPt = edges[edges.length - 1][1];
  raw.push({ x: endPt.x, y: endPt.y });

  const total = raw.length;
  return raw.map((p, idx) => ({
    x: p.x,
    y: p.y,
    t: startAt + (durationMs * idx) / Math.max(1, total - 1),
  }));
}

function sampleCircle({ cx = 220, cy = 220, rx = 85, ry = 85, count = 40, ccw = false, durationMs = 700, startAt = 1000, noise = 0 } = {}) {
  let seed = 99;
  const pseudoRand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return (seed / 4294967296) * 2 - 1;
  };
  const pts = [];
  for (let i = 0; i < count; i++) {
    const frac = i / (count - 1);
    const angle = (ccw ? -1 : 1) * frac * Math.PI * 2;
    pts.push({
      x: cx + Math.cos(angle) * rx + (noise ? pseudoRand() * noise : 0),
      y: cy + Math.sin(angle) * ry + (noise ? pseudoRand() * noise : 0),
      t: startAt + durationMs * frac,
    });
  }
  return pts;
}

// --- 1. PetStateMachine.handleHoverWake() ---

test('PetStateMachine.handleHoverWake wakes from auto_idle rest into stretch then idle', () => {
  const sm = new PetStateMachine({ idleToRestMs: 1000 });
  sm.tick(sm.lastActivityAt + 1200);
  assert.equal(sm.state, 'rest');
  assert.equal(sm.source, 'auto_idle');

  const woke = sm.handleHoverWake();
  assert.equal(woke, true);
  assert.equal(sm.state, 'stretch');
  assert.equal(sm.source, 'hover_wake');

  sm.tick(sm.enteredAt + 2801);
  assert.equal(sm.state, 'idle');
  assert.equal(sm.source, 'timeout');
});

test('PetStateMachine.handleHoverWake wakes from menu rest into stretch then idle', () => {
  const sm = new PetStateMachine();
  sm.setExpression('rest', { priority: 60, source: 'menu' });
  assert.equal(sm.state, 'rest');
  assert.equal(sm.source, 'menu');

  const woke = sm.handleHoverWake();
  assert.equal(woke, true);
  assert.equal(sm.state, 'stretch');
  assert.equal(sm.source, 'hover_wake');

  sm.tick(sm.enteredAt + 2801);
  assert.equal(sm.state, 'idle');
});

test('PetStateMachine.handleHoverWake ignores idle, giggle, and task_lantern states', () => {
  const sm = new PetStateMachine();
  assert.equal(sm.state, 'idle');
  assert.equal(sm.handleHoverWake(), false);
  assert.equal(sm.state, 'idle');

  sm.setExpression('giggle', { priority: 50, source: 'manual' });
  assert.equal(sm.state, 'giggle');
  assert.equal(sm.handleHoverWake(), false);
  assert.equal(sm.state, 'giggle');

  sm.startTask('t1', 'testing');
  assert.equal(sm.state, 'task_lantern');
  assert.equal(sm.handleHoverWake(), false);
  assert.equal(sm.state, 'task_lantern');
});

// --- 2. gestureRecognizer.js ---

const eqVertsCW = [
  { x: 220, y: 120 },
  { x: 306, y: 270 },
  { x: 134, y: 270 },
];
const eqVertsCCW = [eqVertsCW[0], eqVertsCW[2], eqVertsCW[1]];

test('detectTriangleInBuffer detects equilateral triangle CW & CCW from vertex', () => {
  const cw = samplePolygon(eqVertsCW);
  const resCW = detectTriangleInBuffer(cw, 440);
  assert.ok(resCW);
  assert.equal(resCW.name, 'triangle');
  assert.equal(resCW.direction, 'cw');
  assert.equal(resCW.vertices.length, 3);

  const ccw = samplePolygon(eqVertsCCW);
  const resCCW = detectTriangleInBuffer(ccw, 440);
  assert.ok(resCCW);
  assert.equal(resCCW.name, 'triangle');
  assert.equal(resCCW.direction, 'ccw');
});

test('detectTriangleInBuffer detects equilateral triangle starting mid-edge (CW & CCW)', () => {
  const cwMid = samplePolygon(eqVertsCW, { startMidEdge: true });
  const resCW = detectTriangleInBuffer(cwMid, 440);
  assert.ok(resCW);
  assert.equal(resCW.name, 'triangle');
  assert.equal(resCW.direction, 'cw');

  const ccwMid = samplePolygon(eqVertsCCW, { startMidEdge: true });
  const resCCW = detectTriangleInBuffer(ccwMid, 440);
  assert.ok(resCCW);
  assert.equal(resCCW.name, 'triangle');
  assert.equal(resCCW.direction, 'ccw');
});

test('detectTriangleInBuffer detects right, isosceles, and noisy hand-drawn triangles', () => {
  const rightTri = samplePolygon([
    { x: 140, y: 130 },
    { x: 300, y: 290 },
    { x: 140, y: 290 },
  ]);
  assert.equal(detectTriangleInBuffer(rightTri, 440)?.name, 'triangle');

  const isoTri = samplePolygon([
    { x: 220, y: 110 },
    { x: 290, y: 290 },
    { x: 150, y: 290 },
  ]);
  assert.equal(detectTriangleInBuffer(isoTri, 440)?.name, 'triangle');

  const noisyTri = samplePolygon(eqVertsCW, { noise: 3.5, durationMs: 1100 });
  assert.equal(detectTriangleInBuffer(noisyTri, 440)?.name, 'triangle');
});

test('Circles never match triangle detector, and match circle detector', () => {
  const cases = [
    sampleCircle({ ccw: false }),
    sampleCircle({ ccw: true }),
    sampleCircle({ rx: 95, ry: 72 }),
    sampleCircle({ rx: 85, ry: 85, noise: 3.2 }),
  ];

  for (const pts of cases) {
    assert.equal(evaluateTriangleCandidate(pts, 440), null);
    assert.equal(detectTriangleInBuffer(pts, 440), null);
    const circleRes = detectCircleInBuffer(pts, 440);
    assert.ok(circleRes);
    assert.equal(circleRes.name, 'circle');
  }
});

test('Straight line, open V-shape, and zigzag match neither triangle nor circle', () => {
  const line = Array.from({ length: 25 }, (_, i) => ({
    x: 100 + i * 8,
    y: 220,
    t: 1000 + i * 25,
  }));
  assert.equal(detectTriangleInBuffer(line, 440), null);
  assert.equal(detectCircleInBuffer(line, 440), null);

  const openV = [
    ...Array.from({ length: 12 }, (_, i) => ({ x: 120 + i * 10, y: 140 + i * 12, t: 1000 + i * 25 })),
    ...Array.from({ length: 12 }, (_, i) => ({ x: 240 + i * 10, y: 284 - i * 12, t: 1300 + i * 25 })),
  ];
  assert.equal(detectTriangleInBuffer(openV, 440), null);
  assert.equal(detectCircleInBuffer(openV, 440), null);

  const zigzag = [
    ...Array.from({ length: 8 }, (_, i) => ({ x: 100 + i * 10, y: 150 + i * 15, t: 1000 + i * 25 })),
    ...Array.from({ length: 8 }, (_, i) => ({ x: 180 + i * 10, y: 270 - i * 15, t: 1200 + i * 25 })),
    ...Array.from({ length: 8 }, (_, i) => ({ x: 260 + i * 10, y: 150 + i * 15, t: 1400 + i * 25 })),
  ];
  assert.equal(detectTriangleInBuffer(zigzag, 440), null);
  assert.equal(detectCircleInBuffer(zigzag, 440), null);
});

test('HoverGestureController end-to-end dispatches triangle vs circle accurately', () => {
  const triggered = [];
  const ctrl = new HoverGestureController({ cooldownMs: 500 });
  ctrl.registerGesture('triangle', (m) => triggered.push(m.name));
  ctrl.registerGesture('circle', (m) => triggered.push(m.name));

  const triPts = samplePolygon(eqVertsCW, { startAt: 2000, durationMs: 700 });
  for (const p of triPts) {
    ctrl.feedGlobalCursor(
      { screenX: 100 + p.x, screenY: 100 + p.y, winX: 100, winY: 100, winW: 440, winH: 440 },
      p.t
    );
  }
  assert.deepEqual(triggered, ['triangle']);

  const midEdgeTriPts = samplePolygon(eqVertsCCW, {
    startAt: 3500,
    durationMs: 850,
    startMidEdge: true,
    noise: 2.5,
  });
  for (const p of midEdgeTriPts) {
    ctrl.feedGlobalCursor(
      { screenX: 100 + p.x, screenY: 100 + p.y, winX: 100, winY: 100, winW: 440, winH: 440 },
      p.t
    );
  }
  assert.deepEqual(triggered, ['triangle', 'triangle']);

  const circlePts = sampleCircle({ startAt: 5500, durationMs: 700 });
  for (const p of circlePts) {
    ctrl.feedGlobalCursor(
      { screenX: 100 + p.x, screenY: 100 + p.y, winX: 100, winY: 100, winW: 440, winH: 440 },
      p.t
    );
  }
  assert.deepEqual(triggered, ['triangle', 'triangle', 'circle']);
});

// --- 3. chromeBridge.cjs ---

test('chromeBridge exports CHROME_BUNDLE_ID and valid AppleScript', () => {
  assert.equal(CHROME_BUNDLE_ID, 'com.google.Chrome');
  const script = buildChromeAppleScript();
  assert.ok(script.includes('com.google.Chrome'));
  assert.ok(script.includes('reopen'));
  assert.ok(script.includes('activate'));
});

// --- 4. gestureMappings.js ---

test('gestureMappings enforces lantern summon animation on all mapped gestures', () => {
  assert.equal(DEFAULT_GESTURE_ANIMATION.expression, 'task_lantern');
  assert.equal(DEFAULT_GESTURE_ANIMATION.priority, 95);
  assert.ok(GESTURE_TASK_MAPPINGS.length >= 2);

  for (const mapping of GESTURE_TASK_MAPPINGS) {
    assert.equal(mapping.animation.expression, 'task_lantern');
    assert.equal(mapping.animation.priority, 95);
    assert.equal(mapping.animation.leadTimeMs, 1000);
  }

  const circle = getGestureMapping('circle');
  assert.equal(circle?.taskId, 'summon-gemini');
  assert.equal(getGestureMappingByCommand('summon-gemini')?.gesture, 'circle');

  const triangle = getGestureMapping('triangle');
  assert.equal(triangle?.taskId, 'open-chrome');
  assert.equal(getGestureMappingByCommand('open-chrome')?.gesture, 'triangle');
});

// --- 5. agentMonitor.cjs & agentAlerts.js ---

test('classifyAgyEntry detects user title, approval triggers, and completion', () => {
  const userEntry = classifyAgyEntry({
    step_index: 0,
    type: 'USER_INPUT',
    status: 'DONE',
    content: '<USER_REQUEST>\n帮我重构监控模块\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
  });
  assert.equal(userEntry?.kind, 'user_input');
  assert.equal(userEntry?.title, '帮我重构监控模块');

  // BypassSandbox alone in transcript.jsonl does not prove an approval prompt is shown (may be auto-approved)
  const bypassCommand = classifyAgyEntry({
    step_index: 3,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'run_command', args: { CommandLine: '"git checkout -b x"', BypassSandbox: 'true' } }],
  });
  assert.equal(bypassCommand, null);

  const waitingStatus = classifyAgyEntry({
    step_index: 3,
    type: 'GENERIC',
    status: 'AWAITING_APPROVAL',
    content: '等待确认执行命令',
  });
  assert.equal(waitingStatus?.eventType, 'approval_required');

  const askApproval = classifyAgyEntry({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }],
  });
  assert.equal(askApproval?.eventType, 'approval_required');

  const feedbackApproval = classifyAgyEntry({
    step_index: 5,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'write_file', args: { ArtifactMetadata: { RequestFeedback: true } } }],
  });
  assert.equal(feedbackApproval?.eventType, 'approval_required');

  const completed = classifyAgyEntry({
    step_index: 6,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: '所有改动已完成并通过测试。',
  });
  assert.equal(completed?.eventType, 'completed');
  assert.ok(completed?.summary.includes('所有改动已完成'));

  // Past-tense APPROVED / CONFIRMED statuses must NOT falsely trigger approval_required
  assert.equal(classifyAgyEntry({ step_index: 7, type: 'GENERIC', status: 'APPROVED', content: 'ok' }), null);
  assert.equal(classifyAgyEntry({ step_index: 8, type: 'GENERIC', status: 'CONFIRMED', content: 'ok' }), null);
});

test('classifyGeminiCliSession distinguishes running, approval_required, and completed', () => {
  const running = classifyGeminiCliSession({
    sessionId: 'g-1',
    messages: [
      { id: 'm1', type: 'user', content: '运行单元测试' },
      { id: 'm2', type: 'gemini', content: '', toolCalls: [{ id: 'tc1', name: 'run_shell_command', status: 'executing' }] },
    ],
  });
  assert.equal(running, null);

  const awaiting = classifyGeminiCliSession({
    sessionId: 'g-1',
    messages: [
      { id: 'm1', type: 'user', content: '运行单元测试' },
      { id: 'm2', type: 'gemini', content: '', toolCalls: [{ id: 'tc1', name: 'run_shell_command', status: 'awaiting_approval' }] },
    ],
  });
  assert.equal(awaiting?.eventType, 'approval_required');
  assert.ok(awaiting?.summary.includes('run_shell_command'));

  const done = classifyGeminiCliSession({
    sessionId: 'g-1',
    messages: [
      { id: 'm1', type: 'user', content: '运行单元测试' },
      {
        id: 'm2',
        type: 'gemini',
        content: '全部测试均已通过',
        toolCalls: [{ id: 'tc1', name: 'run_shell_command', status: 'success' }],
      },
    ],
  });
  assert.equal(done?.eventType, 'completed');
  assert.equal(done?.title, '运行单元测试');
});

test('AgentMonitor primes without spam, watches AGY & Gemini CLI updates, and deduplicates', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agent-monitor-'));
  try {
    const agyBrain = path.join(tmpRoot, 'agy-brain');
    const agyLogDir = path.join(agyBrain, 'conv-1', '.system_generated', 'logs');
    fs.mkdirSync(agyLogDir, { recursive: true });
    const agyLog = path.join(agyLogDir, 'transcript.jsonl');
    fs.writeFileSync(
      agyLog,
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>旧任务</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '历史完成回复' }),
      ].join('\n') + '\n'
    );

    const geminiTmp = path.join(tmpRoot, 'gemini-tmp');
    const geminiChats = path.join(geminiTmp, 'proj-a', 'chats');
    fs.mkdirSync(geminiChats, { recursive: true });
    const geminiSession = path.join(geminiChats, 'session-1.json');
    fs.writeFileSync(
      geminiSession,
      JSON.stringify({
        sessionId: 'gem-1',
        messages: [
          { id: 'u1', type: 'user', content: '历史提问' },
          { id: 'a1', type: 'gemini', content: '历史回答' },
        ],
      })
    );

    let fakeNow = Date.now();
    const alerts = [];
    const monitor = new AgentMonitor({
      agyBrainDirs: [agyBrain],
      geminiTmpDir: geminiTmp,
      cooldownMs: 3000,
      approvalGraceMs: 3500,
      nowFn: () => fakeNow,
      onAlert: (alert) => alerts.push(alert),
    });

    // Initial prime must not fire historical alerts
    monitor.scan({ prime: true });
    assert.equal(alerts.length, 0);

    // BypassSandbox run_command in transcript must NOT falsely trigger approval_required
    fs.appendFileSync(
      agyLog,
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"git status"', BypassSandbox: 'true' } }],
      }) + '\n'
    );
    monitor.scan({ prime: false });
    fakeNow += 5000;
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 0);

    // Genuinely blocked RequestFeedback plan (no subsequent step after grace window) MUST alert
    fs.appendFileSync(
      agyLog,
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'write_file', args: { ArtifactMetadata: { RequestFeedback: true } } }],
      }) + '\n'
    );
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 0);

    fakeNow += 3600;
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].agent, 'agy');
    assert.equal(alerts[0].eventType, 'approval_required');
    assert.equal(alerts[0].title, '旧任务');

    // Append AGY completion
    fakeNow += 5000;
    fs.appendFileSync(
      agyLog,
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: '新任务已执行完毕',
      }) + '\n'
    );
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1].eventType, 'completed');

    // Update Gemini CLI session to awaiting_approval
    fakeNow += 5000;
    fs.writeFileSync(
      geminiSession,
      JSON.stringify({
        sessionId: 'gem-1',
        messages: [
          { id: 'u1', type: 'user', content: '历史提问' },
          { id: 'a1', type: 'gemini', content: '历史回答' },
          { id: 'u2', type: 'user', content: '安装依赖' },
          { id: 'a2', type: 'gemini', content: '', toolCalls: [{ id: 'tc2', name: 'shell', status: 'awaiting_approval' }] },
        ],
      })
    );
    const futureTime = new Date(fakeNow + 2000);
    fs.utimesSync(geminiSession, futureTime, futureTime);
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 3);
    assert.equal(alerts[2].agent, 'gemini-cli');
    assert.equal(alerts[2].eventType, 'approval_required');

    // Cooldown rejects duplicate API event for same session & eventType
    const dupRes = monitor.ingestEvent({
      agent: 'gemini-cli',
      sessionId: 'gem-1',
      eventType: 'approval_required',
      title: '重复事件',
    });
    assert.equal(dupRes.accepted, false);
    assert.equal(dupRes.reason, 'cooldown');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AgentAlertQueue prioritizes approvals over completions and supports dismiss', () => {
  const queue = new AgentAlertQueue();
  queue.enqueue({
    id: 'a1',
    agent: 'gemini-cli',
    sessionId: 's1',
    eventType: 'completed',
    title: '完成任务',
    timestamp: 2000,
  });
  queue.enqueue({
    id: 'a2',
    agent: 'agy',
    sessionId: 's2',
    eventType: 'approval_required',
    title: '需要审批',
    timestamp: 1000,
  });

  assert.equal(getAlertPriority('approval_required') > getAlertPriority('completed'), true);
  assert.equal(queue.getCount(), 2);
  assert.equal(queue.getActive()?.id, 'a2');

  queue.dismiss('a2');
  assert.equal(queue.getCount(), 1);
  assert.equal(queue.getActive()?.id, 'a1');

  queue.dismissAll();
  assert.equal(queue.getCount(), 0);
  assert.equal(queue.getActive(), null);

  assert.equal(getAlertExpression('approval_required').expression, 'confused');
  assert.equal(getAlertExpression('completed').expression, 'giggle');

  const script = buildFocusAgentAppleScript({ agent: 'agy', targetApp: 'Warp"; evil' });
  assert.ok(script.includes('"com.microsoft.VSCode"'));
  assert.ok(script.includes('"com.google.antigravity"'));
  assert.ok(script.includes('"Antigravity"'));
  assert.ok(!script.includes('";'));
});

test('parseAgyCliLogLine & AgentMonitor detect real AGY Surfacing tool confirmations and auto-resolve', () => {
  assert.equal(
    parseAgyCliLogLine('I1211 22:12:51.012573 2451 tool_confirmation_manager.go:221] auto mode: auto-approving file write "Edit" at step 33'),
    null
  );

  const surf = parseAgyCliLogLine(
    'I1211 22:22:08.847975 2451 tool_confirmation_manager.go:278] Surfacing tool confirmation: "Bash" at step 72'
  );
  assert.deepEqual(surf, { kind: 'surfacing', toolName: 'Bash', stepIdx: 72, convId: '' });

  const resp = parseAgyCliLogLine(
    'I1211 22:22:18.341075 198 input_loop.go:1173] Responding to tool confirmation: convID=b697b19a-7066-46ae-a7f5-35af11aa9fe1, stepIdx=72, approved=true'
  );
  assert.equal(resp?.kind, 'resolved');
  assert.equal(resp?.stepIdx, 72);
  assert.equal(resp?.convId, 'b697b19a-7066-46ae-a7f5-35af11aa9fe1');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-agy-clilog-'));
  try {
    const logDir = path.join(tmpRoot, 'log');
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, 'cli-20261211_215640.log');
    fs.writeFileSync(
      logFile,
      'I1211 22:12:51.012573 2451 tool_confirmation_manager.go:221] auto mode: auto-approving file write "Edit" at step 33\n'
    );

    const alerts = [];
    const resolved = [];
    let fakeNow = Date.now();
    const monitor = new AgentMonitor({
      agyBrainDirs: [],
      agyLogDirs: [logDir],
      geminiTmpDir: path.join(tmpRoot, 'empty-gemini'),
      nowFn: () => fakeNow,
      onAlert: (a) => alerts.push(a),
      onResolve: (r) => resolved.push(r),
    });

    // Prime does not emit alerts
    monitor.scan({ prime: true });
    assert.equal(alerts.length, 0);

    // Auto-approved line does not emit alerts
    fs.appendFileSync(
      logFile,
      'I1211 22:14:22.859619 2451 tool_confirmation_manager.go:221] auto mode: auto-approving file write "Edit" at step 46\n'
    );
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 0);

    // Real surfacing tool confirmation emits approval_required immediately
    fs.appendFileSync(
      logFile,
      'I1211 22:22:08.847975 2451 tool_confirmation_manager.go:278] Surfacing tool confirmation: "Bash" at step 72\n'
    );
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].eventType, 'approval_required');
    assert.ok(alerts[0].summary.includes('Bash'));
    assert.ok(alerts[0].summary.includes('72'));

    // Responding to tool confirmation auto-resolves that alert
    fs.appendFileSync(
      logFile,
      'I1211 22:22:18.341075 198 input_loop.go:1173] Responding to tool confirmation: convID=b697b19a-7066-46ae-a7f5-35af11aa9fe1, stepIdx=72, approved=true\n'
    );
    monitor.scan({ prime: false });
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].id, alerts[0].id);

    // Surfacing + Responding in the same scan chunk does NOT emit an alert
    fakeNow += 5000;
    fs.appendFileSync(
      logFile,
      [
        'I1211 22:23:00.000000 2451 tool_confirmation_manager.go:278] Surfacing tool confirmation: "Edit" at step 80',
        'I1211 22:23:01.000000 198 input_loop.go:1173] Responding to tool confirmation: convID=b697b19a-7066-46ae-a7f5-35af11aa9fe1, stepIdx=80, approved=true',
      ].join('\n') + '\n'
    );
    monitor.scan({ prime: false });
    assert.equal(alerts.length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
