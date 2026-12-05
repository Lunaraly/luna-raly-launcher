'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const sub = (channel, cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('lrl', {
  info: () => ipcRenderer.invoke('app:info'),
  win: {
    min: () => ipcRenderer.send('win:min'),
    max: () => ipcRenderer.send('win:max'),
    close: () => ipcRenderer.send('win:close'),
    onState: (cb) => sub('win:state', cb),
  },
  versions: {
    list: () => ipcRenderer.invoke('versions:list'),
    install: (id) => ipcRenderer.invoke('versions:install', id),
    remove: (id) => ipcRenderer.invoke('versions:remove', id),
    manifest: () => ipcRenderer.invoke('manifest:list'),
    onInstall: (cb) => sub('install:progress', cb),
    loaders: (kind, game) => ipcRenderer.invoke('loaders:list', { kind, game }),
    installLoader: (kind, game, ver) => ipcRenderer.invoke('loaders:install', { kind, game, ver }),
  },
  config: {
    get: () => ipcRenderer.invoke('config:get'),
    set: (patch) => ipcRenderer.invoke('config:set', patch),
  },
  instance: {
    get: (id) => ipcRenderer.invoke('instance:get', id),
    set: (id, patch) => ipcRenderer.invoke('instance:set', id, patch),
  },
  accounts: {
    list: () => ipcRenderer.invoke('accounts:list'),
    add: (payload) => ipcRenderer.invoke('accounts:add', payload),
    remove: (id) => ipcRenderer.invoke('accounts:remove', id),
    setCurrent: (id) => ipcRenderer.invoke('accounts:setCurrent', id),
    msLogin: () => ipcRenderer.invoke('accounts:msLogin'),
    msCancel: () => ipcRenderer.invoke('accounts:msCancel'),
    onDeviceCode: (cb) => sub('auth:device', cb),
    yggLogin: (payload) => ipcRenderer.invoke('accounts:yggLogin', payload),
    yggTest: (apiRoot) => ipcRenderer.invoke('accounts:yggTest', apiRoot),
  },
  launch: {
    start: (id) => ipcRenderer.invoke('launch:start', id),
    kill: () => ipcRenderer.invoke('launch:kill'),
    isRunning: () => ipcRenderer.invoke('launch:isRunning'),
    onLog: (cb) => sub('launch:log', cb),
    onState: (cb) => sub('launch:state', cb),
  },
  fs: {
    open: (p) => ipcRenderer.invoke('shell:open', p),
    pickJava: () => ipcRenderer.invoke('dialog:pickJava'),
  },
});
