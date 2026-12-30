const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function upgradeResult(url, origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, origin ? { headers: { origin } } : {});
    ws.on('open', () => { ws.close(); resolve('open'); });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', (err) => resolve(err.message));
  });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miku-server-test-'));
const marker = path.join(tmpDir, 'pwned.txt');
const evilCmd = path.join(tmpDir, 'agy.cmd');
fs.writeFileSync(evilCmd, `@echo off\r\necho pwned > "${marker}"\r\necho ok\r\n`);

let port;
let child;
let token;

test.before(async () => {
  port = await freePort();
  child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: { ...process.env, PORT: String(port), AGY_PATH: evilCmd },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50 && !token; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/ws-token`);
      if (res.ok) token = (await res.json()).token;
    } catch (_) {
      // server still starting
    }
    if (!token) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(token, 'server did not start');
});

test.after(() => {
  if (child) child.kill();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('websocket upgrade requires the local origin and the per-launch token', async () => {
  const origin = `http://127.0.0.1:${port}`;
  const base = `ws://127.0.0.1:${port}/`;
  assert.equal(await upgradeResult(base, origin), 401);
  assert.equal(await upgradeResult(`${base}?token=salah`, origin), 401);
  assert.equal(await upgradeResult(`${base}?token=${token}`, 'http://evil.example'), 401);
  assert.equal(await upgradeResult(`${base}?token=${token}`), 401);
  assert.equal(await upgradeResult(`${base}?token=${token}`, origin), 'open');
});

test('closes a connection that sends an oversized message', async () => {
  const origin = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, { headers: { origin } });
  const closeCode = await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'prompt', text: 'x'.repeat(300 * 1024) })));
    ws.on('close', (code) => resolve(code));
    ws.on('error', reject);
  });
  assert.equal(closeCode, 1009);
});

test('rejects a .cmd AGY launcher without running it through a shell', async () => {
  const origin = `http://127.0.0.1:${port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, { headers: { origin } });
  const errorMessage = await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'prompt', text: 'halo & echo pwned' })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'state' && msg.state === 'error') resolve(msg.message);
    });
    ws.on('error', reject);
  });
  ws.close();
  await new Promise((r) => setTimeout(r, 200));
  assert.match(errorMessage, /\.cmd\/\.bat tidak didukung/);
  assert.equal(fs.existsSync(marker), false);
});
