'use strict';
const { app, BrowserWindow, ipcMain, shell, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const paths = require('./core/paths');
const { setRoot, dirs, ensure } = paths;
const store = require('./core/store');
const installer = require('./core/install');
const launcher = require('./core/launch');
const java = require('./core/java');
const mojang = require('./core/mojang');
const auth = require('./core/auth');
const secure = require('./core/secure');
const crypto = require('node:crypto');

// 便携模式：数据目录始终跟随可执行文件
setRoot(app.isPackaged ? path.dirname(process.execPath) : __dirname);
ensure();
// 便携：Chromium 的缓存也留在程序目录，避免写入 %APPDATA%
app.setPath('userData', path.join(dirs.data(), 'chromium'));
app.setPath('sessionData', path.join(dirs.data(), 'chromium'));

let win = null;
let child = null;
let runningId = null;
let logStream = null;
let msFlow = null;

function logAuth(tag, detail) {
  const line = `[${new Date().toISOString()}] ${tag} ${detail || ''}`;
  try {
    fs.appendFileSync(path.join(dirs.logs(), 'auth.log'), line + '\n');
  } catch { /* ignore */ }
  send('launch:log', { level: /FAIL|ERR/i.test(tag) ? 'erro' : 'info', text: `[auth] ${tag} ${detail || ''}`, time: Date.now() });
}

const publicAccount = (a) => {
  const { secret, ...rest } = a;
  return rest;
};

const send = (ch, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, payload);
};

function createWindow() {
  win = new BrowserWindow({
    width: 1380,
    height: 846,
    minWidth: 960,
    minHeight: 640,
    frame: false,
    show: false,
    backgroundColor: '#0b1119',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('maximize', () => send('win:state', { maximized: true }));
  win.on('unmaximize', () => send('win:state', { maximized: false }));
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.lunaraly.launcher');
  Menu.setApplicationMenu(null);
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (child) { try { child.kill(); } catch {} }
  app.quit();
});

/* ------------------------------ 窗口控制 ------------------------------ */
ipcMain.on('win:min', () => win && win.minimize());
ipcMain.on('win:max', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize(); else win.maximize();
});
ipcMain.on('win:close', () => win && win.close());

/* ------------------------------ 基础信息 ------------------------------ */
ipcMain.handle('app:info', async () => {
  const cfg = store.config();
  const jre = java.detect();
  return {
    version: app.getVersion(),
    root: path.resolve(dirs.game(), '..'),
    gameDir: dirs.game(),
    dataDir: dirs.data(),
    platform: `${process.platform}-${process.arch}`,
    totalMem: Math.round(require('node:os').totalmem() / 1048576),
    packaged: app.isPackaged,
    java: jre ? { ...jre } : null,
    config: cfg,
  };
});

