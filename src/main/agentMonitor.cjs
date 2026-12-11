const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const AGENT_LABELS = {
  agy: 'Antigravity',
  antigravity: 'Antigravity',
  'gemini-cli': 'Gemini CLI',
  gemini: 'Gemini CLI',
};

const VALID_EVENT_TYPES = new Set(['approval_required', 'completed', 'failed']);

const APPROVAL_STATUS_RE = /^(waiting|waiting_for_approval|waiting_for_confirmation|awaiting_approval|awaiting_user|pending_approval|needs_approval|confirming|requires_approval)$/i;
const RUNNING_TOOL_STATUS_RE = /^(executing|running|scheduled|validating|in_progress|pending)$/i;

const AGY_SURFACING_RE = /Surfacing tool confirmation:\s*"([^"]+)"\s+at step\s+(\d+)/i;
const AGY_RESPONDING_RE = /Responding to tool confirmation:.*?stepIdx=(\d+)/i;
const AGY_CONFIRM_DONE_RE = /Tool confirmation for conversation\s+([a-f0-9-]+)\s+step\s+(\d+)/i;
const AGY_CONV_ID_RE = /(?:convID=|conversation\s+)([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i;

function parseAgyCliLogLine(line) {
  if (!line || typeof line !== 'string') return null;

  const convMatch = line.match(AGY_CONV_ID_RE);
  const convId = convMatch ? convMatch[1] : '';

  const surfMatch = line.match(AGY_SURFACING_RE);
  if (surfMatch) {
    return {
      kind: 'surfacing',
      toolName: surfMatch[1],
      stepIdx: Number(surfMatch[2]),
      convId,
    };
  }

  const respMatch = line.match(AGY_RESPONDING_RE);
  if (respMatch) {
    return {
      kind: 'resolved',
      stepIdx: Number(respMatch[1]),
      convId,
    };
  }

  const doneMatch = line.match(AGY_CONFIRM_DONE_RE);
  if (doneMatch) {
    return {
      kind: 'resolved',
      stepIdx: Number(doneMatch[2]),
      convId: doneMatch[1] || convId,
    };
  }

  if (convId) {
    return { kind: 'context', convId };
  }

  return null;
}

function normalizeAgentId(agent) {
  const raw = String(agent || 'custom').trim().toLowerCase();
  if (raw === 'antigravity' || raw === 'agy') return 'agy';
  if (raw === 'gemini-cli' || raw === 'gemini_cli' || raw === 'gemini') return 'gemini-cli';
  return raw || 'custom';
}

function getAgentLabel(agent) {
  const normalized = normalizeAgentId(agent);
  return AGENT_LABELS[normalized] || String(agent || 'Local Agent');
}

function cleanSnippet(text, maxLen = 96) {
  if (!text) return '';
  const str = typeof text === 'string'
    ? text
    : Array.isArray(text)
      ? text.map((part) => (typeof part === 'string' ? part : part && part.text ? part.text : '')).join(' ')
      : String(text);
  const singleLine = str
    .replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi, '$1')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function argIndicatesTrue(args, key) {
  if (!args || typeof args !== 'object') return false;
  const val = args[key];
  if (val === true) return true;
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/^"|"$/g, '').toLowerCase();
    return cleaned === 'true';
  }
  return false;
}

function extractNestedApprovalFlag(args) {
  if (!args || typeof args !== 'object') return false;
  if (argIndicatesTrue(args, 'BypassSandbox') || argIndicatesTrue(args, 'RequestFeedback')) {
    return true;
  }
  const meta = args.ArtifactMetadata;
  if (meta && typeof meta === 'object' && argIndicatesTrue(meta, 'RequestFeedback')) {
    return true;
  }
  if (typeof meta === 'string' && /"RequestFeedback"\s*:\s*true/i.test(meta)) {
    return true;
  }
  return false;
}

function classifyAgyEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const type = String(entry.type || '');
  const status = String(entry.status || '');
  const stepIndex = Number.isFinite(entry.step_index) ? entry.step_index : -1;

  if (type === 'USER_INPUT') {
    return {
      kind: 'user_input',
      stepIndex,
      title: cleanSnippet(entry.content, 48),
    };
  }

  if (APPROVAL_STATUS_RE.test(status)) {
    return {
      kind: 'alert',
      eventType: 'approval_required',
      stepIndex,
      summary: cleanSnippet(entry.content, 96) || '等待你的审批或确认',
      dedupToken: `step-${stepIndex}-status`,
    };
  }

  if (type === 'PLANNER_RESPONSE') {
    const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];

    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const toolName = String(tc.name || '');
      if (toolName === 'ask_question') {
        return {
          kind: 'alert',
          eventType: 'approval_required',
          stepIndex,
          summary: '助手发起了交互提问，等待你确认',
          dedupToken: `step-${stepIndex}-ask`,
        };
      }
      if ((toolName === 'write_file' || toolName === 'edit_file') && extractNestedApprovalFlag(tc.args)) {
        return {
          kind: 'alert',
          eventType: 'approval_required',
          needsGrace: true,
          stepIndex,
          summary: '生成了需确认的文档或计划，等待审批',
          dedupToken: `step-${stepIndex}-${toolName}`,
        };
      }
    }

    if (status === 'ERROR' || status === 'FAILED') {
      return {
        kind: 'alert',
        eventType: 'failed',
        stepIndex,
        summary: cleanSnippet(entry.content, 96) || '任务执行异常中断',
        dedupToken: `step-${stepIndex}-failed`,
      };
    }

    if (status === 'DONE' && toolCalls.length === 0 && entry.content) {
      return {
        kind: 'alert',
        eventType: 'completed',
        stepIndex,
        summary: cleanSnippet(entry.content, 96) || '当前轮次任务已完成',
        dedupToken: `step-${stepIndex}-done`,
      };
    }
  }

  return null;
}

function classifyGeminiCliSession(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages) || data.messages.length === 0) {
    return null;
  }

  const messages = data.messages;
  let lastUserTitle = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && (msg.type === 'user' || msg.role === 'user')) {
      lastUserTitle = cleanSnippet(msg.content || msg.text, 48);
      if (lastUserTitle) break;
    }
  }

  const lastMsg = messages[messages.length - 1];
  if (!lastMsg || typeof lastMsg !== 'object') return null;

  const msgId = String(lastMsg.id || `idx-${messages.length - 1}`);
  const msgType = String(lastMsg.type || lastMsg.role || '').toLowerCase();

  if (msgType === 'error') {
    return {
      eventType: 'failed',
      title: lastUserTitle || 'Gemini CLI 任务',
      summary: cleanSnippet(lastMsg.content || lastMsg.text, 96) || '执行出错',
      dedupToken: `${msgId}-error`,
    };
  }

  if (msgType === 'gemini' || msgType === 'model' || msgType === 'assistant') {
    const toolCalls = Array.isArray(lastMsg.toolCalls)
      ? lastMsg.toolCalls
      : Array.isArray(lastMsg.tool_calls)
        ? lastMsg.tool_calls
        : [];

    for (const tc of toolCalls) {
      if (!tc || typeof tc !== 'object') continue;
      const tcStatus = String(tc.status || '');
      if (APPROVAL_STATUS_RE.test(tcStatus)) {
        const toolName = tc.name || tc.displayName || '工具调用';
        return {
          eventType: 'approval_required',
          title: lastUserTitle || 'Gemini CLI 任务',
          summary: `工具 ${toolName} 等待审批确认`,
          dedupToken: `${msgId}-tc-${tc.id || toolName}-approval`,
        };
      }
    }

    const hasRunningTools = toolCalls.some((tc) => tc && RUNNING_TOOL_STATUS_RE.test(String(tc.status || '')));
    if (hasRunningTools) return null;

    const text = cleanSnippet(lastMsg.content || lastMsg.text, 96);
    if (text || toolCalls.length > 0) {
      return {
        eventType: 'completed',
        title: lastUserTitle || 'Gemini CLI 任务',
        summary: text || 'Gemini CLI 任务已完成',
        dedupToken: `${msgId}-completed-${toolCalls.length}`,
      };
    }
  }

  return null;
}

