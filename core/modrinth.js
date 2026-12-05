'use strict';
/**
 * Modrinth 客户端：按“游戏版本 + 加载器”挑文件，并自动补齐必装依赖。
 *
 * 只做两件事：查版本、下文件。不解析 mod 之间的复杂依赖树，
 * 但会把 `dependency_type === 'required'` 的项递归装上——光影就靠这个
 * 把 Fabric API 一起带进来，否则 Iris 会在启动时崩。
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('./net');
const { gameDirPath } = require('./paths');
const { config } = require('./store');

const API = 'https://api.modrinth.com/v2';

function query(game, loader) {
  return `?game_versions=${encodeURIComponent(JSON.stringify([game]))}&loaders=${encodeURIComponent(JSON.stringify([loader]))}`;
}

async function project(idOrSlug) {
  try {
    return await net.getJSON(`${API}/project/${encodeURIComponent(idOrSlug)}`, { timeout: 20000 });
  } catch {
    return null;
  }
}

async function versions(idOrSlug, game, loader) {
  const list = await net.getJSON(`${API}/project/${encodeURIComponent(idOrSlug)}/version${query(game, loader)}`, { timeout: 20000 });
  return Array.isArray(list) ? list : [];
}

function primaryFile(v) {
  if (!v || !Array.isArray(v.files) || !v.files.length) return null;
  return v.files.find((f) => f.primary) || v.files[0];
}

function modsDir(instanceId) {
  return path.join(gameDirPath(instanceId, config().versionIsolation !== false), 'mods');
}

/**
 * 安装一组项目到实例的 mods 目录，递归补齐 required 依赖
 * @returns {{installed:Array<{title:string,file:string}>, skipped:string[]}}
 */
async function install(instanceId, slugs, game, loader, { onProgress } = {}) {
  const dir = modsDir(instanceId);
  fs.mkdirSync(dir, { recursive: true });
  const existing = new Set(fs.readdirSync(dir).map((f) => f.toLowerCase()));

  const queue = [...slugs];
  const seen = new Set();
  const installed = [];
  const skipped = [];
  let steps = 0;

  while (queue.length) {
    const key = queue.shift();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const list = await versions(key, game, loader);
    if (!list.length) {
      if (slugs.includes(key)) throw new Error(`${key} 没有适配 ${game} / ${loader} 的版本`);
      skipped.push(key);
      continue;
    }
    const v = list[0];
    const file = primaryFile(v);
    if (!file) continue;

    const proj = await project(key);
    const title = (proj && (proj.title || proj.slug)) || key;

    const filename = file.filename.replace(/[\\/:*?"<>|]/g, '_');
    const dest = path.join(dir, filename);

    steps += 1;
    if (onProgress) onProgress({ step: steps, title, file: filename, total: new Set([...slugs, ...queue]).size });

    if (!fs.existsSync(dest)) {
      await net.download(file.url, dest, { size: file.size });
      installed.push({ title, file: filename });
    } else {
      skipped.push(`${title}（已存在）`);
    }

    for (const d of v.dependencies || []) {
      if (d && d.dependency_type === 'required' && d.project_id) queue.push(d.project_id);
    }
  }

  return { installed, skipped };
}

module.exports = { install, versions, project, primaryFile, modsDir, API };
