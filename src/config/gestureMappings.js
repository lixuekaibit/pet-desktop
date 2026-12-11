/**
 * Dedicated single source of truth for hover gesture -> task/action mappings.
 *
 * Project rule: every hover gesture that triggers an app or task action must
 * play the lantern-to-hand summon animation (`task_lantern`) before running
 * the action, matching circle -> Gemini and triangle -> Chrome.
 */

export const DEFAULT_GESTURE_ANIMATION = Object.freeze({
  expression: 'task_lantern',
  priority: 95,
  leadTimeMs: 1000,
  fallbackDurationMs: 3920,
});

export const GESTURE_TASK_MAPPINGS = Object.freeze([
  Object.freeze({
    gesture: 'circle',
    taskId: 'summon-gemini',
    label: '在镰刀处打开 Gemini 面板',
    menuCommand: 'summon-gemini',
    animation: Object.freeze({
      ...DEFAULT_GESTURE_ANIMATION,
      source: 'gemini_summon',
    }),
  }),
  Object.freeze({
    gesture: 'triangle',
    taskId: 'open-chrome',
    label: '打开 / 展示 Chrome',
    menuCommand: 'open-chrome',
    animation: Object.freeze({
      ...DEFAULT_GESTURE_ANIMATION,
      source: 'chrome_summon',
    }),
  }),
]);

export function getGestureMapping(gestureName) {
  return GESTURE_TASK_MAPPINGS.find((item) => item.gesture === gestureName) || null;
}

export function getGestureMappingByCommand(command) {
  return GESTURE_TASK_MAPPINGS.find((item) => item.menuCommand === command) || null;
}
