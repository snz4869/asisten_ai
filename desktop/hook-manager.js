const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const AGY_CONFIG_DIR = path.join(os.homedir(), '.gemini', 'config');
const HOOKS_JSON_PATH = path.join(AGY_CONFIG_DIR, 'hooks.json');
const BRIDGE_FILE_PATH = path.join(AGY_CONFIG_DIR, 'miku-bridge.json');
const HOOK_KEY = 'miku-companion';

function getHookScriptPath() {
  return path.join(__dirname, 'miku-hook.js');
}

function getHookCommand(scriptPath = getHookScriptPath()) {
  return `node "${scriptPath}"`;
}

function readHooksJson() {
  try {
    if (fs.existsSync(HOOKS_JSON_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (_) {
    // ignore malformed
  }
  return {};
}

function getHookStatus() {
  const expectedCmd = getHookCommand();
  const hooks = readHooksJson();
  const entry = hooks[HOOK_KEY];
  if (!entry) {
    return { installed: false, enabled: false, pathMatches: false, hooksPath: HOOKS_JSON_PATH };
  }
  const enabled = entry.enabled !== false;
  let currentCmd = '';
  try {
    currentCmd = entry.PreToolUse?.[0]?.hooks?.[0]?.command || '';
  } catch (_) {
    currentCmd = '';
  }
  return {
    installed: true,
    enabled,
    pathMatches: currentCmd === expectedCmd,
    currentCmd,
    hooksPath: HOOKS_JSON_PATH,
  };
}

function installHook() {
  fs.mkdirSync(AGY_CONFIG_DIR, { recursive: true });
  const hooks = readHooksJson();
  hooks[HOOK_KEY] = {
    enabled: true,
    PreToolUse: [
      {
        matcher: 'run_command',
        hooks: [
          {
            type: 'command',
            command: getHookCommand(),
            timeout: 120,
          },
        ],
      },
    ],
  };
  fs.writeFileSync(HOOKS_JSON_PATH, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
  return getHookStatus();
}

function uninstallHook() {
  if (!fs.existsSync(HOOKS_JSON_PATH)) {
    return getHookStatus();
  }
  const hooks = readHooksJson();
  if (hooks[HOOK_KEY]) {
    delete hooks[HOOK_KEY];
    if (Object.keys(hooks).length === 0) {
      try {
        fs.unlinkSync(HOOKS_JSON_PATH);
      } catch (_) {
        fs.writeFileSync(HOOKS_JSON_PATH, '{}\n', 'utf8');
      }
    } else {
      fs.writeFileSync(HOOKS_JSON_PATH, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
    }
  }
  return getHookStatus();
}

class MikuHookBridge {
  constructor({ onPermissionRequest }) {
    this.onPermissionRequest = onPermissionRequest || (() => {});
    this.server = null;
    this.token = crypto.randomBytes(24).toString('hex');
    this.port = 0;
    this.pending = new Map(); // requestId -> { resolve, timer }
  }

  start() {
    if (this.server) return Promise.resolve(this.port);

    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/pre-tool-use') {
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.headers['x-miku-token'] !== this.token) {
          res.writeHead(403);
          res.end();
          return;
        }

        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 512 * 1024) {
            req.destroy();
          }
        });
        req.on('end', () => {
          let payload = {};
          try {
            payload = JSON.parse(body || '{}');
          } catch (_) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ decision: 'ask' }));
            return;
          }

          const requestId = crypto.randomUUID();
          const finish = (decisionObj) => {
            const entry = this.pending.get(requestId);
            if (!entry) return;
            clearTimeout(entry.timer);
            this.pending.delete(requestId);
            try {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(decisionObj));
            } catch (_) {
              // connection closed
            }
          };

          const timer = setTimeout(() => {
            finish({ decision: 'ask' });
          }, 110000);

          this.pending.set(requestId, { resolve: finish, timer });

          req.on('close', () => {
            if (!res.writableEnded && this.pending.has(requestId)) {
              const entry = this.pending.get(requestId);
              clearTimeout(entry.timer);
              this.pending.delete(requestId);
            }
          });

          this.onPermissionRequest({
            requestId,
            payload,
          });
        });
      });

      server.on('error', (err) => reject(err));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this.server = server;
        this.port = addr.port;
        this._writeBridgeFile();
        resolve(this.port);
      });
    });
  }

  resolveRequest(requestId, decision, reason = '') {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    const obj = { decision };
    if (decision === 'deny' && reason) obj.reason = reason;
    entry.resolve(obj);
    return true;
  }

  resolveAllAsAsk() {
    for (const [, entry] of this.pending) {
      entry.resolve({ decision: 'ask' });
    }
    this.pending.clear();
  }

  stop() {
    this.resolveAllAsAsk();
    if (this.server) {
      try {
        this.server.close();
      } catch (_) {
        // ignore
      }
      this.server = null;
    }
    this._removeBridgeFile();
  }

  _writeBridgeFile() {
    try {
      fs.mkdirSync(AGY_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(
        BRIDGE_FILE_PATH,
        JSON.stringify({ port: this.port, token: this.token, pid: process.pid }, null, 2),
        'utf8'
      );
    } catch (err) {
      console.error('[HookBridge] Failed to write bridge file:', err.message);
    }
  }

  _removeBridgeFile() {
    try {
      if (fs.existsSync(BRIDGE_FILE_PATH)) {
        const data = JSON.parse(fs.readFileSync(BRIDGE_FILE_PATH, 'utf8'));
        if (!data.pid || data.pid === process.pid) {
          fs.unlinkSync(BRIDGE_FILE_PATH);
        }
      }
    } catch (_) {
      // ignore
    }
  }
}

module.exports = {
  MikuHookBridge,
  getHookStatus,
  installHook,
  uninstallHook,
  HOOKS_JSON_PATH,
  BRIDGE_FILE_PATH,
};
