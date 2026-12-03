#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const BRIDGE_LOCATIONS = [
  path.join(os.homedir(), '.gemini', 'antigravity-cli', 'miku-bridge.json'),
  path.join(os.homedir(), '.gemini', 'config', 'miku-bridge.json'),
  path.join(__dirname, '.bridge.json'),
];
const TIMEOUT_MS = 115000;

function fallbackAsk(err) {
  if (err) {
    try {
      fs.appendFileSync(path.join(__dirname, 'hook.log'), `[${new Date().toISOString()}] ${err.stack || err}\n`);
    } catch (_) {}
  }
  process.stdout.write(JSON.stringify({ decision: 'ask' }) + '\n');
  process.exit(0);
}

process.on('uncaughtException', (err) => fallbackAsk(err));
process.on('unhandledRejection', (err) => fallbackAsk(err));

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', (err) => {
      resolve('');
    });
  });
}

function loadBridgeConfig() {
  for (const loc of BRIDGE_LOCATIONS) {
    try {
      if (fs.existsSync(loc)) {
        const parsed = JSON.parse(fs.readFileSync(loc, 'utf8'));
        if (parsed && Number.isInteger(Number(parsed.port)) && Number(parsed.port) > 0 && parsed.token) {
          return { port: Number(parsed.port), token: String(parsed.token) };
        }
      }
    } catch (_) {
      // try next
    }
  }
  return null;
}

async function main() {
  try {
    // AGY running inside Miku's docked Mini CMD already handles prompts natively in-place.
    if (process.env.MIKU_IN_MINI_CMD === '1') {
      return fallbackAsk();
    }
    const bridge = loadBridgeConfig();
    if (!bridge) {
      return fallbackAsk();
    }

    const rawStdin = await readStdin();
    let payload = {};
    try {
      const cleanStdin = rawStdin.replace(/^\uFEFF/, '').trim();
      payload = cleanStdin ? JSON.parse(cleanStdin) : {};
    } catch (_) {
      return fallbackAsk();
    }

    const body = JSON.stringify(payload);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        path: '/pre-tool-use',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'x-miku-token': bridge.token,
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

    req.on('error', (err) => {
      fallbackAsk(err);
    });

    req.write(body);
    req.end();
  } catch (err) {
    fallbackAsk(err);
  }
}

main().catch((err) => fallbackAsk(err));
