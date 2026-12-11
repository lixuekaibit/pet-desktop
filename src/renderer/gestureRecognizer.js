/**
 * Extensible hover mouse gesture recognizer with cyan spirit-fire trail renderer.
 * Phase 1: Hover circle gesture inside the assistant window triggers registered action.
 */

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Pure circle detection on a point slice [{ x, y, t }].
 * Exported separately so unit tests can verify without DOM.
 */
export function evaluateCircleCandidate(pts, winSize = 440) {
  const n = pts.length;
  if (n < 12) return null;

  const durationMs = pts[n - 1].t - pts[0].t;
  if (durationMs < 180 || durationMs > 1700) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let pathLen = 0;

  for (let i = 0; i < n; i++) {
    const p = pts[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    if (i > 0) {
      pathLen += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
    }
  }

  const bboxW = maxX - minX;
  const bboxH = maxY - minY;
  const minSpan = Math.max(44, winSize * 0.11);
  if (bboxW < minSpan || bboxH < minSpan) return null;

  const aspect = Math.min(bboxW, bboxH) / Math.max(bboxW, bboxH);
  if (aspect < 0.52) return null;

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;

  let sumR = 0;
  const radii = new Array(n);
  for (let i = 0; i < n; i++) {
    const r = Math.hypot(pts[i].x - cx, pts[i].y - cy);
    radii[i] = r;
    sumR += r;
  }
  const meanR = sumR / n;
  const minRadius = Math.max(22, winSize * 0.055);
  if (meanR < minRadius) return null;

  if (pathLen < meanR * Math.PI * 1.45) return null;

  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = radii[i] - meanR;
    varSum += d * d;
  }
  const radialStdRatio = Math.sqrt(varSum / n) / meanR;
  if (radialStdRatio > 0.36) return null;

  // Angular sweep & directional consistency around centroid
  let totalSweep = 0;
  let absSweep = 0;
  let prevAngle = Math.atan2(pts[0].y - cy, pts[0].x - cx);
  for (let i = 1; i < n; i++) {
    const angle = Math.atan2(pts[i].y - cy, pts[i].x - cx);
    const da = normalizeAngle(angle - prevAngle);
    totalSweep += da;
    absSweep += Math.abs(da);
    prevAngle = angle;
  }

  const absTotalSweep = Math.abs(totalSweep);
  const minSweepRad = (285 * Math.PI) / 180;
  const maxSweepRad = (520 * Math.PI) / 180;
  if (absTotalSweep < minSweepRad || absTotalSweep > maxSweepRad) return null;

  const monotonicity = absTotalSweep / Math.max(0.001, absSweep);
  if (monotonicity < 0.78) return null;

  const closeDist = Math.hypot(pts[n - 1].x - pts[0].x, pts[n - 1].y - pts[0].y);
  const maxCloseDist = Math.max(44, meanR * 0.9);
  const fullTurnRad = (335 * Math.PI) / 180;
  if (closeDist > maxCloseDist && absTotalSweep < fullTurnRad) return null;

  return {
    name: 'circle',
    center: { x: cx, y: cy },
    radius: meanR,
    direction: totalSweep > 0 ? 'cw' : 'ccw',
    sweepDeg: Math.round((absTotalSweep * 180) / Math.PI),
    points: pts.slice(),
  };
}

/**
 * Scan suffix slices of a rolling point buffer to detect a completed circle.
 */
export function detectCircleInBuffer(buffer, winSize = 440) {
  const n = buffer.length;
  if (n < 12) return null;

  // Try suffix start indices from most recent valid loop length backward
  // Cap scan window to last 90 points to stay < 0.3ms
  const earliest = Math.max(0, n - 90);
  const latestStart = n - 12;

  for (let start = latestStart; start >= earliest; start -= 2) {
    const slice = buffer.slice(start);
    const match = evaluateCircleCandidate(slice, winSize);
    if (match) return match;
  }
  return null;
}

export class HoverGestureController {
  constructor({ canvas, onGesture, cooldownMs = 2200 } = {}) {
    this.canvas = canvas || null;
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;
    this.onGesture = onGesture || null;
    this.cooldownMs = cooldownMs;

    this.enabled = true;
    this.buffer = [];
    this.lastMoveTime = 0;
    this.lastTriggerTime = 0;
    this.maxBufferMs = 1650;
    this.idleResetMs = 420;
    this.minPointDist = 5;

    this.handlers = new Map();
    this.flashEffect = null;
    this.trailAlpha = 0;
    this.dpr = window.devicePixelRatio || 1;

    if (this.canvas) {
      this.resize(window.innerWidth, window.innerHeight);
    }
  }

  registerGesture(name, handler) {
    this.handlers.set(name, handler);
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (!this.enabled) {
      this.reset();
    }
  }

  reset() {
    this.buffer.length = 0;
    this.trailAlpha = 0;
    this.clearCanvas();
  }

