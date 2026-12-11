import assert from 'node:assert/strict';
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
  DEFAULT_GESTURE_ANIMATION,
  GESTURE_TASK_MAPPINGS,
  getGestureMapping,
  getGestureMappingByCommand,
} from '../src/config/gestureMappings.js';

const require = createRequire(import.meta.url);
const { CHROME_BUNDLE_ID, buildChromeAppleScript } = require('../src/main/chromeBridge.cjs');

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

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