ipcMain.handle('shell:open', async (_e, target) => {
  const rootPath = path.resolve(dirs.game(), '..');
  const p = path.resolve(String(target || ''));
  if (!p.startsWith(rootPath)) return { ok: false, error: '仅允许打开启动器目录内的路径' };
  try { await shell.openPath(p); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('dialog:pickJava', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: '选择 java.exe',
    properties: ['openFile'],
    filters: [{ name: 'Java', extensions: ['exe'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return java.inspect(r.filePaths[0]);
});

/* ------------------------------ 配置 ------------------------------ */
ipcMain.handle('config:get', () => store.config());
ipcMain.handle('config:set', (_e, patch) => store.saveConfig(patch || {}));
ipcMain.handle('instance:get', (_e, id) => store.instanceConfig(id));
ipcMain.handle('instance:set', (_e, id, patch) => store.saveInstanceConfig(id, patch || {}));

/* ------------------------------ 版本 ------------------------------ */
ipcMain.handle('versions:list', () => {
  const cfg = store.config();
  return installer.listLocal().map((v) => ({
    ...v,
    memory: store.instanceConfig(v.id).memory || cfg.memory,
    lastPlayed: (cfg.instances[v.id] && cfg.instances[v.id].lastPlayed) || 0,
    lastExit: (cfg.instances[v.id] && cfg.instances[v.id].lastExit),
    gameDir: paths.gameDirPath(v.id, cfg.versionIsolation !== false),
    jvmArgs: store.instanceConfig(v.id).jvmArgs !== undefined ? store.instanceConfig(v.id).jvmArgs : cfg.jvmArgs,
  }));
});

ipcMain.handle('versions:remove', async (_e, id) => {
  const vdir = dirs.versionDir(id);
  const idir = dirs.instance(id);
  const rootPath = path.resolve(dirs.game());
  if (!path.resolve(vdir).startsWith(rootPath)) throw new Error('非法路径');
  fs.rmSync(vdir, { recursive: true, force: true });
  fs.rmSync(idir, { recursive: true, force: true });
  const cfg = store.config();
  if (cfg.instances && cfg.instances[id]) { delete cfg.instances[id]; store.saveConfig({ instances: cfg.instances }); }
  return true;
});

ipcMain.handle('manifest:list', async () => {
  const m = await mojang.manifest();
  return m.versions.map((v) => ({ id: v.id, type: v.type, releaseTime: v.releaseTime }));
});

ipcMain.handle('versions:install', async (_e, id) => {
  const cfg = store.config();
  const result = await installer.install(id, {
    mirror: cfg.mirror,
    concurrency: cfg.concurrency,
    onProgress: (p) => send('install:progress', { id, ...p }),
  });
  return { id, assets: result.assets, libraries: result.libraries };
});

/* ------------------------------ 账号 ------------------------------ */
ipcMain.handle('accounts:list', () => {
  const d = store.accounts();
  return { current: d.current, list: d.list.map(publicAccount) };
});

ipcMain.handle('accounts:add', (_e, { name }) => {
  const clean = String(name || '').trim().slice(0, 16);
  if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{3,16}$/.test(clean)) {
    throw new Error('用户名需 3–16 位，仅字母、数字、下划线或中文');
  }
  const data = store.accounts();
  if (data.list.some((a) => a.name.toLowerCase() === clean.toLowerCase())) {
    throw new Error('该用户名已存在');
  }
  const account = {
    id: require('node:crypto').randomUUID(),
    name: clean,
    type: 'offline',
    uuid: require('node:crypto').randomUUID().replace(/-/g, ''),
    accessToken: '0',
    createdAt: Date.now(),
  };
  data.list.push(account);
  data.current = account.id;
  store.saveAccounts(data);
  return data;
});

ipcMain.handle('accounts:msLogin', async () => {
  if (msFlow) throw new Error('已有登录流程进行中');
  const cfg = store.config();
  const clientId = String(cfg.clientId || auth.DEFAULT_CLIENT_ID).trim() || auth.DEFAULT_CLIENT_ID;
  const signal = { aborted: false };
  msFlow = signal;
  try {
    logAuth('device-code', `client_id=${clientId.slice(0, 8)}… tenant=consumers`);
    const device = await auth.requestDeviceCode(clientId);
    send('auth:device', {
      userCode: device.user_code,
      uri: device.verification_uri || 'https://www.microsoft.com/link',
      expiresIn: device.expires_in,
    });
    const token = await auth.pollForToken(clientId, device, { signal });
    logAuth('ms-token', `ok scope=${token.scope || ''} refresh=${token.refresh_token ? 'yes' : 'NO'}`);
    const mc = await auth.xboxChain(token.access_token);
    logAuth('mc-profile', `ok ${mc.name} ${mc.uuid}`);

    const data = store.accounts();
    let acc = data.list.find((a) => a.type === 'msa' && a.uuid === mc.uuid);
    if (!acc) {
      acc = { id: crypto.randomUUID(), type: 'msa', createdAt: Date.now() };
      data.list.push(acc);
    }
    acc.name = mc.name;
    acc.uuid = mc.uuid;
    acc.uuidShort = mc.uuidShort;
    acc.skins = (mc.skins || []).map((s) => s.id);
    acc.secret = secure.encrypt(JSON.stringify({
      refreshToken: token.refresh_token || '',
      msAccessToken: token.access_token,
      mcAccessToken: mc.accessToken,
      mcExpiresAt: Date.now() + Math.max(300, (mc.expiresIn || 86400) - 120) * 1000,
      updatedAt: Date.now(),
    }));
    data.current = acc.id;
    store.saveAccounts(data);
    logAuth('login', `saved ${acc.name}`);
    return { ok: true, account: publicAccount(acc) };
  } catch (e) {
    logAuth('FAIL', `${e.message}${e.detail ? ' | ' + e.detail : ''}`);
    return { ok: false, message: e.message, detail: e.detail || '' };
  } finally {
    msFlow = null;
  }
});

ipcMain.handle('accounts:msCancel', () => {
  if (msFlow) { msFlow.aborted = true; return true; }
  return false;
});

ipcMain.handle('accounts:remove', (_e, id) => {
  const data = store.accounts();
  data.list = data.list.filter((a) => a.id !== id);
  if (data.current === id) data.current = (data.list[0] && data.list[0].id) || '';
  store.saveAccounts(data);
  return data;
});

ipcMain.handle('accounts:setCurrent', (_e, id) => {
  const data = store.accounts();
  if (!data.list.some((a) => a.id === id)) throw new Error('账号不存在');
  data.current = id;
  store.saveAccounts(data);
  return data;
});

/* ------------------------------ 启动 ------------------------------ */
async function resolveAccount() {
  const data = store.accounts();
  const acc = data.list.find((a) => a.id === data.current) || data.list[0];
  if (!acc) throw new Error('请先添加一个账号');
  if (acc.type !== 'msa') return acc;

  let s = {};
  try { s = JSON.parse(secure.decrypt(acc.secret) || '{}'); } catch { s = {}; }

  if (s.mcAccessToken && s.mcExpiresAt > Date.now() + 60000) {
    return { ...acc, accessToken: s.mcAccessToken };
  }
  if (!s.refreshToken) throw new Error('Microsoft 登录已过期，请重新登录');

  const cfg = store.config();
  const clientId = String(cfg.clientId || auth.DEFAULT_CLIENT_ID).trim() || auth.DEFAULT_CLIENT_ID;
  const t = await auth.refreshMsToken(clientId, s.refreshToken);
  const mc = await auth.xboxChain(t.access_token);

  acc.secret = secure.encrypt(JSON.stringify({
    refreshToken: t.refresh_token || s.refreshToken,
    msAccessToken: t.access_token,
    mcAccessToken: mc.accessToken,
    mcExpiresAt: Date.now() + Math.max(300, (mc.expiresIn || 86400) - 120) * 1000,
    updatedAt: Date.now(),
  }));
  acc.name = mc.name;
  acc.uuid = mc.uuid;
  store.saveAccounts(data);
  return { ...acc, accessToken: mc.accessToken };
}

/** 官方 client-1.12.xml 使用 LegacyXMLLayout，stderr 是 log4j 事件流，需要解析 */
function levelOf(lv) {
  const u = String(lv || '').toUpperCase();
  if (u === 'ERROR' || u === 'FATAL') return 'erro';
  if (u === 'WARN') return 'warn';
  if (u === 'DEBUG' || u === 'TRACE') return 'dim';
  return 'info';
}

function emitLine(level, text) {
  if (!text || !text.trim()) return;
  const clean = text.replace(/^\[STDERR\]:?/, '').replace(/^[\s\u0000-\u001f]+/, '').replace(/\s+$/, '');
  if (!clean) return;
  // 栈帧与 Caused by 降为次要色，避免整屏红色
  const lv = /^\s*(at [\w.$]+\(|Caused by:|\.\.\. \d+ more)/.test(clean) ? 'dim' : level;
  send('launch:log', { level: lv, text: clean, time: Date.now() });
  if (logStream) logStream.write(clean + '\n');
}

function pipeLog(stream) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    if (buf.indexOf('<log4j:Event') >= 0) {
      const re = /<log4j:Event[\s\S]*?<\/log4j:Event>/g;
      let m; let last = 0;
      while ((m = re.exec(buf))) { last = re.lastIndex; handle(m[0]); }
      if (last) buf = buf.slice(last);
      return;
    }
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) {
      const lv = /ERROR|FATAL/.test(l) ? 'erro' : /WARN/.test(l) ? 'warn' : 'info';
      emitLine(lv, l);
    }
  });

  function handle(block) {
    const attr = (n) => {
      const r = new RegExp(n + '="([^"]*)"').exec(block);
      return r ? r[1] : '';
    };
    const lv = levelOf(attr('level'));
    const tag = attr('thread') && !/Render|main|Netty/i.test(attr('thread')) ? '' : '';
    const msg = (/<log4j:Message><!\[CDATA\[([\s\S]*?)\]\]><\/log4j:Message>/.exec(block) || [])[1] || '';
    const thr = (/<log4j:Throwable><!\[CDATA\[([\s\S]*?)\]\]><\/log4j:Throwable>/.exec(block) || [])[1] || '';
    String(msg).split(/\r?\n/).forEach((l) => emitLine(lv, l));
    if (thr) String(thr).split(/\r?\n/).slice(0, 60).forEach((l) => emitLine('dim', l));
  }
}

ipcMain.handle('launch:start', async (_e, id) => {
  if (child) throw new Error('已有游戏进程在运行');
  const account = await resolveAccount();
  const cfg = store.config();
  const p = launcher.plan(id, account, {});

  fs.mkdirSync(p.gameDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  logStream = fs.createWriteStream(path.join(dirs.logs(), `launch-${stamp}.log`), { flags: 'a' });

  send('launch:log', { level: 'info', text: `--- 启动 ${id} · Java ${p.java.version} · ${cfg.memory}MB ---`, time: Date.now() });
  send('launch:log', { level: 'dim', text: `${p.javaPath} ${p.args.join(' ')}`, time: Date.now() });

  child = spawn(p.javaPath, p.args, { cwd: p.gameDir, windowsHide: true, env: process.env });
  runningId = id;

  const startedAt = Date.now();
  store.saveInstanceConfig(id, { lastPlayed: startedAt });

  child.stdout && pipeLog(child.stdout);
  child.stderr && pipeLog(child.stderr);

  child.on('error', (err) => {
    send('launch:log', { level: 'erro', text: '进程启动失败: ' + err.message, time: Date.now() });
    send('launch:state', { state: 'failed', id, error: err.message });
    child = null; runningId = null;
    if (logStream) { logStream.end(); logStream = null; }
  });

  child.on('exit', (code) => {
    const dur = Math.round((Date.now() - startedAt) / 1000);
    store.saveInstanceConfig(id, { lastExit: { code, at: Date.now(), duration: dur } });
    send('launch:log', { level: code === 0 ? 'info' : 'erro', text: `游戏进程退出，代码 ${code}，运行 ${dur}s`, time: Date.now() });
    send('launch:state', { state: code === 0 ? 'exited' : 'crashed', id, code, duration: dur });
    child = null; runningId = null;
    if (logStream) { logStream.end(); logStream = null; }
    if (cfg.closeBehavior === 'close') app.quit();
  });

  send('launch:state', { state: 'running', id, pid: child.pid });
  return { pid: child.pid, java: p.java.version, cwd: p.gameDir };
});

ipcMain.handle('launch:kill', () => {
  if (!child) return false;
  try { child.kill(); } catch {}
  return true;
});

ipcMain.handle('launch:isRunning', () => ({ running: !!child, id: runningId }));
