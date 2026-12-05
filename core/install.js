'use strict';
const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { dirs, gameDirFor } = require('./paths');
const net = require('./net');
const mojang = require('./mojang');
const version = require('./version');

const STAGE_LABEL = {
  meta: '读取版本清单',
  jar: '下载客户端',
  libraries: '下载依赖库',
  natives: '解压原生库',
  assets: '下载资源文件',
  done: '完成',
};

function makeProgress(onProgress) {
  let last = 0;
  let stage = '';
  let totalPct = 0;
  return function emit(patch) {
    if (patch.stage && patch.stage !== stage) { stage = patch.stage; last = 0; }
    const now = Date.now();
    totalPct = typeof patch.pct === 'number' ? patch.pct : totalPct;
    if (now - last < 70 && patch.force !== true) return;
    last = now;
    if (onProgress) onProgress({
      stage,
      label: STAGE_LABEL[stage] || stage,
      pct: Math.max(0, Math.min(100, totalPct)),
      detail: patch.detail || '',
      done: patch.done || 0,
      total: patch.total || 0,
      bytes: patch.bytes || 0,
    });
  };
}

function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

async function withRetry(fn, times = 2, delay = 2000) {
  let err;
  for (let i = 0; i < times; i += 1) {
    try { return await fn(); } catch (e) { err = e; if (i < times - 1) await new Promise((r) => setTimeout(r, delay)); }
  }
  throw err;
}

/**
 * 双源自适应下载：主源失败立刻切备源；滑动窗口内主源差评率过高（失败或慢速）
 * 就互换主备（每批最多 2 次，防抖动）。慢速判定：大文件 <80KB/s 且耗时 >2s，小文件 >8s。
 */
async function downloadMany(items, { concurrency, onFile, allow404Skip = false }) {
  let bytes = 0;
  const failures = [];
  let swapped = 0;
  const recent = [];
  const isSlow = (r) => {
    if (!r || r.skipped) return false;
    if (r.bytes >= 262144) return r.ms > 2000 && r.bytes / r.ms < 80; // KB/s
    return r.ms > 8000;
  };
  const judge = (ok, slow) => {
    recent.push(!ok || slow);
    if (recent.length > 16) recent.shift();
    if (swapped < 2 && recent.length >= 10 && recent.filter(Boolean).length >= 6) {
      swapped += 1;
      recent.length = 0;
      for (const it of items) {
        const t = it.url; it.url = it.fallback; it.fallback = t;
      }
    }
  };
  await net.pool(items, Math.max(1, concurrency), async (it) => {
    try {
      const r = await net.download(it.url, it.dest, { size: it.size, retries: 0 });
      judge(true, isSlow(r));
      bytes += r.bytes;
    } catch (err) {
      // 老版本清单里有些库在官方/镜像上从未发布（如 jinput-platform 无后缀 jar），
      // 404 是确定性缺失而非网络故障：跳过不影响启动（classpath 容忍缺失 jar）
      if (allow404Skip && /^HTTP 404/.test(err.message)) return;
      // 主源失败立刻换备源（备源允许重试一次）
      if (it.fallback && it.fallback !== it.url) {
        try {
          const r = await net.download(it.fallback, it.dest, { size: it.size, retries: 1 });
          judge(false, false);
          bytes += r.bytes;
          return;
        } catch (e2) {
          if (allow404Skip && /^HTTP 404/.test(e2.message)) return;
          judge(false, false);
          throw e2;
        }
      }
      judge(false, false);
      throw err;
    }
  }, (done, total, it) => onFile(done, total, it, bytes)).catch((e) => failures.push(e));
  if (failures.length) throw failures[0];
  return bytes;
}

const inFlight = new Set();

async function install(id, { mirror = 'bmclapi', concurrency = 8, onProgress } = {}) {
  if (inFlight.has(id)) throw new Error(`版本 ${id} 正在安装中，请勿重复操作`);
  inFlight.add(id);
  try {
    return await installInner(id, { mirror, concurrency, onProgress });
  } finally {
    inFlight.delete(id);
  }
}

