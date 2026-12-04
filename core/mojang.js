'use strict';
const { getJSON } = require('./net');

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';

let cache = null;
let cacheAt = 0;

async function manifest(force = false) {
  if (!force && cache && Date.now() - cacheAt < 5 * 60 * 1000) return cache;
  const data = await getJSON(MANIFEST);
  cache = data;
  cacheAt = Date.now();
  return data;
}

async function findVersion(id) {
  const m = await manifest();
  const hit = m.versions.find((v) => v.id === id);
  if (!hit) throw new Error(`版本不存在: ${id}`);
  return hit;
}

async function versionJson(id) {
  const entry = await findVersion(id);
  return getJSON(entry.url);
}

/** 按 rules 判断是否适用于当前平台 */
function ruleAllows(rules, features = {}) {
  if (!Array.isArray(rules) || rules.length === 0) return true;
  let allow = false;
  for (const r of rules) {
    let ok = true;
    if (r.os) {
      if (r.os.name && r.os.name !== 'windows') ok = false;
      if (r.os.arch && r.os.arch !== 'x86' && process.arch === 'x64' && r.os.arch === 'x86') {
        // 32 位专用库在 64 位 JVM 上通常仍可用，不拦截
      }
      if (r.os.version && !new RegExp(r.os.version).test(require('node:os').release())) ok = false;
    }
    if (r.features) {
      for (const [k, v] of Object.entries(r.features)) {
        if (!!features[k] !== !!v) ok = false;
      }
    }
    if (ok) allow = r.action === 'allow';
  }
  return allow;
}

function mavenPath(name) {
  const parts = String(name).split(':');
  const [group, artifact, version, classifier] = parts;
  const dir = group.replace(/\./g, '/');
  const file = `${artifact}-${version}${classifier ? '-' + classifier : ''}.jar`;
  return `${dir}/${artifact}/${version}/${file}`;
}

function artifactOf(lib) {
  const a = lib.downloads && lib.downloads.artifact;
  if (a && a.path) return a;
  if (lib.name) {
    const p = mavenPath(lib.name);
    return { path: p, url: 'https://libraries.minecraft.net/' + p, size: 0 };
  }
  return null;
}

/** 把库拆成 类路径项 / 原生库 两类 */
function splitLibraries(libs, features = {}) {
  const classpath = [];
  const natives = [];
  for (const lib of libs || []) {
    if (!ruleAllows(lib.rules, features)) continue;
    const name = lib.name || '';
    const isNativeEntry = /:natives-/.test(name);

    if (lib.natives && lib.downloads && lib.downloads.classifiers) {
      const cls = lib.natives.windows;
      const c = cls && lib.downloads.classifiers[cls];
      if (c && c.path) natives.push({ path: c.path, url: c.url || 'https://libraries.minecraft.net/' + c.path, size: c.size || 0 });
    }

    const art = artifactOf(lib);
    if (!art) continue;
    const item = { path: art.path, url: art.url, size: art.size || 0 };
    if (isNativeEntry) {
      // 1.19+ 的原生库由 LWJGL 从 classpath 上的 jar 自解压，必须同时入类路径
      natives.push(item);
      classpath.push(item);
    } else {
      classpath.push(item);
    }
  }
  return { classpath, natives };
}

module.exports = { MANIFEST, manifest, findVersion, versionJson, ruleAllows, mavenPath, artifactOf, splitLibraries };
