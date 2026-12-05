'use strict';
/**
 * Fabric 安装：纯 JSON 方案，没有安装器二进制，也不需要处理器。
 * 元数据 /profile/json 直接给出完整的增量版本定义。
 */
const fs = require('node:fs');
const path = require('node:path');
const { dirs } = require('./paths');
const net = require('./net');
const { mavenPath } = require('./mojang');

const META = 'https://meta.fabricmc.net/v2';
const MIRROR = 'https://bmclapi2.bangbang93.com/fabric-meta/v2';
const FABRIC_MAVEN = 'https://maven.fabricmc.net/';
// BMCLAPI 同样镜像了 Fabric 的 maven，国内速度差别很大（实测 500KB/s vs 5KB/s）
const BMCL_MAVEN = 'https://bmclapi2.bangbang93.com/maven/';

async function getMeta(pathname) {
  try {
    return await net.getJSON(META + pathname, { timeout: 20000 });
  } catch {
    return net.getJSON(MIRROR + pathname, { timeout: 20000 });
  }
}

/** 某个原版版本可用的加载器版本，稳定版在前 */
async function loaders(game) {
  const data = await getMeta(`/versions/loader/${encodeURIComponent(game)}`);
  if (!Array.isArray(data)) throw new Error('Fabric 元数据格式异常');
  const list = data
    .map((x) => ({
      version: x.loader.version,
      stable: !!x.loader.stable,
      label: `Fabric ${x.loader.version}`,
    }))
    .sort((a, b) => Number(b.stable) - Number(a.stable));
  if (!list.length) throw new Error(`没有适用于 ${game} 的 Fabric 加载器`);
  return list.slice(0, 24);
}

/** Fabric 需要 Java 8+，1.18 起 17，1.20.5 起 21 */
function requiredJava(game) {
  if (game >= '1.20.5') return 21;
  if (game >= '1.18') return 17;
  return 8;
}

async function install(game, loaderVersion, { onProgress, concurrency = 8, mirror = 'bmclapi' } = {}) {
  const emit = (patch) => { if (onProgress) onProgress(patch); };

  emit({ stage: 'loader', label: '获取加载器清单', pct: 2, detail: `Fabric ${loaderVersion}`, force: true });
  const profile = await getMeta(`/versions/loader/${encodeURIComponent(game)}/${encodeURIComponent(loaderVersion)}/profile/json`);
  const id = profile.id;
  if (!id) throw new Error('Fabric 未返回有效的版本标识');

  const useMirror = mirror === 'bmclapi';
  const items = (profile.libraries || [])
    .filter((l) => l.name)
    .map((l) => {
      const rel = mavenPath(l.name);
      const official = (l.url || FABRIC_MAVEN).replace(/\/?$/, '/') + rel;
      const mirrored = BMCL_MAVEN + rel;
      // 主用镜像，官方兜底；关掉镜像时反过来
      return {
        url: useMirror ? mirrored : official,
        fallback: useMirror ? official : mirrored,
        dest: path.join(dirs.libraries(), rel),
      };
    });

  emit({ stage: 'loader', label: '下载加载器依赖', pct: 6, detail: `${items.length} 个库`, force: true });

  let done = 0;
  const failures = [];
  await net.pool(items, concurrency, async (it) => {
    try {
      await net.download(it.url, it.dest, {});
    } catch (e) {
      if (it.fallback && it.fallback !== it.url) await net.download(it.fallback, it.dest, {});
      else throw e;
    }
    done += 1;
    emit({
      stage: 'loader',
      label: '下载加载器依赖',
      pct: 6 + (done / Math.max(1, items.length)) * 92,
      detail: path.basename(it.dest),
      done,
      total: items.length,
    });
  }, (d, t) => {
    emit({ stage: 'loader', label: '下载加载器依赖', pct: 6 + (d / Math.max(1, t)) * 92, done: d, total: t });
  }).catch((e) => failures.push(e));
  if (failures.length) throw failures[0];

  // 版本 JSON 最后写：中途失败时不会留下一个“看起来已安装”的空壳
  const vdir = dirs.versionDir(id);
  fs.mkdirSync(vdir, { recursive: true });
  fs.writeFileSync(path.join(vdir, `${id}.json`), JSON.stringify(profile, null, 2), 'utf8');

  emit({ stage: 'done', label: '完成', pct: 100, detail: id, force: true });
  return { id, game, loader: 'Fabric', loaderVersion, javaMajor: requiredJava(game), needsJar: false };
}

/** 判断加载器是否真的装好了：版本 JSON 与 fabric-loader 本体都要在 */
function isInstalled(game, loaderVersion) {
  const id = `fabric-loader-${loaderVersion}-${game}`;
  const json = path.join(dirs.versionDir(id), `${id}.json`);
  const jar = path.join(dirs.libraries(), 'net', 'fabricmc', 'fabric-loader', String(loaderVersion), `fabric-loader-${loaderVersion}.jar`);
  return fs.existsSync(json) && fs.existsSync(jar);
}

module.exports = { loaders, install, isInstalled, requiredJava, name: 'Fabric' };
