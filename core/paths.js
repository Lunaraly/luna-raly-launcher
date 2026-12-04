'use strict';
const path = require('node:path');
const fs = require('node:fs');

let ROOT = null;

/** 便携模式：所有数据都跟随主程序所在目录 */
function setRoot(dir) { ROOT = path.resolve(dir); }
function root() { return ROOT || process.cwd(); }
function p(...parts) { return path.join(root(), ...parts); }

const dirs = {
  data: () => p('.lrl'),
  game: () => p('game'),
  versions: () => p('game', 'versions'),
  libraries: () => p('game', 'libraries'),
  assets: () => p('game', 'assets'),
  instances: () => p('game', 'instances'),
  runtime: () => p('runtime'),
  logs: () => p('.lrl', 'logs'),
  config: () => p('.lrl', 'config.json'),
  accounts: () => p('.lrl', 'accounts.json'),
  instance: (id) => p('game', 'instances', id),
  natives: (id) => p('game', 'versions', id, 'natives'),
  versionDir: (id) => p('game', 'versions', id),
};

const MODS = ['mods', 'saves', 'config', 'resourcepacks', 'shaderpacks', 'screenshots'];

function ensure() {
  [
    dirs.data(), dirs.game(), dirs.versions(), dirs.libraries(),
    dirs.assets(), dirs.instances(), dirs.logs(), dirs.runtime(),
  ].forEach((d) => fs.mkdirSync(d, { recursive: true }));
}

/** 版本隔离目录，未隔离时回落到共享 game 目录 */
function gameDirPath(id, isolated) {
  return isolated ? dirs.instance(id) : dirs.game();
}

function gameDirFor(id, isolated) {
  const dir = gameDirPath(id, isolated);
  if (isolated) MODS.forEach((m) => fs.mkdirSync(path.join(dir, m), { recursive: true }));
  return dir;
}

module.exports = { setRoot, root, p, dirs, ensure, gameDirFor, gameDirPath, MODS };