const DEFAULT_IDE_BUNDLE_IDS = {
  agy: [
    'com.google.antigravity',
    'com.microsoft.VSCode',
    'com.microsoft.VSCodeInsiders',
    'com.todesktop.230313mzl4w4u92', // Cursor
    'com.exafunction.windsurf',
    'dev.zed.Zed',
    'dev.warp.Warp-Stable',
    'com.googlecode.iterm2',
    'com.mitchellh.ghostty',
    'com.github.wez.wezterm',
    'net.kovidgoyal.kitty',
    'org.alacritty',
    'com.apple.Terminal',
  ],
  'gemini-cli': [
    'com.microsoft.VSCode',
    'com.microsoft.VSCodeInsiders',
    'dev.warp.Warp-Stable',
    'com.googlecode.iterm2',
    'com.mitchellh.ghostty',
    'com.github.wez.wezterm',
    'net.kovidgoyal.kitty',
    'org.alacritty',
    'com.apple.Terminal',
    'com.todesktop.230313mzl4w4u92',
    'com.exafunction.windsurf',
    'dev.zed.Zed',
    'com.google.antigravity',
  ],
};

function sanitizeAppName(name) {
  if (!name || typeof name !== 'string') return '';
  const cleaned = name.replace(/[^a-zA-Z0-9 ._-]/g, '').trim();
  return cleaned.slice(0, 64);
}

function buildFocusAgentAppleScript({ agent = 'agy', targetApp = '' } = {}) {
  const safeTarget = sanitizeAppName(targetApp);
  const normalized = normalizeAgentId(agent);

  const bundleIds = [
    ...(safeTarget && safeTarget.includes('.') ? [safeTarget] : []),
    ...(DEFAULT_IDE_BUNDLE_IDS[normalized] || DEFAULT_IDE_BUNDLE_IDS.agy),
  ];
  const uniqueBundles = [...new Set(bundleIds)];
  const bundleListLiteral = uniqueBundles.map((id) => `"${id}"`).join(', ');

  const appNames = [
    ...(safeTarget && !safeTarget.includes('.') ? [safeTarget] : []),
    'Antigravity',
    'Code',
    'Cursor',
    'Windsurf',
    'Zed',
    'Warp',
    'iTerm2',
    'Ghostty',
    'WezTerm',
    'Terminal',
  ];
  const uniqueNames = [...new Set(appNames)];
  const nameListLiteral = uniqueNames.map((n) => `"${n}"`).join(', ');

  return `
set bundleCandidates to {${bundleListLiteral}}
set nameCandidates to {${nameListLiteral}}

repeat with bid in bundleCandidates
  set bidText to (bid as text)
  tell application "System Events"
    set isRunning to exists (first application process whose bundle identifier is bidText)
  end tell
  if isRunning then
    tell application id bidText
      try
        reopen
      end try
      activate
    end tell
    return bidText
  end if
end repeat

tell application "System Events"
  set runningApps to name of every application process
end tell
repeat with appName in nameCandidates
  set nameText to (appName as text)
  if runningApps contains nameText then
    tell application nameText to activate
    return nameText
  end if
end repeat

return "NONE"
`;
}

function focusAgentApp({ agent = 'agy', targetApp = '' } = {}) {
  if (process.platform !== 'darwin') {
    return Promise.resolve({
      ok: false,
      reason: 'unsupported_platform',
      message: '当前仅支持 macOS 切换应用窗口',
    });
  }

  const script = buildFocusAgentAppleScript({ agent, targetApp });
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 5000 }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          reason: 'script_error',
          message: String(stderr || err.message || '切换应用失败').trim(),
        });
        return;
      }
      const activated = String(stdout || '').trim();
      if (!activated || activated === 'NONE') {
        resolve({
          ok: false,
          reason: 'not_found',
          message: '未找到正在运行的终端或 IDE 窗口',
        });
        return;
      }
      resolve({
        ok: true,
        app: activated,
        message: `已切换到 ${activated}`,
      });
    });
  });
}

