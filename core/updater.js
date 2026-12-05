'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const net = require('./net');
const { dirs } = require('./paths');

const REPO_API = 'https://api.github.com/repos/Lunaraly/luna-raly-launcher';

/** 打包形态：zip 版 exe 旁有 resources/app.asar；单文件版没有（app 在 app/ 子目录） */
function packMode() {
  const exeDir = path.dirname(process.execPath);
  const zipLike = fs.existsSync(path.join(exeDir, 'resources', 'app.asar'));
  return zipLike ? 'zip' : 'single';
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 写 CRLF 批处理；路径一律走环境变量，避免中文路径的代码页问题 */
function writeScript(file, mode, vars) {
  const apply = mode === 'zip'
    ? [
        // 绝对路径调用 bsdtar（PATH 里的 Git GNU tar 不认 zip）；失败再兜底 PowerShell
        '"%SystemRoot%\\System32\\tar.exe" -xf "%LRL_ZIP%" -C "%LRL_ROOT%"',
        'if errorlevel 1 (',
        '  powershell -NoProfile -Command "Expand-Archive -LiteralPath \'%LRL_ZIP%\' -DestinationPath \'%LRL_ROOT%\' -Force"',
        '  if errorlevel 1 goto failed',
        ')',
        'del /Q "%LRL_ZIP%"',
      ]
    : [
        'if exist "%LRL_EXE%.bak" del /Q "%LRL_EXE%.bak"',
        'move /Y "%LRL_NEW%" "%LRL_EXE%" >nul',
        'if errorlevel 1 goto failed',
      ];
  const lines = [
    '@echo off',
    'setlocal enabledelayedexpansion',
    'set /a tries=0',
    ':wait',
    // 全部外部命令用绝对路径：防止 PATH 上的 GNU find / GNU tar 劫持
    '"%SystemRoot%\\System32\\tasklist.exe" /FI "PID eq %LRL_PID%" 2>nul | "%SystemRoot%\\System32\\find.exe" "%LRL_PID%" >nul',
    'if not errorlevel 1 (',
    '  set /a tries+=1',
    '  if !tries! GEQ 60 goto apply',
    '  ping -n 2 127.0.0.1 >nul',
    '  goto wait',
    ')',
    ':apply',
    ...apply,
    'start "" "%LRL_EXE%"',
    'goto cleanup',
    ':failed',
    'endlocal',
    'exit /B 1',
    ':cleanup',
    'endlocal',
    'del "%~f0"',
  ];
  fs.writeFileSync(file, lines.join('\r\n') + '\r\n', 'utf8');
}

/**
 * 检查并应用更新。
 * 流程：查 latest → 选资产 → 下载到 .lrl/update → SHA256 校验 → 写替换脚本
 * → 以脱离进程方式启动脚本（等本进程退出后替换并重启）→ 主进程随后 app.quit()
 */
async function applyUpdate({ onProgress } = {}) {
  if (!appIsPackaged()) {
    throw new Error('开发模式下不支持自动更新');
  }
  const mode = packMode();
  const exeDir = path.dirname(process.execPath);
  const exeFile = process.execPath;
  const updDir = path.join(dirs.data(), 'update');
  fs.mkdirSync(updDir, { recursive: true });

  const rel = await net.getJSON(`${REPO_API}/releases/latest`);
  const latest = String(rel.tag_name || '').replace(/^v/i, '');
  const want = mode === 'zip' ? /-win64\.zip$/i : /-win64-single\.exe$/i;
  const asset = (rel.assets || []).find((a) => want.test(a.name));
  if (!asset) throw new Error(`Release ${rel.tag_name} 没有适用于当前安装方式的更新包`);

  const dest = path.join(updDir, asset.name);
  emit(onProgress, { phase: 'download', label: asset.name, pct: 0, speed: 0 });
  let got = 0;
  await net.download(asset.browser_download_url, dest, {
    size: asset.size,
    retries: 2,
    onBytes: (n) => {
      got += n;
      emit(onProgress, {
        phase: 'download',
        label: asset.name,
        pct: asset.size ? Math.min(100, (got / asset.size) * 100) : 0,
        speed: 0,
        bytes: got,
        total: asset.size,
      });
    },
  });

  emit(onProgress, { phase: 'verify', pct: 100 });
  const digest = String(asset.digest || '').replace(/^sha256:/, '').toLowerCase();
  if (digest) {
    const actual = sha256(dest);
    if (actual !== digest) {
      try { fs.unlinkSync(dest); } catch { /* 清理失败忽略 */ }
      throw new Error('更新包校验失败，已丢弃，请重试');
    }
  }

  const script = path.join(updDir, 'update.cmd');
  const vars = {
    LRL_PID: String(process.pid),
    LRL_EXE: exeFile,
    LRL_ROOT: exeDir,
    LRL_STAGE: updDir,
    LRL_ZIP: dest,
    LRL_NEW: dest,
  };
  writeScript(script, mode, vars);

  emit(onProgress, { phase: 'restart', pct: 100 });
  // CREATE_NO_WINDOW（0x08000000）保证无控制台黑窗；不用 detached（与该标志冲突时
  // hide 会失效，正是黑窗闪现的原因）。Windows 上父进程退出不会杀死普通子进程。
  const child = spawn('cmd.exe', ['/c', script], {
    stdio: 'ignore',
    cwd: exeDir,
    env: { ...process.env, ...vars },
    windowsHide: true,
    creationflags: 0x08000000,
  });
  child.unref();
  return { latest, mode, script };
}

function appIsPackaged() {
  try { return require('electron').app.isPackaged; } catch { return true; }
}

function emit(cb, payload) { if (cb) cb(payload); }

/** 清理残留的更新下载文件（启动时调用） */
function cleanUpdateDir() {
  try {
    const dir = path.join(dirs.data(), 'update');
    for (const f of fs.readdirSync(dir)) {
      if (f.endsWith('.zip') || f.endsWith('.exe') || f.endsWith('.part')) {
        fs.unlinkSync(path.join(dir, f));
      }
    }
  } catch { /* 目录不存在就算了 */ }
}

module.exports = { applyUpdate, cleanUpdateDir, packMode, writeScript };
