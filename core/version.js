'use strict';
/**
 * 版本 JSON 解析：处理 inheritsFrom 继承链。
 *
 * 模组加载器（Forge / Fabric / OptiFine）的版本 JSON 只有增量：
 *   - 自身目录下没有客户端 jar
 *   - libraries / arguments 需要在父版本（原版）之上叠加
 *   - mainClass 覆盖父版本
 * 启动前必须合并成一份完整清单，否则类路径会缺一半。
 */
const fs = require('node:fs');
const path = require('node:path');
const { dirs } = require('./paths');

function jsonPath(id) {
  return path.join(dirs.versionDir(id), `${id}.json`);
}

function exists(id) {
  try {
    return fs.existsSync(jsonPath(id));
  } catch {
    return false;
  }
}

function readJson(id) {
  const f = jsonPath(id);
  if (!fs.existsSync(f)) throw new Error(`版本文件缺失：${id}.json`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

/** 用 group:artifact:classifier 作为去重键，子版本覆盖父版本的同名库 */
function libKey(lib) {
  const parts = String(lib.name || '').split(':');
  const [group, artifact, , classifier] = parts;
  return `${group}:${artifact}:${classifier || ''}`;
}

function merge(parent, child) {
  const out = { ...parent, ...child };
  out.id = child.id;
  delete out.inheritsFrom;

  const libs = [];
  const index = new Map();
  for (const lib of [...(parent.libraries || []), ...(child.libraries || [])]) {
    const k = libKey(lib);
    if (index.has(k)) libs[index.get(k)] = lib;
    else {
      index.set(k, libs.length);
      libs.push(lib);
    }
  }
  out.libraries = libs;

  if (parent.arguments || child.arguments) {
    out.arguments = {
      game: [...((parent.arguments || {}).game || []), ...((child.arguments || {}).game || [])],
      jvm: [...((parent.arguments || {}).jvm || []), ...((child.arguments || {}).jvm || [])],
    };
  }
  if (child.minecraftArguments) out.minecraftArguments = child.minecraftArguments;
  return out;
}

/**
 * 解析出可直接启动的完整版本定义
 * @returns {{id:string, json:object, chain:string[], jarPath:string|null, root:string}}
 */
function resolve(id) {
  const chain = [];
  let cur = id;
  let guard = 0;
  while (cur && guard < 8) {
    const j = readJson(cur);
    chain.unshift(j); // 父在前
    cur = j.inheritsFrom || null;
    guard += 1;
  }
  let merged = chain[0];
  for (let i = 1; i < chain.length; i += 1) merged = merge(merged, chain[i]);

  const ids = chain.map((j) => j.id);
  let jarPath = null;
  if (merged.jar) {
    const p = path.join(dirs.versionDir(merged.jar), `${merged.jar}.jar`);
    if (fs.existsSync(p)) jarPath = p;
  }
  if (!jarPath) {
    // 从自身往父级找：Forge 的补丁 jar 落在自己目录，Fabric 复用原版 jar
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      const p = path.join(dirs.versionDir(ids[i]), `${ids[i]}.jar`);
      if (fs.existsSync(p)) {
        jarPath = p;
        break;
      }
    }
  }

  return { id, json: merged, chain: ids, root: ids[0], jarPath };
}

/** 只取必要字段，避免每次列表都做完整合并 */
function summary(id) {
  const raw = readJson(id);
  const root = (() => {
    let cur = raw;
    let guard = 0;
    while (cur.inheritsFrom && guard < 8) {
      cur = readJson(cur.inheritsFrom);
      guard += 1;
    }
    return cur;
  })();
  return {
    id,
    baseVersion: raw.inheritsFrom || null,
    javaVersion: (root.javaVersion && root.javaVersion.majorVersion) || 8,
    mainClass: raw.mainClass || root.mainClass,
    type: raw.type || root.type || 'release',
    assetIndex: (root.assetIndex && root.assetIndex.id) || null,
  };
}

module.exports = { resolve, readJson, exists, summary, jsonPath };
