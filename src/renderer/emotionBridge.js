/**
 * Reserved Camera Facial-Emotion Interface (Dual-Mode)
 *
 * Mode 1: External process via local HTTP POST /api/camera/emotion or WebSocket /events
 * Mode 2: In-process JS/WebRTC EmotionProvider plugins via registerProvider(provider)
 *
 * Provider contract:
 *   {
 *     name: string,
 *     start(emit: (sample: { emotion: string, confidence: number, timestamp?: number }) => void): void,
 *     stop(): void
 *   }
 */

export const DEFAULT_EMOTION_MAP = {
  happy: 'giggle',
  smile: 'giggle',
  laugh: 'giggle',
  joy: 'giggle',
  confused: 'confused',
  surprised: 'confused',
  puzzled: 'confused',
  thinking: 'confused',
  tired: 'rest',
  sleepy: 'rest',
  yawn: 'rest',
  drowsy: 'rest',
  angry: 'angry',
  annoyed: 'angry',
  frown: 'angry',
  disgust: 'angry',
  neutral: 'idle',
};

export class CameraEmotionBridge {
  constructor({
    stateMachine,
    emotionMap = DEFAULT_EMOTION_MAP,
    confidenceThreshold = 0.65,
    debounceMs = 600,
    cooldownMs = 3000,
    onSample = () => {},
  }) {
    this.stateMachine = stateMachine;
    this.emotionMap = { ...emotionMap };
    this.confidenceThreshold = confidenceThreshold;
    this.debounceMs = debounceMs;
    this.cooldownMs = cooldownMs;
    this.onSample = onSample;

    this.enabled = true;
    this.providers = new Map();

    // Debounce & cooldown tracking
    this.pendingEmotion = null;
    this.pendingSince = 0;
    this.lastAppliedAt = 0;
    this.lastAppliedExpression = 'idle';
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  setMapping(humanEmotion, petExpression) {
    this.emotionMap[humanEmotion] = petExpression;
  }

  registerProvider(provider) {
    if (!provider || !provider.name || typeof provider.start !== 'function') {
      throw new Error('EmotionProvider must implement { name, start(emit), stop() }');
    }
    this.unregisterProvider(provider.name);
    this.providers.set(provider.name, provider);
    provider.start((sample) => {
      this.ingest({
        ...sample,
        provider: provider.name,
      });
    });
  }

  unregisterProvider(name) {
    const existing = this.providers.get(name);
    if (existing && typeof existing.stop === 'function') {
      existing.stop();
    }
    this.providers.delete(name);
  }

  /**
   * Ingest a facial emotion sample from either an external camera daemon or an in-app provider.
   * Passing `immediate: true` skips debounce (useful for manual debug simulation).
   */
  ingest({ emotion, confidence = 1.0, provider = 'camera', timestamp = Date.now(), immediate = false }) {
    this.onSample({ emotion, confidence, provider, timestamp, enabled: this.enabled });
    if (!this.enabled) return { accepted: false, reason: 'disabled' };

    const normalized = String(emotion || 'neutral').toLowerCase().trim();
    const mapped = this.emotionMap[normalized];
    if (!mapped) return { accepted: false, reason: 'unmapped_emotion' };

    if (confidence < this.confidenceThreshold) {
      return { accepted: false, reason: 'low_confidence' };
    }

    const now = performance.now();

    if (!immediate) {
      if (this.pendingEmotion !== mapped) {
        this.pendingEmotion = mapped;
        this.pendingSince = now;
        return { accepted: false, reason: 'debouncing' };
      }
      if (now - this.pendingSince < this.debounceMs) {
        return { accepted: false, reason: 'debouncing' };
      }
      if (mapped !== 'idle' && mapped === this.lastAppliedExpression && now - this.lastAppliedAt < this.cooldownMs) {
        return { accepted: false, reason: 'cooldown' };
      }
    }

    this.lastAppliedAt = now;
    this.lastAppliedExpression = mapped;
    const applied = this.stateMachine.setExpression(mapped, {
      priority: 30,
      source: `camera:${provider}`,
      durationMs: mapped === 'rest' ? 0 : 4800,
    });

    return { accepted: applied, mapped };
  }

  dispose() {
    for (const name of Array.from(this.providers.keys())) {
      this.unregisterProvider(name);
    }
  }
}
