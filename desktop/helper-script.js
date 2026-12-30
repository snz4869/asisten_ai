const fs = require('fs');
const os = require('os');
const path = require('path');

// Per-user private directory: a shared temp dir lets another local user pre-create the script.
function writeHelperScript(name, content) {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  const dir = path.join(base, 'miku-agy-neon-high', 'helpers');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}.ps1`);
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
  return file;
}

module.exports = { writeHelperScript };