class AgentMonitor {
  constructor({
    onAlert,
    onResolve,
    pollIntervalMs = 2000,
    activeWindowMs = 15 * 60 * 1000,
    cooldownMs = 4000,
    approvalGraceMs = 3500,
    agyBrainDirs,
    agyLogDirs,
    geminiTmpDir,
    nowFn = () => Date.now(),
  } = {}) {
    this.onAlert = typeof onAlert === 'function' ? onAlert : () => {};
    this.onResolve = typeof onResolve === 'function' ? onResolve : () => {};
    this.pollIntervalMs = pollIntervalMs;
    this.activeWindowMs = activeWindowMs;
    this.cooldownMs = cooldownMs;
    this.approvalGraceMs = approvalGraceMs;
    this.nowFn = nowFn;

    const home = os.homedir();
    this.agyBrainDirs = Array.isArray(agyBrainDirs)
      ? agyBrainDirs
      : [
          path.join(home, '.gemini', 'antigravity-cli', 'brain'),
          path.join(home, '.gemini', 'antigravity', 'brain'),
          path.join(home, '.gemini', 'antigravity-ide', 'brain'),
        ];
    this.agyLogDirs = Array.isArray(agyLogDirs)
      ? agyLogDirs
      : [
          path.join(home, '.gemini', 'antigravity-cli', 'log'),
          path.join(home, '.gemini', 'antigravity', 'log'),
          path.join(home, '.gemini', 'antigravity-ide', 'log'),
        ];
    this.geminiTmpDir = typeof geminiTmpDir === 'string'
      ? geminiTmpDir
      : path.join(home, '.gemini', 'tmp');

    this.enabled = true;
    this.timer = null;
    this.primed = false;

    // File tracking maps
    this.agyStates = new Map();
    this.agyLogStates = new Map();
    this.agyTitles = new Map();
    this.geminiStates = new Map();

    // Dedup & history
    this.seenTokens = new Map();
    this.cooldowns = new Map();
    this.recentAlerts = [];
    this.alertSeq = 0;
  }

