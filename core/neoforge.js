'use strict';
/**
 * NeoForge 安装。和 Forge 是同一套安装器（NeoForge 是 Forge 1.20.1 之后的社区分支），
 * 所以流程几乎一致：下 installer → `--installClient` → 把补丁后的客户端 jar 放进版本槽位。
 *
 * 差异只有三处：
 *   1. 制品坐标是 net.neoforged:neoforge，不是 net.minecraftforge:forge
 *   2. 版本号与 Minecraft 版本不是一一对应，要按前缀反推（见 gameOf）
 *   3. 版本清单没有 promotions 那种“推荐版”接口，只能拉 maven 的版本列表自己筛
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dirs } = require('./paths');
const net = require('./net');
const java = require('./java');

const MAVEN = 'https://maven.neoforged.net';
const VERSIONS_API = `${MAVEN}/api/maven/versions/releases/net/neoforged/neoforge`;
const METADATA = `${MAVEN}/releases/net/neoforged/neoforge/maven-metadata.xml`;

let cache = null;
let cacheAt = 0;

/**
 * NeoForge 版本号 → Minecraft 版本
 *   47.x   → 1.20.1（这是 NeoForge 从 Forge 分叉时的版本线，唯一不按规则的特例）
 *   20.4.x → 1.20.4
 *   21.0.x → 1.21      （次版本为 0 时不补 .0）
 *   21.1.x → 1.21.1
 */
function gameOf(ver) {
  const p = String(ver || '').split('.');
  if (!p.length || !/^\d+$/.test(p[0])) return '';
  if (p[0] === '47') return '1.20.1';
  const minor = p[1] || '0';
  return minor === '0' ? `1.${p[0]}` : `1.${p[0]}.${minor}`;
}

/** 从 maven-metadata.xml 里抠出版本号（API 不可用时的兜底） */
function parseMetadata(xml) {
  return [...String(xml).matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
}

async function allVersions(force = false) {
  if (!force && cache && Date.now() - cacheAt < 30 * 60 * 1000) return cache;
  let list = null;
  try {
    const j = await net.getJSON(VERSIONS_API, { timeout: 15000 });
    if (j && Array.isArray(j.versions)) list = j.versions;
  } catch { /* 退到 metadata */ }
  if (!list) {
    try {
      const xml = (await net.request(METADATA, { timeout: 10000 })).toString('utf8');
      list = parseMetadata(xml);
    } catch {
      list = null;
    }
  }
  if (!list || !list.length) {
    throw new Error('访问 maven.neoforged.net 失败（该域名在部分网络下被污染），可在「设置 → 代理」里配置代理后重试');
  }
  cache = list.filter((v) => !/beta|alpha/i.test(v));
  cacheAt = Date.now();
  return cache;
}

/** 过滤出某个 Minecraft 版本可用的构建，按版本号倒序 */
function filterForGame(list, game) {
  const hit = (list || []).filter((v) => gameOf(v) === game);
  const cmp = (a, b) => {
    const pa = a.split('.').map((x) => parseInt(x, 10) || 0);
    const pb = b.split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  return hit.sort(cmp).reverse();
}

async function loaders(game) {
  if (game < '1.20.1') throw new Error('NeoForge 只支持 1.20.1 及更高版本');
  const all = await allVersions();
  const hit = filterForGame(all, game);
  if (!hit.length) throw new Error(`${game} 暂无 NeoForge 构建`);
  // 最新的一两个就够用；列太多反而难选
  return hit.slice(0, 4).map((v, i) => ({
    version: v,
    channel: i === 0 ? 'latest' : '',
    label: `NeoForge ${v}`,
  }));
}

function requiredJava(game) {
  if (game >= '1.20.5') return 21;
  return 17;
}

function installerUrl(ver) {
  return `${MAVEN}/releases/net/neoforged/neoforge/${ver}/neoforge-${ver}-installer.jar`;
}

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
        pct = Math.min(92, 8 + lines * 0.5);
        if (!/^Patching /.test(t) || lines % 20 === 0) {
          emit({ stage: 'loader', label: 'NeoForge 安装器', pct, detail: t.slice(0, 120) });
        }
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);
    child.on('error', (e) => reject(new Error(`无法启动 NeoForge 安装器：${e.message}`)));
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`NeoForge 安装器退出码 ${code}：${(tail || '').slice(0, 200) || '无输出'}`));
    });
  });
}

/** 找到安装器产出的补丁客户端 jar（不同小版本命名略有差异，按模式找） */
function findClientJar(ver) {
  const dir = path.join(dirs.libraries(), 'net', 'neoforged', 'neoforge', ver);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const exact = names.find((n) => n === `neoforge-${ver}-client.jar`);
  if (exact) return path.join(dir, exact);
  const anyClient = names.find((n) => /-client\.jar$/i.test(n));
  if (anyClient) return path.join(dir, anyClient);
  return null;
}

async function install(game, ver, { onProgress, mirror = 'bmclapi' } = {}) {
  const emit = (patch) => { if (onProgress) onProgress({ ...patch, force: patch.force }); };
  const id = `neoforge-${ver}`;
  const gameDir = dirs.game();
  fs.mkdirSync(gameDir, { recursive: true });

  const jre = java.pickFor(requiredJava(game));
  if (!jre) throw new Error('未找到可用的 Java 运行时，NeoForge 安装器需要 Java 才能运行');

  const jarFile = path.join(dirs.data(), 'installers', `neoforge-${ver}-installer.jar`);
  emit({ stage: 'loader', label: '下载 NeoForge 安装器', pct: 2, detail: `NeoForge ${ver}`, force: true });
  emit({ stage: 'loader', label: '下载 NeoForge 安装器', pct: 3, detail: 'maven.neoforged.net', force: true });
  await net.download(installerUrl(ver), jarFile, {});

  ensureProfile(gameDir);
  const vanillaJar = path.join(dirs.versionDir(game), `${game}.jar`);
  if (!fs.existsSync(vanillaJar)) throw new Error(`原版 ${game} 尚未安装，安装器缺少可以打补丁的客户端 jar`);

  emit({ stage: 'loader', label: 'NeoForge 安装器', pct: 8, detail: `Java ${jre.major}`, force: true });
  await runInstaller(jarFile, gameDir, jre.path, emit);

  const vdir = dirs.versionDir(id);
  const vjson = path.join(vdir, `${id}.json`);
  if (!fs.existsSync(vjson)) throw new Error(`NeoForge 安装器未生成版本文件：${id}.json`);

  emit({ stage: 'jar', label: '写入客户端 jar', pct: 95, detail: 'neoforge client', force: true });
  const clientJar = findClientJar(ver);
  const slot = path.join(vdir, `${id}.jar`);
  let jarCopied = false;
  if (clientJar && !fs.existsSync(slot)) {
    fs.copyFileSync(clientJar, slot);
    jarCopied = true;
  }
  if (!fs.existsSync(slot)) {
    throw new Error('NeoForge 安装器没有产出客户端 jar（可能是安装器版本与游戏版本不匹配），日志里通常有更具体的原因');
  }

  emit({ stage: 'done', label: '完成', pct: 100, detail: id, force: true });
  return { id, game, loader: 'NeoForge', loaderVersion: ver, javaMajor: requiredJava(game), jarCopied };
}

module.exports = { loaders, install, requiredJava, gameOf, filterForGame, name: 'NeoForge' };
