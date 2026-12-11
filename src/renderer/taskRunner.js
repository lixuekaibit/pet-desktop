/**
 * Pluggable Task Executor
 * Supports:
 * 1. Built-in demo mode (simulates multi-step task so user immediately sees the lantern-playing animation)
 * 2. Configurable OpenAI-compatible chat completions endpoint (saved in localStorage)
 * 3. External agent synchronization via local HTTP/WebSocket API
 */

const STORAGE_KEY = 'pet_desktop_llm_config';

export class TaskRunner {
  constructor({ stateMachine, onStatus }) {
    this.stateMachine = stateMachine;
    this.onStatus = onStatus || (() => {});
    this.config = this.loadConfig();
  }

  loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch {
      // Ignore storage errors
    }
    return {
      mode: 'demo', // 'demo' | 'openai'
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-4o-mini',
    };
  }

  saveConfig(next) {
    this.config = { ...this.config, ...next };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.config));
    } catch {
      // Ignore
    }
  }

  async runTask(prompt) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) return;

    const taskId = `local-${Date.now()}`;
    this.stateMachine.startTask(taskId, cleanPrompt);
    this.onStatus({ phase: 'running', taskId, text: `正在处理：${cleanPrompt}` });

    try {
      let reply = '';
      if (this.config.mode === 'openai' && this.config.apiKey) {
        reply = await this._runOpenAI(cleanPrompt);
      } else {
        reply = await this._runDemo(cleanPrompt);
      }
      this.stateMachine.completeTask(taskId, { failed: false });
      this.onStatus({ phase: 'done', taskId, text: reply });
    } catch (err) {
      this.stateMachine.completeTask(taskId, { failed: true });
      this.onStatus({ phase: 'error', taskId, text: `任务失败：${err.message}` });
    }
  }

  async _runDemo(prompt) {
    await new Promise((r) => setTimeout(r, 3400));
    return `已完成「${prompt}」。灯笼已收回，随时待命。`;
  }

  async _runOpenAI(prompt) {
    const endpoint = `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model || 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: '你是一位温柔灵动的桌面古风助手，回答简洁清晰，控制在 80 字以内。',
          },
          { role: 'user', content: prompt },
        ],
        max_tokens: 180,
      }),
    });

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();
    return data.choices?.[0]?.message?.content?.trim() || '任务已完成。';
  }
}
