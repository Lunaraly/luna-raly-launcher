'use strict';
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const crypto = require('node:crypto');
const proxy = require('./proxy');

const UA = 'LRL/0.1.0 (LunaRaly Launcher)';

/** 代理配置每次调用都读一遍：设置里改完立刻生效，不用重启 */
function currentProxy() {
  try {
    // 延迟 require，避免 store ↔ net 的循环依赖
    const { config } = require('./store');
    return proxy.parse(config().proxy);
  } catch {
    return null;
  }
}

/** 把已建立的 socket 当作一次性 agent 交给 http(s).request */
function socketAgent(isHttps, socket) {
  const Base = isHttps ? https.Agent : http.Agent;
  const agent = new Base({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => socket;
  return agent;
}

/**
 * 统一请求入口：直连 / HTTP 代理 / SOCKS5 都走这里
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
async function requestStream(url, { method = 'GET', headers = {}, body = null, timeout = 25000 } = {}) {
  const u = new URL(url);
  const isHttps = u.protocol === 'https:';
  const port = Number(u.port) || (isHttps ? 443 : 80);
  const px = currentProxy();
  const merged = { 'User-Agent': UA, 'Accept-Encoding': 'identity', ...headers };
  const payload = body ? Buffer.from(body) : null;
  if (payload) merged['Content-Length'] = payload.length;

  const send = (options) => new Promise((resolve, reject) => {
    const lib = isHttps ? https : http;
    const req = lib.request({ method, timeout, ...options }, resolve);
    req.on('timeout', () => req.destroy(new Error('请求超时 ' + url)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  if (!px) {
    return send({ hostname: u.hostname, port, path: u.pathname + u.search, headers: merged });
  }

  // 明文 HTTP 经代理：absolute-form，兼容性最好
  if (px.type === 'http' && !isHttps) {
    return send({
      hostname: px.host,
      port: px.port,
      path: url,
      headers: {
        ...merged,
        Host: u.host,
        ...(px.auth
          ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${px.auth.user}:${px.auth.pass}`).toString('base64')}` }
          : {}),
      },
    });
  }

  // HTTPS 或 SOCKS5：先建隧道再发包
  const raw = await proxy.tunnel({ host: u.hostname, port }, px, timeout);
  const socket = isHttps ? await proxy.wrapTLS(raw, u.hostname) : raw;
  return send({
    hostname: u.hostname,
    port,
    path: u.pathname + u.search,
    headers: merged,
    agent: socketAgent(isHttps, socket),
  });
}

/** 读完整响应体（自动跟随重定向） */
async function request(url, { timeout = 25000, redirects = 5, headers = {}, method = 'GET', body = null } = {}) {
  const res = await requestStream(url, { method, headers, body, timeout });
  if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
    res.resume();
    if (redirects <= 0) throw new Error('too many redirects');
    const next = new URL(res.headers.location, url).toString();
    return request(next, { timeout, redirects: redirects - 1, headers, method, body });
  }
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error(`HTTP ${res.statusCode} ${url}`);
  }
  const chunks = [];
  await new Promise((resolve, reject) => {
    res.on('data', (c) => chunks.push(c));
    res.on('end', resolve);
    res.on('error', reject);
  });
  return Buffer.concat(chunks);
}

async function getJSON(url, opt) {
  const buf = await request(url, opt);
  return JSON.parse(buf.toString('utf8'));
}

/** POST 表单并返回解析后的 JSON（认证链路用） */
async function postForm(url, form, extraHeaders = {}) {
  const body = new URLSearchParams(form).toString();
  const res = await request(url, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders },
  });
  try {
    return JSON.parse(res.toString('utf8'));
  } catch {
    return null;
  }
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

async function downloadOnce(url, dest, { size, onBytes, stallMs = 8000 } = {}) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  // 唯一临时名：两路安装并发写同一目标文件时不再互相踩踏
  const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.part`;
  const t0 = Date.now();
  let u = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const res = await requestStream(u, { timeout: stallMs });
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.resume();
      u = new URL(res.headers.location, u).toString();
      continue;
    }
    if (res.statusCode !== 200) {
      res.resume();
      throw new Error(`HTTP ${res.statusCode} ${u}`);
    }
    let bytes = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp);
      res.on('data', (c) => { bytes += c.length; if (onBytes) onBytes(c.length); });
      res.pipe(out);
      out.on('finish', () => { out.close(resolve); });
      res.on('error', reject);
      out.on('error', reject);
    });
    fs.renameSync(tmp, dest);
    return { skipped: false, bytes, ms: Date.now() - t0 };
  }
  throw new Error('too many redirects ' + url);
}

/**
 * 下载入口：对网络类失败重试。
 * 4xx 属于确定性错误（文件不存在/无权限），直接抛出，避免无意义的等待。
 */
async function download(url, dest, { size, onBytes, retries = 2, stallMs = 8000 } = {}) {
  if (!needDownload(dest, size)) return { skipped: true, bytes: 0, ms: 0 };
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await downloadOnce(url, dest, { size, onBytes, stallMs });
    } catch (e) {
      lastErr = e;
      try { fs.unlinkSync(dest + '.part'); } catch { /* 没有残留就算了 */ }
      if (/^HTTP 4/.test(e.message) || /too many redirects/.test(e.message)) break;
      const lockErr = /EPERM|EBUSY|EACCES/.test(e.message);
      if (attempt < retries) await new Promise((r) => setTimeout(r, lockErr ? 1000 * (attempt + 1) : 300 * (attempt + 1)));
    }
  }
  throw lastErr;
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

module.exports = {
  UA,
  request,
  requestStream,
  getJSON,
  postForm,
  download,
  pool,
  needDownload,
  mirrorLibrary,
  mirrorAsset,
  mirrorClient,
  currentProxy,
};
