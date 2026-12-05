# -*- coding: utf-8 -*-
"""Compose the single-file LRL executable.

Usage: python compose_sfx.py <bootstrap.exe> <payload.zip> <output.exe> [version]

Layout: [bootstrap exe][zip][ver_len u16][version utf8][zip_len i64]["LRL1"]
The bootstrap re-extracts whenever app/.lrl/sfx-version differs from the
embedded version, so updated exes never launch stale files.
"""
import os
import struct
import sys

MAGIC = b"LRL1"


def main():
    if len(sys.argv) not in (4, 5):
        print("usage: compose_sfx.py <bootstrap.exe> <payload.zip> <output.exe> [version]")
        return 1
    boot, payload, out = sys.argv[1:4]
    version = sys.argv[4] if len(sys.argv) == 5 else ""
    with open(boot, "rb") as f:
        boot_data = f.read()
    with open(payload, "rb") as f:
        zip_data = f.read()
    vb = version.encode("utf-8")[:16].ljust(16, b"\x00")
    with open(out, "wb") as f:
        f.write(boot_data)
        f.write(zip_data)
        f.write(struct.pack("<q", len(zip_data)))
        f.write(vb)
        f.write(MAGIC)
    size_mb = os.path.getsize(out) / 1048576
    print("wrote %s (%.1f MB, version=%r)" % (out, size_mb, version))
    return 0


if __name__ == "__main__":
    sys.exit(main())
