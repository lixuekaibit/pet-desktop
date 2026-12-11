# Pet Desktop Project Rules

These rules apply to every conversation in this repository.

## Gesture and Summon Animation Rule

1. Every hover gesture that triggers an app launch, panel summon, or task action must play the lantern-to-hand summon animation (`task_lantern`) before invoking the action, matching the existing circle (Gemini) and triangle (Chrome) behavior:
   - Hide the status bubble and task panel before starting.
   - Play `task_lantern` at priority `95` for the duration of `task_lantern.webm` (fallback `3920ms`) when no higher-priority task is active.
   - Trigger the underlying action `1000ms` before the animation ends (`leadTimeMs: 1000`).
   - Keep gesture summon executions mutually exclusive so overlapping gestures do not stack.
   - Hide the status bubble after the action completes and log a warning if it fails.

## Dedicated Gesture-to-Task Mapping Registry

2. Store all hover gesture-to-task mapping rules in one dedicated place: `src/config/gestureMappings.js` (`GESTURE_TASK_MAPPINGS` and `DEFAULT_GESTURE_ANIMATION`).
   - Do not hardcode ad-hoc gesture-to-action wiring or duplicate summon animation logic in `src/renderer/app.js`.
   - Current mappings:
     - `circle` -> `summon-gemini` (在镰刀处打开 Gemini 面板) + `task_lantern`
     - `triangle` -> `open-chrome` (打开 / 展示 Chrome) + `task_lantern`

3. When adding or modifying a hover gesture task, always follow this checklist:
   - Add or update the gesture detector and flash feedback in `src/renderer/gestureRecognizer.js`.
   - Register the gesture, `taskId`, `menuCommand`, and animation config (inheriting `DEFAULT_GESTURE_ANIMATION`) in `src/config/gestureMappings.js`.
   - Add any required native bridge in `src/main/` and expose the IPC channel in `src/main/preload.cjs` and `src/main/main.cjs`.
   - Bind the `taskId` executor in `gestureTaskExecutors` inside `src/renderer/app.js`.
   - Add or update unit tests in `scripts/test-features.mjs` and verify they pass.
