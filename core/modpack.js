'use strict';
/**
 * Modrinth 整合包（.mrpack）导入。
 *
 * 一个 .mrpack 就是 zip：`modrinth.index.json` + `overrides/`（可选 `client-overrides/`）。
 * index 里的 files 只保存链接和哈希，mod 本体在 CDN 上，所以包本身很小。
 *
 * 导入策略：不把 mod 铺到加载器版本上，而是合成一个继承链——
 *   <包名>-<游戏版本>  ←  fabric-loader-x-y / forge  ←  原版
 * 这样两个不同的包即使用同一个 loader 也不会互相污染，
 * 而且能直接复用已有的 inheritsFrom 解析与实例隔离。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');
const { dirs, gameDirFor } = require('./paths');
const net = require('./net');
const installer = require('./install');
const fabric = require('./fabric');
const forge = require('./forge');
const version = require('./version');
const { config } = require('./store');

const OVERRIDE_PREFIXES = ['overrides/', 'client-overrides/'];

function slugify(name) {
  const s = String(name || 'modpack')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 40);
  return s || 'modpack';
}

function openIndex(file) {
  let zip;
  try {
    zip = new AdmZip(file);
  } catch {
    throw new Error('无法读取这个文件，可能不是有效的 zip');
  }
  const entry = zip.getEntry('modrinth.index.json');
  if (!entry) throw new Error('不是 Modrinth 整合包：缺少 modrinth.index.json');
  let index;
  try {
    index = JSON.parse(entry.getData().toString('utf8'));
  } catch {
    throw new Error('modrinth.index.json 解析失败');
  }
  return { zip, index };
}

/** 读索引并归纳出可展示、可执行的信息（不下载任何东西） */
function inspect(file, parsed) {
  const { index } = parsed || openIndex(file);
  const deps = index.dependencies || {};
  const game = deps.minecraft;
  if (!game) throw new Error('整合包没有声明 Minecraft 版本');

  let kind = 'vanilla';
  let loaderVer = '';
  if (deps['fabric-loader']) {
    kind = 'fabric';
    loaderVer = String(deps['fabric-loader']);
  } else if (deps.forge) {
    kind = 'forge';
    loaderVer = String(deps.forge);
  } else if (deps.quilt) {
    throw new Error('暂不支持 Quilt 整合包');
  } else if (deps.neoforge || deps['neo-forge']) {
    throw new Error('暂不支持 NeoForge 整合包');
  }

  const files = (index.files || []).filter((f) => !(f.env && f.env.client === 'unsupported'));
  const bytes = files.reduce((a, f) => a + (f.fileSize || 0), 0);

  return {
    file,
    name: index.name || '未命名整合包',
    summary: index.summary || '',
    versionId: index.versionId || '',
    game,
    kind,
    loaderVer,
    count: files.length,
    bytes,
  };
}

function sha1File(file) {
  return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

async function install(file, { onProgress, mirror = 'bmclapi', concurrency = 8 } = {}) {
  const emit = (patch) => { if (onProgress) onProgress(patch); };
  const parsed = openIndex(file);
  const { zip, index } = parsed;
  const info = inspect(file, parsed);
  const { game, kind, loaderVer } = info;

  const id = `${slugify(info.name)}-${game}`;
  const isolated = config().versionIsolation !== false;
  const gameDir = gameDirFor(id, isolated);

  const scale = (from, to) => (p) => emit({ ...p, pct: from + ((p.pct || 0) * (to - from)) / 100 });

  emit({ stage: 'meta', label: '读取整合包', pct: 1, detail: `${info.name} · ${game}`, force: true });

  // ---- 1) 原版 ----
  if (!version.exists(game)) {
    emit({ stage: 'meta', label: '安装原版', pct: 3, detail: game, force: true });
    await installer.install(game, { mirror, concurrency, onProgress: scale(3, 20) });
  }
  emit({ stage: 'meta', label: '原版就绪', pct: 20, detail: game, force: true });

  // ---- 2) 加载器 ----
  let loaderId = game;
  if (kind === 'fabric') {
    const want = `fabric-loader-${loaderVer}-${game}`;
    if (fabric.isInstalled(game, loaderVer)) {
      loaderId = want;
    } else {
      emit({ stage: 'loader', label: '安装 Fabric', pct: 22, detail: loaderVer, force: true });
      loaderId = (await fabric.install(game, loaderVer, { onProgress: scale(22, 45), mirror })).id;
    }
  } else if (kind === 'forge') {
    const want = `${game}-forge-${loaderVer}`;
    const forgeJar = path.join(dirs.versionDir(want), `${want}.jar`);
    if (version.exists(want) && fs.existsSync(forgeJar)) {
      loaderId = want;
    } else {
      emit({ stage: 'loader', label: '安装 Forge', pct: 22, detail: loaderVer, force: true });
      loaderId = (await forge.install(game, loaderVer, { onProgress: scale(22, 45), mirror })).id;
    }
  }
  emit({ stage: 'loader', label: '加载器就绪', pct: 45, detail: kind === 'vanilla' ? '原版' : `${kind} ${loaderVer}`, force: true });

  // ---- 3) 合成实例版本（继承链多一层，避免多个包共用一个 loader 目录）----
  const vdir = dirs.versionDir(id);
  fs.mkdirSync(vdir, { recursive: true });
  const synthetic = { id, inheritsFrom: loaderId, type: 'release', releaseTime: new Date().toISOString() };
  fs.writeFileSync(path.join(vdir, `${id}.json`), JSON.stringify(synthetic, null, 2), 'utf8');

  // ---- 4) 下载清单里的文件 ----
  const items = (index.files || [])
    .filter((f) => !(f.env && f.env.client === 'unsupported'))
    .map((f) => ({ ...f, dest: path.join(gameDir, ...String(f.path || '').split('/')) }));
  for (const it of items) {
    if (!it.dest.startsWith(gameDir)) throw new Error(`整合包包含非法路径：${it.path}`);
  }

  emit({ stage: 'files', label: '下载整合包文件', pct: 46, detail: `${items.length} 个文件`, done: 0, total: items.length, force: true });

  let bytes = 0;
  let done = 0;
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
    done += 1;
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

  // ---- 5) 覆盖文件 ----
  emit({ stage: 'overrides', label: '写入覆盖文件', pct: 92, detail: 'overrides', force: true });
  let overrides = 0;
  for (const e of zip.getEntries()) {
    if (e.isDirectory) continue;
    const prefix = OVERRIDE_PREFIXES.find((p) => e.entryName.startsWith(p));
    if (!prefix) continue;
    const rel = e.entryName.slice(prefix.length);
    if (!rel) continue;
    const dest = path.join(gameDir, ...rel.split('/'));
    if (!dest.startsWith(gameDir)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, e.getData());
    overrides += 1;
  }

  emit({ stage: 'done', label: '完成', pct: 100, detail: `${items.length} 个文件 · ${overrides} 个覆盖`, force: true });
  return { id, name: info.name, game, kind, loaderId, files: items.length, overrides, bytes };
}

module.exports = { install, inspect, slugify };
