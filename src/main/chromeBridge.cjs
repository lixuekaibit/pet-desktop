const { execFile } = require('node:child_process');

const CHROME_BUNDLE_ID = 'com.google.Chrome';

function buildChromeAppleScript() {
  return `
set bundleId to "${CHROME_BUNDLE_ID}"
tell application "System Events"
  set wasRunning to exists (first application process whose bundle identifier is bundleId)
end tell
tell application id bundleId
  reopen
  activate
end tell
if wasRunning then
  return "SHOWN"
else
  return "OPENED"
end if
`;
}

let inFlight = false;

function openOrShowChrome() {
  if (process.platform !== 'darwin') {
    return Promise.resolve({
      ok: false,
      reason: 'unsupported_platform',
      message: '当前仅支持 macOS 打开或展示 Chrome',
    });
  }
  if (inFlight) {
    return Promise.resolve({
      ok: false,
      reason: 'busy',
      message: '正在打开 Chrome',
    });
  }

  inFlight = true;
  const script = buildChromeAppleScript();

  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 6000 }, (err, stdout, stderr) => {
      inFlight = false;
      if (err) {
        const detail = String(stderr || err.message || 'unknown error').trim();
        resolve({
          ok: false,
          reason: 'script_error',
          message: `打开 Chrome 失败: ${detail}`,
        });
        return;
      }

      const out = String(stdout || '').trim();
      const alreadyRunning = out === 'SHOWN';
      resolve({
        ok: true,
        alreadyRunning,
        message: alreadyRunning ? '已展示 Chrome' : '已打开 Chrome',
      });
    });
  });
}

module.exports = {
  CHROME_BUNDLE_ID,
  buildChromeAppleScript,
  openOrShowChrome,
};
