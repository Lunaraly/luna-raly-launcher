# -*- coding: utf-8 -*-
"""LRL standalone bootstrapper.

Single-file layout produced by compose_sfx.py:

    [pyinstaller bootstrap exe][zip payload][8-byte LE length][b"LRL1"]

On launch:
  * if <exe dir>/app/Luna Raly Launcher.exe exists -> start it directly (fast path)
  * otherwise read the zip payload appended to this exe, extract to <exe dir>/app
    and start the launcher.
"""
import os
import struct
import subprocess
import sys
import tempfile
import zipfile
import ctypes

MAGIC = b"LRL1"
APP_DIR_NAME = "app"
APP_EXE_NAME = "Luna Raly Launcher.exe"
MARKER = os.path.join(".lrl", "sfx-version")


def _alert(title, text):
    ctypes.windll.user32.MessageBoxW(0, text, title, 0x10)


def _single_instance():
    ctypes.windll.kernel32.CreateMutexW(None, False, "LRL-Bootstrap-Mutex")
    return ctypes.windll.kernel32.GetLastError() != 183  # ERROR_ALREADY_EXISTS


def payload_path():
    """Extract the zip payload from our own tail; return (tmp_path, version).

    Tail layout: [zip][zip_len i64][version 16 bytes NUL-padded][b"LRL1"]
    """
    exe = os.path.abspath(sys.executable)
    with open(exe, "rb") as f:
        f.seek(-28, os.SEEK_END)
        trailer = f.read(28)
        if len(trailer) != 28 or trailer[24:28] != MAGIC:
            return None, ""
        length = struct.unpack("<q", trailer[:8])[0]
        version = trailer[8:24].rstrip(b"\x00").decode("utf-8", "replace")
        if length <= 0:
            return None, version
        f.seek(-(28 + length), os.SEEK_END)
        data = f.read(length)
    fd, tmp = tempfile.mkstemp(suffix=".zip", dir=os.path.dirname(exe))
    with os.fdopen(fd, "wb") as out:
        out.write(data)
    return tmp, version


def main():
    if not _single_instance():
        return 0
    exe_dir = os.path.dirname(os.path.abspath(sys.executable))
    target = os.path.join(exe_dir, APP_DIR_NAME)
    app_exe = os.path.join(target, APP_EXE_NAME)

    tmp_zip, version = payload_path()
    if tmp_zip is None:
        _alert("Luna Raly Launcher", "程序包损坏（未找到内置数据），请重新下载。")
        return 1
    marker_file = os.path.join(target, MARKER)
    try:
        with open(marker_file, "r", encoding="utf-8") as f:
            installed = f.read().strip()
    except OSError:
        installed = ""

    need_extract = not os.path.isfile(app_exe) or installed != version
    if need_extract:
        try:
            os.makedirs(os.path.dirname(marker_file), exist_ok=True)
            with zipfile.ZipFile(tmp_zip) as z:
                z.extractall(target)
            with open(marker_file, "w", encoding="utf-8") as f:
                f.write(version)
        except Exception as e:  # noqa: BLE001
            _alert("Luna Raly Launcher", "首次解压失败：\n%s" % e)
            return 1
        finally:
            try:
                os.remove(tmp_zip)
            except OSError:
                pass
    else:
        try:
            os.remove(tmp_zip)
        except OSError:
            pass

    subprocess.Popen(
        [app_exe],
        cwd=target,
        close_fds=True,
        creationflags=0x00000008,  # DETACHED_PROCESS
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
