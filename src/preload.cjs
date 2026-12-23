const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desk', {
  state: () => ipcRenderer.invoke('state'),
  on: (what, f) => { if (['state', 'go'].includes(what)) ipcRenderer.on(what, (_, x) => f(x)); },
  act: (name, args) => ipcRenderer.invoke('act', String(name), args ?? {}),
  pickFolder: () => ipcRenderer.invoke('pickFolder'),
  open: url => ipcRenderer.invoke('open', String(url)),
  copy: text => ipcRenderer.invoke('copy', String(text)),
});
