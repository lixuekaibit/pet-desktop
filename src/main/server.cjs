const http = require('node:http');
const { WebSocketServer } = require('ws');

function createLocalServer({ port = 17890, onEvent, onAgentEvent, getAgentStatus }) {
  const clients = new Set();

  const broadcast = (payload) => {
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        ws.send(raw);
      }
    }
  };

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);

    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'pet-desktop', port, wsClients: clients.size }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/agent/status') {
      const status = typeof getAgentStatus === 'function' ? getAgentStatus() : { enabled: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...status }));
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 65536) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
          req.destroy();
        }
      });

      req.on('end', () => {
        let data = {};
        try {
          data = body ? JSON.parse(body) : {};
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON' }));
          return;
        }

        if (url.pathname === '/api/expression') {
          const evt = {
            type: 'expression',
            expression: data.expression || 'idle',
            durationMs: typeof data.durationMs === 'number' ? data.durationMs : undefined,
            source: data.source || 'api',
            timestamp: Date.now(),
          };
          onEvent(evt);
          broadcast(evt);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, event: evt }));
          return;
        }

        if (url.pathname === '/api/camera/emotion') {
          const evt = {
            type: 'camera_emotion',
            emotion: data.emotion || 'neutral',
            confidence: typeof data.confidence === 'number' ? data.confidence : 0.9,
            provider: data.provider || 'http-camera',
            timestamp: data.timestamp || Date.now(),
          };
          onEvent(evt);
          broadcast(evt);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, event: evt }));
          return;
        }

        if (url.pathname === '/api/task') {
          const evt = {
            type: 'task',
            action: data.action || 'start', // start | progress | complete | fail
            taskId: data.taskId || `ext-${Date.now()}`,
            label: data.label || '',
            result: data.result || '',
            timestamp: Date.now(),
          };
          onEvent(evt);
          broadcast(evt);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, event: evt }));
          return;
        }

        if (url.pathname === '/api/agent/event') {
          const payload = {
            agent: data.agent || 'custom',
            agentLabel: data.agentLabel,
            eventType: data.eventType || data.event || data.status || 'completed',
            sessionId: data.sessionId || data.conversationId,
            title: data.title || '',
            summary: data.summary || data.message || '',
            targetApp: data.targetApp || '',
            dedupToken: data.dedupToken || '',
            force: Boolean(data.force),
            source: data.source || 'api',
            timestamp: typeof data.timestamp === 'number' ? data.timestamp : Date.now(),
          };
          if (typeof onAgentEvent === 'function') {
            const result = onAgentEvent(payload);
            const code = result && result.reason === 'invalid_event_type' ? 400 : 200;
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: code === 200, ...result }));
          } else {
            const evt = { type: 'agent_alert', ...payload };
            onEvent(evt);
            broadcast(evt);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, accepted: true, alert: evt }));
          }
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  const wss = new WebSocketServer({ server, path: '/events' });
  wss.on('connection', (ws) => {
    clients.add(ws);
    ws.send(JSON.stringify({ type: 'connected', port, timestamp: Date.now() }));

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg && msg.type) {
          msg.timestamp = msg.timestamp || Date.now();
          if (msg.type === 'agent_event' && typeof onAgentEvent === 'function') {
            onAgentEvent({ ...msg, source: msg.source || 'ws' });
          } else {
            onEvent(msg);
          }
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve({
            port: addr.port,
            broadcast,
            close: () => {
              wss.close();
              server.close();
            },
          });
        });
      } else {
        reject(err);
      }
    });

    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        broadcast,
        close: () => {
          wss.close();
          server.close();
        },
      });
    });
  });
}

module.exports = { createLocalServer };
