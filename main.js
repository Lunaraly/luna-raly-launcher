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
const net = require('./core/net');
const instanceOps = require('./core/instance');
const auth = require('./core/auth');
const secure = require('./core/secure');
const yggdrasil = require('./core/yggdrasil');
const injector = require('./core/injector');
const forge = require('./core/forge');
const neoforge = require('./core/neoforge');
const fabric = require('./core/fabric');
const versionRepo = require('./core/version');
const updater = require('./core/updater');
const content = require('./core/content');
const modrinth = require('./core/modrinth');
const modpack = require('./core/modpack');
const crypto = require('node:crypto');

// 便携模式：数据目录始终跟随可执行文件
setRoot(app.isPackaged ? path.dirname(process.execPath) : __dirname);
ensure();
// 便携：Chromium 的缓存也留在程序目录，避免写入 %APPDATA%
app.setPath('userData', path.join(dirs.data(), 'chromium'));
app.setPath('sessionData', path.join(dirs.data(), 'chromium'));

// 单实例锁：重复启动时聚焦已有窗口，避免两个进程并发写 .lrl 配置
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
}

let win = null;
const running = new Map(); // id -> { child, startedAt, logStream, stopRequested }
let msFlow = null;

/** 日志页的分发口：关掉「显示启动日志」后仍然写文件，只是不推到界面 */
function uiLog(payload) {
  try {
    if (store.config().showLog === false) return;
  } catch { /* 配置读不到就照常推送 */ }
  send('launch:log', payload);
}

function logAuth(tag, detail) {
  const line = `[${new Date().toISOString()}] ${tag} ${detail || ''}`;
  try {
    fs.appendFileSync(path.join(dirs.logs(), 'auth.log'), line + '\n');
  } catch { /* ignore */ }
  uiLog({ level: /FAIL|ERR/i.test(tag) ? 'erro' : 'info', text: `[auth] ${tag} ${detail || ''}`, time: Date.now() });
}

const publicAccount = (a) => {
  const { secret, ...rest } = a;
  return rest;
};

const send = (ch, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(ch, payload);
};

/** 读取上次的窗口位置，越界（比如外接屏拔了）就退回默认尺寸 */
function restoreBounds() {
  const b = store.config().windowBounds;
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return null;
  if (b.width < 960 || b.height < 640) return null;
  try {
    const { screen } = require('electron');
    const area = screen.getDisplayMatching({ x: b.x || 0, y: b.y || 0, width: b.width, height: b.height }).workArea;
    const inView = b.x >= area.x - 40 && b.y >= area.y - 40
      && b.x + b.width <= area.x + area.width + 40
      && b.y + b.height <= area.y + area.height + 40;
    if (!inView) return { width: b.width, height: b.height };
  } catch { /* 拿不到屏幕信息就按原样用 */ }
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  if (win.isMaximized() || win.isFullScreen()) return;
  const b = win.getBounds();
  store.saveConfig({ windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height } });
}

