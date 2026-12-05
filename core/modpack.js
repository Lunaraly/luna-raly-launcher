'use strict';
/**
 * 整合包导入，支持四种来源：
 *
 *   modrinth     .mrpack，index 里只存链接，文件需在线下载
 *   curseforge   manifest.json + overrides/，mod 只有 projectID/fileID，
 *                没有 API key 就下不到；除非压缩包里直接带了 mod
 *   prism        Prism/MultiMC 导出的实例（mmc-pack.json + .minecraft/）
 *   raw          没有清单的“完整包”——别人打好的压缩包，里面就是 mods/config
 *
 * 前三种能推断出游戏版本与加载器，导入时新建独立实例（继承链：
 * <包名>-<游戏版本> ← 加载器 ← 原版）。
 * raw 推断不出版本，因此导入到调用方指定的现有实例。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');
const { dirs, gameDirFor, gameDirPath } = require('./paths');
const net = require('./net');
const installer = require('./install');
const fabric = require('./fabric');
const forge = require('./forge');
const neoforge = require('./neoforge');
const version = require('./version');
const { config } = require('./store');

// 这些顶层名字说明 zip 本身就是游戏目录，不能当成“外层包了一层文件夹”剥掉
const GAME_DIRS = ['mods', 'config', 'defaultconfigs', 'resourcepacks', 'shaderpacks', 'saves', 'scripts', 'kubejs'];
const JUNK = /(^|\/)(__MACOSX|\.DS_Store|\.git)(\/|$)/;
const META_FILES = ['manifest.json', 'mmc-pack.json', 'modrinth.index.json', 'instance.cfg', 'icon.png'];

function slugify(name) {
  const s = String(name || 'modpack')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 40);
  return s || 'modpack';
}

function openZip(file) {
  try {
    return new AdmZip(file);
  } catch {
    throw new Error('无法读取这个文件，可能不是有效的 zip');
  }
}

function readJSONEntry(zip, name) {
  const e = zip.getEntry(name);
  if (!e) return null;
  try {
    return JSON.parse(e.getData().toString('utf8'));
  } catch {
    return null;
  }
}

/** CurseForge 的 modLoaders id 形如 forge-47.2.0 / fabric-0.15.11 / neoforge-20.4.80 */
function parseLoaderId(id) {
  const m = /^(forge|fabric|neoforge|quilt)-(.+)$/i.exec(String(id || '').trim());
  if (!m) return null;
  return { kind: m[1].toLowerCase(), ver: m[2] };
}

/** Prism/MultiMC 的组件 uid */
function parseComponents(mmc) {
  const comps = (mmc && mmc.components) || [];
  const game = (comps.find((c) => c.uid === 'net.minecraft') || {}).version || '';
  const fabricC = comps.find((c) => /fabric-loader/.test(c.uid || ''));
  const forgeC = comps.find((c) => /net\.minecraftforge|neoforged/.test(c.uid || ''));
  if (fabricC) return { game, kind: 'fabric', ver: fabricC.version || '' };
  if (forgeC) return { game, kind: /neoforged/.test(forgeC.uid) ? 'neoforge' : 'forge', ver: forgeC.version || '' };
  return { game, kind: 'vanilla', ver: '' };
}

/** 判断压缩包内容该从哪一层开始算作游戏目录 */
function detectRoot(names) {
  const tops = new Set();
  let hasTopFile = false;
  for (const n of names) {
    if (JUNK.test(n)) continue;
    const seg = n.split('/')[0];
    if (!seg) continue;
    if (n.indexOf('/') === -1) hasTopFile = true;
    tops.add(seg);
  }
  if (hasTopFile || tops.size !== 1) return '';
  const only = [...tops][0];
  // 单层目录，但名字本身就是游戏目录：这层不能剥
  if (GAME_DIRS.includes(only.toLowerCase())) return '';
  return only + '/';
}

