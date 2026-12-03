const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const AGY_CONFIG_DIR = path.join(os.homedir(), '.gemini', 'config');
const AGY_CLI_DIR = path.join(os.homedir(), '.gemini', 'antigravity-cli');
const WORKSPACE_AGENTS_DIR = path.join(__dirname, '..', '.agents');

const HOOKS_JSON_PATHS = [
  path.join(AGY_CLI_DIR, 'hooks.json'),
  path.join(AGY_CONFIG_DIR, 'hooks.json'),
  path.join(WORKSPACE_AGENTS_DIR, 'hooks.json'),
];

const BRIDGE_FILE_PATHS = [
  path.join(AGY_CLI_DIR, 'miku-bridge.json'),
  path.join(AGY_CONFIG_DIR, 'miku-bridge.json'),
  path.join(__dirname, '.bridge.json'),
];

const HOOKS_JSON_PATH = HOOKS_JSON_PATHS[1];
const BRIDGE_FILE_PATH = BRIDGE_FILE_PATHS[0];
const HOOK_KEY = 'miku-companion';

function getHookScriptPath() {
  return path.join(__dirname, 'miku-hook.js');
}

function getHookCommand(scriptPath = getHookScriptPath()) {
  return `node "${scriptPath}"`;
}

function readHooksJson(filePath = HOOKS_JSON_PATH) {
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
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
  let installed = false;
  let enabled = false;
  let pathMatches = false;
  let currentCmd = '';
  let activeHooksPath = HOOKS_JSON_PATHS[0];

  for (const hPath of HOOKS_JSON_PATHS) {
    const hooks = readHooksJson(hPath);
    const entry = hooks[HOOK_KEY];
    if (entry) {
      installed = true;
      enabled = entry.enabled !== false;
      activeHooksPath = hPath;
      try {
        currentCmd = entry.PreToolUse?.[0]?.hooks?.[0]?.command || '';
      } catch (_) {
        currentCmd = '';
      }
      pathMatches = currentCmd === expectedCmd;
      break;
    }
  }

  return {
    installed,
    enabled,
    pathMatches,
    currentCmd,
    hooksPath: activeHooksPath,
    allPaths: HOOKS_JSON_PATHS,
  };
}

function installHook() {
  const hookDef = {
    enabled: true,
    PreToolUse: [
      {
        matcher: '*',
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

  // Install once, globally; copies in other roots would run the hook twice per tool call.
  const globalPath = path.join(AGY_CONFIG_DIR, 'hooks.json');
  uninstallHook();
  fs.mkdirSync(path.dirname(globalPath), { recursive: true });
  const hooks = readHooksJson(globalPath);
  hooks[HOOK_KEY] = hookDef;
  fs.writeFileSync(globalPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
  return getHookStatus();
}

function uninstallHook() {
  for (const hPath of HOOKS_JSON_PATHS) {
    try {
      if (!fs.existsSync(hPath)) continue;
      const hooks = readHooksJson(hPath);
      if (hooks[HOOK_KEY]) {
        delete hooks[HOOK_KEY];
        if (Object.keys(hooks).length === 0) {
          try {
            fs.unlinkSync(hPath);
          } catch (_) {
            fs.writeFileSync(hPath, '{}\n', 'utf8');
          }
        } else {
          fs.writeFileSync(hPath, JSON.stringify(hooks, null, 2) + '\n', 'utf8');
        }
      }
    } catch (_) {
      // ignore
    }
  }
  return getHookStatus();
}

function syncHookPathIfInstalled() {
  const status = getHookStatus();
  if (!status.installed || !status.enabled) return status;
  const isCanonical = status.hooksPath === HOOKS_JSON_PATH;
  if (!status.pathMatches || !isCanonical) {
    return installHook();
  }
  return status;
}

class MikuHookBridge {
  constructor({ onPermissionRequest, onRequestClosed }) {
    this.onPermissionRequest = onPermissionRequest || (() => {});
    this.onRequestClosed = onRequestClosed || (() => {});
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
            this.onRequestClosed(requestId);
          };

          const timer = setTimeout(() => {
            finish({ decision: 'ask' });
          }, 110000);

          this.pending.set(requestId, { resolve: finish, timer });

          // res 'close' = hook process gone; req 'close' fires right after the body is read on Node 16+.
          res.on('close', () => {
            if (!res.writableEnded && this.pending.has(requestId)) {
              const entry = this.pending.get(requestId);
              clearTimeout(entry.timer);
              this.pending.delete(requestId);
              this.onRequestClosed(requestId);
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
    const payload = JSON.stringify({ port: this.port, token: this.token, pid: process.pid }, null, 2);
    for (const bPath of BRIDGE_FILE_PATHS) {
      try {
        fs.mkdirSync(path.dirname(bPath), { recursive: true });
        fs.writeFileSync(bPath, payload, 'utf8');
      } catch (err) {
        console.error(`[HookBridge] Failed to write bridge file ${bPath}:`, err.message);
      }
    }
  }

  _removeBridgeFile() {
    for (const bPath of BRIDGE_FILE_PATHS) {
      try {
        if (fs.existsSync(bPath)) {
          const data = JSON.parse(fs.readFileSync(bPath, 'utf8'));
          if (!data.pid || data.pid === process.pid) {
            fs.unlinkSync(bPath);
          }
        }
      } catch (_) {
        // ignore
      }
    }
  }
}

module.exports = {
  MikuHookBridge,
  getHookStatus,
  installHook,
  uninstallHook,
  syncHookPathIfInstalled,
  HOOKS_JSON_PATH,
  BRIDGE_FILE_PATH,
};
