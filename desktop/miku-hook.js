#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const BRIDGE_FILE = path.join(os.homedir(), '.gemini', 'config', 'miku-bridge.json');
const TIMEOUT_MS = 115000;

function fallbackAsk() {
  process.stdout.write(JSON.stringify({ decision: 'ask' }) + '\n');
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(''));
  });
}

async function main() {
  let bridge = null;
  try {
    if (!fs.existsSync(BRIDGE_FILE)) {
      return fallbackAsk();
    }
    bridge = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
    if (!bridge || !bridge.port || !bridge.token) {
      return fallbackAsk();
    }
  } catch (_) {
    return fallbackAsk();
  }

  const rawStdin = await readStdin();
  let payload = {};
  try {
    payload = rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch (_) {
    return fallbackAsk();
  }

  const body = JSON.stringify(payload);
  const req = http.request(
    {
      hostname: '127.0.0.1',
      port: Number(bridge.port),
      path: '/pre-tool-use',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'x-miku-token': String(bridge.token),
      },
      timeout: TIMEOUT_MS,
    },
    (res) => {
      let respData = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        respData += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(respData);
          const allowed = new Set(['allow', 'deny', 'ask']);
          const decision = allowed.has(parsed.decision) ? parsed.decision : 'ask';
          const out = { decision };
          if (decision === 'deny' && typeof parsed.reason === 'string' && parsed.reason.trim()) {
            out.reason = parsed.reason.trim();
          }
          process.stdout.write(JSON.stringify(out) + '\n');
          process.exit(0);
        } catch (_) {
          fallbackAsk();
        }
      });
    }
  );

  req.on('timeout', () => {
    req.destroy();
    fallbackAsk();
  });

  req.on('error', () => {
    fallbackAsk();
  });

  req.write(body);
  req.end();
}

main().catch(() => fallbackAsk());
