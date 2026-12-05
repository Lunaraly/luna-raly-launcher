'use strict';
const net = require('./net');

/**
 * 第三方验证（Yggdrasil / authlib-injector）客户端
 * 只负责认证；游戏侧由 authlib-injector 在 JVM 里接管
 */
/** 统一走 net 的请求入口，这样代理设置对认证链路同样生效 */
async function request(url, { method = 'GET', headers = {}, body, timeout = 15000 } = {}) {
  const res = await net.requestStream(url, {
    method,
    headers: { Accept: 'application/json', ...headers },
    body,
    timeout,
  });
  const chunks = [];
  await new Promise((resolve, reject) => {
    res.on('data', (c) => chunks.push(c));
    res.on('end', resolve);
    res.on('error', reject);
  });
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.statusCode, json, text };
}

function normalizeRoot(root) {
  return String(root || '').trim().replace(/\/+$/, '');
}

function errMessage(r, fallback) {
  if (r.json) {
    const m = r.json.errorMessage || r.json.error || r.json.message;
    if (m) return m;
  }
  return `${fallback}（HTTP ${r.status}）`;
}

/** 获取 API 元数据（同时产出 authlib-injector 需要的 prefetched 串） */
async function metadata(apiRoot) {
  const root = normalizeRoot(apiRoot);
  if (!/^https?:\/\//i.test(root)) throw new Error('服务器地址需要以 http:// 或 https:// 开头');
  let r;
  try {
    r = await request(root, { headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new Error(`无法连接到验证服务器：${e.message}`);
  }
  if (r.status !== 200 || !r.json) throw new Error(`该地址不是有效的 Yggdrasil API（HTTP ${r.status}）`);
  const meta = r.json.meta || {};
  return {
    root,
    raw: r.text,
    prefetched: Buffer.from(r.text, 'utf8').toString('base64'),
    serverName: meta.serverName || new URL(root).hostname,
    implementation: meta.implementationName || 'Yggdrasil',
    skinDomains: r.json.skinDomains || [],
  };
}

async function authenticate(apiRoot, username, password, clientToken) {
  const r = await request(`${normalizeRoot(apiRoot)}/authserver/authenticate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      clientToken,
      agent: { name: 'Minecraft', version: 1 },
      requestUser: false,
    }),
  });
  if (r.status !== 200 || !r.json) throw new Error(errMessage(r, '登录失败'));
  const profile = r.json.selectedProfile || (r.json.availableProfiles || [])[0];
  if (!profile) throw new Error('该账号下还没有创建角色，请先在验证服务器网页上创建');
  return {
    accessToken: r.json.accessToken,
    clientToken: r.json.clientToken || clientToken,
    profile: { id: profile.id, name: profile.name },
  };
}

async function refresh(apiRoot, accessToken, clientToken) {
  const r = await request(`${normalizeRoot(apiRoot)}/authserver/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, clientToken, requestUser: false }),
  });
  if (r.status !== 200 || !r.json || !r.json.accessToken) throw new Error(errMessage(r, '令牌已失效'));
  return { accessToken: r.json.accessToken, clientToken: r.json.clientToken || clientToken };
}

async function validate(apiRoot, accessToken, clientToken) {
  const r = await request(`${normalizeRoot(apiRoot)}/authserver/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, clientToken }),
  });
  return r.status === 204 || r.status === 200;
}

async function invalidate(apiRoot, accessToken, clientToken) {
  await request(`${normalizeRoot(apiRoot)}/authserver/invalidate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessToken, clientToken }),
  }).catch(() => {});
}

module.exports = { metadata, authenticate, refresh, validate, invalidate, normalizeRoot };
