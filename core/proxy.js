'use strict';
/**
 * 极简代理客户端：HTTP(S) 代理的 CONNECT 隧道 + SOCKS5。
 *
 * 只依赖 node 内置模块。理由是这个启动器一直保持零第三方运行时依赖
 * （除 adm-zip），为了一个开关引入 tunnel-agent 之类会把便携包和供应链面都撑大。
 *
 * 支持写法：
 *   http://127.0.0.1:7890
 *   http://user:pass@127.0.0.1:7890
 *   socks5://127.0.0.1:1080
 *   127.0.0.1:7890      （省略协议按 http 处理）
 */
const net = require('node:net');
const tls = require('node:tls');

function parse(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const withScheme = /^[a-z0-9]+:\/\//i.test(s) ? s : `http://${s}`;
  let u;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  const socks = u.protocol === 'socks5:' || u.protocol === 'socks:' || u.protocol === 'socks5h:';
  const type = socks ? 'socks5' : 'http';
  const port = Number(u.port) || (socks ? 1080 : 8080);
  if (!u.hostname) return null;
  const auth = u.username
    ? { user: decodeURIComponent(u.username), pass: decodeURIComponent(u.password || '') }
    : null;
  return { type, host: u.hostname, port, auth };
}

function tcp(host, port, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('代理连接超时'));
    }, timeout);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`连接代理失败：${e.message}`));
    });
  });
}

/** HTTP 代理：CONNECT 隧道 */
function httpTunnel(proxy, target, timeout) {
  return tcp(proxy.host, proxy.port, timeout).then((socket) => new Promise((resolve, reject) => {
    let buf = '';
    const cleanup = () => socket.removeListener('data', onData);
    const onData = (chunk) => {
      buf += chunk.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buf.length > 16384) {
          cleanup();
          socket.destroy();
          reject(new Error('代理响应异常'));
        }
        return;
      }
      cleanup();
      const line = buf.split('\r\n')[0] || '';
      const code = Number((/^HTTP\/[\d.]+ (\d{3})/.exec(line) || [])[1]);
      if (code === 200) resolve(socket);
      else {
        socket.destroy();
        reject(new Error(`代理拒绝建立隧道（HTTP ${code || '?'}）`));
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
    const auth = proxy.auth
      ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.auth.user}:${proxy.auth.pass}`).toString('base64')}\r\n`
      : '';
    socket.write(
      `CONNECT ${target.host}:${target.port} HTTP/1.1\r\n`
      + `Host: ${target.host}:${target.port}\r\n`
      + `${auth}Proxy-Connection: keep-alive\r\n\r\n`,
    );
  }));
}

/** SOCKS5：握手 → （可选）用户名密码 → CONNECT */
function socksTunnel(proxy, target, timeout) {
  return tcp(proxy.host, proxy.port, timeout).then((socket) => new Promise((resolve, reject) => {
    const fail = (msg) => {
      socket.destroy();
      reject(new Error(msg));
    };
    let stage = 'greet';
    let buf = Buffer.alloc(0);

    const sendConnect = () => {
      const host = Buffer.from(target.host, 'utf8');
      const req = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
        host,
        Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]),
      ]);
      socket.write(req);
      stage = 'connect';
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greet') {
        if (buf.length < 2) return;
        const method = buf[1];
        buf = buf.slice(2);
        if (method === 0x00) return sendConnect();
        if (method === 0xff) return fail('SOCKS5 代理不接受任何认证方式');
        if (method === 0x02 && proxy.auth) {
          const u = Buffer.from(proxy.auth.user, 'utf8');
          const p = Buffer.from(proxy.auth.pass, 'utf8');
          socket.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          stage = 'auth';
          return undefined;
        }
        return fail(`SOCKS5 认证方式不支持（0x${method.toString(16)}）`);
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ok = buf[1] === 0x00;
        buf = buf.slice(2);
        if (!ok) return fail('SOCKS5 用户名或密码错误');
        return sendConnect();
      }

      if (stage === 'connect') {
        if (buf.length < 5) return;
        if (buf[1] !== 0x00) {
          const reasons = { 1: '一般错误', 2: '规则不允许', 3: '网络不可达', 4: '主机不可达', 5: '连接被拒绝', 6: 'TTL 超时', 7: '命令不支持', 8: '地址类型不支持' };
          return fail(`SOCKS5 连接失败：${reasons[buf[1]] || `错误码 ${buf[1]}`}`);
        }
        const atyp = buf[3];
        let len;
        if (atyp === 0x01) len = 4 + 4 + 2;
        else if (atyp === 0x04) len = 4 + 16 + 2;
        else if (atyp === 0x03) len = 4 + 1 + buf[4] + 2;
        else return fail('SOCKS5 返回了未知地址类型');
        if (buf.length < len) return;
        const rest = buf.slice(len);
        if (rest.length) socket.unshift(rest);
        socket.removeListener('data', onData);
        return resolve(socket);
      }

      return undefined;
    };

    socket.on('data', onData);
    socket.once('error', reject);

    const methods = proxy.auth ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
  }));
}

/** 建立到 target 的裸 TCP 隧道（若配置了代理则经由代理） */
async function tunnel(target, proxy, timeout) {
  if (!proxy) return null;
  return proxy.type === 'socks5' ? socksTunnel(proxy, target, timeout) : httpTunnel(proxy, target, timeout);
}

/** 在已有 TCP 之上做 TLS */
function wrapTLS(socket, host) {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] }, () => resolve(t));
    t.once('error', (e) => reject(new Error(`TLS 握手失败：${e.message}`)));
  });
}

module.exports = { parse, tunnel, wrapTLS };
