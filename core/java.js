'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { dirs } = require('./paths');
const { config } = require('./store');

function scanRuntime() {
  const out = [];
  const rt = dirs.runtime();
  let dirsList = [];
  try { dirsList = fs.readdirSync(rt, { withFileTypes: true }); } catch { return out; }
  for (const d of dirsList) {
    if (!d.isDirectory()) continue;
    const exe = path.join(rt, d.name, 'bin', 'java.exe');
    if (fs.existsSync(exe)) out.push(exe);
  }
  return out;
}

function inspect(exe) {
  try {
    const r = spawnSync(exe, ['-version'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    const txt = `${r.stderr || ''}${r.stdout || ''}`;
    const m = /version "([^"]+)"/.exec(txt);
    if (!m) return null;
    const version = m[1];
    const major = /^1\.(\d+)/.test(version) ? Number(RegExp.$1) : Number(version.split('.')[0]);
    return { path: exe, version, major, bundled: exe.startsWith(dirs.runtime()) };
  } catch {
    return null;
  }
}

function candidates() {
  const cfg = config();
  const list = [];
  if (cfg.javaPath) list.push(cfg.javaPath);
  list.push(...scanRuntime());
  if (process.env.JAVA_HOME) list.push(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));
  list.push('java.exe');
  return [...new Set(list)];
}

let cached = null;

function detect(force = false) {
  if (cached && !force) return cached;
  for (const exe of candidates()) {
    const info = inspect(exe);
    if (info) { cached = info; return info; }
  }
  cached = null;
  return null;
}

/** 按版本要求挑选：优先满足 major 要求的内置运行时 */
function pickFor(requiredMajor) {
  const found = candidates().map(inspect).filter(Boolean);
  if (!found.length) return null;
  const exact = found.find((j) => j.major === requiredMajor);
  if (exact) return exact;
  const newer = found.filter((j) => j.major > requiredMajor).sort((a, b) => a.major - b.major)[0];
  return newer || found[0];
}

module.exports = { detect, pickFor, inspect, candidates, scanRuntime };