/** 只读索引，不下载任何东西 */
function inspect(file) {
  const zip = openZip(file);
  const names = zip.getEntries().map((e) => e.entryName);
  const base = path.basename(file).replace(/\.(mrpack|zip)$/i, '');

  // ---- Modrinth ----
  const mrIndex = readJSONEntry(zip, 'modrinth.index.json');
  if (mrIndex) {
    const deps = mrIndex.dependencies || {};
    const game = deps.minecraft;
    if (!game) throw new Error('整合包没有声明 Minecraft 版本');
    let kind = 'vanilla';
    let loaderVer = '';
    if (deps['fabric-loader']) { kind = 'fabric'; loaderVer = String(deps['fabric-loader']); }
    else if (deps.forge) { kind = 'forge'; loaderVer = String(deps.forge); }
    else if (deps.quilt) throw new Error('暂不支持 Quilt 整合包');
    else if (deps.neoforge) { kind = 'neoforge'; loaderVer = String(deps.neoforge); }

    const files = (mrIndex.files || []).filter((f) => !(f.env && f.env.client === 'unsupported'));
    return {
      file,
      format: 'modrinth',
      name: mrIndex.name || base,
      game, kind, loaderVer,
      count: files.length,
      bytes: files.reduce((a, f) => a + (f.fileSize || 0), 0),
      root: '',
      prefixes: ['overrides/', 'client-overrides/'],
      note: '',
    };
  }

  // ---- CurseForge ----
  const cf = readJSONEntry(zip, 'manifest.json');
  if (cf && (cf.manifestType === 'minecraftModpack' || cf.minecraft)) {
    const game = (cf.minecraft && cf.minecraft.version) || '';
    if (!game) throw new Error('整合包清单没有声明 Minecraft 版本');
    const list = (cf.minecraft && cf.minecraft.modLoaders) || [];
    const primary = list.find((m) => m.primary) || list[0] || {};
    const ld = parseLoaderId(primary.id);
    const kind = ld ? ld.kind : 'vanilla';
    if (kind === 'quilt') throw new Error('暂不支持 Quilt 整合包');

    const overrides = `${cf.overrides || 'overrides'}/`;
    const localMods = names.filter((n) => n.startsWith(`${overrides}mods/`) && /\.jar$/i.test(n)).length;
    const listed = (cf.files || []).filter((f) => f.required !== false).length;
    const missing = Math.max(0, listed - localMods);

    return {
      file,
      format: 'curseforge',
      name: cf.name || base,
      game, kind, loaderVer: ld ? ld.ver : '',
      count: listed,
      bytes: 0,
      root: '',
      prefixes: [overrides],
      localMods,
      needsApi: missing > 0,
      note: missing > 0
        ? `这个包只带清单：${listed} 个 mod 中 ${missing} 个需要从 CurseForge 下载，没有 API key 取不到`
        : '压缩包内已包含 mod 文件，可以直接导入',
    };
  }

  // ---- Prism / MultiMC ----
  const mmc = readJSONEntry(zip, 'mmc-pack.json');
  if (mmc) {
    const parsed = parseComponents(mmc);
    if (!parsed.game) throw new Error('实例清单里没有 Minecraft 版本信息');
    const root = names.some((n) => n.startsWith('.minecraft/')) ? '.minecraft/' : '';
    return {
      file,
      format: 'prism',
      name: base,
      game: parsed.game,
      kind: parsed.kind,
      loaderVer: parsed.ver,
      count: names.filter((n) => /\/mods\/[^/]+\.jar$/i.test(n)).length,
      bytes: 0,
      root,
      prefixes: [root],
      note: '来自 Prism / MultiMC 导出的实例',
    };
  }

  // ---- 无清单的完整包 ----
  const root = detectRoot(names);
  const mods = names.filter((n) => {
    const rel = root ? n.slice(root.length) : n;
    return /^mods\/[^/]+\.(jar|zip)$/i.test(rel);
  });
  return {
    file,
    format: 'raw',
    name: base,
    game: '',
    kind: '',
    loaderVer: '',
    count: mods.length,
    bytes: 0,
    root,
    prefixes: [root],
    note: '没有清单文件，判断不出版本与加载器，将导入到当前选中的实例',
  };
}

function sha1File(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

/** 把 zip 里某个前缀下的文件铺到目标目录 */
function extractInto(zip, destRoot, prefix, { skipRoot = [] } = {}) {
  let n = 0;
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    if (JUNK.test(e.entryName)) continue;
    if (prefix && !e.entryName.startsWith(prefix)) continue;
    const rel = prefix ? e.entryName.slice(prefix.length) : e.entryName;
    if (!rel) continue;
    if (!prefix && skipRoot.includes(rel)) continue;
    const dest = path.join(destRoot, ...rel.split('/'));
    if (!dest.startsWith(destRoot)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.getData());
    n += 1;
  }
  return n;
}

/** 确保加载器在位，返回可被继承的版本 id */
async function ensureLoader(game, kind, loaderVer, { onProgress, mirror }) {
  if (!kind || kind === 'vanilla') return game;
  if (!loaderVer) throw new Error(`整合包没有给出版本号（${kind}），无法自动安装加载器`);

  if (kind === 'fabric') {
    if (fabric.isInstalled(game, loaderVer)) return `fabric-loader-${loaderVer}-${game}`;
    return (await fabric.install(game, loaderVer, { onProgress, mirror })).id;
  }
  if (kind === 'forge') {
    const want = `${game}-forge-${loaderVer}`;
    if (version.exists(want) && fs.existsSync(path.join(dirs.versionDir(want), `${want}.jar`))) return want;
    return (await forge.install(game, loaderVer, { onProgress, mirror })).id;
  }
  if (kind === 'neoforge') {
    const want = `neoforge-${loaderVer}`;
    if (version.exists(want) && fs.existsSync(path.join(dirs.versionDir(want), `${want}.jar`))) return want;
    return (await neoforge.install(game, loaderVer, { onProgress, mirror })).id;
  }
  throw new Error(`不支持的加载器：${kind}`);
}

