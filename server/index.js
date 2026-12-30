const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const { detectAgyBinary } = require('../desktop/config');

const app = express();
const server = http.createServer(app);

const AGY_BIN = detectAgyBinary();
const PORT = process.env.PORT || 3939;
const HOST = '127.0.0.1';
const WS_TOKEN = crypto.randomBytes(32).toString('hex');
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d+)?$/i;

function isAllowedUpgrade(req) {
  const host = String(req.headers.host || '');
  if (!LOCAL_HOST_RE.test(host)) return false;
  if (String(req.headers.origin || '').toLowerCase() !== `http://${host.toLowerCase()}`) return false;
  let token = '';
  try {
    token = new URL(req.url, 'http://localhost').searchParams.get('token') || '';
  } catch (_) {
    return false;
  }
  const given = Buffer.from(token);
  const expected = Buffer.from(WS_TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

const wss = new WebSocketServer({
  server,
  maxPayload: 256 * 1024,
  verifyClient: (info) => isAllowedUpgrade(info.req),
});

app.get('/api/ws-token', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!LOCAL_HOST_RE.test(String(req.headers.host || ''))) return res.status(403).end();
  res.json({ token: WS_TOKEN });
});

app.use(express.static(path.join(__dirname, '../public')));
app.use('/assets', express.static(path.join(__dirname, '../assets')));

function broadcast(payloadObj) {
  const data = JSON.stringify(payloadObj);
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(data);
  });
}

wss.on('connection', (ws) => {
  console.log('[Miku-Neon-High] Client UI terhubung.');
  ws.on('error', (err) => console.warn('[Miku-Neon-High] WebSocket error:', err.message));
  ws.send(JSON.stringify({
    type: 'state',
    state: 'idle',
    message: 'Miku Neon High Edition aktif & siap menerima perintah AGY.'
  }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'prompt' && msg.text) {
        executeAgy(msg.text);
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: 'state', state: 'error', message: err.message }));
    }
  });
});

function executeAgy(promptText) {
  broadcast({ type: 'state', state: 'thinking', message: 'Memproses perintah via AGY CLI...' });

  const hasExactBin = path.isAbsolute(AGY_BIN) && fs.existsSync(AGY_BIN);
  const cmd = hasExactBin ? AGY_BIN : (process.platform === 'win32' ? 'agy.exe' : 'agy');
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    broadcast({
      type: 'state',
      state: 'error',
      message: `Gagal memanggil agy (${cmd}): launcher .cmd/.bat tidak didukung; gunakan agy.exe`
    });
    return;
  }
  const child = spawn(cmd, [String(promptText)], { shell: false, windowsHide: true });

  let speaking = false;

  child.stdout.on('data', (chunk) => {
    if (!speaking) {
      speaking = true;
      broadcast({ type: 'state', state: 'speaking' });
    }
    broadcast({ type: 'output', stream: 'stdout', text: chunk.toString() });
  });

  child.stderr.on('data', (chunk) => {
    broadcast({ type: 'output', stream: 'stderr', text: chunk.toString() });
  });

  child.on('error', (err) => {
    broadcast({
      type: 'state',
      state: 'error',
      message: `Gagal memanggil agy (${cmd}): ${err.message}`
    });
  });

  child.on('close', (code) => {
    broadcast({
      type: 'state',
      state: code === 0 ? 'idle' : 'error',
      message: `Eksekusi AGY selesai (exit code: ${code})`
    });
  });
}

server.listen(PORT, HOST, () => {
  console.log('======================================================');
  console.log(' MIKU-01 NEON HIGH x AGY LOCAL ASSISTANT');
  console.log(` URL        : http://${HOST}:${PORT}`);
  console.log(` AGY Binary : ${AGY_BIN}`);
  console.log('======================================================');
});