function createWindow() {
  const saved = restoreBounds();
  win = new BrowserWindow({
    width: saved ? saved.width : 1380,
    height: saved ? saved.height : 846,
    ...(saved ? { x: saved.x, y: saved.y } : {}),
    minWidth: 960,
    minHeight: 640,
    frame: false,
    transparent: true,
    hasShadow: false,
    show: false,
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

  let boundsTimer = null;
  const queueSaveBounds = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(saveBounds, 700);
  };
  win.on('resize', queueSaveBounds);
  win.on('move', queueSaveBounds);
  win.on('close', () => { clearTimeout(boundsTimer); saveBounds(); });
  win.on('maximize', () => send('win:state', { maximized: true }));
  win.on('unmaximize', () => send('win:state', { maximized: false }));
  ipcMain.handle('win:getBounds', () => (win ? win.getBounds() : null));
  ipcMain.handle('win:setBounds', (_e, rect) => {
    if (!win || !rect || typeof rect !== 'object') return false;
    const b = {};
    for (const k of ['x', 'y', 'width', 'height']) {
      const v = Number(rect[k]);
      if (Number.isFinite(v)) b[k] = Math.round(v);
    }
    win.setBounds(b);
    return true;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.lunaraly.launcher');
  Menu.setApplicationMenu(null);
  updater.cleanUpdateDir();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  for (const e of running.values()) { try { e.child.kill(); } catch { /* ignore */ } }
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
    logsDir: dirs.logs(),
    platform: `${process.platform}-${process.arch}`,
    totalMem: Math.round(require('node:os').totalmem() / 1048576),
    packaged: app.isPackaged,
    java: jre ? { ...jre } : null,
    javas: java.candidates().map((x) => java.inspect(x)).filter(Boolean),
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

ipcMain.handle('versions:clone', (_e, { id, newId }) => instanceOps.clone(id, newId));

ipcMain.handle('versions:rename', (_e, { id, newId }) => {
  if (running.size) throw new Error('有实例正在运行，先结束游戏再重命名');
  return instanceOps.rename(id, newId);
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

/* ------------------------------ 模组加载器 ------------------------------ */
const LOADERS = { forge, fabric, neoforge };

ipcMain.handle('loaders:list', async (_e, { kind, game }) => {
  const mod = LOADERS[kind];
  if (!mod) throw new Error(`不支持的加载器：${kind}`);
  return mod.loaders(game);
});

ipcMain.handle('loaders:install', async (_e, { kind, game, ver }) => {
  const mod = LOADERS[kind];
  if (!mod) throw new Error(`不支持的加载器：${kind}`);
  const cfg = store.config();
  const tag = `${kind}-${game}`;

  // 加载器需要原版作为基础，缺什么补什么
  if (!versionRepo.exists(game)) {
    send('install:progress', { id: game, stage: 'meta', label: '安装原版', pct: 0, detail: '先安装基础版本', force: true });
    await installer.install(game, {
      mirror: cfg.mirror,
      concurrency: cfg.concurrency,
      onProgress: (p) => send('install:progress', { id: game, ...p }),
    });
  }

  const result = await mod.install(game, ver, {
    mirror: cfg.mirror,
    onProgress: (p) => send('install:progress', { id: tag, stage: p.stage || 'loader', label: p.label || '安装加载器', pct: p.pct || 0, detail: p.detail || '', force: p.force }),
  });
  return result;
});

/* ------------------------------ 整合包 ------------------------------ */
ipcMain.handle('modpack:pick', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '选择 Modrinth 整合包',
    properties: ['openFile'],
    filters: [{ name: 'Modrinth 整合包', extensions: ['mrpack', 'zip'] }],
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { canceled: true };
  const file = res.filePaths[0];
  const info = modpack.inspect(file);
  return { canceled: false, ...info, file };
});

ipcMain.handle('modpack:install', async (_e, { file, targetInstance }) => {
  const cfg = store.config();
  const r = await modpack.install(file, {
    mirror: cfg.mirror,
    concurrency: cfg.concurrency,
    targetInstance: targetInstance || '',
    onProgress: (p) => send('install:progress', { id: 'modpack', ...p }),
  });
  uiLog({
    level: 'info',
    text: r.raw
      ? `导入完整包「${r.name}」：${r.files} 个文件 → ${r.id}`
      : `导入整合包「${r.name}」：${r.files} 个文件、${r.overrides} 个覆盖文件，版本 ${r.game}`,
    time: Date.now(),
  });
  return r;
});

/* ------------------------------ 实例内容 ------------------------------ */
ipcMain.handle('content:list', (_e, { id, kind, world }) => content.list(id, kind, { world }));
ipcMain.handle('content:toggle', (_e, { id, kind, file, world }) => content.toggle(id, kind, file, { world }));
ipcMain.handle('content:remove', (_e, { id, kind, file, world }) => content.remove(id, kind, file, { world }));
ipcMain.handle('content:worlds', (_e, { id }) => content.worlds(id));

ipcMain.handle('content:openDir', async (_e, { id, kind, world }) => {
  const dir = content.dirFor(id, kind, world);
  fs.mkdirSync(dir, { recursive: true });
  await shell.openPath(dir);
  return dir;
});

ipcMain.handle('content:installPaths', (_e, { id, kind, world, paths }) => {
  const list = (paths || []).filter((x) => typeof x === 'string' && x);
  if (!list.length) return { added: [] };
  return { added: content.install(id, kind, list, { world }) };
});

ipcMain.handle('content:install', async (_e, { id, kind, world }) => {
  const label = (content.KINDS[kind] && content.KINDS[kind].label) || '内容';
  const res = await dialog.showOpenDialog(win, {
    title: `选择要安装的${label}文件`,
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: `${label}文件`, extensions: content.accepts(kind) }],
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { canceled: true, added: [] };
  const added = content.install(id, kind, res.filePaths, { world });
  return { canceled: false, added };
});

/* ------------------------------ 光影支持 ------------------------------ */
function versionInfo(id) {
  const hit = installer.listLocal().find((v) => v.id === id);
  if (!hit) throw new Error('实例不存在，请先刷新版本列表');
  return hit;
}

ipcMain.handle('shader:status', (_e, { id }) => {
  const v = versionInfo(id);
  const game = v.baseVersion || v.id;
  const loader = v.loader;
  const mods = content.list(id, 'mods', {}).items;
  const hasIris = mods.some((m) => /^iris$/i.test(m.id || '') || /^iris/i.test(m.base));
  const hasOculus = mods.some((m) => /^oculus$/i.test(m.id || '') || /^oculus/i.test(m.base));

  let plan = [];
  let reason = '';
  if (loader === 'Fabric') plan = ['iris'];
  else if (loader === 'Forge') plan = ['oculus'];
  else if (loader === 'NeoForge') reason = 'NeoForge 暂无稳定的光影加载器，建议用 Fabric + Iris';
  else reason = '光影需要 Fabric（Iris）或 Forge（Oculus）作为前置，当前实例是原版';

  return { game, loader, plan, reason, hasIris, hasOculus, ready: plan.length > 0 && (hasIris || hasOculus) };
});

ipcMain.handle('shader:install', async (_e, { id, slugs }) => {
  const v = versionInfo(id);
  const game = v.baseVersion || v.id;
  const loader = String(v.loader || '').toLowerCase();
  if (!['fabric', 'forge', 'neoforge', 'quilt'].includes(loader)) {
    throw new Error('当前实例不是模组加载器版本，无法安装光影支持');
  }
  const list = Array.isArray(slugs) && slugs.length ? slugs : (loader === 'fabric' ? ['iris'] : ['oculus']);
  const res = await modrinth.install(id, list, game, loader, {
    onProgress: (p) => send('shader:progress', { id, ...p }),
  });
  uiLog({
    level: 'info',
    text: `光影支持：已安装 ${res.installed.map((x) => x.title).join('、') || '（无需下载）'}`,
    time: Date.now(),
  });
  return { ...res, game, loader };
});

/* ------------------------------ 更新检查 ------------------------------ */
function versionGt(a, b) {
  const pa = String(a).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

ipcMain.handle('app:checkUpdate', async () => {
  const current = app.getVersion();
  const repo = 'https://github.com/Lunaraly/luna-raly-launcher';
  try {
    const buf = await net.request(`${repo.replace('https://github.com', 'https://api.github.com/repos')}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    const rel = JSON.parse(buf.toString('utf8'));
    const latest = String(rel.tag_name || '').replace(/^v/i, '');
    return { current, latest, url: rel.html_url || repo, newer: !!latest && versionGt(latest, current) };
  } catch (e) {
    if (/HTTP 404/.test(e.message)) return { current, latest: '', url: repo, newer: false, noRelease: true };
    throw new Error('检查更新失败：' + e.message);
  }
});

ipcMain.handle('update:apply', async () => {
  try {
    await updater.applyUpdate({
      onProgress: (p) => send('update:progress', p),
    });
    // 脚本已脱离启动：1.5s 后正常退出；若退出被挂起，8s 强制退出兜底，
    // 否则替换脚本会一直等本进程退出（看起来像卡死）
    setTimeout(() => app.quit(), 1500);
    setTimeout(() => app.exit(0), 8000);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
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

ipcMain.handle('accounts:yggLogin', async (_e, { apiRoot, username, password }) => {
  try {
    logAuth('yggdrasil', `server=${apiRoot}`);
    const meta = await yggdrasil.metadata(apiRoot);
    const clientToken = crypto.randomUUID();
    const sess = await yggdrasil.authenticate(meta.root, String(username || '').trim(), String(password || ''), clientToken);
    const data = store.accounts();
    let acc = data.list.find((a) => a.type === 'yggdrasil' && a.apiRoot === meta.root && a.uuid === sess.profile.id);
    if (!acc) {
      acc = { id: crypto.randomUUID(), type: 'yggdrasil', createdAt: Date.now() };
      data.list.push(acc);
    }
    acc.name = sess.profile.name;
    acc.uuid = sess.profile.id;
    acc.apiRoot = meta.root;
    acc.serverName = meta.serverName;
    acc.prefetched = meta.prefetched;
    acc.secret = secure.encrypt(JSON.stringify({ accessToken: sess.accessToken, clientToken: sess.clientToken }));
    data.current = acc.id;
    store.saveAccounts(data);
    logAuth('yggdrasil-ok', `${meta.serverName} / ${acc.name}`);
    return { ok: true, account: publicAccount(acc) };
  } catch (e) {
    logAuth('FAIL', `yggdrasil ${e.message}`);
    return { ok: false, message: e.message };
  }
});

ipcMain.handle('accounts:yggTest', async (_e, apiRoot) => {
  try {
    const meta = await yggdrasil.metadata(apiRoot);
    return { ok: true, serverName: meta.serverName, implementation: meta.implementation };
  } catch (e) {
    return { ok: false, message: e.message };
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
  if (acc.type === 'yggdrasil') {
    let ys = {};
    try { ys = JSON.parse(secure.decrypt(acc.secret) || '{}'); } catch { ys = {}; }
    if (!ys.accessToken) throw new Error('第三方账号的登录信息缺失，请重新添加');
    const ok = await yggdrasil.validate(acc.apiRoot, ys.accessToken, ys.clientToken).catch(() => false);
    if (ok) return { ...acc, accessToken: ys.accessToken };
    const r = await yggdrasil.refresh(acc.apiRoot, ys.accessToken, ys.clientToken);
    acc.secret = secure.encrypt(JSON.stringify({ accessToken: r.accessToken, clientToken: r.clientToken }));
    store.saveAccounts(data);
    return { ...acc, accessToken: r.accessToken };
  }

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

function emitLine(level, text, logStream) {
  if (!text || !text.trim()) return;
  const clean = text.replace(/^\[STDERR\]:?/, '').replace(/^[\s\u0000-\u001f]+/, '').replace(/\s+$/, '');
  if (!clean) return;
  // 栈帧与 Caused by 降为次要色，避免整屏红色
  const lv = /^\s*(at [\w.$]+\(|Caused by:|\.\.\. \d+ more)/.test(clean) ? 'dim' : level;
  uiLog({ level: lv, text: clean, time: Date.now() });
  if (logStream) logStream.write(clean + '\n');
}

function pipeLog(stream, logStream) {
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
      emitLine(lv, l, logStream);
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
    String(msg).split(/\r?\n/).forEach((l) => emitLine(lv, l, logStream));
    if (thr) String(thr).split(/\r?\n/).slice(0, 60).forEach((l) => emitLine('dim', l, logStream));
  }
}

ipcMain.handle('launch:start', async (_e, id) => {
  if (running.has(id)) throw new Error(`实例 ${id} 已在运行`);
  const account = await resolveAccount();
  const cfg = store.config();

  let injectorPath = null;
  let prefetched = null;
  if (account.type === 'yggdrasil') {
    injectorPath = await injector.ensure();
    prefetched = account.prefetched || (await yggdrasil.metadata(account.apiRoot)).prefetched;
    uiLog({ level: 'info', text: `第三方验证：${account.serverName || account.apiRoot} · injector ${injector.version() || ''}`, time: Date.now() });
  }

  const p = launcher.plan(id, account, { injector: injectorPath, prefetched });

  fs.mkdirSync(p.gameDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const entry = {
    child: null,
    startedAt: Date.now(),
    logStream: fs.createWriteStream(path.join(dirs.logs(), `launch-${stamp}.log`), { flags: 'a' }),
    stopRequested: false,
  };
  running.set(id, entry);

  uiLog({ level: 'info', text: `--- 启动 ${id} · Java ${p.java.version} · ${cfg.memory}MB ---`, time: Date.now() });
  uiLog({ level: 'dim', text: `${p.javaPath} ${p.args.join(' ')}`, time: Date.now() });

  entry.child = spawn(p.javaPath, p.args, { cwd: p.gameDir, windowsHide: true, env: process.env });
  store.saveInstanceConfig(id, { lastPlayed: entry.startedAt });

  entry.child.stdout && pipeLog(entry.child.stdout, entry.logStream);
  entry.child.stderr && pipeLog(entry.child.stderr, entry.logStream);

  const cleanup = () => {
    running.delete(id);
    if (entry.logStream) { entry.logStream.end(); entry.logStream = null; }
  };

  entry.child.on('error', (err) => {
    entry.stopRequested = false;
    uiLog({ level: 'erro', text: '进程启动失败: ' + err.message, time: Date.now() });
    send('launch:state', { state: 'failed', id, error: err.message });
    cleanup();
  });

  entry.child.on('exit', (rawCode) => {
    const dur = Math.round((Date.now() - entry.startedAt) / 1000);
    const intentional = entry.stopRequested;
    entry.stopRequested = false;
    // 主动结束进程时 Windows 给出的退出码是 null，不能等同于崩溃
    const code = intentional ? 0 : rawCode;
    store.saveInstanceConfig(id, { lastExit: { code, at: Date.now(), duration: dur, intentional } });
    uiLog({
      level: code === 0 ? 'info' : 'erro',
      text: `${id} 游戏进程${intentional ? '已被手动结束' : '退出'}，代码 ${code === null ? 'null' : code}，运行 ${dur}s`,
      time: Date.now(),
    });
    send('launch:state', {
      state: code === 0 ? 'exited' : 'crashed',
      id,
      code,
      duration: dur,
      intentional,
    });
    cleanup();
    // 所有实例都结束了才考虑退出启动器；异常退出且勾了「崩溃时保留窗口」时不退出
    if (!running.size && cfg.closeBehavior === 'close') {
      const keepOnCrash = code !== 0 && cfg.crashKeep !== false;
      if (!keepOnCrash) app.quit();
    }
  });

  send('launch:state', { state: 'running', id, pid: entry.child.pid });
  return { pid: entry.child.pid, java: p.java.version, cwd: p.gameDir };
});

ipcMain.handle('launch:kill', (_e, id) => {
  const ids = id && running.has(id) ? [id] : [...running.keys()];
  if (!ids.length) return false;
  for (const k of ids) {
    const e = running.get(k);
    if (!e) continue;
    e.stopRequested = true;
    try { e.child.kill(); } catch { /* 进程可能已经退出 */ }
  }
  return true;
});

ipcMain.handle('launch:isRunning', () => ({ ids: [...running.keys()] }));
