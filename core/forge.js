'use strict';
/**
 * Forge 安装：走官方安装器的无头模式。
 *
 * `java -jar forge-installer.jar --installClient <游戏目录>` 会自己下载 installertools /
 * jarsplitter / binarypatcher 等处理器依赖，并把原版 jar 打补丁成
 * `libraries/net/minecraftforge/forge/<v>/forge-<v>-client.jar`。
 * 自己复刻那 10 个处理器没有必要，也更容易出错。
 *
 * 一个必须补的坑：安装器不会把补丁后的 jar 放进 `versions/<id>/<id>.jar`，
 * 而版本 JSON 里也没有把这个 jar 列入 libraries。启动器必须自己把它复制到
 * 版本 jar 槽位，否则类路径里没有 Minecraft 本体。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dirs } = require('./paths');
const net = require('./net');
const java = require('./java');

const MAVEN = 'https://maven.minecraftforge.net';
const PROMOS = 'https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json';
const BMCL_MAVEN = 'https://bmclapi2.bangbang93.com/maven';

// Forge 的处理器链路只存在于 1.13+（install_profile spec 1）
const MIN_GAME = '1.13';

let promoCache = null;
let promoAt = 0;

async function promos(force = false) {
  if (!force && promoCache && Date.now() - promoAt < 30 * 60 * 1000) return promoCache;
  promoCache = await net.getJSON(PROMOS, { timeout: 20000 });
  promoAt = Date.now();
  return promoCache;
}

/** 某个原版版本可用的 Forge 构建（推荐版优先） */
async function loaders(game) {
  if (game < MIN_GAME) throw new Error(`Forge 自动安装需要 ${MIN_GAME} 或更高版本（更早版本需手动导入）`);
  const p = await promos();
  const table = p.promos || {};
  const rec = table[`${game}-recommended`];
  const lat = table[`${game}-latest`];
  const out = [];
  if (rec) out.push({ version: rec, channel: 'recommended', label: `Forge ${rec}` });
  if (lat && lat !== rec) out.push({ version: lat, channel: 'latest', label: `Forge ${lat}` });
  if (!out.length) throw new Error(`${game} 暂无 Forge 构建`);
  return out;
}

function requiredJava(game) {
  if (game >= '1.20.5') return 21;
  if (game >= '1.18') return 17;
  if (game >= '1.17') return 16;
  return 8;
}

function installerUrl(game, forgeVersion) {
  const combo = `${game}-${forgeVersion}`;
  return `${MAVEN}/net/minecraftforge/forge/${combo}/forge-${combo}-installer.jar`;
}

/** 安装器要求目标目录下存在 launcher_profiles.json，否则直接拒绝 */
function ensureProfile(gameDir) {
  const f = path.join(gameDir, 'launcher_profiles.json');
  if (!fs.existsSync(f)) {
    fs.writeFileSync(f, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2), 'utf8');
  }
}

function runInstaller(jarFile, gameDir, jrePath, emit) {
  return new Promise((resolve, reject) => {
    const child = spawn(jrePath, ['-Djava.awt.headless=true', '-jar', jarFile, '--installClient', gameDir], {
      cwd: gameDir,
      windowsHide: true,
    });
    let tail = '';
    let lines = 0;
    let pct = 8;

    const onChunk = (buf) => {
      tail += buf.toString('utf8');
      const rows = tail.split(/\r?\n/);
      tail = rows.pop() || '';
      for (const line of rows) {
        const t = line.trim();
        if (!t) continue;
        lines += 1;
        // 安装器无总进度输出，按输出量推进，避免进度条卡在 0
        pct = Math.min(92, 8 + lines * 0.55);
        if (!/^Patching /.test(t)) {
          emit({ stage: 'loader', label: 'Forge 安装器', pct, detail: t.slice(0, 120) });
        } else if (lines % 20 === 0) {
          emit({ stage: 'loader', label: 'Forge 安装器', pct, detail: t.slice(0, 120) });
        }
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('error', (e) => reject(new Error(`无法启动 Forge 安装器：${e.message}`)));
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Forge 安装器退出码 ${code}：${(tail || '').slice(0, 200) || '无输出'}`));
    });
  });
}

async function install(game, forgeVersion, { onProgress, mirror = 'bmclapi' } = {}) {
  const emit = (patch) => { if (onProgress) onProgress({ ...patch, force: patch.force }); };

  const combo = `${game}-${forgeVersion}`;
  const id = `${game}-forge-${forgeVersion}`;
  const gameDir = dirs.game();
  fs.mkdirSync(gameDir, { recursive: true });

  const jre = java.pickFor(requiredJava(game));
  if (!jre) throw new Error('未找到可用的 Java 运行时，Forge 安装器需要 Java 才能运行');

  // 1) 安装器本体
  const jarFile = path.join(dirs.data(), 'installers', `forge-${combo}-installer.jar`);
  emit({ stage: 'loader', label: '下载 Forge 安装器', pct: 2, detail: `Forge ${forgeVersion}`, force: true });
  const url = installerUrl(game, forgeVersion);
  const mirrorUrl = `${BMCL_MAVEN}/net/minecraftforge/forge/${combo}/forge-${combo}-installer.jar`;
  await net.download(url, jarFile, {}).catch(() => net.download(mirrorUrl, jarFile, {}));

  // 2) 目标目录前置条件
  ensureProfile(gameDir);
  const vanillaJar = path.join(dirs.versionDir(game), `${game}.jar`);
  if (!fs.existsSync(vanillaJar)) throw new Error(`原版 ${game} 尚未安装，安装器缺少可以打补丁的客户端 jar`);

  // 3) 跑安装器
  emit({ stage: 'loader', label: 'Forge 安装器', pct: 8, detail: `Java ${jre.major}`, force: true });
  await runInstaller(jarFile, gameDir, jre.path, emit);

  // 4) 校验产物
  const vdir = dirs.versionDir(id);
  const vjson = path.join(vdir, `${id}.json`);
  if (!fs.existsSync(vjson)) throw new Error(`Forge 安装器未生成版本文件：${id}.json`);

  // 5) 把补丁后的客户端 jar 放进版本 jar 槽位（关键一步）
  emit({ stage: 'jar', label: '写入客户端 jar', pct: 95, detail: 'forge client', force: true });
  const clientJar = path.join(dirs.libraries(), 'net', 'minecraftforge', 'forge', combo, `forge-${combo}-client.jar`);
  const slot = path.join(vdir, `${id}.jar`);
  let jarCopied = false;
  if (fs.existsSync(clientJar) && !fs.existsSync(slot)) {
    fs.copyFileSync(clientJar, slot);
    jarCopied = true;
  }

  emit({ stage: 'done', label: '完成', pct: 100, detail: id, force: true });
  return { id, game, loader: 'Forge', loaderVersion: forgeVersion, javaMajor: requiredJava(game), jarCopied };
}

module.exports = { loaders, install, requiredJava, name: 'Forge', MIN_GAME };
