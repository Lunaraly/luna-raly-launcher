'use strict';
/**
 * 实例内容管理：模组 / 资源包 / 光影 / 数据包。
 *
 * 只做文件层面的操作，不解析依赖、不改游戏文件：
 *   - 启用/禁用用 `.disabled` 后缀，和 HMCL 一致（游戏不会加载非 .jar/.zip 结尾的文件）
 *   - 元数据尽量从压缩包里读，读不到就退回文件名
 *   - 数据包在存档目录内，因此需要 world 参数
 */
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { gameDirPath } = require('./paths');
const { config } = require('./store');

const KINDS = {
  mods: { dir: 'mods', exts: ['.jar', '.zip'], label: '模组', accepts: ['jar', 'zip'] },
  resourcepacks: { dir: 'resourcepacks', exts: ['.zip', '.jar'], label: '资源包', accepts: ['zip'] },
  shaderpacks: { dir: 'shaderpacks', exts: ['.zip'], label: '光影', accepts: ['zip'] },
  datapacks: { dir: 'datapacks', exts: ['.zip'], label: '数据包', accepts: ['zip'] },
};

// 超过这个体积就不读元数据了，避免把整个包读进内存
const META_SIZE_LIMIT = 80 * 1024 * 1024;

function gameRoot(instanceId) {
  return gameDirPath(instanceId, config().versionIsolation !== false);
}

function dirFor(instanceId, kind, world) {
  const spec = KINDS[kind];
  if (!spec) throw new Error(`未知的内容类型：${kind}`);
  const root = gameRoot(instanceId);
  if (kind === 'datapacks') {
    if (!world) throw new Error('数据包需要先选择一个存档');
    return path.join(root, 'saves', world, 'datapacks');
  }
  return path.join(root, spec.dir);
}