  start() {
    if (this.timer) return;
    this.scan({ prime: !this.primed });
    this.primed = true;
    this.timer = setInterval(() => {
      if (this.enabled) {
        this.scan({ prime: false });
      }
    }, this.pollIntervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (this.enabled && !this.primed) {
      this.scan({ prime: true });
      this.primed = true;
    }
  }

  getStatus() {
    return {
      enabled: this.enabled,
      watchedAgySessions: this.agyStates.size,
      watchedGeminiSessions: this.geminiStates.size,
      recentAlerts: this.recentAlerts.slice(0, 10),
    };
  }

  ingestEvent(raw = {}, { bypassEnabled = false } = {}) {
    if (!this.enabled && !bypassEnabled) {
      return { accepted: false, reason: 'disabled' };
    }

    const eventType = String(raw.eventType || raw.type || '').trim().toLowerCase();
    if (!VALID_EVENT_TYPES.has(eventType)) {
      return { accepted: false, reason: 'invalid_event_type' };
    }

    const agent = normalizeAgentId(raw.agent);
    const sessionId = String(raw.sessionId || raw.conversationId || 'default');
    const now = this.nowFn();
    const dedupToken = raw.dedupToken ? String(raw.dedupToken) : '';

    if (dedupToken) {
      const tokenKey = `${agent}:${sessionId}:${dedupToken}`;
      if (this.seenTokens.has(tokenKey)) {
        return { accepted: false, reason: 'duplicate_token' };
      }
      this.seenTokens.set(tokenKey, now);
    }

    const cooldownKey = `${agent}:${sessionId}:${eventType}`;
    const lastFired = this.cooldowns.get(cooldownKey) || 0;
    if (!raw.force && now - lastFired < this.cooldownMs) {
      return { accepted: false, reason: 'cooldown' };
    }
    this.cooldowns.set(cooldownKey, now);

    // Prune old dedup entries occasionally
    if (this.seenTokens.size > 400) {
      const cutoff = now - 30 * 60 * 1000;
      for (const [k, ts] of this.seenTokens.entries()) {
        if (ts < cutoff) this.seenTokens.delete(k);
      }
    }

    const alert = {
      id: `agent-alert-${now}-${++this.alertSeq}`,
      agent,
      agentLabel: raw.agentLabel || getAgentLabel(agent),
      eventType,
      sessionId,
      title: cleanSnippet(raw.title, 48) || `${getAgentLabel(agent)} 任务`,
      summary:
        cleanSnippet(raw.summary || raw.message, 96) ||
        (eventType === 'approval_required'
          ? '需要你的审批确认'
          : eventType === 'failed'
            ? '任务执行失败'
            : '任务已完成'),
      targetApp: sanitizeAppName(raw.targetApp || ''),
      source: raw.source || 'api',
      timestamp: typeof raw.timestamp === 'number' ? raw.timestamp : now,
    };

    this.recentAlerts.unshift(alert);
    if (this.recentAlerts.length > 25) {
      this.recentAlerts.length = 25;
    }

    this.onAlert(alert);
    return { accepted: true, alert };
  }

  scan({ prime = false } = {}) {
    this._scanAgyDirs({ prime });
    this._scanAgyCliLogs({ prime });
    this._scanGeminiCliDir({ prime });
  }

  _scanAgyCliLogs({ prime = false } = {}) {
    const now = this.nowFn();
    for (const logDir of this.agyLogDirs) {
      let entries;
      try {
        entries = fs.readdirSync(logDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dirent of entries) {
        if (!dirent.isFile() || !/^cli-.*\.log$/i.test(dirent.name)) continue;
        const fullPath = path.join(logDir, dirent.name);

        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }

        if (!prime && now - stat.mtimeMs > this.activeWindowMs && !this.agyLogStates.has(fullPath)) {
          continue;
        }
        if (prime && now - stat.mtimeMs > this.activeWindowMs) {
          continue;
        }

        const prev = this.agyLogStates.get(fullPath);
        if (prev && stat.size === prev.size && stat.mtimeMs === prev.mtimeMs) {
          continue;
        }

        this._inspectAgyCliLog(fullPath, dirent.name, stat, { prime });
      }
    }
  }

  _inspectAgyCliLog(filePath, fileName, stat, { prime = false } = {}) {
    const prev = this.agyLogStates.get(filePath) || {
      offset: 0,
      size: 0,
      mtimeMs: 0,
      convId: '',
      activeSteps: new Map(),
    };

    const startOffset = stat.size < prev.offset ? 0 : prev.offset;
    const readLen = stat.size - startOffset;
    if (readLen <= 0) {
      prev.size = stat.size;
      prev.mtimeMs = stat.mtimeMs;
      this.agyLogStates.set(filePath, prev);
      return;
    }

    let chunk = '';
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        const effectiveStart = prime && readLen > 65536 ? stat.size - 65536 : startOffset;
        const effectiveLen = stat.size - effectiveStart;
        const buf = Buffer.alloc(effectiveLen);
        const bytesRead = fs.readSync(fd, buf, 0, effectiveLen, effectiveStart);
        chunk = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }

    const lines = chunk.split('\n');
    const trailingPartial = chunk.endsWith('\n') ? '' : lines.pop() || '';
    const consumedBytes = Buffer.byteLength(chunk, 'utf8') - Buffer.byteLength(trailingPartial, 'utf8');
    const nextOffset = prime && readLen > 65536
      ? stat.size - Buffer.byteLength(trailingPartial, 'utf8')
      : startOffset + consumedBytes;

    const surfacedInChunk = new Map();
    const resolvedInChunk = new Set();

    for (const line of lines) {
      const parsed = parseAgyCliLogLine(line);
      if (!parsed) continue;
      if (parsed.convId) {
        prev.convId = parsed.convId;
      }

      if (parsed.kind === 'surfacing') {
        surfacedInChunk.set(parsed.stepIdx, parsed);
        resolvedInChunk.delete(parsed.stepIdx);
      } else if (parsed.kind === 'resolved') {
        surfacedInChunk.delete(parsed.stepIdx);
        resolvedInChunk.add(parsed.stepIdx);
      }
    }

    prev.offset = nextOffset;
    prev.size = stat.size;
    prev.mtimeMs = stat.mtimeMs;
    this.agyLogStates.set(filePath, prev);

    if (prime) return;

    for (const stepIdx of resolvedInChunk) {
      const activeAlertId = prev.activeSteps.get(stepIdx);
      if (activeAlertId) {
        prev.activeSteps.delete(stepIdx);
        this.onResolve({
          id: activeAlertId,
          agent: 'agy',
          sessionId: prev.convId || fileName,
          eventType: 'approval_required',
        });
      }
    }

    for (const [stepIdx, info] of surfacedInChunk.entries()) {
      const sessionId = info.convId || prev.convId || fileName;
      const title = (sessionId && this.agyTitles.get(sessionId)) || 'Antigravity 审批确认';
      const res = this.ingestEvent({
        agent: 'agy',
        sessionId,
        eventType: 'approval_required',
        title,
        summary: `工具 ${info.toolName} (步骤 ${stepIdx}) 等待你的审批确认`,
        dedupToken: `cli-confirm-${fileName}-step-${stepIdx}`,
        source: 'watcher',
      });
      if (res && res.accepted && res.alert) {
        prev.activeSteps.set(stepIdx, res.alert.id);
      }
    }
  }

