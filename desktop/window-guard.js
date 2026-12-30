const path = require('path');
const { fileURLToPath } = require('url');

function samePath(a, b) {
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isAllowedFileNavigation(rawUrl, { roots = [], files = [] } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch (_) {
    return false;
  }
  if (url.protocol !== 'file:') return false;
  let target;
  try {
    target = fileURLToPath(url);
  } catch (_) {
    return false;
  }
  if (files.some((f) => samePath(target, f))) return true;
  return roots.some((dir) => {
    const rel = path.relative(path.resolve(dir), path.resolve(target));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

function guardWebContents(contents, allowed) {
  contents.on('will-navigate', (event, url) => {
    if (!isAllowedFileNavigation(url, allowed)) event.preventDefault();
  });
  contents.on('will-redirect', (event, url) => {
    if (!isAllowedFileNavigation(url, allowed)) event.preventDefault();
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

module.exports = { isAllowedFileNavigation, guardWebContents };
