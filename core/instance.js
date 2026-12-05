'use strict';
/**
 * 实例的复制与重命名。
 *
 * 复制不复制客户端 jar：新实例只写一个继承自源版本的 JSON，
 * 复用已有的 inheritsFrom 解析，省掉 20–40MB 的重复文件，
 * 也保证和「整合包实例」走同一条代码路径。
 *
 * 重命名要小心的三处：
 *   1. 版本目录名、JSON 文件名、JSON 里的 id 三者必须一致
 *   2. 目录里的客户端 jar 也要跟着改名（否则 jar 回退逻辑会找不到）
 *   3. 所有 inheritsFrom 指向旧 id 的子版本都要改写，否则整条链断掉
 */
const fs = require('node:fs');
const path = require('node:path');
const { dirs } = require('./paths');
const store = require('./store');
const version = require('./version');

// Windows 文件名非法字符 + 常见保留名
const BAD_CHARS = /[\\/:*?"<>|]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// 复制时跳过的大目录：日志和截图体积大、也没有复用价值
const SKIP_DIRS = new Set(['logs', 'screenshots', 'crash-reports']);

function validateId(id) {
  const s = String(id || '').trim();
  if (!s) throw new Error('名称不能为空');
  if (s.length > 48) throw new Error('名称最多 48 个字符');
  if (BAD_CHARS.test(s)) throw new Error('名称不能包含 \\ / : * ? " < > |');
  if (RESERVED.test(s)) throw new Error('这是系统保留名，换一个');
  if (s === '.' || s === '..') throw new Error('名称不合法');
  return s;
}

function versionJsonPath(id) {
  return path.join(dirs.versionDir(id), `${id}.json`);
}

function exists(id) {
  return fs.existsSync(versionJsonPath(id));
}

/** 列出所有 inheritsFrom 指向 target 的版本 */
function childrenOf(target) {
  const root = dirs.versions();
  let dirsList = [];
  try {
    dirsList = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return [];
  }
  const out = [];
  for (const d of dirsList) {
    const f = path.join(root, d.name, `${d.name}.json`);
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j.inheritsFrom === target) out.push({ id: d.name, file: f, json: j });
    } catch {
      /* 损坏的版本跳过 */
    }
  }
  return out;
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return 0;
  let count = 0;
  fs.mkdirSync(dest, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    if (e.isDirectory()) {
      count += copyDir(from, to);
    } else if (e.isFile()) {
      fs.copyFileSync(from, to);
      count += 1;
    }
  }
  return count;
}

function clone(id, newId, { withSaves = true } = {}) {
  if (!exists(id)) throw new Error(`找不到版本 ${id}`);
  const target = validateId(newId);
  if (target === id) throw new Error('新名称和原名相同');
  if (exists(target)) throw new Error(`版本 ${target} 已存在`);

  const src = version.readJson(id);
  const vdir = dirs.versionDir(target);
  fs.mkdirSync(vdir, { recursive: true });
  // 继承源版本，而不是复制整个 JSON：改动最少，jar 也能复用
  fs.writeFileSync(
    path.join(vdir, `${target}.json`),
    JSON.stringify({
      id: target,
      inheritsFrom: id,
      type: src.type || 'release',
      releaseTime: new Date().toISOString(),
    }, null, 2),
    'utf8',
  );

  const srcInst = dirs.instance(id);
  const dstInst = dirs.instance(target);
  let files = 0;
  if (fs.existsSync(srcInst)) {
    files = copyDir(srcInst, dstInst);
    if (!withSaves) {
      try { fs.rmSync(path.join(dstInst, 'saves'), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } else {
    fs.mkdirSync(dstInst, { recursive: true });
  }

  // 实例级配置（内存、JVM 参数等）一并带过去
  const cfg = store.instanceConfig(id);
  if (cfg && Object.keys(cfg).length) {
    const { lastExit, lastPlayed, ...keep } = cfg;
    store.saveInstanceConfig(target, keep);
  }

  return { id: target, from: id, files };
}

function rename(id, newId) {
  if (!exists(id)) throw new Error(`找不到版本 ${id}`);
  const target = validateId(newId);
  if (target === id) throw new Error('新名称和原名相同');
  if (exists(target)) throw new Error(`版本 ${target} 已存在`);
  if (fs.existsSync(dirs.instance(target))) throw new Error(`实例目录 ${target} 已存在`);

  const oldDir = dirs.versionDir(id);
  const newDir = dirs.versionDir(target);
  const oldInst = dirs.instance(id);
  const newInst = dirs.instance(target);

  // 1) 版本目录 + JSON 改名
  fs.renameSync(oldDir, newDir);
  const oldJson = path.join(newDir, `${id}.json`);
  const json = JSON.parse(fs.readFileSync(oldJson, 'utf8'));
  json.id = target;
  fs.writeFileSync(path.join(newDir, `${target}.json`), JSON.stringify(json, null, 2), 'utf8');
  fs.unlinkSync(oldJson);

  // 2) 客户端 jar 跟着改名（resolve 是按 <id>.jar 找的）
  const oldJar = path.join(newDir, `${id}.jar`);
  if (fs.existsSync(oldJar)) fs.renameSync(oldJar, path.join(newDir, `${target}.jar`));

  // 3) 原生库解压目录
  const oldNat = dirs.natives(id);
  if (fs.existsSync(oldNat)) {
    try { fs.renameSync(oldNat, dirs.natives(target)); } catch { /* 可能在版本目录里，忽略 */ }
  }

  // 4) 实例目录
  if (fs.existsSync(oldInst)) fs.renameSync(oldInst, newInst);

  // 5) 子版本改写 inheritsFrom
  const kids = childrenOf(id);
  for (const k of kids) {
    k.json.inheritsFrom = target;
    fs.writeFileSync(k.file, JSON.stringify(k.json, null, 2), 'utf8');
  }

  // 6) 配置：迁移实例级设置与 lastVersion
  const all = { ...(store.config().instances || {}) };
  if (all[id]) {
    all[target] = all[id];
    delete all[id];
  }
  const patch = { instances: all };
  if (store.config().lastVersion === id) patch.lastVersion = target;
  store.saveConfig(patch);

  return { id: target, from: id, children: kids.map((k) => k.id) };
}

module.exports = { clone, rename, validateId, exists, childrenOf };
