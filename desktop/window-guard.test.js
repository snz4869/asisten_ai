const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { EventEmitter } = require('events');
const { pathToFileURL } = require('url');
const { isAllowedFileNavigation, guardWebContents } = require('./window-guard');

const desktopDir = __dirname;
const fileUrl = (name) => pathToFileURL(path.join(desktopDir, name)).href;

test('isAllowedFileNavigation allows only bundled desktop pages', () => {
  const allowed = { roots: [desktopDir] };
  assert.equal(isAllowedFileNavigation(fileUrl('mascot.html'), allowed), true);
  assert.equal(isAllowedFileNavigation(`${fileUrl('hub.html')}#tab=notes`, allowed), true);
  assert.equal(isAllowedFileNavigation('https://evil.example/', allowed), false);
  assert.equal(isAllowedFileNavigation(pathToFileURL(path.join(desktopDir, '..', 'README.md')).href, allowed), false);
  assert.equal(isAllowedFileNavigation('file:///D:/tmp/evil.html', allowed), false);
  assert.equal(isAllowedFileNavigation('not a url', allowed), false);
});

test('mini-game navigation is limited to the bundled game files', () => {
  const gameFiles = [
    path.join(desktopDir, '..', 'mini-game', 'arcade.html'),
    path.join(desktopDir, '..', 'mini-game', 'rhythm-tap.html'),
  ];
  const allowed = { files: gameFiles };
  assert.equal(isAllowedFileNavigation(pathToFileURL(gameFiles[0]).href, allowed), true);
  assert.equal(isAllowedFileNavigation(pathToFileURL(gameFiles[1]).href, allowed), true);
  assert.equal(isAllowedFileNavigation(fileUrl('mascot.html'), allowed), false);
  assert.equal(isAllowedFileNavigation('https://evil.example/', allowed), false);
});

test('guardWebContents blocks foreign navigation and popups', () => {
  class FakeContents extends EventEmitter {
    setWindowOpenHandler(handler) { this.openHandler = handler; }
  }
  const contents = new FakeContents();
  guardWebContents(contents, { roots: [desktopDir] });
  let prevented = false;
  const event = { preventDefault: () => { prevented = true; } };

  contents.emit('will-navigate', event, 'https://evil.example/');
  assert.equal(prevented, true);
  prevented = false;
  contents.emit('will-navigate', event, fileUrl('mascot.html'));
  assert.equal(prevented, false);
  assert.deepEqual(contents.openHandler({ url: 'https://evil.example/' }), { action: 'deny' });
});