async function installInner(id, { mirror = 'bmclapi', concurrency = 8, onProgress } = {}) {
  const emit = makeProgress(onProgress);
  const useMirror = mirror === 'bmclapi';

  emit({ stage: 'meta', pct: 0, force: true, detail: '获取版本信息' });
  const json = await mojang.versionJson(id);
  const vdir = dirs.versionDir(id);
  fs.mkdirSync(vdir, { recursive: true });
  saveJson(path.join(vdir, `${id}.json`), json);

  emit({ stage: 'meta', pct: 3, detail: `${json.id} · ${json.type}` });

  // ---- client jar ----
  const jarDest = path.join(vdir, `${id}.jar`);
  const client = json.downloads && json.downloads.client;
  if (client && client.url) {
    const url = useMirror ? net.mirrorClient(id) : client.url;
    emit({ stage: 'jar', pct: 4, detail: 'client.jar' });
    await net.download(url, jarDest, { size: client.size, retries: 0 })
      .catch(() => net.download(client.url, jarDest, { size: client.size, retries: 1 }));
  }
  emit({ stage: 'jar', pct: 10, force: true });

  // ---- libraries ----
  const { classpath, natives } = mojang.splitLibraries(json.libraries);
  const libItems = classpath.map((l) => ({
    url: useMirror ? net.mirrorLibrary(l.url) : l.url,
    fallback: l.url,
    dest: path.join(dirs.libraries(), l.path),
    size: l.size,
  }));
  let bytes = 0;
  if (libItems.length) {
    bytes += await withRetry(() => downloadMany(libItems, {
      concurrency,
      allow404Skip: true,
      onFile: (done, total, it, b) => emit({
        stage: 'libraries', pct: 10 + (done / total) * 28,
        detail: path.basename(it.dest), done, total, bytes: b,
      }),
    }));
  }
  emit({ stage: 'libraries', pct: 38, force: true });

  // ---- natives ----
  if (natives.length) {
    const ndir = dirs.natives(id);
    fs.mkdirSync(ndir, { recursive: true });
    const natItems = natives.map((n) => ({
      url: useMirror ? net.mirrorLibrary(n.url) : n.url,
      fallback: n.url,
      dest: path.join(dirs.libraries(), n.path),
      size: n.size,
    }));
    await withRetry(() => downloadMany(natItems, { concurrency, allow404Skip: true, onFile: () => {} }));
    for (const n of natItems) {
      try {
        const zip = new AdmZip(n.dest);
        for (const e of zip.getEntries()) {
          if (e.isDirectory) continue;
          if (!/\.(dll|so|dylib)$/i.test(e.entryName)) continue;
          const out = path.join(ndir, path.basename(e.entryName));
          fs.writeFileSync(out, e.getData());
        }
      } catch { /* 个别库不是 zip，忽略 */ }
    }
  }
  emit({ stage: 'natives', pct: 41, force: true, detail: `${natives.length} 个原生库` });

  // ---- assets ----
  let assetCount = 0;
  if (json.assetIndex && json.assetIndex.url) {
    const index = await net.getJSON(json.assetIndex.url);
    const idxFile = path.join(dirs.assets(), 'indexes', `${index.id || json.assetIndex.id}.json`);
    saveJson(idxFile, index);
    const objects = Object.entries(index.objects || {});
    assetCount = objects.length;
    const items = objects.map(([name, o]) => ({
      url: useMirror ? net.mirrorAsset(o.hash) : `https://resources.download.minecraft.net/${o.hash.slice(0, 2)}/${o.hash}`,
      fallback: `https://resources.download.minecraft.net/${o.hash.slice(0, 2)}/${o.hash}`,
      dest: path.join(dirs.assets(), 'objects', o.hash.slice(0, 2), o.hash),
      size: o.size,
      name,
    }));
    await withRetry(() => downloadMany(items, {
      concurrency: Math.max(2, concurrency, 10),
      onFile: (done, total, it, b) => emit({
        stage: 'assets', pct: 41 + (done / total) * 56,
        detail: `${done}/${total}`, done, total, bytes: b,
      }),
    }), 3, 3000);

    // 旧版本资源映射
    if (index.virtual || index.map_to_resources) {
      const base = index.virtual
        ? path.join(dirs.assets(), 'virtual', index.id)
        : path.join(gameDirFor(json.id, false), 'resources');
      fs.mkdirSync(base, { recursive: true });
      for (const [name, o] of Object.entries(index.objects)) {
        const src = path.join(dirs.assets(), 'objects', o.hash.slice(0, 2), o.hash);
        const dst = path.join(base, name);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try { if (!fs.existsSync(dst)) fs.copyFileSync(src, dst); } catch { /* ignore */ }
      }
    }
  }

  // ---- logging config ----
  if (json.logging && json.logging.client && json.logging.client.file) {
    const f = json.logging.client.file;
    const dest = path.join(dirs.assets(), 'log_configs', f.id);
    await net.download(f.url, dest, { size: f.size }).catch(() => {});
  }

  emit({ stage: 'done', pct: 100, force: true, detail: `${assetCount} 个资源` });
  return { id, json, assets: assetCount, libraries: classpath.length, bytes };
}

