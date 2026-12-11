const EVENT_PRIORITY = {
  approval_required: 3,
  failed: 2,
  completed: 1,
};

export function getAlertPriority(eventType) {
  return EVENT_PRIORITY[eventType] || 0;
}

export function getAlertExpression(eventType) {
  if (eventType === 'approval_required') {
    return { expression: 'confused', priority: 70, source: 'agent_approval', durationMs: 6000 };
  }
  if (eventType === 'failed') {
    return { expression: 'confused', priority: 65, source: 'agent_failed', durationMs: 4500 };
  }
  return { expression: 'giggle', priority: 65, source: 'agent_completed', durationMs: 4200 };
}

export class AgentAlertQueue {
  constructor({ maxItems = 20 } = {}) {
    this.maxItems = maxItems;
    this.items = [];
  }

  enqueue(alert) {
    if (!alert || !alert.id) return this.getSnapshot();

    // Replace existing alert for same agent + sessionId + eventType to avoid stale clutter
    this.items = this.items.filter(
      (item) =>
        item.id !== alert.id &&
        !(
          item.agent === alert.agent &&
          item.sessionId === alert.sessionId &&
          item.eventType === alert.eventType
        )
    );

    this.items.push(alert);
    this.items.sort((a, b) => {
      const pDiff = getAlertPriority(b.eventType) - getAlertPriority(a.eventType);
      if (pDiff !== 0) return pDiff;
      return (b.timestamp || 0) - (a.timestamp || 0);
    });

    if (this.items.length > this.maxItems) {
      this.items.length = this.maxItems;
    }

    return this.getSnapshot();
  }

  dismiss(id) {
    this.items = this.items.filter((item) => item.id !== id);
    return this.getSnapshot();
  }

  dismissAll() {
    this.items = [];
    return this.getSnapshot();
  }

  getActive() {
    return this.items.length > 0 ? this.items[0] : null;
  }

  getCount() {
    return this.items.length;
  }

  getSnapshot() {
    return {
      active: this.getActive(),
      count: this.items.length,
      items: this.items.slice(),
    };
  }
}

let sharedAudioCtx = null;

function getAudioContext() {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

function scheduleTone(ctx, { freq, startOffset, duration, gainPeak = 0.14, type = 'sine' }) {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.018);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export function playAgentAlertSound(eventType) {
  const ctx = getAudioContext();
  if (!ctx) return false;

  try {
    if (eventType === 'approval_required') {
      // Distinct double attention chime (G5 -> C6, repeated gently)
      scheduleTone(ctx, { freq: 783.99, startOffset: 0.0, duration: 0.16, gainPeak: 0.16, type: 'triangle' });
      scheduleTone(ctx, { freq: 1046.5, startOffset: 0.12, duration: 0.22, gainPeak: 0.17, type: 'triangle' });
      scheduleTone(ctx, { freq: 783.99, startOffset: 0.36, duration: 0.15, gainPeak: 0.12, type: 'triangle' });
      scheduleTone(ctx, { freq: 1046.5, startOffset: 0.48, duration: 0.26, gainPeak: 0.14, type: 'triangle' });
    } else if (eventType === 'failed') {
      // Soft descending alert (D5 -> A4)
      scheduleTone(ctx, { freq: 587.33, startOffset: 0.0, duration: 0.18, gainPeak: 0.14, type: 'triangle' });
      scheduleTone(ctx, { freq: 440.0, startOffset: 0.16, duration: 0.28, gainPeak: 0.14, type: 'triangle' });
    } else {
      // Warm completion triad chime (C5 -> E5 -> G5)
      scheduleTone(ctx, { freq: 523.25, startOffset: 0.0, duration: 0.18, gainPeak: 0.12, type: 'sine' });
      scheduleTone(ctx, { freq: 659.25, startOffset: 0.1, duration: 0.2, gainPeak: 0.13, type: 'sine' });
      scheduleTone(ctx, { freq: 783.99, startOffset: 0.2, duration: 0.32, gainPeak: 0.15, type: 'sine' });
    }
    return true;
  } catch {
    return false;
  }
}
