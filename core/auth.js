'use strict';
const https = require('node:https');

const AUTH = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPE = 'XboxLive.signin offline_access';
const DEFAULT_CLIENT_ID = 'f1c186a5-d8a0-42bf-a373-d98fdefe43ba';

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body ? Buffer.from(body) : null;
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method,
      headers: {
        'User-Agent': 'LRL/0.1.0',
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...headers,
      },
      timeout: 20000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function form(obj) {
  return new URLSearchParams(obj).toString();
}

function jsonBody(obj) {
  return JSON.stringify(obj);
}

/* ------------------------------ 设备码 ------------------------------ */
async function requestDeviceCode(clientId = DEFAULT_CLIENT_ID) {
  const r = await request(`${AUTH}/devicecode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ client_id: clientId, scope: SCOPE }),
  });
  if (r.status !== 200 || !r.json) {
    throw new Error(`无法获取设备码：${oauthError(r)}`);
  }
  return r.json; // { device_code, user_code, verification_uri, expires_in, interval, message }
}

function oauthError(r) {
  if (!r.json) return `HTTP ${r.status}`;
  const d = String(r.json.error_description || '').split('\n')[0];
  return `${r.json.error}${d ? ' · ' + d : ''}`;
}

/**
 * 轮询等待用户完成授权
 * @param {{signal?:{aborted:boolean}}} opt
 */
async function pollForToken(clientId, device, { onTick, signal } = {}) {
  const deadline = Date.now() + (device.expires_in || 900) * 1000;
  let interval = Math.max(2, (device.interval || 5)) * 1000;

  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw new Error('已取消登录');
    await new Promise((r) => setTimeout(r, interval));
    if (signal && signal.aborted) throw new Error('已取消登录');

    const r = await request(`${AUTH}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: device.device_code,
      }),
    });

    if (r.status === 200 && r.json && r.json.access_token) return r.json;

    const err = r.json && r.json.error;
    if (err === 'authorization_pending') { if (onTick) onTick('pending'); continue; }
    if (err === 'slow_down') { interval += 5000; continue; }
    if (err === 'authorization_declined') throw new Error('授权已被拒绝');
    if (err === 'expired_token') throw new Error('验证码已过期，请重新发起登录');
    if (err === 'bad_verification_code') throw new Error('验证码无效');
    throw new Error(`登录失败：${oauthError(r)}`);
  }
  throw new Error('登录超时，请重试');
}

async function refreshMsToken(clientId, refreshToken) {
  const r = await request(`${AUTH}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      scope: SCOPE,
    }),
  });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    throw new Error(`刷新令牌失败：${oauthError(r)}`);
  }
  return r.json;
}

/* ------------------------------ Xbox 链路 ------------------------------ */
const XERR = {
  2148916233: '这个微软账号还没有 Xbox 档案，请先打开 xbox.com 创建',
  2148916235: '所在地区不支持 Xbox Live',
  2148916236: '需要先完成年龄验证',
  2148916237: '需要先完成年龄验证',
  2148916238: '未成年账号，需要家长将其加入 Microsoft 家庭组',
  2148916227: '该微软账号已被 Xbox Live 封禁',
};

async function xboxChain(msAccessToken) {
  // 1. Xbox Live
  const xbl = await request('https://user.auth.xboxlive.com/user/authenticate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-xbl-contract-version': '1' },
    body: jsonBody({
      Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: 'd=' + msAccessToken },
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
    }),
  });
  if (xbl.status !== 200 || !xbl.json || !xbl.json.Token) {
    const e = new Error(`Xbox Live 认证失败：HTTP ${xbl.status}`);
    e.detail = `XBL ${xbl.status} ${String(xbl.text || '').slice(0, 400)}`;
    throw e;
  }

  // 2. XSTS
  const xsts = await request('https://xsts.auth.xboxlive.com/xsts/authorize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-xbl-contract-version': '1' },
    body: jsonBody({
      Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.json.Token] },
      RelyingParty: 'rp://api.minecraftservices.com/',
      TokenType: 'JWT',
    }),
  });
  if (xsts.status !== 200 || !xsts.json || !xsts.json.Token) {
    const xerr = xsts.json && xsts.json.XErr;
    const msg = XERR[xerr] || `XSTS 授权失败：${(xsts.json && xsts.json.Message) || 'HTTP ' + xsts.status}`;
    const e = new Error(msg);
    e.code = xerr;
    e.detail = `XSTS ${xsts.status} XErr=${xerr} ${String(xsts.text || '').slice(0, 400)}`;
    throw e;
  }

  const uhs = xsts.json.DisplayClaims && xsts.json.DisplayClaims.xui && xsts.json.DisplayClaims.xui[0]
    && xsts.json.DisplayClaims.xui[0].uhs;

  // 3. Minecraft 服务
  const mc = await request('https://api.minecraftservices.com/authentication/login_with_xbox', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: jsonBody({ identityToken: `XBL3.0 x=${uhs};${xsts.json.Token}` }),
  });
  if (mc.status !== 200 || !mc.json || !mc.json.access_token) {
    const raw = String(mc.text || '');
    const notApproved = mc.status === 403 && /Invalid app registration/i.test(raw);
    const e = new Error(notApproved
      ? '该应用尚未通过 Mojang 审核：client_id 不在 Minecraft API 白名单中（需提交 App ID 审核，通过后即可登录）'
      : `Minecraft 认证失败：HTTP ${mc.status}`);
    e.detail = `LOGIN_WITH_XBOX ${mc.status} ${raw.slice(0, 400)}`;
    throw e;
  }

  // 4. 档案（校验是否拥有游戏）
  const prof = await request('https://api.minecraftservices.com/minecraft/profile', {
    headers: { Authorization: 'Bearer ' + mc.json.access_token },
  });
  if (prof.status === 404) {
    const e = new Error('这个账号没有购买 Minecraft（找不到游戏档案）');
    e.detail = 'PROFILE 404';
    throw e;
  }
  if (prof.status !== 200 || !prof.json) {
    const e = new Error(`获取游戏档案失败：HTTP ${prof.status}`);
    e.detail = `PROFILE ${prof.status} ${String(prof.text || '').slice(0, 400)}`;
    throw e;
  }

  return {
    accessToken: mc.json.access_token,
    expiresIn: mc.json.expires_in || 86400,
    uuid: prof.json.id,
    uuidShort: String(prof.json.id || '').replace(/-/g, ''),
    name: prof.json.name,
    skins: prof.json.skins || [],
    capes: prof.json.capes || [],
  };
}

module.exports = {
  DEFAULT_CLIENT_ID, SCOPE, requestDeviceCode, pollForToken, refreshMsToken, xboxChain,
};
