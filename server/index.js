const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const { detectAgyBinary } = require('../desktop/config');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const AGY_BIN = detectAgyBinary();
const PORT = process.env.PORT || 3939;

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
  const needsShell = process.platform === 'win32' && (/\.(cmd|bat)$/i.test(cmd) || !hasExactBin);
  const child = needsShell
    ? spawn(`"${cmd}"`, [`"${String(promptText).replace(/"/g, '\\"')}"`], { shell: true, windowsHide: true })
    : spawn(cmd, [promptText], { shell: false, windowsHide: true });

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

server.listen(PORT, () => {
  console.log('======================================================');
  console.log(' MIKU-01 NEON HIGH x AGY LOCAL ASSISTANT');
  console.log(` URL        : http://localhost:${PORT}`);
  console.log(` AGY Binary : ${AGY_BIN}`);
  console.log('======================================================');
});
