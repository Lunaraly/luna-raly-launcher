'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { dirs, gameDirFor } = require('./paths');
const { config, instanceConfig } = require('./store');
const { splitLibraries, ruleAllows } = require('./mojang');
const version = require('./version');
const java = require('./java');

const LAUNCHER_BRAND = 'LunaRaly';
const LAUNCHER_VERSION = '0.1.0';

function readVersionJson(id) {
  return version.readJson(id);
}

function fill(template, map) {
  return String(template).replace(/\$\{([^}]+)\}/g, (m, k) => (map[k] !== undefined ? map[k] : m));
}

/**
 * 计算启动计划（纯函数，便于测试）
 */
function plan(id, account, overrides = {}) {
  // 模组加载器只有增量定义，必须沿 inheritsFrom 合并出完整清单
  const resolved = version.resolve(id);
  const json = resolved.json;
  const { injector, prefetched, ...rest } = overrides;
  const cfg = { ...config(), ...instanceConfig(id), ...rest };
  const isolated = cfg.versionIsolation !== false;
  const gameDir = gameDirFor(id, isolated);
  const assetsDir = dirs.assets();
  const nativesDir = dirs.natives(id);
  fs.mkdirSync(nativesDir, { recursive: true });

  const { classpath } = splitLibraries(json.libraries);
  if (!resolved.jarPath) throw new Error(`找不到 ${id} 的客户端 jar，请重新安装该版本`);
  const cp = [...classpath.map((l) => path.join(dirs.libraries(), l.path)), resolved.jarPath].join(';');

  const needMajor = (json.javaVersion && json.javaVersion.majorVersion) || 8;
  const jre = cfg.javaPath ? java.inspect(cfg.javaPath) || java.detect() : java.pickFor(needMajor);
  if (!jre) throw new Error('未找到可用的 Java 运行时。请在设置中指定 java.exe，或把 JRE 放入 runtime 目录');

  const width = Number(cfg.windowWidth) || 1280;
  const height = Number(cfg.windowHeight) || 720;
  const fullscreen = !!cfg.fullscreen;

  const vars = {
    auth_player_name: account.name,
    auth_uuid: account.uuid,
    auth_access_token: account.accessToken || '0',
    auth_session: account.accessToken || '0',
    user_type: account.type === 'msa' ? 'msa' : 'legacy',
    version_name: id,
    version_type: json.type || 'release',
    game_directory: gameDir,
    assets_root: assetsDir,
    assets_index_name: (json.assetIndex && json.assetIndex.id) || 'legacy',
    natives_directory: nativesDir,
    launcher_name: LAUNCHER_BRAND,
    launcher_version: LAUNCHER_VERSION,
    classpath: cp,
    resolution_width: width,
    resolution_height: height,
    user_properties: '{}',
    library_directory: dirs.libraries(),
    classpath_separator: ';',
  };

  const features = {
    is_demo_user: false,
    has_custom_resolution: true,
    has_quick_plays_support: false,
    is_quick_play_singleplayer: false,
    is_quick_play_multiplayer: false,
    is_quick_play_realms: false,
  };

  const args = [];
  args.push(`-Xmx${Math.max(512, Number(cfg.memory) || 2048)}m`);
  args.push(`-Xms${Math.max(256, Math.min(Number(cfg.memory) || 2048, Number(cfg.minMemory) || 1024))}m`);
  if (cfg.jvmArgs) args.push(...String(cfg.jvmArgs).split(/\s+/).filter(Boolean));
  args.push('-Dfile.encoding=UTF-8');
  args.push(`-Dminecraft.launcher.brand=${LAUNCHER_BRAND}`);
  args.push(`-Dminecraft.launcher.version=${LAUNCHER_VERSION}`);

  // 第三方验证：authlib-injector 以 javaagent 形式接管游戏内的认证与皮肤
  if (injector && account.type === 'yggdrasil' && account.apiRoot) {
    args.push(`-javaagent:${injector}=${account.apiRoot}`);
    if (prefetched) args.push(`-Dauthlibinjector.yggdrasil.prefetched=${prefetched}`);
  }

  if (json.logging && json.logging.client && json.logging.client.argument) {
    const logFile = path.join(assetsDir, 'log_configs', json.logging.client.file.id);
    args.push(fill(json.logging.client.argument, { ...vars, path: logFile }));
  }

  if (Array.isArray(json.arguments && json.arguments.jvm)) {
    for (const a of json.arguments.jvm) {
      if (typeof a === 'string') args.push(fill(a, vars));
      else if (a && ruleAllows(a.rules, features)) {
        const v = a.value;
        if (Array.isArray(v)) v.forEach((x) => args.push(fill(x, vars)));
        else if (v != null) args.push(fill(v, vars));
      }
    }
  } else {
    args.push(`-Djava.library.path=${nativesDir}`);
    args.push('-cp', cp);
  }

  args.push(json.mainClass);

  if (Array.isArray(json.arguments && json.arguments.game)) {
    for (const a of json.arguments.game) {
      if (typeof a === 'string') args.push(fill(a, vars));
      else if (a && ruleAllows(a.rules, features)) {
        const v = a.value;
        if (Array.isArray(v)) v.forEach((x) => args.push(fill(x, vars)));
        else if (v != null) args.push(fill(v, vars));
      }
    }
  } else if (json.minecraftArguments) {
    args.push(...json.minecraftArguments.split(/\s+/).map((a) => fill(a, vars)));
  }

  return { javaPath: jre.path, java: jre, args, cwd: gameDir, gameDir, classpath: cp, json, requiredMajor: needMajor };
}

module.exports = { plan, readVersionJson, fill };
