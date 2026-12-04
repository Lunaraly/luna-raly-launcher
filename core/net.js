'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');

const UA = 'LRL/0.1.0 (LunaRaly Launcher)';

function request(url, { timeout = 25000, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, {
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity' },
      timeout,
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('too many redirects'));
        const next = new URL(res.headers.location, url).toString();
        return request(next, { timeout, redirects: redirects - 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout ' + url)));
    req.on('error', reject);
  });
}

async function getJSON(url, opt) {
  const buf = await request(url, opt);
  return JSON.parse(buf.toString('utf8'));
}

/** 已存在且大小一致则跳过 */
function needDownload(dest, size) {
  try {
    const st = fs.statSync(dest);
    if (!st.isFile()) return true;
    if (typeof size === 'number' && size > 0) return st.size !== size;
    return st.size === 0;
  } catch {
    return true;
  }
}

async function download(url, dest, { size, onBytes } = {}) {
  if (!needDownload(dest, size)) return { skipped: true, bytes: 0 };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  await new Promise((resolve, reject) => {
    const go = (u, hop = 4) => {
      const lib = u.startsWith('https') ? https : http;
      const req = lib.get(u, { headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity' }, timeout: 25000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (hop <= 0) return reject(new Error('too many redirects'));
          return go(new URL(res.headers.location, u).toString(), hop - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} ${u}`));
        }
        const out = fs.createWriteStream(tmp);
        let bytes = 0;
        res.on('data', (c) => { bytes += c.length; if (onBytes) onBytes(c.length); });
        res.pipe(out);
        out.on('finish', () => { out.close(() => { req.destroy(); resolve(bytes); }); });
        res.on('error', reject);
        out.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout ' + u)));
      req.on('error', reject);
    };
    go(url);
  });
  fs.renameSync(tmp, dest);
  return { skipped: false, bytes: fs.statSync(dest).size };
}

/** 固定并发的任务池 */
async function pool(items, limit, worker, onTick) {
  let i = 0;
  let done = 0;
  const total = items.length;
  const runners = new Array(Math.min(limit, total)).fill(0).map(async () => {
    while (i < total) {
      const idx = i++;
      try {
        await worker(items[idx], idx);
      } finally {
        done++;
        if (onTick) onTick(done, total, items[idx]);
      }
    }
  });
  await Promise.all(runners);
  return done;
}

const MIRROR = 'https://bmclapi2.bangbang93.com';

/** 只对大文件走镜像，元数据保持官方（更稳） */
function mirrorLibrary(url) {
  if (url.startsWith('https://libraries.minecraft.net/')) {
    return url.replace('https://libraries.minecraft.net/', MIRROR + '/maven/');
  }
  return url;
}
function mirrorAsset(hash) {
  return `${MIRROR}/assets/${hash.slice(0, 2)}/${hash}`;
}
function mirrorClient(id) {
  return `${MIRROR}/version/${encodeURIComponent(id)}/client`;
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

module.exports = { request, getJSON, download, pool, needDownload, mirrorLibrary, mirrorAsset, mirrorClient, sha1File, MIRROR };
