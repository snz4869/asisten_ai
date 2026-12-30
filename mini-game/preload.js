const { contextBridge, ipcRenderer } = require('electron');

// Games never need drag-and-drop; prevent dropping links/files from navigating the window.
window.addEventListener('dragover', (event) => event.preventDefault(), true);
window.addEventListener('drop', (event) => event.preventDefault(), true);

contextBridge.exposeInMainWorld('miniFrame', {
  minimize: () => ipcRenderer.send('mini:minimize'),
  close: () => ipcRenderer.send('mini:close'),
  togglePin: () => ipcRenderer.invoke('mini:togglePin'),
  openGame: (gameId) => ipcRenderer.send('mini:openGame', gameId),
  openLobby: () => ipcRenderer.send('mini:openLobby')
});