  resize(width, height) {
    if (!this.canvas || !this.ctx) return;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.max(1, Math.round(width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(height * this.dpr));
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  clearCanvas() {
    if (!this.canvas || !this.ctx) return;
    this.ctx.clearRect(0, 0, this.canvas.width / this.dpr, this.canvas.height / this.dpr);
  }

  feedGlobalCursor(pos, now = performance.now()) {
    if (!this.enabled) return;

    const localX = pos.screenX - pos.winX;
    const localY = pos.screenY - pos.winY;
    const inside =
      localX >= 0 && localY >= 0 && localX <= pos.winW && localY <= pos.winH;

    if (!inside) {
      if (this.buffer.length > 0) {
        this.buffer.length = 0;
      }
      return;
    }

    if (now - this.lastTriggerTime < this.cooldownMs) {
      return;
    }

    if (this.lastMoveTime && now - this.lastMoveTime > this.idleResetMs) {
      this.buffer.length = 0;
    }
    this.lastMoveTime = now;

    const last = this.buffer[this.buffer.length - 1];
    if (last && Math.hypot(localX - last.x, localY - last.y) < this.minPointDist) {
      return;
    }

    this.buffer.push({ x: localX, y: localY, t: now });

    // Trim stale points outside rolling window
    const cutoff = now - this.maxBufferMs;
    while (this.buffer.length > 0 && this.buffer[0].t < cutoff) {
      this.buffer.shift();
    }
    if (this.buffer.length > 110) {
      this.buffer.splice(0, this.buffer.length - 110);
    }

    // Check circle gesture
    const winSize = Math.min(pos.winW, pos.winH);
    const match = detectCircleInBuffer(this.buffer, winSize);
    if (match) {
      this.lastTriggerTime = now;
      this.buffer.length = 0;
      this.flashEffect = {
        points: match.points,
        center: match.center,
        radius: match.radius,
        startTime: now,
        durationMs: 520,
      };
      this.dispatchGesture(match);
    }
  }

  dispatchGesture(match) {
    const handler = this.handlers.get(match.name);
    if (handler) {
      handler(match);
    }
    if (this.onGesture) {
      this.onGesture(match);
    }
  }

  /**
   * Estimate how curved the active stroke is (0..1) so casual straight mouse passes
   * do not distractingly light up the canvas.
   */
  computeCurvatureIntensity() {
    const pts = this.buffer;
    if (pts.length < 6) return 0;
    let turnSum = 0;
    for (let i = 2; i < pts.length; i++) {
      const dx1 = pts[i - 1].x - pts[i - 2].x;
      const dy1 = pts[i - 1].y - pts[i - 2].y;
      const dx2 = pts[i].x - pts[i - 1].x;
      const dy2 = pts[i].y - pts[i - 1].y;
      const a1 = Math.atan2(dy1, dx1);
      const a2 = Math.atan2(dy2, dx2);
      turnSum += normalizeAngle(a2 - a1);
    }
    const deg = (Math.abs(turnSum) * 180) / Math.PI;
    if (deg < 85) return 0;
    return Math.min(1, (deg - 85) / 180);
  }

  update(now = performance.now()) {
    if (!this.canvas || !this.ctx) return;

    if (this.buffer.length > 0 && now - this.lastMoveTime > this.idleResetMs) {
      this.buffer.length = 0;
    }

    const targetAlpha = this.enabled ? this.computeCurvatureIntensity() : 0;
    this.trailAlpha += (targetAlpha - this.trailAlpha) * 0.25;
    if (this.trailAlpha < 0.01) this.trailAlpha = 0;

    const hasFlash =
      this.flashEffect && now - this.flashEffect.startTime < this.flashEffect.durationMs;
    if (!hasFlash && this.flashEffect) {
      this.flashEffect = null;
    }

    if (this.trailAlpha <= 0 && !hasFlash) {
      this.clearCanvas();
      return;
    }

    this.clearCanvas();
    const ctx = this.ctx;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Active curving trail
    if (this.trailAlpha > 0 && this.buffer.length >= 2) {
      const pts = this.buffer;
      const recentStart = Math.max(0, pts.length - 48);
      for (let i = recentStart + 1; i < pts.length; i++) {
        const progress = (i - recentStart) / Math.max(1, pts.length - 1 - recentStart);
        const alpha = progress * this.trailAlpha * 0.78;
        ctx.strokeStyle = `rgba(60, 242, 178, ${alpha.toFixed(3)})`;
        ctx.lineWidth = 1.6 + progress * 2.6;
        ctx.shadowColor = 'rgba(60, 242, 178, 0.75)';
        ctx.shadowBlur = 8;
        ctx.beginPath();
        ctx.moveTo(pts[i - 1].x, pts[i - 1].y);
        ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      }
    }

    // Completed circle confirmation flash
    if (hasFlash) {
      const p = (now - this.flashEffect.startTime) / this.flashEffect.durationMs;
      const fade = 1 - p;
      const { center, radius } = this.flashEffect;
      ctx.strokeStyle = `rgba(110, 255, 206, ${(fade * 0.92).toFixed(3)})`;
      ctx.lineWidth = 2.8 * fade + 1.0;
      ctx.shadowColor = 'rgba(60, 242, 178, 0.95)';
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.arc(center.x, center.y, radius * (1 + p * 0.14), 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }
}
