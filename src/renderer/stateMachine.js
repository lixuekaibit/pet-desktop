/**
 * Priority-based Expression & Task State Machine
 * Priority levels:
 *   100 - task_lantern (executing task: lantern flies into hand and character plays with it)
 *    50 - manual / interactive (user menu, API /api/expression, poke easter egg)
 *    30 - camera (reserved camera emotion interface)
 *    10 - idle / rest (default breathing & inactivity rest)
 */

export const EXPRESSIONS = ['idle', 'giggle', 'confused', 'rest', 'stretch', 'angry', 'task_lantern'];

const DEFAULT_DURATIONS = {
  giggle: 4500,
  confused: 4500,
  stretch: 2800,
  angry: 4500,
  rest: 0, // stays until woken up
  idle: 0,
  task_lantern: 0, // stays until task completes
};

export class PetStateMachine {
  constructor({ onChange, idleToRestMs = 90000 } = {}) {
    this.onChange = onChange || (() => {});
    this.idleToRestMs = idleToRestMs;

    this.state = 'idle';
    this.priority = 10;
    this.source = 'init';
    this.enteredAt = performance.now();
    this.expiresAt = 0;

    this.activeTasks = new Map();
    this.lastActivityAt = performance.now();
    this.pokeTimestamps = [];
  }

  getState() {
    return {
      expression: this.state,
      priority: this.priority,
      source: this.source,
      activeTaskCount: this.activeTasks.size,
      activeTaskLabel: this.getActiveTaskLabel(),
    };
  }

  getActiveTaskLabel() {
    for (const t of this.activeTasks.values()) {
      if (t.label) return t.label;
    }
    return '';
  }

  markActivity() {
    this.lastActivityAt = performance.now();
    if (this.state === 'rest' && this.source === 'auto_idle') {
      this._transition('idle', 10, 'wake', 0);
    }
  }

  startTask(taskId, label = '正在处理任务...') {
    this.markActivity();
    this.activeTasks.set(taskId, { id: taskId, label, startedAt: performance.now() });
    this._transition('task_lantern', 100, 'task', 0);
  }

  completeTask(taskId, { failed = false } = {}) {
    this.activeTasks.delete(taskId);
    if (this.activeTasks.size > 0) {
      this.onChange(this.getState());
      return;
    }
    if (failed) {
      this._transition('confused', 50, 'task_failed', 3500);
    } else {
      this._transition('giggle', 50, 'task_done', 2600);
    }
  }

  setExpression(expression, { priority = 50, source = 'manual', durationMs } = {}) {
    if (!EXPRESSIONS.includes(expression)) return false;

    // Task animation has highest priority and cannot be interrupted by lower priorities
    if (this.activeTasks.size > 0 && priority < 100) {
      return false;
    }

    if (expression === 'idle') {
      this._transition('idle', 10, source, 0);
      return true;
    }

    if (priority < this.priority && this.expiresAt > performance.now()) {
      return false;
    }

    const dur = typeof durationMs === 'number' ? durationMs : DEFAULT_DURATIONS[expression] ?? 4500;
    this.markActivity();
    this._transition(expression, priority, source, dur);
    return true;
  }

  handleHoverWake() {
    if (this.activeTasks.size > 0 || this.state !== 'rest') {
      return false;
    }
    this.lastActivityAt = performance.now();
    this.pokeTimestamps = [];
    this._transition('stretch', 50, 'hover_wake', DEFAULT_DURATIONS.stretch);
    return true;
  }

  handlePoke() {
    const now = performance.now();
    if (this.activeTasks.size > 0) {
      this.markActivity();
      return;
    }

    if (this.state === 'rest') {
      this.lastActivityAt = now;
      this.pokeTimestamps = [];
      this._transition('stretch', 50, 'poke_wake', 2800);
      return;
    }

    this.markActivity();

    // Keep pokes within last 2.8 seconds
    this.pokeTimestamps = this.pokeTimestamps.filter((t) => now - t < 2800);
    this.pokeTimestamps.push(now);

    if (this.pokeTimestamps.length >= 4) {
      this.pokeTimestamps = [];
      this.setExpression('angry', { priority: 55, source: 'poke_annoyed', durationMs: 4200 });
    } else {
      this.setExpression('giggle', { priority: 50, source: 'poke_pet', durationMs: 3200 });
    }
  }

  tick(now) {
    if (this.expiresAt > 0 && now >= this.expiresAt) {
      if (this.activeTasks.size > 0) {
        this._transition('task_lantern', 100, 'task', 0);
      } else {
        this._transition('idle', 10, 'timeout', 0);
      }
      return;
    }

    if (
      this.state === 'idle' &&
      this.activeTasks.size === 0 &&
      this.idleToRestMs > 0 &&
      now - this.lastActivityAt > this.idleToRestMs
    ) {
      this._transition('rest', 10, 'auto_idle', 0);
    }
  }

  _transition(nextState, priority, source, durationMs) {
    const changed = this.state !== nextState || this.source !== source;
    this.state = nextState;
    this.priority = priority;
    this.source = source;
    this.enteredAt = performance.now();
    this.expiresAt = durationMs > 0 ? this.enteredAt + durationMs : 0;
    if (changed) {
      this.onChange(this.getState());
    }
  }
}
