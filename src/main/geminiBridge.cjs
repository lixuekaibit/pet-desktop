const { execFile } = require('node:child_process');

const GEMINI_BUNDLE_ID = 'com.google.GeminiMacOS';

// Scythe blade anchor relative to the 1:1 assistant window (based on base_idle.png)
const SCYTHE_ANCHOR_RATIO = {
  x: 0.78,
  y: 0.28,
};

/**
 * Compute target panel top-left position anchored at the assistant's scythe,
 * clamped inside the display work area.
 */
function computeScythePanelPosition({ petBounds, workArea, panelSize }) {
  const scytheX = Math.round(petBounds.x + petBounds.width * SCYTHE_ANCHOR_RATIO.x);
  const scytheY = Math.round(petBounds.y + petBounds.height * SCYTHE_ANCHOR_RATIO.y);

  const areaLeft = workArea.x;
  const areaTop = workArea.y;
  const areaRight = workArea.x + workArea.width;
  const areaBottom = workArea.y + workArea.height;
  const margin = 12;

  const panelW = panelSize.width;
  const panelH = panelSize.height;

  let targetX;
  if (scytheX + panelW <= areaRight - margin) {
    // Space available to the right of the scythe
    targetX = scytheX;
  } else {
    // Assistant is near the right screen edge; anchor panel's right edge near the scythe
    targetX = scytheX - panelW + 24;
  }

  let targetY = Math.round(scytheY - panelH * 0.28);

  const maxX = Math.max(areaLeft + margin, areaRight - panelW - margin);
  const maxY = Math.max(areaTop + margin, areaBottom - panelH - margin);
  targetX = Math.max(areaLeft + margin, Math.min(maxX, targetX));
  targetY = Math.max(areaTop + margin, Math.min(maxY, targetY));

  return { x: targetX, y: targetY, scytheX, scytheY };
}

function buildAppleScript({ scytheX, scytheY, areaX, areaY, areaW, areaH }) {
  return `
set bundleId to "${GEMINI_BUNDLE_ID}"
set scytheX to ${Math.round(scytheX)}
set scytheY to ${Math.round(scytheY)}
set areaLeft to ${Math.round(areaX)}
set areaTop to ${Math.round(areaY)}
set areaRight to ${Math.round(areaX + areaW)}
set areaBottom to ${Math.round(areaY + areaH)}
set edgeMargin to 12

tell application "System Events"
  set geminiRunning to exists (first application process whose bundle identifier is bundleId)
end tell

if not geminiRunning then
  try
    launch application id bundleId
    delay 0.5
  end try
end if

tell application "System Events"
  -- Trigger Option + Space to open the desktop Gemini suggestion panel
  key code 49 using {option down}
end tell

set positioned to false
set outInfo to "NO_WINDOW"

repeat 25 times
  delay 0.06
  tell application "System Events"
    if exists (first application process whose bundle identifier is bundleId) then
      set gProc to first application process whose bundle identifier is bundleId
      try
        set winCount to count of windows of gProc
        if winCount > 0 then
          set targetWin to window 1 of gProc
          set winSize to size of targetWin
          set panelW to item 1 of winSize
          set panelH to item 2 of winSize

          if (scytheX + panelW) <= (areaRight - edgeMargin) then
            set targetX to scytheX
          else
            set targetX to scytheX - panelW + 24
          end if

          set targetY to scytheY - (round (panelH * 0.28))

          set maxX to areaRight - panelW - edgeMargin
          if maxX < (areaLeft + edgeMargin) then set maxX to (areaLeft + edgeMargin)
          if targetX < (areaLeft + edgeMargin) then set targetX to (areaLeft + edgeMargin)
          if targetX > maxX then set targetX to maxX

          set maxY to areaBottom - panelH - edgeMargin
          if maxY < (areaTop + edgeMargin) then set maxY to (areaTop + edgeMargin)
          if targetY < (areaTop + edgeMargin) then set targetY to (areaTop + edgeMargin)
          if targetY > maxY then set targetY to maxY

          set position of targetWin to {targetX, targetY}
          set outInfo to "OK:" & targetX & "," & targetY & "," & panelW & "," & panelH
          set positioned to true
          exit repeat
        end if
      end try
    end if
  end tell
end repeat

return outInfo
`;
}

let inFlight = false;

function summonGeminiAtScythe({ petBounds, workArea }) {
  if (process.platform !== 'darwin') {
    return Promise.resolve({
      ok: false,
      reason: 'unsupported_platform',
      message: '当前仅支持 macOS 桌面版 Gemini 面板定位',
    });
  }
  if (inFlight) {
    return Promise.resolve({
      ok: false,
      reason: 'busy',
      message: '正在呼出 Gemini 面板',
    });
  }

  inFlight = true;
  const scytheX = Math.round(petBounds.x + petBounds.width * SCYTHE_ANCHOR_RATIO.x);
  const scytheY = Math.round(petBounds.y + petBounds.height * SCYTHE_ANCHOR_RATIO.y);
  const script = buildAppleScript({
    scytheX,
    scytheY,
    areaX: workArea.x,
    areaY: workArea.y,
    areaW: workArea.width,
    areaH: workArea.height,
  });

  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 5000 }, (err, stdout, stderr) => {
      inFlight = false;
      if (err) {
        const raw = `${stderr || ''} ${err.message || ''}`.toLowerCase();
        const isAccessibility =
          raw.includes('assistive') ||
          raw.includes('1719') ||
          raw.includes('25211') ||
          raw.includes('not allowed') ||
          raw.includes('permission');
        resolve({
          ok: false,
          reason: isAccessibility ? 'accessibility_required' : 'script_error',
          message: isAccessibility
            ? '请在系统设置 → 隐私与安全性 → 辅助功能 中授权后重试'
            : `呼出 Gemini 面板失败: ${err.message}`,
        });
        return;
      }

      const out = String(stdout || '').trim();
      if (out.startsWith('OK:')) {
        const [x, y, w, h] = out.slice(3).split(',').map(Number);
        resolve({
          ok: true,
          positioned: true,
          bounds: { x, y, width: w, height: h },
          message: '已在镰刀处打开 Gemini 建议面板',
        });
        return;
      }

      resolve({
        ok: true,
        positioned: false,
        reason: 'window_not_found',
        message: '已触发 Option+空格，未检测到可移动的 Gemini 窗口',
      });
    });
  });
}

module.exports = {
  GEMINI_BUNDLE_ID,
  SCYTHE_ANCHOR_RATIO,
  computeScythePanelPosition,
  summonGeminiAtScythe,
};
