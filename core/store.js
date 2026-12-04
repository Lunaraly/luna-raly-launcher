'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { dirs } = require('./paths');

const DEFAULTS = {
  memory: 4096,
  minMemory: 1024,
  javaPath: '',
  jvmArgs: '-XX:+UseG1GC -XX:MaxGCPauseMillis=50',
  windowWidth: 1280,
  windowHeight: 720,
  fullscreen: false,
  mirror: 'bmclapi',
  concurrency: 8,
  closeBehavior: 'keep',
  versionIsolation: true,
  showLog: true,
  theme: 'dark',
  blur: 22,
  lastVersion: '',
  instances: {},
};

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

let cache = null;

function config() {
  if (!cache) cache = { ...DEFAULTS, ...readJSON(dirs.config(), {}) };
  cache.instances = cache.instances || {};
  return cache;
}

function saveConfig(patch) {
  const next = { ...config(), ...patch };
  cache = next;
  writeJSON(dirs.config(), next);
  return next;
}

/** 单实例配置覆盖（内存 / Java / 窗口 / 参数） */
function instanceConfig(id) {
  const all = config().instances || {};
  return { ...{}, ...(all[id] || {}) };
}

function saveInstanceConfig(id, patch) {
  const all = { ...(config().instances || {}) };
  all[id] = { ...(all[id] || {}), ...patch };
  saveConfig({ instances: all });
  return all[id];
}

function accounts() {
  return readJSON(dirs.accounts(), { list: [], current: '' });
}

function saveAccounts(data) {
  writeJSON(dirs.accounts(), data);
}

module.exports = {
  DEFAULTS, config, saveConfig, instanceConfig, saveInstanceConfig,
  accounts, saveAccounts, readJSON, writeJSON,
};
