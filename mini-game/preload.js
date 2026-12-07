const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('miniFrame', {
  minimize: () => ipcRenderer.send('mini:minimize'),
  close: () => ipcRenderer.send('mini:close'),
  togglePin: () => ipcRenderer.invoke('mini:togglePin'),
  openGame: (gameId) => ipcRenderer.send('mini:openGame', gameId),
  openLobby: () => ipcRenderer.send('mini:openLobby')
});