async function install(file, { onProgress, mirror = 'bmclapi', concurrency = 8, targetInstance = '' } = {}) {
  const emit = (patch) => { if (onProgress) onProgress(patch); };
  const info = inspect(file);
  const zip = openZip(file);
  const scale = (from, to) => (p) => emit({ ...p, pct: from + ((p.pct || 0) * (to - from)) / 100 });

  // ---------- 无清单：直接铺到现有实例 ----------
  if (info.format === 'raw') {
    if (!targetInstance) {
      throw new Error('这个压缩包没有声明游戏版本，请先在版本列表里选一个实例，再导入');
    }
    const gameDir = gameDirPath(targetInstance, config().versionIsolation !== false);
    fs.mkdirSync(gameDir, { recursive: true });
    emit({ stage: 'files', label: '解压整合包', pct: 10, detail: info.name, force: true });
    const n = extractInto(zip, gameDir, info.root, { skipRoot: META_FILES });
    emit({ stage: 'done', label: '完成', pct: 100, detail: `${n} 个文件 → ${targetInstance}`, force: true });
    return { id: targetInstance, name: info.name, game: '', kind: 'raw', files: n, overrides: 0, bytes: 0, format: 'raw', raw: true };
  }

  if (info.format === 'curseforge' && info.needsApi) {
    throw new Error(
      `「${info.name}」只包含清单，${info.count} 个 mod 需要从 CurseForge 下载。`
      + '没有 API key 无法完成导入——建议改用 Modrinth 上架的同款整合包，'
      + '或请分享者提供一个包含 mod 文件的完整压缩包。',
    );
  }

  const { game, kind, loaderVer } = info;
  const id = `${slugify(info.name)}-${game}`;
  const gameDir = gameDirFor(id, config().versionIsolation !== false);

  emit({ stage: 'meta', label: '读取整合包', pct: 1, detail: `${info.name} · ${game}`, force: true });

  // ---- 1) 原版 ----
  if (!version.exists(game)) {
    emit({ stage: 'meta', label: '安装原版', pct: 3, detail: game, force: true });
    await installer.install(game, { mirror, concurrency, onProgress: scale(3, 20) });
  }
  emit({ stage: 'meta', label: '原版就绪', pct: 20, detail: game, force: true });

  // ---- 2) 加载器 ----
  const ldLabel = kind === 'vanilla' ? '原版' : `${kind} ${loaderVer}`;
  emit({ stage: 'loader', label: '准备加载器', pct: 22, detail: ldLabel, force: true });
  const loaderId = await ensureLoader(game, kind, loaderVer, { onProgress: scale(22, 45), mirror });
  emit({ stage: 'loader', label: '加载器就绪', pct: 45, detail: ldLabel, force: true });

  // ---- 3) 合成实例版本 ----
  const vdir = dirs.versionDir(id);
  fs.mkdirSync(vdir, { recursive: true });
  fs.writeFileSync(
    path.join(vdir, `${id}.json`),
    JSON.stringify({ id, inheritsFrom: loaderId, type: 'release', releaseTime: new Date().toISOString() }, null, 2),
    'utf8',
  );

  // ---- 4) 在线文件（仅 Modrinth）----
  let bytes = 0;
  let downloaded = 0;
  if (info.format === 'modrinth') {
    const index = readJSONEntry(zip, 'modrinth.index.json');
    const items = (index.files || [])
      .filter((f) => !(f.env && f.env.client === 'unsupported'))
      .map((f) => ({ ...f, dest: path.join(gameDir, ...String(f.path || '').split('/')) }));
    for (const it of items) {
      if (!it.dest.startsWith(gameDir)) throw new Error(`整合包包含非法路径：${it.path}`);
    }
    emit({ stage: 'files', label: '下载整合包文件', pct: 46, detail: `${items.length} 个文件`, done: 0, total: items.length, force: true });

    const failures = [];
    await net.pool(items, Math.max(2, concurrency), async (it) => {
      const url = (it.downloads || [])[0];
      if (!url) return;
      await net.download(url, it.dest, { size: it.fileSize });
      const want = it.hashes && it.hashes.sha1;
      if (want && fs.existsSync(it.dest) && sha1File(it.dest) !== want) {
        fs.unlinkSync(it.dest);
        throw new Error(`文件校验失败：${it.path}`);
      }
      bytes += it.fileSize || 0;
      downloaded += 1;
    }, (d, t) => {
      emit({
        stage: 'files',
        label: '下载整合包文件',
        pct: 46 + (d / Math.max(1, t)) * 44,
        detail: `${d}/${t}`,
        done: d,
        total: t,
        bytes,
      });
    }).catch((e) => failures.push(e));
    if (failures.length) throw failures[0];
  }

  // ---- 5) 解压覆盖文件 ----
  emit({ stage: 'overrides', label: '解压覆盖文件', pct: 92, detail: (info.prefixes || []).join(' ') || '根目录', force: true });
  let overrides = 0;
  for (const prefix of info.prefixes || []) {
    overrides += extractInto(zip, gameDir, prefix, { skipRoot: META_FILES });
  }

  emit({ stage: 'done', label: '完成', pct: 100, detail: `${downloaded} 个文件 · ${overrides} 个覆盖`, force: true });
  return {
    id, name: info.name, game, kind, loaderId,
    files: downloaded, overrides, bytes, format: info.format, raw: false,
  };
}

module.exports = { install, inspect, slugify };
