'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const sub = (channel, cb) => {
  const handler = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

contextBridge.exposeInMainWorld('lrl', {
  info: () => ipcRenderer.invoke('app:info'),
  checkUpdate: () => ipcRenderer.invoke('app:checkUpdate'),
  update: {
    apply: () => ipcRenderer.invoke('update:apply'),
    onProgress: (cb) => sub('update:progress', cb),
  },
  win: {
    min: () => ipcRenderer.send('win:min'),
    max: () => ipcRenderer.send('win:max'),
    close: () => ipcRenderer.send('win:close'),
    onState: (cb) => sub('win:state', cb),
    getBounds: () => ipcRenderer.invoke('win:getBounds'),
    setBounds: (rect) => ipcRenderer.invoke('win:setBounds', rect),
  },
  versions: {
    list: () => ipcRenderer.invoke('versions:list'),
    install: (id) => ipcRenderer.invoke('versions:install', id),
    remove: (id) => ipcRenderer.invoke('versions:remove', id),
    clone: (id, newId) => ipcRenderer.invoke('versions:clone', { id, newId }),
    rename: (id, newId) => ipcRenderer.invoke('versions:rename', { id, newId }),
    manifest: () => ipcRenderer.invoke('manifest:list'),
    onInstall: (cb) => sub('install:progress', cb),
    loaders: (kind, game) => ipcRenderer.invoke('loaders:list', { kind, game }),
    installLoader: (kind, game, ver) => ipcRenderer.invoke('loaders:install', { kind, game, ver }),
  },
  content: {
    list: (id, kind, world) => ipcRenderer.invoke('content:list', { id, kind, world }),
    toggle: (id, kind, file, world) => ipcRenderer.invoke('content:toggle', { id, kind, file, world }),
    remove: (id, kind, file, world) => ipcRenderer.invoke('content:remove', { id, kind, file, world }),
    install: (id, kind, world) => ipcRenderer.invoke('content:install', { id, kind, world }),
    installPaths: (id, kind, world, paths) => ipcRenderer.invoke('content:installPaths', { id, kind, world, paths }),
    worlds: (id) => ipcRenderer.invoke('content:worlds', { id }),
    openDir: (id, kind, world) => ipcRenderer.invoke('content:openDir', { id, kind, world }),
  },
  modpack: {
    pick: () => ipcRenderer.invoke('modpack:pick'),
    install: (file, targetInstance) => ipcRenderer.invoke('modpack:install', { file, targetInstance }),
  },
  shader: {
    status: (id) => ipcRenderer.invoke('shader:status', { id }),
    install: (id, slugs) => ipcRenderer.invoke('shader:install', { id, slugs }),
    onProgress: (cb) => sub('shader:progress', cb),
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
    kill: (id) => ipcRenderer.invoke('launch:kill', id),
    isRunning: () => ipcRenderer.invoke('launch:isRunning'),
    onLog: (cb) => sub('launch:log', cb),
    onState: (cb) => sub('launch:state', cb),
  },
  fs: {
    open: (p) => ipcRenderer.invoke('shell:open', p),
    // Electron 32+ 已移除 File.path，必须用 webUtils 拿真实路径
    pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch { return ''; } },
    pickJava: () => ipcRenderer.invoke('dialog:pickJava'),
  },
});
