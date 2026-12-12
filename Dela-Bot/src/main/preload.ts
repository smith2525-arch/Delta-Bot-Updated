import { contextBridge, ipcRenderer } from 'electron';

const electronAPI = {
  strategy: {
    getConfig: () => ipcRenderer.invoke('strategy:getConfig'),
    saveConfig: (config: any) => ipcRenderer.invoke('strategy:saveConfig', config),
    initialize: () => ipcRenderer.invoke('strategy:initialize'),
    start: () => ipcRenderer.invoke('strategy:start'),
    stop: () => ipcRenderer.invoke('strategy:stop'),
    pause: () => ipcRenderer.invoke('strategy:pause'),
    resume: () => ipcRenderer.invoke('strategy:resume'),
    getState: () => ipcRenderer.invoke('strategy:getState'),
    getMetrics: () => ipcRenderer.invoke('strategy:getMetrics'),
    getExpiries: (params: { apiKey: string; apiSecret: string; restUrl: string }) =>
      ipcRenderer.invoke('strategy:getExpiries', params),
    placeManualOrder: (params: any) => ipcRenderer.invoke('strategy:placeManualOrder', params),
  },
  account: {
    getInfo: (params?: { apiKey: string; apiSecret: string; restUrl: string }) =>
      ipcRenderer.invoke('account:getInfo', params),
    getRawDebug: () => ipcRenderer.invoke('account:getRawDebug'),
  },
  app: {
    quit: () => ipcRenderer.invoke('app:quit'),
  },
  on: (channel: string, callback: (...args: any[]) => void) => {
    ipcRenderer.on(channel, (event, ...args) => callback(...args));
  },
  off: (channel: string, callback: (...args: any[]) => void) => {
    ipcRenderer.off(channel, (event, ...args) => callback(...args));
  },
  once: (channel: string, callback: (...args: any[]) => void) => {
    ipcRenderer.once(channel, (event, ...args) => callback(...args));
  },
};

contextBridge.exposeInMainWorld('electronAPI', electronAPI);

declare global {
  interface Window {
    electronAPI: typeof electronAPI;
  }
}
