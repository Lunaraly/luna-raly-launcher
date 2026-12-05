'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('./net');
const { dirs } = require('./paths');

const LATEST = 'https://authlib-injector.yushi.moe/artifact/latest.json';
const JAR = () => path.join(dirs.data(), 'authlib-injector.jar');
const VER = () => path.join(dirs.data(), 'authlib-injector.version');

let inflight = null;

/**
 * 确保 authlib-injector.jar 就位，返回绝对路径
 * 按版本号缓存，避免每次启动都下载
 */
async function ensure(onProgress) {
  if (inflight) return inflight;
  inflight = (async () => {
    const jar = JAR();
    let latest = null;
    try {
      latest = await net.getJSON(LATEST);
    } catch {
      if (fs.existsSync(jar)) return jar;
      throw new Error('无法获取 authlib-injector 下载信息，请检查网络');
    }
    const version = String(latest.version || latest.build_number || '');
    let cached = '';
    try { cached = fs.readFileSync(VER(), 'utf8').trim(); } catch { /* ignore */ }

    if (fs.existsSync(jar) && cached && cached === version) return jar;

    const url = /^https?:\/\//i.test(latest.download_url)
      ? latest.download_url
      : 'https://authlib-injector.yushi.moe' + latest.download_url;

    if (onProgress) onProgress({ stage: 'download', version });
    await net.download(url, jar, {});
    fs.writeFileSync(VER(), version, 'utf8');
    return jar;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

function version() {
  try { return fs.readFileSync(VER(), 'utf8').trim(); } catch { return ''; }
}

module.exports = { ensure, version, JAR };
