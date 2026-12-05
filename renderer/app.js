'use strict';
/* Luna Raly Launcher · 渲染层 */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const api = window.lrl;
  const app = $('#app');

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const icon = (id, cls = 'ico ico-sm') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
  const setText = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };

  const state = {
    info: null, config: null, accounts: { list: [], current: '' },
    versions: [], selectedId: '', manifest: null, manifestType: 'release', loader: 'vanilla',
    content: { kind: 'mods', world: '', items: [], dir: '', worldList: [] },
    running: false, launching: false, install: null, installSpeed: 0,
    logs: [], logFilter: 'all', logQuery: '',
    filter: { q: '', kind: 'all' }, runTimer: null, speedTimer: null,
    runningIds: new Set(), runningStarts: new Map(),
  };

  const isRunning = (id) => state.runningIds.has(id);
  const isAnyRunning = () => state.runningIds.size > 0;
  const fmtElapsed = (id) => {
    const s = Math.floor((Date.now() - (state.runningStarts.get(id) || Date.now())) / 1000);
    return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
  };

  const VIEW_CRUMB = {
    accounts: '账号', versions: '版本列表', content: '内容', download: '下载', settings: '设置', logs: '日志',
  };

  /* ============================ 基础组件 ============================ */
  function toast(msg, type = '') {
    let box = $('.toasts');
    if (!box) {
      box = document.createElement('div');
      box.className = 'toasts';
      document.body.appendChild(box);
    }
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    const ic = type === 'err' ? 'warn' : type === 'ok' ? 'check' : 'info';
    el.innerHTML = icon(ic, 'ico ico-sm') + '<span>' + esc(msg) + '</span>';
    box.appendChild(el);
    setTimeout(() => {
      el.style.transition = 'opacity .2s, transform .2s';
      el.style.opacity = '0';
      el.style.transform = 'translateY(4px)';
      setTimeout(() => el.remove(), 220);
    }, type === 'err' ? 5200 : 2600);
  }

  function ask({ title, desc, placeholder = '', value = '' }) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'dlg-mask';
      mask.innerHTML = `
        <div class="dlg">
          <h4>${esc(title)}</h4>
          <p>${esc(desc)}</p>
          <input type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="32" />
          <div class="acts">
            <button class="btn ghost" data-x="cancel">取消</button>
            <button class="btn accent" data-x="ok">确定</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      const input = $('input', mask);
      const done = (v) => { mask.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
      const onKey = (e) => {
        if (e.key === 'Escape') done(null);
        if (e.key === 'Enter') done(input.value.trim() || null);
      };
      mask.addEventListener('click', (e) => {
        if (e.target === mask || e.target.dataset.x === 'cancel') done(null);
        if (e.target.dataset.x === 'ok') done(input.value.trim() || null);
      });
      document.addEventListener('keydown', onKey);
      setTimeout(() => input.focus(), 30);
    });
  }

  function openMenu(anchor, items) {
    closeMenu();
    const menu = document.createElement('div');
    menu.className = 'sel-menu';
    items.forEach((it) => {
      if (it.sep) { const d = document.createElement('div'); d.style.cssText = 'height:1px;margin:4px 6px;background:var(--brd-soft)'; menu.appendChild(d); return; }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sel-opt' + (it.danger ? ' danger' : '');
      b.innerHTML = `<span>${esc(it.label)}</span>`;
      if (it.danger) b.style.color = 'var(--danger)';
      b.onclick = (e) => { e.stopPropagation(); closeMenu(); it.onClick && it.onClick(); };
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    const mw = menu.offsetWidth;
    menu.style.left = Math.min(r.right - mw, window.innerWidth - mw - 12) + 'px';
    menu.style.top = (r.bottom + 6) + 'px';
    menu.dataset.open = '1';
    document.addEventListener('click', closeMenu, { once: true });
  }
  function closeMenu() {
    const m = $('.sel-menu[data-open]');
    if (m) m.remove();
  }

  /* ============================ 视图切换 ============================ */
  function goView(v) {
    $$('.nav-item').forEach((b) => b.classList.toggle('is-active', b.dataset.view === v));
    $$('.view').forEach((s) => s.classList.toggle('is-active', s.id === 'view-' + v));
    $('#crumb').textContent = VIEW_CRUMB[v] || '';
    if (v === 'download' && !state.manifest) loadManifest();
    if (v === 'logs') renderLogs();
    if (v === 'content') loadContent();
  }

  /* ============================ 账号 ============================ */
  function currentAccount() {
    return state.accounts.list.find((a) => a.id === state.accounts.current) || state.accounts.list[0] || null;
  }

  function renderAccountChip() {
    const acc = currentAccount();
    const ava = $('#sideAccount .ava');
    const n = $('#sideAccount .n');
    const t = $('#sideAccount .t');
    if (!acc) {
      ava.textContent = '--';
      n.textContent = '未登录';
      t.innerHTML = '<i class="dot" style="background:var(--danger);box-shadow:none"></i>请添加账号';
      return;
    }
    ava.textContent = acc.name.slice(0, 2).toUpperCase();
    if (acc.type === 'msa') {
      ava.classList.add('img');
      ava.innerHTML = `<span>${esc(acc.name.slice(0, 2).toUpperCase())}</span><img src="https://mc-heads.net/avatar/${esc(acc.uuid)}/48" alt="" onerror="this.remove()" />`;
    } else {
      ava.classList.remove('img');
      ava.textContent = acc.name.slice(0, 2).toUpperCase();
    }
    n.textContent = acc.name;
    t.innerHTML = `<i class="dot"></i>${acc.type === 'msa' ? 'Microsoft · 正版' : '离线账号'}`;
  }

  function renderAccounts() {
    const root = $('#accView');
    const acc = currentAccount();
    if (!state.accounts.list.length) {
      root.innerHTML = `
        <div class="glass empty-pane" style="border-style:dashed">
          ${icon('account', 'ico ico-lg')}
          <div style="font-size:12.5px;color:var(--txt1);font-weight:600">还没有账号</div>
          <div>添加一个离线账号即可开始单人游戏</div>
          <button class="btn accent" id="accEmptyAdd" style="margin-top:6px">${icon('plus')}添加账号</button>
        </div>`;
      $('#accEmptyAdd').onclick = addAccount;
      return;
    }

    const cards = state.accounts.list.map((a) => `
      <button class="glass acc ${a.id === state.accounts.current ? 'sel' : ''}" data-acc="${esc(a.id)}">
        <span class="ava">${esc(a.name.slice(0, 2).toUpperCase())}</span>
        <span class="stxt">
          <span class="n">${esc(a.name)}</span>
          <span class="u">${esc(a.uuid.slice(0, 4))}…${esc(a.uuid.slice(-4))}</span>
        </span>
        <span class="r">
          <span class="badge ${a.type === 'msa' ? 'ms' : a.type === 'yggdrasil' ? 'ygg' : 'off'}">${a.type === 'msa' ? 'MICROSOFT' : a.type === 'yggdrasil' ? esc((a.serverName || '第三方').slice(0, 12)) : '离线'}</span>
          <span style="font-size:9.5px;color:${a.id === state.accounts.current ? 'var(--ok)' : 'var(--txt3)'}">${a.id === state.accounts.current ? '使用中' : '未使用'}</span>
        </span>
      </button>`).join('');

    const detail = acc ? `
      <div class="glass acc-detail">
        <div class="skin">${icon('account', 'ico ico-2xl')}</div>
        <div>
          <dl class="kv">
            <dt>账号名称</dt><dd>${esc(acc.name)}</dd>
            <dt>类型</dt><dd>${acc.type === 'msa' ? 'Microsoft 正版' : acc.type === 'yggdrasil' ? '第三方验证' : '离线（无验证）'}</dd>
            ${acc.type === 'yggdrasil' ? `<dt>验证服务器</dt><dd>${esc(acc.serverName || acc.apiRoot)}</dd>` : ''}
            <dt>UUID</dt><dd>${esc(acc.uuid)}</dd>
            <dt>创建时间</dt><dd>${new Date(acc.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false })}</dd>
          </dl>
          <div class="warn-strip">
            ${icon('info', 'ico ico-sm')}
            <span>离线账号不会被服务器验证，无法进入正版服务器</span>
          </div>
          <div style="display:flex;gap:7px;margin-top:11px">
            ${acc.id === state.accounts.current ? '' : '<button class="btn ghost" data-act="use">设为默认</button>'}
            <button class="btn danger" data-act="remove">移除账号</button>
          </div>
        </div>
      </div>` : '';

    root.innerHTML = `
      <div class="grid-acc">${cards}</div>
      ${detail}
      <div class="grid-met">
        <div class="glass flat met"><h5><i></i>Microsoft 正版</h5><p>需要注册 Azure 应用并完成 OAuth 授权，当前版本尚未开放。</p></div>
        <div class="glass flat met"><h5><i></i>离线账号</h5><p>不校验正版，仅可进入单人世界与局域网；名称可随时修改。</p></div>
        <div class="glass flat met"><h5><i></i>第三方验证</h5><p>兼容 authlib-injector 服务器，尚未实现。</p></div>
      </div>`;

    $$('[data-acc]', root).forEach((el) => {
      el.onclick = async () => {
        state.accounts = await api.accounts.setCurrent(el.dataset.acc);
        renderAccounts(); renderAccountChip();
      };
    });
    const useBtn = $('[data-act="use"]', root);
    if (useBtn) useBtn.onclick = async () => {
      state.accounts = await api.accounts.setCurrent(acc.id);
      renderAccounts(); renderAccountChip();
    };
    const rmBtn = $('[data-act="remove"]', root);
    if (rmBtn) rmBtn.onclick = async () => {
      state.accounts = await api.accounts.remove(acc.id);
      renderAccounts(); renderAccountChip();
      toast('已移除账号');
    };
  }

  function chooseAccountType() {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'dlg-mask';
      mask.innerHTML = `
        <div class="dlg">
          <h4>添加账号</h4>
          <p>选择一种登录方式。正版账号需要联网完成一次微软授权。</p>
          <div class="dlg-choice">
            <button data-k="msa">
              ${icon('account', 'ico ico-lg')}
              <span><span class="t">Microsoft 正版</span><span class="d">设备码授权，支持正版服务器与皮肤同步</span></span>
            </button>
            <button data-k="ygg">
              ${icon('globe', 'ico ico-lg')}
              <span><span class="t">第三方验证</span><span class="d">LittleSkin 等 Yggdrasil 服务器，密码不保存</span></span>
            </button>
            <button data-k="offline">
              ${icon('cube', 'ico ico-lg')}
              <span><span class="t">离线账号</span><span class="d">仅单人游戏与局域网，不需要联网</span></span>
            </button>
          </div>
          <div class="acts"><button class="btn ghost" data-k="cancel">取消</button></div>
        </div>`;
      document.body.appendChild(mask);
      const done = (v) => { mask.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') done(null); };
      mask.addEventListener('click', (e) => {
        const b = e.target.closest('[data-k]');
        if (b) done(b.dataset.k === 'cancel' ? null : b.dataset.k);
        else if (e.target === mask) done(null);
      });
      document.addEventListener('keydown', onKey);
    });
  }

  function showDeviceDialog(d) {
    const mask = document.createElement('div');
    mask.className = 'dlg-mask';
    mask.innerHTML = `
      <div class="dlg">
        <h4>使用 Microsoft 账号登录</h4>
        <p>打开下面的网址，输入代码并授权。此窗口会在授权完成后自动关闭。</p>
        <div class="code-box">
          <span class="code">${esc(d.userCode)}</span>
          <button class="btn ghost" data-copy>复制代码</button>
        </div>
        <a class="link" href="${esc(d.uri)}" target="_blank">打开 ${esc(d.uri.replace('https://', ''))} ↗</a>
        <div class="wait"><i></i><span>等待授权…</span></div>
        <div class="acts"><button class="btn ghost" data-cancel>取消</button></div>
      </div>`;
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.addEventListener('click', async (e) => {
      if (e.target.closest('[data-copy]')) {
        try { await navigator.clipboard.writeText(d.userCode); toast('代码已复制'); } catch { toast('复制失败，请手动选中', 'err'); }
      } else if (e.target.closest('[data-cancel]') || e.target === mask) {
        await api.accounts.msCancel();
        close();
      }
    });
    return close;
  }

  function showAuthError(title, msg, detail) {
    const mask = document.createElement('div');
    mask.className = 'dlg-mask';
    mask.innerHTML = `
      <div class="dlg" style="width:400px">
        <h4 style="color:var(--danger)">${esc(title)}</h4>
        <p style="color:var(--txt2);font-size:11.5px">${esc(msg)}</p>
        ${detail ? `<div class="err-detail">${esc(detail)}</div>` : ''}
        <div class="acts">
          ${detail ? '<button class="btn ghost" data-copy>复制详情</button>' : ''}
          <button class="btn accent" data-close>知道了</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    mask.addEventListener('click', async (e) => {
      if (e.target.closest('[data-copy]')) {
        try { await navigator.clipboard.writeText(`${msg}\n${detail}`); toast('已复制'); } catch { toast('复制失败', 'err'); }
      } else if (e.target.closest('[data-close]') || e.target === mask) {
        mask.remove();
      }
    });
  }

  async function startMsLogin() {
    let closeDialog = null;
    const off = api.accounts.onDeviceCode((d) => { closeDialog = showDeviceDialog(d); });
    try {
      const res = await api.accounts.msLogin();
      if (closeDialog) closeDialog();
      if (!res || res.ok === false) {
        showAuthError('Microsoft 登录失败', res ? res.message : '未知错误', res ? res.detail : '');
        pushLog({ level: 'erro', text: `Microsoft 登录失败：${res && res.message} ${res && res.detail ? '| ' + res.detail : ''}`, time: Date.now() });
        return;
      }
      state.accounts = await api.accounts.list();
      renderAccounts(); renderAccountChip();
      toast(`已登录 ${res.account.name}`, 'ok');
      pushLog({ level: 'info', text: `Microsoft 登录成功：${res.account.name}`, time: Date.now() });
    } catch (e) {
      if (closeDialog) closeDialog();
      const msg = cleanErr(e);
      if (!/取消/.test(msg)) {
        toast(msg, 'err');
        pushLog({ level: 'erro', text: 'Microsoft 登录失败：' + msg, time: Date.now() });
      }
    } finally {
      off();
    }
  }

  function showYggDialog() {
    const mask = document.createElement('div');
    mask.className = 'dlg-mask';
    mask.innerHTML = `
      <div class="dlg" style="width:392px">
        <h4>第三方验证登录</h4>
        <p>用于 LittleSkin 等 Yggdrasil 验证服务器。密码只在登录时发送给该服务器，本地不保存。</p>
        <div class="fld"><label>服务器地址</label><input data-f="apiRoot" value="https://littleskin.cn/api/yggdrasil" spellcheck="false" /></div>
        <div class="fld"><label>邮箱 / 用户名</label><input data-f="username" placeholder="you@example.com" spellcheck="false" /></div>
        <div class="fld"><label>密码</label><input type="password" data-f="password" placeholder="••••••••" /></div>
        <div class="err" data-err></div>
        <div class="acts">
          <button class="btn ghost" data-x="cancel">取消</button>
          <button class="btn accent" data-x="ok">登录</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    const val = (f) => (mask.querySelector(`[data-f="${f}"]`) || {}).value || '';
    const errEl = mask.querySelector('[data-err]');
    const okBtn = mask.querySelector('[data-x="ok"]');
    const close = () => mask.remove();

    const fail = (msg) => {
      errEl.textContent = msg;
      errEl.style.display = 'block';
      okBtn.disabled = false;
      okBtn.textContent = '登录';
    };

    const submit = async () => {
      const apiRoot = val('apiRoot').trim();
      const username = val('username').trim();
      const password = val('password');
      if (!apiRoot) return fail('请填写服务器地址');
      if (!username) return fail('请填写邮箱或用户名');
      if (!password) return fail('请填写密码');
      errEl.style.display = 'none';
      okBtn.disabled = true;
      okBtn.textContent = '登录中…';
      try {
        const res = await api.accounts.yggLogin({ apiRoot, username, password });
        if (!res || res.ok === false) return fail((res && res.message) || '登录失败');
        close();
        state.accounts = await api.accounts.list();
        renderAccounts(); renderAccountChip();
        toast(`已登录 ${res.account.name}`, 'ok');
        pushLog({ level: 'info', text: `第三方验证登录成功：${res.account.serverName} / ${res.account.name}`, time: Date.now() });
      } catch (e) {
        fail(cleanErr(e));
      }
    };

    mask.addEventListener('click', (e) => {
      if (e.target === mask || e.target.closest('[data-x="cancel"]')) close();
      if (e.target.closest('[data-x="ok"]')) submit();
    });
    mask.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    setTimeout(() => mask.querySelector('[data-f="username"]').focus(), 40);
  }

  async function addAccount() {
    const kind = await chooseAccountType();
    if (!kind) return;
    if (kind === 'msa') { await startMsLogin(); return; }
    if (kind === 'ygg') { showYggDialog(); return; }

    const name = await ask({
      title: '添加离线账号',
      desc: '3–16 位，支持字母、数字、下划线与中文。仅用于单人游戏与局域网。',
      placeholder: '例如 luna_raly',
    });
    if (!name) return;
    try {
      state.accounts = await api.accounts.add({ name });
      renderAccounts(); renderAccountChip();
      toast('账号已添加', 'ok');
    } catch (e) {
      toast(cleanErr(e), 'err');
    }
  }

  const cleanErr = (e) => String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+':\s*/, '');

  /* ============================ 版本列表 ============================ */
  function loaderBadge(v) {
    if (v.loader === 'NeoForge') return ['NEO', 'neoforge'];
    if (v.loader === 'Forge') return ['FRG', 'forge'];
    if (v.loader === 'Fabric') return ['FAB', 'fabric'];
    if (v.loader === 'OptiFine') return ['OPT', 'optifine'];
    return ['VNL', 'vanilla'];
  }

  function visibleVersions() {
    const { q, kind } = state.filter;
    return state.versions.filter((v) => {
      const hitQ = !q || v.id.toLowerCase().includes(q) || String(v.loader).toLowerCase().includes(q);
      const hitK = kind === 'all'
        || (kind === 'release' && v.type === 'release' && v.loader === 'Vanilla')
        || (kind === 'snapshot' && v.type !== 'release')
        || (kind === 'modded' && v.loader !== 'Vanilla');
      return hitQ && hitK;
    });
  }

  function renderInstances() {
    const list = $('#instList');
    const items = visibleVersions();
    list.innerHTML = items.map((v) => {
      const [txt, tone] = loaderBadge(v);
      return `<button class="inst ${v.id === state.selectedId ? 'is-active' : ''}" data-id="${esc(v.id)}">
        <span class="inst-ico ${tone}">${txt}</span>
        <span class="stxt">
          <span class="n">${esc(v.id)}</span>
          <span class="m">${esc(v.loader)} · ${v.mods} 模组</span>
        </span>
        <i class="st ${isRunning(v.id) ? 'live' : ''}"></i>
      </button>`;
    }).join('');

    $$('#instList .inst').forEach((el) => { el.onclick = () => selectVersion(el.dataset.id); });

    const dc = $('#detailCol');
    const none = items.length === 0;
    dc.classList.toggle('is-empty', none);
    if (none) {
      $('#esTitle').textContent = state.versions.length ? '没有匹配的实例' : '还没有游戏版本';
      $('#esDesc').textContent = state.versions.length
        ? '当前筛选条件下没有可用的游戏版本。清除筛选，或前往下载页安装一个新版本。'
        : '首次使用需要先安装一个游戏版本，启动器会同时准备依赖库与资源文件。';
    }
  }

  async function selectVersion(id) {
    state.selectedId = id || '';
    renderInstances();
    const v = state.versions.find((x) => x.id === id);
    if (!v) return;
    state.config.lastVersion = id;
    api.config.set({ lastVersion: id });
    renderDetail(v);
    if ($('#view-content').classList.contains('is-active')) loadContent();
  }

  function renderDetail(v) {
    const acc = state.info.java;
    $('#heroVer').textContent = v.id;
    $('#heroLoader').textContent = String(v.loader || 'VANILLA').toUpperCase();
    $('#heroLoader').style.display = '';
    $('#heroSub').innerHTML = `${esc(v.type === 'release' ? '正式版' : v.type === 'snapshot' ? '快照' : v.type)} · ${esc(v.loader)} · 上次游玩 <b>${v.lastPlayed ? new Date(v.lastPlayed).toLocaleString('zh-CN', { hour12: false }) : '从未'}</b>`;
    $('#mJava').textContent = acc ? `JRE ${acc.major} · ${acc.bundled ? '内置' : '系统'}` : '未检测到 Java';
    $('#mMem').textContent = `内存 ${v.memory} MB`;
    $('#launchSub').textContent = `Java ${v.javaVersion}+ · ${v.memory} MB`;
    $('#stMods').textContent = v.mods;
    $('#stPacks').textContent = v.packs;
    $('#stWorlds').textContent = v.saves;

    const mem = $('#memRange');
    mem.value = v.memory;
    paintRange(mem);
    $('#memVal').textContent = v.memory + ' MB';

    // 失败态：上次非 0 退出
    const fail = v.lastExit && v.lastExit.code !== 0;
    $('#failStrip').style.display = fail ? '' : 'none';
    if (fail) {
      $('#failTxt').textContent = `上次启动异常退出 · 代码 ${v.lastExit.code} · ${new Date(v.lastExit.at).toLocaleString('zh-CN', { hour12: false })}`;
    }
    $('#sbMem').textContent = `${v.memory} / ${state.info.totalMem} MB`;
    renderRecent(v);
    const run = isRunning(v.id);
    $('#launchBtn').classList.toggle('is-running', run);
    $('#launchLbl').textContent = run ? '结束游戏' : '启动游戏';
    $('#heroRun').style.display = run ? '' : 'none';
    // 状态栏的常驻启动按钮必须跟着选中项走，运行中也要更新成“结束”，否则会指向别的实例
    $('#sbLaunchTxt').textContent = run ? `结束 ${v.id}` : `启动 ${v.id}`;
    $('#sbLaunch').classList.toggle('run', run);
    renderConfigFor(v);
  }

  function renderRecent(v) {
    const rc = $('#recentSec');
    if (!rc) return;
    // 没有退出记录时不能假定正常退出，否则等于凭空报告成功
    const ex = v.lastExit;
    const status = !ex
      ? '<span class="rs">未记录</span>'
      : ex.code === 0
        ? '<span class="rs ok">正常退出</span>'
        : ex.code == null
          ? '<span class="rs bad">异常退出</span>'
          : `<span class="rs bad">崩溃 ${ex.code}</span>`;
    const dur = ex && ex.duration
      ? (ex.duration >= 60 ? Math.floor(ex.duration / 60) + 'm ' + (ex.duration % 60) + 's' : ex.duration + 's')
      : '—';
    const row = v.lastPlayed ? `<div class="rc-row">
        <span class="rt">${new Date(v.lastPlayed).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
        <span class="rn">${esc(v.id)}</span>
        <span class="rd">${dur}</span>
        ${status}
      </div>` : '';
    rc.innerHTML = `<div class="rc-head"><h3>最近运行</h3><button class="link" id="allRuns">全部记录 ›</button></div>
      ${row || ''}
      ${v.lastPlayed
        ? '<div class="rc-foot">启动记录已归档到 .lrl/logs，可用于排查崩溃。</div>'
        : '<div class="rc-empty">' + icon('play-o', 'ico ico-lg') + '<div>还没有运行记录</div><div style="font-size:10.5px;opacity:.8">启动一次游戏后，这里会显示时间、时长与退出状态</div></div>'}`;
    const link = $('#allRuns');
    if (link) link.onclick = () => goView('logs');
  }

  function paintRange(r) {
    const p = ((r.value - r.min) / (r.max - r.min)) * 100;
    r.style.setProperty('--p', p + '%');
  }

  function renderConfigFor(v) {
    const sel = $('#javaSel');
    if (sel) {
      const j = state.info.java;
      sel.innerHTML = `
        <option value="">自动（${j ? 'JRE ' + j.major : '未检测到 Java'}）</option>
        ${j ? `<option value="${esc(j.path)}">${esc(j.version)} · ${j.bundled ? '内置' : '系统'}</option>` : ''}
        <option value="__pick">选择 java.exe…</option>`;
      sel.value = state.instanceJava || '';
      if (sel.value !== (state.instanceJava || '')) sel.value = '';
    }
    const w = $('#winSel');
    if (w) w.value = `${state.instanceWindow.w}×${state.instanceWindow.h}`;
    const dir = $('#gameDirInput');
    if (dir) dir.value = v.gameDir.replace(state.info.root, '');
  }

  /* ============================ 启动 ============================ */
  function setLaunching(on) {
    state.launching = on;
    app.classList.toggle('is-launching', on);
    const btn = $('#launchBtn');
    btn.classList.toggle('is-busy', on);
    if (on) {
      $('#launchLbl').textContent = '启动中…';
      $('#launchSub').textContent = '正在准备';
      $('#pFill').style.width = '18%';
      $('#pPct').textContent = '…';
      $('#pSteps').innerHTML = ['校验版本文件', '检查 Java 运行时', '构建启动参数', '启动进程']
        .map((t, i) => `<span class="s ${i === 0 ? 'now' : ''}"><i></i>${t}</span>`).join('');
    } else {
      $('#pFill').style.width = '0%';
      $('#pPct').textContent = '0%';
    }
  }

  /** 每秒刷新：选中实例在跑就显示它的时长，否则显示实例数量 */
  function tickRun() {
    const n = state.runningIds.size;
    if (!n) return;
    const id = state.selectedId;
    if (isRunning(id)) $('#launchSub').textContent = `运行中 ${fmtElapsed(id)}`;
    if (n === 1) {
      const only = [...state.runningIds][0];
      $('#sbStateTxt').textContent = `游戏运行中 · ${only} · ${fmtElapsed(only)}`;
    } else {
      $('#sbStateTxt').textContent = `游戏运行中 · ${n} 个实例`;
    }
  }
  function ensureRunTicker() {
    if (state.runTimer) return;
    state.runTimer = setInterval(tickRun, 1000);
    tickRun();
  }
  function maybeStopRunTicker() {
    if (!state.runningIds.size && state.runTimer) {
      clearInterval(state.runTimer);
      state.runTimer = null;
    }
  }

  const memOf = (id) => (state.versions.find((v) => v.id === id) || {}).memory || 0;

  async function doLaunch() {
    if (isRunning(state.selectedId)) { await api.launch.kill(state.selectedId); return; }
    if (!state.selectedId) return;
    if (!currentAccount()) { toast('请先在「账号」页添加账号', 'err'); goView('accounts'); return; }

    // 多开确认：把所有在跑实例和新实例的内存加在一起，超了要提醒
    if (state.runningIds.size) {
      const others = [...state.runningIds];
      const total = others.reduce((a, id) => a + memOf(id), memOf(state.selectedId));
      const over = total > state.info.totalMem * 0.85;
      const ok = await confirmDlg({
        title: '同时运行多个实例',
        desc: `已有 ${others.length} 个实例在运行（${others.join('、')}）。`
          + `加上这个实例共需要约 ${total} MB 内存${over ? `，超过了本机内存（${state.info.totalMem} MB）的 85%，可能会卡顿或崩溃` : ''}。`,
        okText: '仍然启动',
        danger: over,
      });
      if (!ok) return;
    }

    setLaunching(true);
    pushLog({ level: 'info', text: `--- 请求启动 ${state.selectedId} ---`, time: Date.now() });
    try {
      await api.launch.start(state.selectedId);
    } catch (e) {
      const msg = cleanErr(e);
      setLaunching(false);
      toast(msg, 'err');
      pushLog({ level: 'erro', text: msg, time: Date.now() });
    }
  }

  function onLaunchState(s) {
    if (s.state === 'running') {
      state.runningIds.add(s.id);
      state.runningStarts.set(s.id, Date.now());
      state.launching = false;
      setLaunching(false);
      ensureRunTicker();
      if (s.id === state.selectedId) {
        $('#launchBtn').classList.add('is-running');
        $('#launchLbl').textContent = '结束游戏';
        $('#heroRun').style.display = '';
        $('#sbState').className = 'sb-state run';
        $('#sbLaunch').classList.add('run');
        $('#sbLaunchTxt').textContent = `结束 ${s.id}`;
      }
      tickRun();
      renderInstances();
    } else if (s.state === 'exited' || s.state === 'crashed' || s.state === 'failed') {
      const wasSelected = s.id === state.selectedId;
      state.runningIds.delete(s.id);
      state.runningStarts.delete(s.id);
      if (wasSelected) {
        $('#launchBtn').classList.remove('is-running');
        $('#launchLbl').textContent = '启动游戏';
        const sv = state.versions.find((v) => v.id === s.id) || {};
        $('#launchSub').textContent = `Java ${sv.javaVersion || ''}+ · ${sv.memory || ''} MB`;
        $('#heroRun').style.display = 'none';
        $('#sbLaunch').classList.remove('run');
        $('#sbLaunchTxt').textContent = `启动 ${state.selectedId}`;
      }
      if (isAnyRunning()) {
        tickRun();
        if (s.id === state.selectedId && s.state !== 'exited') toast(`游戏异常退出（${s.id}）`, 'err');
      } else {
        maybeStopRunTicker();
        $('#sbState').className = 'sb-state';
        $('#sbStateTxt').textContent = s.state === 'exited' ? '就绪 · 游戏已退出' : '就绪 · 上次启动异常';
      }
      renderInstances();
      refreshVersions().then(() => {
        if (state.selectedId) selectVersion(state.selectedId);
      });
      if (s.state !== 'exited') {
        const why = s.state === 'failed'
          ? '启动失败：' + (s.error || '')
          : s.code == null ? '游戏异常退出（无退出码）' : `游戏异常退出（代码 ${s.code}）`;
        toast(why, 'err');
      }
    }
  }

  /* ============================ 内容管理 ============================ */
  const CONTENT_KIND = {
    mods: { label: '模组', icon: 'puzzle', exts: ['.jar', '.zip'] },
    resourcepacks: { label: '资源包', icon: 'image', exts: ['.zip', '.jar'] },
    shaderpacks: { label: '光影', icon: 'sun', exts: ['.zip'] },
    datapacks: { label: '数据包', icon: 'grid', exts: ['.zip'] },
  };

  function humanSize(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function confirmDlg({ title, desc, okText = '确定', danger = false }) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'dlg-mask';
      mask.innerHTML = `
        <div class="dlg">
          <h4>${esc(title)}</h4>
          <p>${esc(desc)}</p>
          <div class="acts">
            <button class="btn ghost" data-x="cancel">取消</button>
            <button class="btn ${danger ? 'danger' : 'accent'}" data-x="ok">${esc(okText)}</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      const done = (v) => { mask.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
      const onKey = (e) => { if (e.key === 'Escape') done(false); };
      mask.addEventListener('click', (e) => {
        if (e.target === mask || e.target.dataset.x === 'cancel') done(false);
        if (e.target.dataset.x === 'ok') done(true);
      });
      document.addEventListener('keydown', onKey);
    });
  }

  function contentWorldArg() {
    return state.content.kind === 'datapacks' ? state.content.world : undefined;
  }

  function renderWorldChips(list) {
    const box = $('#contentWorlds');
    if (!box) return;
    state.content.worldList = list || [];
    if (!list) { box.style.display = 'none'; box.innerHTML = ''; return; }
    box.style.display = '';
    if (!list.length) { box.innerHTML = '<span class="cw-empty">没有存档</span>'; return; }
    box.innerHTML = list.map((w) => `<button class="chip ${w.name === state.content.world ? 'on' : ''}" data-world="${esc(w.name)}">${
      esc(w.name)}${w.packs ? `<b class="cw-n">${w.packs}</b>` : ''}</button>`).join('');
    $$('#contentWorlds .chip').forEach((c) => {
      c.onclick = () => {
        state.content.world = c.dataset.world;
        loadContent();
      };
    });
  }

  function contentEmpty(title, desc, iconId) {
    const ic = iconId || (CONTENT_KIND[state.content.kind] || {}).icon || 'puzzle';
    return `<div class="empty-pane">${icon(ic, 'ico ico-lg')}<div style="color:var(--txt2);font-size:12.5px">${esc(title)}</div><div>${esc(desc)}</div></div>`;
  }

  function shaderStrip() {
    const st = state.content.shader;
    if (!st || st.ready) return '';
    if (st.reason) {
      return `<div class="sh-strip warn">
        ${icon('warn', 'ico ico-sm')}
        <span>${esc(st.reason)}</span>
        <button class="link" data-shader-go>去下载 Fabric ›</button>
      </div>`;
    }
    const name = st.loader === 'Fabric' ? 'Iris' : 'Oculus';
    const dep = st.loader === 'Fabric' ? 'Fabric API 会自动带上' : '前置会自动带上';
    return `<div class="sh-strip">
      ${icon('sun', 'ico ico-sm')}
      <span><b>还没有光影渲染支持</b> · 安装 ${name} 后光影才会生效，${dep}</span>
      <button class="btn accent sh-btn" data-shader-install>安装 ${name}</button>
    </div>`;
  }

  function contentFoot() {
    const full = state.content.dir || '';
    const short = full.length > 52 ? '…' + full.slice(-51) : full;
    return `<div class="ct-foot" title="${esc(full)}">
      <span class="ct-path">${esc(short)}</span>
      <span class="ct-hint">可把文件直接拖进这里安装</span>
    </div>`;
  }

  async function loadContent() {
    const root = $('#contentList');
    if (!root) return;
    const kind = state.content.kind;
    $$('#contentTabs .chip').forEach((c) => c.classList.toggle('on', c.dataset.kind === kind));

    if (!state.selectedId) {
      root.innerHTML = `<div class="ct-scroll">${contentEmpty('还没有选择实例', '先在版本列表里选一个实例，再回来管理它的内容')}</div>`;
      $('#contentTarget').textContent = '—';
      renderWorldChips(null);
      return;
    }
    $('#contentTarget').textContent = `${state.selectedId} · ${CONTENT_KIND[kind].label}`;

    if (kind === 'datapacks') {
      const worlds = await api.content.worlds(state.selectedId).catch(() => []);
      if (!worlds.some((w) => w.name === state.content.world)) {
        state.content.world = (worlds[0] && worlds[0].name) || '';
      }
      renderWorldChips(worlds);
      if (!worlds.length) {
        root.innerHTML = `<div class="ct-scroll">${contentEmpty('这个实例还没有存档', '数据包是放在存档里的，先在游戏中创建一个世界', 'grid')}</div>`;
        return;
      }
    } else {
      renderWorldChips(null);
    }

    state.content.shader = null;
    if (kind === 'shaderpacks') {
      state.content.shader = await api.shader.status(state.selectedId).catch(() => null);
    }

    root.innerHTML = '<div class="ct-scroll"><div class="empty-pane">读取中…</div></div>';
    try {
      const res = await api.content.list(state.selectedId, kind, contentWorldArg());
      state.content.items = res.items || [];
      state.content.dir = res.dir || '';
      renderContentList();
    } catch (e) {
      root.innerHTML = `<div class="ct-scroll">${contentEmpty('读取失败', cleanErr(e))}</div>`;
    }
  }

  function renderContentList() {
    const root = $('#contentList');
    const { items, kind } = state.content;
    if (!items.length) {
      const ready = state.content.shader && state.content.shader.ready;
      const hint = kind === 'mods' ? '装好 Forge 或 Fabric 之后，把 mod 的 .jar 放进来就会在启动时加载'
        : kind === 'resourcepacks' ? '放入 .zip 后，可在游戏内的「选项 → 资源包」里启用'
          : kind === 'shaderpacks'
            ? (ready
              ? '把光影 zip 拖进来即可；进游戏后在「选项 → 视频设置 → 光影」里选择'
              : '装好上面的渲染支持之后，就可以往这里放光影包了')
            : '数据包只在当前存档生效，放入 .zip 后在存档里自动加载';
      root.innerHTML = `<div class="ct-scroll">${shaderStrip()}${contentEmpty('这里还是空的', hint)}</div>` + contentFoot();
      return;
    }
    const on = items.filter((x) => x.enabled).length;
    const body = shaderStrip() + `<div class="ct-sum">${items.length} 个文件 · ${on} 个启用</div>` + items.map((it) => {
      const parts = [it.version, it.author, humanSize(it.size), it.base].filter(Boolean);
      const tags = [
        it.loader && !['shader'].includes(it.loader) ? `<span class="tg">${esc(it.loader)}</span>` : '',
        it.enabled ? '' : '<span class="tg">已禁用</span>',
      ].join('');
      return `<div class="ct-row ${it.enabled ? '' : 'off'}" data-file="${esc(it.file)}">
        <span class="ct-ico">${icon(CONTENT_KIND[kind].icon, 'ico ico-sm')}</span>
        <span class="ct-main">
          <span class="ct-name" title="${esc(it.base)}">${esc(it.title)}</span>
          <span class="ct-meta" title="${esc(parts.join(' · '))}">${esc(parts.join(' · '))}</span>
        </span>
        <span class="ct-tags">${tags}</span>
        <span class="ct-act">
          <i class="toggle ${it.enabled ? 'on' : ''}" role="switch" aria-checked="${it.enabled}" data-toggle="${esc(it.file)}" title="${it.enabled ? '点击禁用' : '点击启用'}"></i>
          <button class="ct-del" data-del="${esc(it.file)}" title="删除文件" aria-label="删除">
            ${icon('trash', 'ico ico-sm')}
          </button>
        </span>
      </div>`;
    }).join('');
    root.innerHTML = `<div class="ct-scroll">${body}</div>` + contentFoot();
  }

  async function contentToggle(file) {
    try {
      const r = await api.content.toggle(state.selectedId, state.content.kind, file, contentWorldArg());
      toast(r.enabled ? '已启用' : '已禁用（改名保留，不会删除）');
      await loadContent();
      await refreshVersions();
    } catch (e) {
      toast(cleanErr(e), 'err');
    }
  }

  async function contentDelete(file) {
    const it = state.content.items.find((x) => x.file === file);
    const ok = await confirmDlg({
      title: '删除文件',
      desc: `将从磁盘删除「${it ? it.title : file}」，此操作不可撤销。若只是想停用，用左侧开关即可。`,
      okText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.content.remove(state.selectedId, state.content.kind, file, contentWorldArg());
      toast('已删除');
      await loadContent();
      await refreshVersions();
    } catch (e) {
      toast(cleanErr(e), 'err');
    }
  }

  async function installShaderSupport() {
    const st = state.content.shader;
    if (!st || !st.plan || !st.plan.length) return;
    const name = st.loader === 'Fabric' ? 'Iris' : 'Oculus';
    const btn = document.querySelector('[data-shader-install]');
    if (btn) { btn.disabled = true; btn.textContent = '下载中…'; }
    try {
      const r = await api.shader.install(state.selectedId, st.plan);
      const got = r.installed.length ? r.installed.map((x) => x.title).join('、') : '已是最新';
      toast(`已安装 ${got}`, 'ok');
      await loadContent();
      await refreshVersions();
    } catch (e) {
      toast(`安装 ${name} 失败：` + cleanErr(e), 'err');
      if (btn) { btn.disabled = false; btn.textContent = `重试安装 ${name}`; }
    }
  }

  function setDlLoader(kind) {
    state.loader = kind;
    $$('#dlLoader .chip').forEach((c) => c.classList.toggle('on', c.dataset.l === kind));
    paintDlList();
  }

  function bindContent() {
    const tabs = $('#contentTabs');
    if (tabs) {
      $$('#contentTabs .chip').forEach((c) => {
        c.onclick = () => {
          state.content.kind = c.dataset.kind;
          state.content.world = '';
          loadContent();
        };
      });
    }
    const list = $('#contentList');
    if (list) {
      let dragDepth = 0;
      list.addEventListener('dragenter', (e) => {
        e.preventDefault();
        dragDepth += 1;
        if (state.selectedId) list.classList.add('drop');
      });
      list.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      });
      list.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (!dragDepth) list.classList.remove('drop');
      });
      list.addEventListener('drop', async (e) => {
        e.preventDefault();
        dragDepth = 0;
        list.classList.remove('drop');
        if (!state.selectedId) return toast('先选择一个实例', 'err');
        if (state.content.kind === 'datapacks' && !state.content.world) return toast('这个实例还没有存档', 'err');
        const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
        if (!files.length) return;
        const exts = CONTENT_KIND[state.content.kind].exts;
        const paths = [];
        let skipped = 0;
        files.forEach((f) => {
          const p = (api.fs.pathForFile && api.fs.pathForFile(f)) || f.path || '';
          if (!p) return;
          if (exts.some((x) => p.toLowerCase().endsWith(x))) paths.push(p);
          else skipped += 1;
        });
        if (!paths.length) return toast(`只能拖入 ${exts.join(' / ')} 文件`, 'err');
        try {
          const r = await api.content.installPaths(state.selectedId, state.content.kind, contentWorldArg(), paths);
          toast(`已安装 ${r.added.length} 个文件${skipped ? `，跳过 ${skipped} 个不支持的文件` : ''}`, 'ok');
          await loadContent();
          await refreshVersions();
        } catch (err) {
          toast(cleanErr(err), 'err');
        }
      });
      list.addEventListener('click', (e) => {
        if (e.target.closest('[data-shader-install]')) { installShaderSupport(); return; }
        if (e.target.closest('[data-shader-go]')) {
          goView('download');
          if (!state.manifest) loadManifest().then(() => setDlLoader('fabric'));
          else setDlLoader('fabric');
          return;
        }
        const t = e.target.closest('[data-toggle]');
        if (t) { contentToggle(t.dataset.toggle); return; }
        const d = e.target.closest('[data-del]');
        if (d) contentDelete(d.dataset.del);
      });
    }
    const ins = $('#contentInstall');
    if (ins) {
      ins.onclick = async () => {
        if (!state.selectedId) return toast('先选择一个实例', 'err');
        if (state.content.kind === 'datapacks' && !state.content.world) return toast('这个实例还没有存档', 'err');
        try {
          const r = await api.content.install(state.selectedId, state.content.kind, contentWorldArg());
          if (r.canceled) return;
          toast(`已安装 ${r.added.length} 个文件`, 'ok');
          pushLog({ level: 'info', text: `安装${CONTENT_KIND[state.content.kind].label}：${r.added.join(', ')}`, time: Date.now() });
          await loadContent();
          await refreshVersions();
        } catch (e) {
          toast(cleanErr(e), 'err');
        }
      };
    }
    const op = $('#contentOpen');
    if (op) {
      op.onclick = async () => {
        if (!state.selectedId) return toast('先选择一个实例', 'err');
        try { await api.content.openDir(state.selectedId, state.content.kind, contentWorldArg()); }
        catch (e) { toast(cleanErr(e), 'err'); }
      };
    }
  }

  /* ============================ 下载 / 安装 ============================ */
  async function loadManifest() {
    try {
      const list = await api.versions.manifest();
      state.manifest = list;
      renderDownload();
    } catch (e) {
      toast('获取版本清单失败：' + cleanErr(e), 'err');
    }
  }

  function loaderName(kind) {
    if (kind === 'forge') return 'Forge';
    if (kind === 'neoforge') return 'NeoForge';
    return 'Fabric';
  }

  function hasLoader(game, kind) {
    const name = loaderName(kind);
    return state.versions.some((v) => v.baseVersion === game && v.loader === name);
  }

  function dlRow(v) {
    const date = new Date(v.releaseTime).toLocaleDateString('zh-CN');
    const kindTag = v.type === 'release' ? '正式版' : v.type === 'snapshot' ? '快照' : esc(v.type);
    const javaTag = v.id >= '1.20.5' ? 'Java 21' : v.id >= '1.18' ? 'Java 17' : 'Java 8';
    const busy = state.install ? 'disabled' : '';

    if (state.loader === 'vanilla') {
      const installed = state.versions.some((x) => x.id === v.id);
      return `<div class="dl-row slim">
      <div><div class="vn">${esc(v.id)}</div><div class="vd">${kindTag} · ${date}</div></div>
      <div class="tags"><span class="tg">${javaTag}</span>${installed ? '<span class="tg hot">已装</span>' : ''}</div>
      <div class="st">${installed ? '<span class="pill cy">已安装</span>' : '<span class="pill" style="color:var(--txt3)">未安装</span>'}</div>
      <div class="st"><button class="btn ${installed ? 'ghost' : ''}" data-install="${esc(v.id)}" ${busy}>${installed ? '重新安装' : '安装'}</button></div>
    </div>`;
    }

    const name = loaderName(state.loader);
    const installed = hasLoader(v.id, state.loader);
    return `<div class="dl-row slim">
      <div><div class="vn">${esc(v.id)}</div><div class="vd">${kindTag} · ${date}</div></div>
      <div class="tags"><span class="tg">${javaTag}</span><span class="tg">${name}</span>${installed ? '<span class="tg hot">已装</span>' : ''}</div>
      <div class="st">${installed ? '<span class="pill cy">已安装</span>' : '<span class="pill" style="color:var(--txt3)">未安装</span>'}</div>
      <div class="st"><button class="btn ${installed ? 'ghost' : ''}" data-loader="${state.loader}" data-game="${esc(v.id)}" ${busy}>${installed ? '重新安装' : '安装 ' + name}</button></div>
    </div>`;
  }

  function renderDownload() {
    const root = $('#dlView');
    if (!root.dataset.built) {
      root.dataset.built = '1';
      root.innerHTML = `
        <div class="search" style="flex:none">
          ${icon('search')}
          <input type="text" id="dlSearch" placeholder="搜索版本号，例如 1.20.1" aria-label="搜索版本" />
        </div>
        <div class="dl">
          <div class="dl-main">
            <div class="dl-tools">
              <div class="chips" id="dlChips">
                <button class="chip on" data-t="release">正式版</button>
                <button class="chip" data-t="snapshot">快照</button>
                <button class="chip" data-t="all">全部</button>
              </div>
              <div class="chips" id="dlLoader">
                <button class="chip on" data-l="vanilla">原版</button>
                <button class="chip" data-l="forge">Forge</button>
                <button class="chip" data-l="fabric">Fabric</button>
                <button class="chip" data-l="neoforge">NeoForge</button>
              </div>
            </div>
            <div class="glass flat dl-list" id="dlList" style="padding:4px"></div>
          </div>
          <div class="glass queue" id="dlQueue"></div>
        </div>`;
      $('#dlSearch').oninput = () => paintDlList();
      $$('#dlChips .chip').forEach((c) => {
        c.onclick = () => {
          $$('#dlChips .chip').forEach((x) => x.classList.toggle('on', x === c));
          state.manifestType = c.dataset.t;
          paintDlList();
        };
      });
      $$('#dlLoader .chip').forEach((c) => {
        c.onclick = () => {
          $$('#dlLoader .chip').forEach((x) => x.classList.toggle('on', x === c));
          state.loader = c.dataset.l;
          paintDlList();
        };
      });
      root.addEventListener('click', (e) => {
        const lb = e.target.closest('[data-loader]');
        if (lb) { pickLoaderBuild(lb.dataset.loader, lb.dataset.game); return; }
        const b = e.target.closest('[data-install]');
        if (b) installVersion(b.dataset.install);
      });
    }
    paintDlList();
    renderQueue();
  }

  function paintDlList() {
    const list = $('#dlList');
    if (!list) return;
    if (!state.manifest) { list.innerHTML = '<div class="empty-pane">正在获取版本清单…</div>'; return; }
    const q = ($('#dlSearch') ? $('#dlSearch').value : '').trim().toLowerCase();
    const t = state.manifestType;
    const rows = state.manifest
      .filter((v) => (t === 'all' || v.type === t) && (!q || v.id.toLowerCase().includes(q)))
      .slice(0, 60);
    list.innerHTML = rows.map(dlRow).join('') || '<div class="empty-pane">没有匹配的版本</div>';
  }

  function renderQueue() {
    const q = $('#dlQueue');
    if (!q) return;
    const inst = state.install;
    if (!inst) {
      $('#sbDown').textContent = '0 KB/s';
      q.innerHTML = `<h3>安装队列 <span class="cnt">空闲</span></h3>
        <div class="empty-pane" style="padding:16px 8px">${icon('download', 'ico ico-lg')}<div>没有正在进行的任务</div></div>
        <div class="empty-q">安装完成后自动写入 .\\game\\versions，并按清单校验依赖。</div>
        <div class="qinfo">
          <div><span>游戏目录</span><b>.\\game</b></div>
          <div><span>下载源</span><b>${state.config.mirror === 'bmclapi' ? 'BMCLAPI' : 'Mojang'}</b></div>
          <div><span>并发线程</span><b>${state.config.concurrency}</b></div>
        </div>`;
      return;
    }
    const pct = Math.round(inst.pct);
    q.innerHTML = `<h3>安装队列 <span class="cnt">1 项</span></h3>
      <div class="qitem">
        <div class="q1"><b>${esc(inst.id)}</b><span>${pct}%</span></div>
        <div class="pbar"><i style="width:${pct}%"></i></div>
        <div class="qm"><span>${esc(inst.label || '')} ${esc(inst.detail || '')}</span><span>${inst.speed ? inst.speed.toFixed(1) + ' MB/s' : ''}</span></div>
      </div>
      <div class="empty-q">${esc(inst.detail || '')}</div>`;
  }

  async function pickLoaderBuild(kind, game) {
    const name = loaderName(kind);
    const mask = document.createElement('div');
    mask.className = 'dlg-mask';
    mask.innerHTML = `
      <div class="dlg" style="width:376px">
        <h4>安装 ${name} · ${esc(game)}</h4>
        <p>加载器叠加在 ${esc(game)} 之上，原版文件不会被改动，可随时单独删除。</p>
        <div class="pick-list" data-list>
          <div class="pick-loading"><i></i><span>正在获取 ${name} 构建列表…</span></div>
        </div>
        <div class="acts">
          <button class="btn ghost" data-x="cancel">取消</button>
          <button class="btn accent" data-x="ok" disabled>开始安装</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    const listEl = mask.querySelector('[data-list]');
    const okBtn = mask.querySelector('[data-x="ok"]');
    let picked = '';

    mask.addEventListener('click', (e) => {
      const item = e.target.closest('.pick');
      if (item && !item.disabled) {
        picked = item.dataset.v;
        mask.querySelectorAll('.pick').forEach((x) => x.classList.toggle('on', x === item));
        return;
      }
      if (e.target === mask || e.target.closest('[data-x="cancel"]')) { mask.remove(); return; }
      if (e.target.closest('[data-x="ok"]') && picked) { mask.remove(); installLoader(kind, game, picked); }
    });

    let builds;
    try {
      builds = await api.versions.loaders(kind, game);
    } catch (e) {
      listEl.innerHTML = `<div class="pick-error">${esc(cleanErr(e).replace(/^Error:\s*/i, ''))}</div>`;
      return;
    }
    if (!builds || !builds.length) {
      listEl.innerHTML = `<div class="pick-error">${esc(game)} 暂无 ${name} 构建</div>`;
      return;
    }
    picked = builds[0].version;
    listEl.innerHTML = builds.map((b, i) => `<button class="pick ${i === 0 ? 'on' : ''}" data-v="${esc(b.version)}">
        <span class="t">${esc(b.label || b.version)}</span>
        ${b.channel === 'recommended' ? '<span class="tg hot">推荐</span>' : b.stable ? '<span class="tg">稳定</span>' : ''}
      </button>`).join('');
    okBtn.disabled = false;
  }

  async function installLoader(kind, game, ver) {
    if (state.install) { toast('已有安装任务进行中', 'err'); return; }
    const name = loaderName(kind);
    state.install = { id: `${game} · ${name} ${ver}`, pct: 0, label: '准备中', detail: '', bytes: 0, speed: 0, lastBytes: 0, lastAt: Date.now() };
    renderQueue(); paintDlList();
    try {
      const r = await api.versions.installLoader(kind, game, ver);
      toast(`${r.id} 安装完成`, 'ok');
      pushLog({ level: 'info', text: `已安装 ${name} ${ver}（基于 ${game}）`, time: Date.now() });
      await refreshVersions();
      await selectVersion(r.id);
      goView('versions');
    } catch (e) {
      toast('安装失败：' + cleanErr(e), 'err');
      pushLog({ level: 'erro', text: `安装 ${name} 失败: ` + cleanErr(e), time: Date.now() });
    } finally {
      state.install = null;
      renderQueue(); paintDlList();
    }
  }

  const PACK_FORMAT = {
    modrinth: 'Modrinth 整合包',
    curseforge: 'CurseForge 整合包',
    prism: 'Prism / MultiMC 实例',
    raw: '完整包（含 mod 文件）',
  };

  async function importModpack() {
    let info;
    try {
      info = await api.modpack.pick();
    } catch (e) {
      toast('读取整合包失败：' + cleanErr(e), 'err');
      return;
    }
    if (!info || info.canceled) return;

    // 只有清单没有文件的 CurseForge 包：先讲清楚原因，别让用户等下载
    if (info.needsApi) {
      await confirmDlg({
        title: `无法导入「${info.name}」`,
        desc: `${info.note}。可行的替代：改用 Modrinth 上架的同款整合包，或请分享者提供包含 mod 文件的完整压缩包。`,
        okText: '知道了',
      });
      return;
    }

    const raw = info.format === 'raw';
    if (raw && !state.selectedId) {
      toast('这个压缩包没有版本信息，先在版本列表里选一个实例再导入', 'err');
      return;
    }

    const loaderText = info.kind === 'vanilla' || !info.kind
      ? '原版'
      : `${info.kind === 'fabric' ? 'Fabric' : 'Forge'} ${info.loaderVer}`;
    const head = `${PACK_FORMAT[info.format] || '整合包'} · ${info.name}`;
    const body = raw
      ? `将解压到当前实例「${state.selectedId}」，与现有文件合并（其中 ${info.count} 个 mod），同名文件会被覆盖。`
      : `${info.game} · ${loaderText} · ${info.count} 个文件 · ${humanSize(info.bytes)}。`
        + '会新建一个独立实例（含自己的 mods 与 config），不影响现有版本。';
    const ok = await confirmDlg({
      title: head,
      desc: `${body}${info.note && !raw ? ' （' + info.note + '）' : ''}`,
      okText: raw ? '解压到该实例' : '开始导入',
      danger: raw,
    });
    if (!ok) return;
    if (state.install) { toast('已有任务进行中', 'err'); return; }

    state.install = { id: info.name, pct: 0, label: '准备中', detail: '', bytes: 0, speed: 0, lastBytes: 0, lastAt: Date.now() };
    renderQueue(); paintDlList();
    try {
      const r = await api.modpack.install(info.file, raw ? state.selectedId : '');
      toast(r.raw ? `已解压 ${r.files} 个文件到 ${r.id}` : `「${r.name}」导入完成`, 'ok');
      await refreshVersions();
      if (!r.raw) {
        await selectVersion(r.id);
        goView('versions');
      } else if ($('#view-content').classList.contains('is-active')) {
        loadContent();
      }
    } catch (e) {
      toast('导入失败：' + cleanErr(e), 'err');
      pushLog({ level: 'erro', text: `整合包导入失败：${cleanErr(e)}`, time: Date.now() });
    } finally {
      state.install = null;
      renderQueue(); paintDlList();
    }
  }

  async function cloneInstance(v) {
    const name = await ask({
      title: '复制实例',
      desc: '把版本与实例目录一起复制一份（mods / config / 存档），日志与截图不复制。新实例继承该版本，不额外占用客户端 jar。',
      value: `${v.id}-copy`,
    });
    if (!name) return;
    try {
      const r = await api.versions.clone(v.id, name);
      toast(`已复制为 ${r.id}（${r.files} 个文件）`, 'ok');
      await refreshVersions();
      await selectVersion(r.id);
    } catch (e) {
      toast('复制失败：' + cleanErr(e), 'err');
    }
  }

  async function renameInstance(v) {
    const name = await ask({
      title: '重命名实例',
      desc: '版本目录、实例目录与所有引用该版本的子实例会一起更新。名称只能用字母、数字、点、下划线、短横线和中文。',
      value: v.id,
    });
    if (!name || name === v.id) return;
    try {
      const r = await api.versions.rename(v.id, name);
      toast(r.children.length ? `已重命名为 ${r.id}，同步更新 ${r.children.length} 个子实例` : `已重命名为 ${r.id}`, 'ok');
      await refreshVersions();
      await selectVersion(r.id);
    } catch (e) {
      toast('重命名失败：' + cleanErr(e), 'err');
    }
  }

  async function installVersion(id) {
    if (state.install) { toast('已有安装任务进行中', 'err'); return; }
    state.install = { id, pct: 0, label: '准备中', detail: '', bytes: 0, speed: 0, lastBytes: 0, lastAt: Date.now() };
    renderQueue(); paintDlList();
    try {
      await api.versions.install(id);
      toast(`${id} 安装完成`, 'ok');
      await refreshVersions();
      await selectVersion(id);
      goView('versions');
    } catch (e) {
      toast('安装失败：' + cleanErr(e), 'err');
      pushLog({ level: 'erro', text: '安装失败: ' + cleanErr(e), time: Date.now() });
    } finally {
      state.install = null;
      renderQueue(); paintDlList();
    }
  }

  function onInstallProgress(p) {
    if (!state.install) return;
    state.install.pct = p.pct;
    state.install.label = p.label;
    state.install.detail = p.detail;
    state.install.bytes = p.bytes || 0;
    const now = Date.now();
    if (now - state.install.lastAt > 500) {
      const db = state.install.bytes - state.install.lastBytes;
      const dt = (now - state.install.lastAt) / 1000;
      state.install.speed = Math.max(0, db / 1048576 / dt);
      state.install.lastBytes = state.install.bytes;
      state.install.lastAt = now;
    }
    $('#sbDown').textContent = state.install.speed ? state.install.speed.toFixed(1) + ' MB/s' : '0 KB/s';
    renderQueue();
  }

  /* ============================ 设置 ============================ */
  const S = () => state.config;

  function selectRow(label, hint, key, options, value) {
    return `<div class="row">
      <div class="lab"><p>${label}</p><span>${hint}</span></div>
      <div class="ctr"><div class="select-wrap"><select data-cfg="${key}">
        ${options.map((o) => `<option value="${esc(o.v)}" ${String(o.v) === String(value) ? 'selected' : ''}>${esc(o.t)}</option>`).join('')}
      </select></div></div>
    </div>`;
  }
  function toggleRow(label, hint, key, on) {
    return `<div class="row">
      <div class="lab"><p>${label}</p><span>${hint}</span></div>
      <div class="ctr"><i class="toggle ${on ? 'on' : ''}" data-cfg="${key}" data-type="bool" role="switch" aria-checked="${on}"></i></div>
    </div>`;
  }
  function inputRow(label, hint, key, value, placeholder = '') {
    return `<div class="row">
      <div class="lab"><p>${label}</p><span>${hint}</span></div>
      <div class="ctr"><div class="ctl" style="width:150px"><input type="text" data-cfg="${key}" value="${esc(value)}" placeholder="${esc(placeholder)}" /></div></div>
    </div>`;
  }

  function renderSettings() {
    const c = S();
    const j = state.info.java;
    $('#setView').innerHTML = `
      <div class="set-grid">
        <div class="glass set-card">
          <h3>${icon('play-o')}启动</h3>
          ${selectRow('启动后行为', '游戏进程启动后启动器如何处置', 'closeBehavior', [
            { v: 'keep', t: '保持窗口打开' }, { v: 'minimize', t: '最小化到任务栏' }, { v: 'close', t: '完全退出' },
          ], c.closeBehavior)}
          ${toggleRow('显示启动日志', '把进程输出同步到「日志」页', 'showLog', c.showLog)}
          ${toggleRow('崩溃时保留窗口', '异常退出后不自动关闭启动器', 'crashKeep', c.crashKeep !== false)}
        </div>

        <div class="glass set-card">
          <h3>${icon('versions')}游戏</h3>
          <div class="row">
            <div class="lab"><p>游戏目录</p><span>便携模式：与主程序同目录</span></div>
            <div class="ctr">
              <div class="ctl mono" style="width:120px"><input type="text" value=".\\game" readonly /></div>
              <button class="icon-btn" id="openGameDir" title="打开目录" style="width:27px;height:27px">${icon('folder', 'ico ico-sm')}</button>
            </div>
          </div>
          ${toggleRow('版本隔离', '每个实例独立的 mods / saves', 'versionIsolation', c.versionIsolation !== false)}
          ${selectRow('默认内存', '新建实例时预填的堆大小', 'memory', [
            { v: 2048, t: '2048 MB' }, { v: 4096, t: '4096 MB' }, { v: 6144, t: '6144 MB' }, { v: 8192, t: '8192 MB' },
          ], c.memory)}
        </div>

        <div class="glass set-card">
          <h3>${icon('code')}Java 与运行环境</h3>
          ${(state.info.javas || (j ? [j] : [])).length ? (state.info.javas || [j]).map((x) => `<div class="foot-note" style="margin:6px 0">• JRE ${x.version}（${x.bundled ? '内置' : '系统'}）</div>`).join('') : ''}
          ${selectRow('启动用 Java', j ? `已检测到 JRE ${j.version}` : '未检测到 Java，请指定路径', 'javaPath', [
            { v: '', t: '自动检测' }, ...(j ? [{ v: j.path, t: `JRE ${j.version}` }] : []), { v: '__pick', t: '选择 java.exe…' },
          ], c.javaPath)}
          ${inputRow('全局 JVM 参数', '追加到所有实例的启动命令', 'jvmArgs', c.jvmArgs, '-XX:+UseG1GC')}
          <div class="foot-note">运行时查找顺序：设置指定 → runtime 目录 → JAVA_HOME → PATH。安装包已内置 JRE 8 / 21，老版本与新版游戏均无需额外安装 Java。</div>
        </div>

        <div class="glass set-card">
          <h3>${icon('contrast')}界面</h3>
          <div class="row">
            <div class="lab"><p>主题</p><span>深色为默认基调</span></div>
            <div class="ctr"><div class="seg" id="themeSeg">
              <button data-t="dark" class="${c.theme !== 'light' ? 'on' : ''}">深色</button>
              <button data-t="light" class="${c.theme === 'light' ? 'on' : ''}">浅色</button>
            </div></div>
          </div>
          <div class="row">
            <div class="lab"><p>毛玻璃强度</p><span>背景模糊半径，过高会增加 GPU 占用</span></div>
            <div class="ctr" style="width:150px"><input type="range" id="blurRange" min="0" max="34" step="1" value="${c.blur ?? 22}" style="--p:${((c.blur ?? 22) / 34) * 100}%" /></div>
          </div>
          ${toggleRow('界面动效', '切换视图与进度过渡', 'motion', c.motion !== false)}
        </div>

        <div class="glass set-card">
          <h3>${icon('globe')}网络</h3>
          ${selectRow('下载源', '镜像可显著提升国内下载速度', 'mirror', [
            { v: 'bmclapi', t: 'BMCLAPI 镜像' }, { v: 'mojang', t: 'Mojang 官方' },
          ], c.mirror)}
          ${selectRow('并发下载', '同时进行的文件请求数', 'concurrency', [
            { v: 4, t: '4 线程' }, { v: 8, t: '8 线程' }, { v: 16, t: '16 线程' },
          ], c.concurrency)}
          ${inputRow('代理', '支持 HTTP / SOCKS5，留空为直连', 'proxy', c.proxy || '', '直连')}
          ${inputRow('微软 client_id', '留空使用内置应用，正版登录依赖它', 'clientId', c.clientId || '', '默认应用')}
        </div>

        <div class="glass set-card">
          <h3>${icon('info')}关于</h3>
          <div class="row">
            <div class="lab about-brand">
              <span class="about-logo"><img src="assets/appicon-256.png" alt="" /></span>
              <span>
                <p>Luna Raly Launcher</p>
                <span class="mono" style="font-size:10px">v${esc(state.info.version)} · win-x64 · 便携版</span>
              </span>
            </div>
            <div class="ctr"><button class="btn ghost" id="checkUpdate">检查更新</button></div>
          </div>
          <div class="row">
            <div class="lab"><p>运行目录</p><span class="mono" style="font-size:10px">${esc(state.info.root)}</span></div>
            <div class="ctr"><button class="btn ghost" id="openRoot">打开</button></div>
          </div>
          <div class="foot-note">启动器不修改游戏本体文件；所有写入集中在 .\\game 与 .lrl 两个目录，删除文件夹即可完全清理。</div>
        </div>
      </div>`;

    bindSettingControls();
  }

  function bindSettingControls() {
    $$('#setView [data-cfg]').forEach((el) => {
      const key = el.dataset.cfg;
      if (el.classList.contains('toggle')) {
        el.onclick = async () => {
          el.classList.toggle('on');
          const on = el.classList.contains('on');
          el.setAttribute('aria-checked', on);
          state.config = await api.config.set({ [key]: on });
          if (key === 'motion' || key === 'theme' || key === 'blur') applyTheme();
        };
        return;
      }
      el.onchange = async () => {
        let val = el.value;
        if (key === 'memory' || key === 'concurrency') val = Number(val);
        if (key === 'javaPath' && val === '__pick') {
          const jre = await api.fs.pickJava();
          if (jre) { state.config = await api.config.set({ javaPath: jre.path }); state.info.java = jre; toast(`已使用 ${jre.version}`, 'ok'); renderSettings(); }
          else renderSettings();
          return;
        }
        state.config = await api.config.set({ [key]: val });
        $('#sbMem').textContent = `${state.config.memory} / ${state.info.totalMem} MB`;
        if (key === 'mirror' || key === 'concurrency') renderQueue();
      };
    });

    const seg = $('#themeSeg');
    if (seg) $$('button', seg).forEach((b) => {
      b.onclick = async () => {
        $$('button', seg).forEach((x) => x.classList.toggle('on', x === b));
        state.config = await api.config.set({ theme: b.dataset.t });
        applyTheme();
      };
    });

    const blur = $('#blurRange');
    if (blur) {
      blur.oninput = () => {
        blur.style.setProperty('--p', (blur.value / 34) * 100 + '%');
        document.documentElement.style.setProperty('--blur', blur.value + 'px');
      };
      blur.onchange = async () => { state.config = await api.config.set({ blur: Number(blur.value) }); };
    }

    const openDir = $('#openGameDir');
    if (openDir) openDir.onclick = () => api.fs.open(state.info.gameDir);
    const openRoot = $('#openRoot');
    if (openRoot) openRoot.onclick = () => api.fs.open(state.info.root);
    const upd = $('#checkUpdate');
    if (upd) {
      upd.onclick = async () => {
        const old = upd.textContent;
        upd.disabled = true;
        upd.textContent = '检查中…';
        try {
          const r = await api.checkUpdate();
          if (r.newer) {
            const go = await confirmDlg({
              title: `发现新版本 ${r.latest}`,
              desc: `当前 v${r.current}，可一键自动更新：下载校验后自动替换文件并重启，账号与游戏数据不会丢失。`,
              okText: '立即自动更新',
            });
            if (go) {
              upd.disabled = true;
              let restarted = false;
              api.update.onProgress((p) => {
                if (p.phase === 'download') {
                  setText('#sbDown', `更新中 ${Math.round(p.pct)}%`);
                } else if (p.phase === 'restart' && !restarted) {
                  restarted = true;
                  toast('更新包已就绪，正在替换并重启…', 'ok');
                }
              });
              const res = await api.update.apply();
              if (!res.ok) { toast('自动更新失败：' + res.error, 'err'); upd.disabled = false; }
            } else {
              window.open(r.url, '_blank');
            }
          } else if (r.noRelease) {
            toast('还没有发布过版本，仓库里有源码', '');
          } else {
            toast(`已是最新版本 v${r.current}`, 'ok');
          }
        } catch (e) {
          toast(cleanErr(e), 'err');
        } finally {
          upd.disabled = false;
          upd.textContent = old;
        }
      };
    }
  }

  function applyTheme() {
    document.documentElement.dataset.theme = state.config.theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.motion = state.config.motion === false ? 'off' : '';
    document.documentElement.style.setProperty('--blur', (state.config.blur ?? 22) + 'px');
  }

  /* ============================ 日志 ============================ */
  function pushLog(entry) {
    state.logs.push(entry);
    if (state.logs.length > 1500) state.logs.splice(0, 500);
    if ($('#view-logs').classList.contains('is-active')) appendLogLine(entry);
  }

  function logLineEl(e) {
    const d = new Date(e.time || Date.now());
    const lv = e.level || 'info';
    const tag = lv === 'erro' ? 'ERROR' : lv === 'warn' ? 'WARN' : lv === 'dim' ? 'DEBUG' : 'INFO';
    const el = document.createElement('span');
    el.className = 'ln';
    el.dataset.lv = lv;
    el.innerHTML = `<span class="tm">[${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}]</span> <span class="lv ${lv}">${tag}</span>`;
    const t = document.createElement('span');
    t.textContent = e.text;
    el.appendChild(t);
    return el;
  }

  function appendLogLine(e) {
    const body = $('#logBody');
    if (state.logFilter !== 'all' && state.logFilter !== e.level) return;
    if (state.logQuery && !String(e.text).toLowerCase().includes(state.logQuery)) return;
    body.appendChild(logLineEl(e));
    scrollLogs();
  }

  function scrollLogs() {
    const body = $('#logBody');
    if (!body) return;
    const auto = $('#autoScroll');
    if (auto && auto.classList.contains('on')) body.scrollTop = body.scrollHeight;
  }

  function renderLogs() {
    const body = $('#logBody');
    body.innerHTML = '';
    state.logs
      .filter((e) => state.logFilter === 'all' || e.level === state.logFilter)
      .filter((e) => !state.logQuery || String(e.text).toLowerCase().includes(state.logQuery))
      .forEach((e) => body.appendChild(logLineEl(e)));
    scrollLogs();
  }

  function bindLogs() {
    $$('#logChips .chip').forEach((c) => {
      c.onclick = () => {
        $$('#logChips .chip').forEach((x) => x.classList.toggle('on', x === c));
        state.logFilter = c.dataset.lv;
        renderLogs();
      };
    });
    $('#logFilter').oninput = (e) => { state.logQuery = e.target.value.trim().toLowerCase(); renderLogs(); };
    const openLogs = $('#openLogs');
    if (openLogs) openLogs.onclick = () => api.fs.open(state.info.logsDir);
    $('#clearLog').onclick = () => {
      state.logs = [];
      renderLogs();
      toast('已清空当前会话日志（磁盘上的归档不受影响）');
    };
    $('#exportLog').onclick = async () => {
      const text = state.logs.map((e) => `[${new Date(e.time).toLocaleTimeString('zh-CN', { hour12: false })}] ${e.level.toUpperCase()} ${e.text}`).join('\n');
      const blob = new Blob([text], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `lrl-log-${Date.now()}.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    $('#autoScroll').onclick = (e) => {
      e.currentTarget.classList.toggle('on');
      scrollLogs();
    };
  }

  /* ============================ 状态栏 ============================ */
  function renderStatus() {
    const j = state.info.java;
    setText('#sbJava', j ? `JRE ${j.version} · ${j.bundled ? '内置' : '系统'}` : '未检测到 Java');
    setText('#sbPath', state.info.root);
    setText('#sbVer', 'v' + state.info.version);
    const note = $('.side-foot .mini-note b');
    if (note) note.textContent = j ? `JRE ${j.major}` : '未检测到';
    setText('#sbMem', `${state.config.memory} / ${state.info.totalMem} MB`);
    const anyRun = isAnyRunning();
    if (!anyRun) setText('#sbStateTxt', '就绪 · 未检测到游戏进程');
    else if (isRunning(state.selectedId)) setText('#sbStateTxt', `游戏运行中 · ${state.selectedId} · ${fmtElapsed(state.selectedId)}`);
    else setText('#sbStateTxt', `游戏运行中 · ${state.runningIds.size} 个实例`);
    setText('#sbLaunchTxt', isRunning(state.selectedId) ? `结束 ${state.selectedId}` : `启动 ${state.selectedId || '—'}`);
    const sl = $('#sbLaunch');
    if (sl) sl.classList.toggle('run', isRunning(state.selectedId));
  }

  /* ============================ 绑定 ============================ */
  function bindWindow() {
    const btns = $$('.win-btn');
    if (btns[0]) btns[0].onclick = () => api.win.min();
    if (btns[1]) btns[1].onclick = () => api.win.max();
    if (btns[2]) btns[2].onclick = () => api.win.close();
    api.win.onState(({ maximized }) => {
      if (btns[1]) btns[1].title = maximized ? '还原' : '最大化';
      document.body.classList.toggle('maximized', maximized);
    });
  }

  /* 透明窗口没有系统 resize，用边缘热区自绘拖拽调整窗口大小 */
  function bindResize() {
    const MINW = 960, MINH = 640;
    let maximized = false;
    api.win.onState((s) => { maximized = s.maximized; });
    $$('.rz').forEach((el) => {
      const edge = el.dataset.edge;
      el.addEventListener('pointerdown', (e) => {
        if (maximized || e.button !== 0) return;
        e.preventDefault();
        try { el.setPointerCapture(e.pointerId); } catch { /* 合成事件无真实 pointerId */ }
        const p0 = { x: e.screenX, y: e.screenY };
        let b0 = null;
        Promise.resolve(api.win.getBounds()).then((b) => {
          b0 = b || null;
        });
        const onMove = (ev) => {
          if (!b0) return;
          const dx = ev.screenX - p0.x, dy = ev.screenY - p0.y;
          let { x, y, width: w, height: h } = b0;
          if (edge.includes('e')) w = Math.max(MINW, b0.width + dx);
          if (edge.includes('s')) h = Math.max(MINH, b0.height + dy);
          if (edge.includes('w')) { w = Math.max(MINW, b0.width - dx); x = b0.x + (b0.width - w); }
          if (edge.includes('n')) { h = Math.max(MINH, b0.height - dy); y = b0.y + (b0.height - h); }
          api.win.setBounds({ x, y, width: w, height: h });
        };
        const onUp = () => {
          el.removeEventListener('pointermove', onMove);
          el.removeEventListener('pointerup', onUp);
          el.removeEventListener('pointercancel', onUp);
        };
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onUp);
      });
    });
  }

  function bindNav() {
    $$('.nav-item').forEach((b) => { b.onclick = () => goView(b.dataset.view); });
    $('#sideAccount').onclick = () => goView('accounts');
    $('#launchBtn').onclick = doLaunch;
    $('#sbLaunch').onclick = doLaunch;

    $('#instChips').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      $$('#instChips .chip').forEach((x) => x.classList.toggle('on', x === c));
      state.filter.kind = c.dataset.kind;
      renderInstances();
    });
    $('#instSearch input').oninput = (e) => { state.filter.q = e.target.value.trim().toLowerCase(); renderInstances(); };
    $('#esClear').onclick = () => {
      state.filter = { q: '', kind: 'all' };
      $('#instSearch input').value = '';
      $$('#instChips .chip').forEach((x) => x.classList.toggle('on', x.dataset.kind === 'all'));
      renderInstances();
    };
    $('#esDownload').onclick = () => goView('download');
    $('#moreBtn').onclick = (e) => {
      e.stopPropagation();
      const v = state.versions.find((x) => x.id === state.selectedId);
      if (!v) return;
      openMenu($('#moreBtn'), [
        { label: '打开实例目录', onClick: () => api.fs.open(v.gameDir) },
        { label: '复制版本号', onClick: () => { navigator.clipboard.writeText(v.id); toast('已复制'); } },
        { sep: true },
        { label: '复制实例', onClick: () => cloneInstance(v) },
        { label: '重命名', onClick: () => renameInstance(v) },
        { sep: true },
        { label: '删除该实例', danger: true, onClick: async () => {
          const yes = await confirmDlg({
            title: `删除 ${v.id}`,
            desc: '会移除版本文件与实例目录（含 mods、存档、配置），无法撤销。只想清理 mod 的话，到「内容」页里删即可。',
            okText: '删除',
            danger: true,
          });
          if (!yes) return;
          try { await api.versions.remove(v.id); await refreshVersions(); toast('已删除', 'ok'); }
          catch (err) { toast(cleanErr(err), 'err'); }
        } },
      ]);
    };
    $('#addAccount').onclick = addAccount;
    bindContent();
    const imp = $('#importPack');
    if (imp) imp.onclick = importModpack;
    const ni = $('#newInst');
    if (ni) ni.onclick = () => goView('download');
    $('#failLink').onclick = () => goView('logs');

    // 实例配置
    const mem = $('#memRange');
    mem.oninput = () => {
      paintRange(mem);
      const v = +mem.value;
      $('#memVal').textContent = v + ' MB';
      $('#mMem').textContent = `内存 ${v} MB`;
      $('#launchSub').textContent = `Java ${(state.versions.find((x) => x.id === state.selectedId) || {}).javaVersion || ''}+ · ${v} MB`;
      $('#sbMem').textContent = `${v} / ${state.info.totalMem} MB`;
    };
    mem.onchange = async () => {
      const v = +mem.value;
      await api.instance.set(state.selectedId, { memory: v });
      const item = state.versions.find((x) => x.id === state.selectedId);
      if (item) item.memory = v;
    };

    const jsel = $('#javaSel');
    if (jsel) jsel.onchange = async () => {
      if (jsel.value === '__pick') {
        const jre = await api.fs.pickJava();
        if (jre) { state.instanceJava = jre.path; await api.instance.set(state.selectedId, { javaPath: jre.path }); toast(`已指定 ${jre.version}`, 'ok'); }
        renderConfigFor(state.versions.find((x) => x.id === state.selectedId) || { gameDir: '' });
        return;
      }
      state.instanceJava = jsel.value;
      await api.instance.set(state.selectedId, { javaPath: jsel.value });
    };
    const wsel = $('#winSel');
    if (wsel) wsel.onchange = async () => {
      const [w, h] = wsel.value.split('×').map(Number);
      await api.instance.set(state.selectedId, { windowWidth: w, windowHeight: h, fullscreen: wsel.value === 'full' });
    };
    const openInst = $('#openInstDir');
    if (openInst) openInst.onclick = () => {
      const v = state.versions.find((x) => x.id === state.selectedId);
      if (v) api.fs.open(v.gameDir);
    };
    const openGame = $('#openGameDirBtn');
    if (openGame) openGame.onclick = () => {
      const v = state.versions.find((x) => x.id === state.selectedId);
      if (v) api.fs.open(v.gameDir);
    };
  }

  async function refreshVersions() {
    state.versions = await api.versions.list();
    if (!state.versions.length) { state.selectedId = ''; renderInstances(); return; }
    if (!state.versions.some((v) => v.id === state.selectedId)) {
      const prefer = state.config.lastVersion && state.versions.some((v) => v.id === state.config.lastVersion)
        ? state.config.lastVersion : state.versions[0].id;
      state.selectedId = prefer;
    }
    renderInstances();
    const v = state.versions.find((x) => x.id === state.selectedId);
    if (v) renderDetail(v);
    renderStatus();
  }

  /* ============================ 启动引导 ============================ */
  (async function boot() {
    try {
      state.info = await api.info();
      state.config = state.info.config;
      applyTheme();
      state.accounts = await api.accounts.list();

      // 实例级配置
      state.instanceJava = '';
      state.instanceWindow = { w: 1280, h: 720 };

      bindWindow(); bindResize(); bindNav(); bindLogs();
      renderAccountChip();
      renderAccounts();
      renderSettings();
      await refreshVersions();
      renderStatus();

      api.versions.onInstall(onInstallProgress);
      api.launch.onLog((e) => pushLog(e));
      api.launch.onState(onLaunchState);

      const r = await api.launch.isRunning();
      (r.ids || []).forEach((id) => {
        state.runningIds.add(id);
        state.runningStarts.set(id, Date.now());
      });
      if (state.runningIds.size) {
        ensureRunTicker();
        const sel = state.runningIds.has(state.selectedId) ? state.selectedId : [...state.runningIds][0];
        $('#sbLaunch').classList.add('run');
        $('#sbLaunchTxt').textContent = `结束 ${sel}`;
      }

      $('#crumb').textContent = '版本列表';
      pushLog({ level: 'info', text: `LRL ${state.info.version} · ${state.info.platform} · 便携模式`, time: Date.now() });
      pushLog({ level: 'info', text: `运行目录 ${state.info.root}`, time: Date.now() });
      if (!state.info.java) pushLog({ level: 'warn', text: '未检测到 Java 运行时，启动前需要指定路径或把 JRE 放入 runtime 目录', time: Date.now() });
    } catch (e) {
      toast('初始化失败：' + cleanErr(e), 'err');
    }
  })();
})();