/** 扫描本地已安装版本 */
function listLocal() {
  const out = [];
  const root = dirs.versions();
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const id = e.name;
    const jf = path.join(root, id, `${id}.json`);
    try {
      const json = JSON.parse(fs.readFileSync(jf, 'utf8'));
      const jar = path.join(root, id, `${id}.jar`);
      const modsDir = path.join(dirs.instance(id), 'mods');
      const countIn = (sub, ext) => { try { return fs.readdirSync(path.join(dirs.instance(id), sub)).filter((f) => !ext || f.endsWith(ext)).length; } catch { return 0; } };
      const mods = (() => { try { return fs.readdirSync(modsDir).filter((f) => f.endsWith('.jar')).length; } catch { return 0; } })();
      const packs = countIn('resourcepacks');
      const saves = (() => { try { return fs.readdirSync(path.join(dirs.instance(id), 'saves'), { withFileTypes: true }).filter((d) => d.isDirectory()).length; } catch { return 0; } })();
      let baseVersion = json.inheritsFrom || null;
      let loaderJson = json;
      let javaVersion = json.javaVersion && json.javaVersion.majorVersion;
      let assetIndex = json.assetIndex && json.assetIndex.id;
      let mainClass = json.mainClass;
      if (baseVersion) {
        try {
          loaderJson = version.resolve(id).json;
          const sm = version.summary(id);
          javaVersion = javaVersion || sm.javaVersion;
          assetIndex = assetIndex || sm.assetIndex;
          mainClass = mainClass || sm.mainClass;
          baseVersion = sm.baseVersion;
        } catch { /* 父版本缺失时退回默认值 */ }
      }
      out.push({
        id,
        baseVersion,
        type: json.type || 'release',
        mainClass,
        assetIndex,
        javaVersion: javaVersion || 8,
        hasJar: fs.existsSync(jar),
        mods, packs, saves,
        size: 0,
        installedAt: fs.statSync(jf).mtimeMs,
        loader: detectLoader(loaderJson),
      });
    } catch { /* 跳过损坏的版本 */ }
  }
  return out.sort((a, b) => (a.id < b.id ? 1 : -1));
}

function detectLoader(json) {
  const libs = (json.libraries || []).map((l) => l.name || '').join(' ');
  if (/net\.neoforged:neoforge/.test(libs)) return 'NeoForge';
  if (/net\.minecraftforge:forge/.test(libs)) return 'Forge';
  if (/net\.fabricmc:fabric-loader/.test(libs)) return 'Fabric';
  if (/optifine/i.test(libs)) return 'OptiFine';
  if (json.inheritsFrom) return 'Modded';
  return 'Vanilla';
}

module.exports = { install, listLocal, STAGE_LABEL };