function unquote(raw) {
  const v = String(raw || '').trim();
  if (v.startsWith('"""')) return v.slice(3).replace(/"""$/, '').trim();
  const m = /^"((?:[^"\\]|\\.)*)"/.exec(v);
  if (m) return m[1].replace(/\\"/g, '"').trim();
  return v.split(/\s+#/)[0].trim();
}

/** mods.toml / neoforge.mods.toml 只取第一个 [[mods]] 段 */
function parseModsToml(text) {
  const parts = String(text).split(/^\s*\[\[\s*mods\s*\]\]\s*$/m);
  const body = parts[1] || '';
  const val = (key) => {
    const m = new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$', 'm').exec(body);
    return m ? unquote(m[1]) : '';
  };
  let authors = val('authors');
  if (authors.includes('[')) {
    // 旧格式是 [["名字","角色"], …]，抽出引号里的第一项即可
    const names = authors.match(/"([^"]+)"/g) || [];
    authors = names.map((s) => s.replace(/"/g, '')).filter((_, i) => i % 2 === 0).join(', ');
  }
  return {
    title: val('displayName') || val('modId'),
    version: val('version'),
    author: authors,
    desc: val('description'),
    id: val('modId'),
  };
}

function packDescription(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return desc;
  if (Array.isArray(desc)) return desc.map(packDescription).filter(Boolean).join(' ');
  if (desc.text) return String(desc.text);
  if (desc.translate) return String(desc.translate);
  return '';
}

function readMeta(file, kind) {
  const out = { title: '', version: '', author: '', desc: '', format: '' };
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return out;
  }
  if (stat.size > META_SIZE_LIMIT) {
    out.desc = '文件较大，已跳过元数据读取';
    return out;
  }
  let zip;
  try {
    zip = new AdmZip(file);
  } catch {
    out.desc = '压缩包无法读取（可能已损坏）';
    return out;
  }
  const readText = (entry) => {
    const e = zip.getEntry(entry);
    return e ? e.getData().toString('utf8') : null;
  };
  const readJSON = (entry) => {
    const t = readText(entry);
    if (!t) return null;
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };

  if (kind === 'mods') {
    const fabric = readJSON('fabric.mod.json');
    if (fabric) {
      out.title = fabric.name || fabric.id || '';
      out.version = typeof fabric.version === 'string' ? fabric.version : '';
      out.id = fabric.id || '';
      const a = fabric.authors;
      out.author = Array.isArray(a) ? a.map((x) => (typeof x === 'string' ? x : x && x.name)).filter(Boolean).join(', ') : a && a.name ? a.name : '';
      out.desc = typeof fabric.description === 'string' ? fabric.description : fabric.description && fabric.description.text ? fabric.description.text : '';
      out.loader = 'Fabric';
      return out;
    }
    const quilt = readJSON('quilt.mod.json');
    if (quilt && quilt.quilt_loader) {
      const q = quilt.quilt_loader;
      const md = q.metadata || {};
      out.title = md.name || q.id || '';
      out.version = typeof q.version === 'string' ? q.version : '';
      out.id = q.id || '';
      out.author = md.contributors && typeof md.contributors === 'object' ? Object.keys(md.contributors).join(', ') : '';
      out.desc = typeof md.description === 'string' ? md.description : '';
      out.loader = 'Quilt';
      return out;
    }
    const toml = readText('META-INF/mods.toml') || readText('META-INF/neoforge.mods.toml');
    if (toml) {
      const parsed = parseModsToml(toml);
      out.title = parsed.title || '';
      out.version = parsed.version || '';
      out.author = parsed.author || '';
      out.desc = parsed.desc || '';
      out.id = parsed.id || '';
      out.loader = readText('META-INF/neoforge.mods.toml') ? 'NeoForge' : 'Forge';
      return out;
    }
    const legacy = readJSON('mcmod.info');
    const item = Array.isArray(legacy) ? legacy[0] : legacy && legacy.modList ? legacy.modList[0] : null;
    if (item) {
      out.title = item.name || item.modid || '';
      out.version = item.version || '';
      out.author = Array.isArray(item.authorList) ? item.authorList.join(', ') : item.authorList || '';
      out.desc = item.description || '';
      out.id = item.modid || '';
      out.loader = 'Forge';
      return out;
    }
    return out;
  }

  if (kind === 'resourcepacks' || kind === 'datapacks') {
    const mcmeta = readJSON('pack.mcmeta');
    if (mcmeta && mcmeta.pack) {
      out.version = mcmeta.pack.pack_format ? `格式 ${mcmeta.pack.pack_format}` : '';
      out.desc = packDescription(mcmeta.pack.description);
      out.format = mcmeta.pack.pack_format || '';
    }
    return out;
  }

  // 光影包没有统一元数据，只确认里面确实有 shaders 目录
  try {
    const has = zip.getEntries().some((e) => /(^|\/)shaders\//.test(e.entryName));
    out.loader = has ? 'shader' : '';
  } catch {
    /* ignore */
  }
  return out;
}

function describe(dir, file, kind) {
  const spec = KINDS[kind];
  const enabled = !/\.disabled$/i.test(file);
  const name = file.replace(/\.disabled$/i, '');
  const ext = path.extname(name).toLowerCase();
  if (!spec.exts.includes(ext)) return null;
  const full = path.join(dir, file);
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    return null;
  }
  const meta = readMeta(full, kind);
  return {
    file,
    base: name,
    enabled,
    size: st.size,
    mtime: st.mtimeMs,
    id: meta.id || '',
    title: meta.title || name.replace(/\.(jar|zip)$/i, ''),
    version: meta.version || '',
    author: meta.author || '',
    desc: meta.desc || '',
    loader: meta.loader || '',
    note: meta.format ? `格式 ${meta.format}` : '',
  };
}

function list(instanceId, kind, { world } = {}) {
  const dir = dirFor(instanceId, kind, world);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dir, items: [], missing: true };
  }
  const items = entries
    .filter((e) => e.isFile())
    .map((e) => describe(dir, e.name, kind))
    .filter(Boolean)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.title.localeCompare(b.title));
  return { dir, items, missing: false };
}

function toggle(instanceId, kind, file, { world } = {}) {
  const dir = dirFor(instanceId, kind, world);
  const src = path.join(dir, path.basename(file));
  if (!fs.existsSync(src)) throw new Error('文件不存在，可能已被移动或删除');
  const target = /\.disabled$/i.test(src) ? src.replace(/\.disabled$/i, '') : src + '.disabled';
  fs.renameSync(src, target);
  return { file: path.basename(target), enabled: !/\.disabled$/i.test(target) };
}

function remove(instanceId, kind, file, { world } = {}) {
  const dir = dirFor(instanceId, kind, world);
  const base = path.basename(file);
  const full = path.join(dir, base);
  if (!full.startsWith(dir)) throw new Error('非法的文件路径');
  if (!fs.existsSync(full)) throw new Error('文件不存在');
  fs.unlinkSync(full);
  return { removed: base };
}

/** 从任意位置复制进来，重名自动加序号，不覆盖已有文件 */
function install(instanceId, kind, srcPaths, { world } = {}) {
  const dir = dirFor(instanceId, kind, world);
  fs.mkdirSync(dir, { recursive: true });
  const added = [];
  for (const src of srcPaths || []) {
    const base = path.basename(src);
    let dest = path.join(dir, base);
    if (fs.existsSync(dest)) {
      const stem = path.basename(base, path.extname(base));
      const ext = path.extname(base);
      let n = 1;
      while (fs.existsSync(path.join(dir, `${stem}-${n}${ext}`))) n += 1;
      dest = path.join(dir, `${stem}-${n}${ext}`);
    }
    fs.copyFileSync(src, dest);
    added.push(path.basename(dest));
  }
  return added;
}

function worlds(instanceId) {
  const root = gameRoot(instanceId);
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(path.join(root, 'saves'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  return dirs
    .map((name) => {
      let packs = 0;
      try {
        packs = fs.readdirSync(path.join(root, 'saves', name, 'datapacks')).filter((f) => /\.zip$/i.test(f)).length;
      } catch {
        packs = 0;
      }
      return { name, packs };
    })
    .sort((a, b) => b.packs - a.packs || a.name.localeCompare(b.name));
}

function accepts(kind) {
  return (KINDS[kind] && KINDS[kind].accepts) || ['jar', 'zip'];
}

module.exports = { KINDS, list, toggle, remove, install, worlds, accepts, dirFor };
