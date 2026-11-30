const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mikuAPI', {
  // Mascot controls
  getSpritePaths: () => ipcRenderer.invoke('miku:get-sprites'),
  toggleBubble: () => ipcRenderer.send('miku:toggle-bubble'),
  hideBubble: () => ipcRenderer.send('miku:hide-bubble'),
  moveMascot: (pos) => ipcRenderer.send('miku:move-mascot', pos),
  saveMascotPos: () => ipcRenderer.send('miku:save-mascot-pos'),
  showMascotMenu: () => ipcRenderer.send('miku:show-mascot-menu'),
  setIgnoreMouseEvents: (ignore) => ipcRenderer.send('miku:set-ignore-mouse', ignore),

  // Bubble data & interactive confirmation reply
  getBubbleData: () => ipcRenderer.invoke('bubble:get-data'),
  submitReply: (payload) => ipcRenderer.invoke('bubble:submit-reply', payload),
  openExternal: (url) => ipcRenderer.send('app:open-external', url),

  // Settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  browseBrainDir: () => ipcRenderer.invoke('settings:browse-brain'),
  detectBrainDir: () => ipcRenderer.invoke('settings:detect-brain'),
  browseAgyPath: () => ipcRenderer.invoke('settings:browse-agy'),
  detectAgyPath: () => ipcRenderer.invoke('settings:detect-agy'),
  installHook: () => ipcRenderer.invoke('settings:install-hook'),
  uninstallHook: () => ipcRenderer.invoke('settings:uninstall-hook'),
  triggerDemoBubble: () => ipcRenderer.send('settings:demo-bubble'),
  closeSettings: () => ipcRenderer.send('settings:close'),

  // Subscriptions
  onStateChange: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('miku:state', handler);
    return () => ipcRenderer.removeListener('miku:state', handler);
  },
  onBubbleUpdate: (cb) => {
    const handler = (_, payload) => cb(payload);
    ipcRenderer.on('bubble:update', handler);
    return () => ipcRenderer.removeListener('bubble:update', handler);
  },
});