  _scanAgyDirs({ prime = false } = {}) {
    const now = this.nowFn();
    for (const baseDir of this.agyBrainDirs) {
      let entries;
      try {
        entries = fs.readdirSync(baseDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const dirent of entries) {
        if (!dirent.isDirectory()) continue;
        const sessionId = dirent.name;
        const transcriptPath = path.join(baseDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl');

        let stat;
        try {
          stat = fs.statSync(transcriptPath);
        } catch {
          continue;
        }

        if (!prime && now - stat.mtimeMs > this.activeWindowMs && !this.agyStates.has(transcriptPath)) {
          continue;
        }

        const prev = this.agyStates.get(transcriptPath);
        if (prev && stat.size === prev.size && stat.mtimeMs === prev.mtimeMs) {
          if (!prime && prev.pendingApproval) {
            this._flushPendingAgyApproval(prev, sessionId, now);
          }
          continue;
        }

        this._inspectAgyTranscript(transcriptPath, sessionId, stat, { prime });
      }
    }
  }

  _flushPendingAgyApproval(state, sessionId, now) {
    const pending = state.pendingApproval;
    if (!pending) return;
    if (now - pending.detectedAt < this.approvalGraceMs) return;

    state.pendingApproval = null;
    this.ingestEvent({
      agent: 'agy',
      sessionId,
      eventType: pending.eventType,
      title: state.lastTitle || 'Antigravity 会话',
      summary: pending.summary,
      dedupToken: pending.dedupToken,
      source: 'watcher',
    });
  }

  _inspectAgyTranscript(filePath, sessionId, stat, { prime = false } = {}) {
    const prev = this.agyStates.get(filePath) || {
      offset: 0,
      size: 0,
      mtimeMs: 0,
      lastTitle: '',
      lastStepIndex: -1,
      pendingApproval: null,
    };

    const startOffset = stat.size < prev.offset ? 0 : prev.offset;
    const readLen = stat.size - startOffset;
    if (readLen <= 0) {
      prev.size = stat.size;
      prev.mtimeMs = stat.mtimeMs;
      this.agyStates.set(filePath, prev);
      return;
    }

    let chunk = '';
    try {
      const fd = fs.openSync(filePath, 'r');
      try {
        // On prime with huge file, read only the last 64KB to find the latest title & step
        const effectiveStart = prime && readLen > 65536 ? stat.size - 65536 : startOffset;
        const effectiveLen = stat.size - effectiveStart;
        const buf = Buffer.alloc(effectiveLen);
        const bytesRead = fs.readSync(fd, buf, 0, effectiveLen, effectiveStart);
        chunk = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }

    const lines = chunk.split('\n');
    // Keep track of incomplete trailing line by not advancing offset past it
    const trailingPartial = chunk.endsWith('\n') ? '' : lines.pop() || '';
    const consumedBytes = Buffer.byteLength(chunk, 'utf8') - Buffer.byteLength(trailingPartial, 'utf8');
    const nextOffset = prime && readLen > 65536 ? stat.size - Buffer.byteLength(trailingPartial, 'utf8') : startOffset + consumedBytes;

    const now = this.nowFn();
    let immediateAlert = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }

      const stepIndex = Number.isFinite(parsed.step_index) ? parsed.step_index : -1;
      if (stepIndex > prev.lastStepIndex) {
        prev.lastStepIndex = stepIndex;
        // Any subsequent step means a previously pending heuristic approval has moved on
        if (prev.pendingApproval && stepIndex > prev.pendingApproval.stepIndex) {
          prev.pendingApproval = null;
        }
        if (immediateAlert && immediateAlert.eventType === 'approval_required' && stepIndex > immediateAlert.stepIndex) {
          immediateAlert = null;
        }
      }

      const classified = classifyAgyEntry(parsed);
      if (!classified) continue;

      if (classified.kind === 'user_input' && classified.title) {
        prev.lastTitle = classified.title;
        this.agyTitles.set(sessionId, classified.title);
      } else if (classified.kind === 'alert') {
        if (classified.needsGrace && !prime) {
          prev.pendingApproval = {
            ...classified,
            detectedAt: now,
          };
        } else {
          prev.pendingApproval = null;
          immediateAlert = classified;
        }
      }
    }

    prev.offset = nextOffset;
    prev.size = stat.size;
    prev.mtimeMs = stat.mtimeMs;
    this.agyStates.set(filePath, prev);

    if (prime) {
      prev.pendingApproval = null;
      return;
    }

    if (immediateAlert) {
      this.ingestEvent({
        agent: 'agy',
        sessionId,
        eventType: immediateAlert.eventType,
        title: prev.lastTitle || 'Antigravity 会话',
        summary: immediateAlert.summary,
        dedupToken: immediateAlert.dedupToken,
        source: 'watcher',
      });
    } else if (prev.pendingApproval) {
      this._flushPendingAgyApproval(prev, sessionId, now);
    }
  }

  _scanGeminiCliDir({ prime = false } = {}) {
    const now = this.nowFn();
    let projectDirs;
    try {
      projectDirs = fs.readdirSync(this.geminiTmpDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const proj of projectDirs) {
      if (!proj.isDirectory()) continue;
      const chatsDir = path.join(this.geminiTmpDir, proj.name, 'chats');
      let files;
      try {
        files = fs.readdirSync(chatsDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.json')) continue;
        const fullPath = path.join(chatsDir, file.name);

        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }

        if (!prime && now - stat.mtimeMs > this.activeWindowMs && !this.geminiStates.has(fullPath)) {
          continue;
        }

        const prev = this.geminiStates.get(fullPath);
        if (prev && stat.mtimeMs === prev.mtimeMs && stat.size === prev.size) {
          continue;
        }

        let data;
        try {
          data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        } catch {
          continue;
        }

        const classified = classifyGeminiCliSession(data);
        const token = classified ? classified.dedupToken : '';
        const sessionId = String((data && data.sessionId) || file.name.replace(/\.json$/, ''));

        this.geminiStates.set(fullPath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          lastToken: token,
        });

        if (!prime && classified && (!prev || prev.lastToken !== token)) {
          this.ingestEvent({
            agent: 'gemini-cli',
            sessionId,
            eventType: classified.eventType,
            title: classified.title,
            summary: classified.summary,
            dedupToken: classified.dedupToken,
            source: 'watcher',
          });
        }
      }
    }
  }
}

module.exports = {
  AgentMonitor,
  normalizeAgentId,
  getAgentLabel,
  classifyAgyEntry,
  classifyGeminiCliSession,
  parseAgyCliLogLine,
  buildFocusAgentAppleScript,
  focusAgentApp,
};
