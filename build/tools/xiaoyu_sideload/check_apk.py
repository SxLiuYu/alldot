#!/usr/bin/env python3
"""校验一个文件是不是合法 APK（zip + 含 AndroidManifest.xml），并打印大小和 SHA256。

退出码：0 合法；1 校验失败；2 用法/文件不存在。

  python -I build/tools/xiaoyu_sideload/check_apk.py <file.apk> [<file2.apk> ...]
"""

from __future__ import annotations

import argparse
import hashlib
import sys
import zipfile
from pathlib import Path

CHUNK = 64 * 1024


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(CHUNK), b""):
            h.update(block)
    return h.hexdigest()


def check_apk(path: Path) -> tuple[bool, str]:
    """返回 (是否合法, 说明)。"""
    if not path.exists():
        return False, "文件不存在"
    if not path.is_file():
        return False, "不是普通文件"
    if path.stat().st_size == 0:
        return False, "空文件"
    try:
        with zipfile.ZipFile(path, "r") as zf:
            names = set(zf.namelist())
            bad = zf.testzip()
            if bad is not None:
                return False, "zip 校验失败: %s" % bad
    except zipfile.BadZipFile:
        return False, "不是合法 zip"
    except OSError as exc:
        return False, "读取失败: %s" % exc
    if "AndroidManifest.xml" not in names:
        return False, "zip 中缺少 AndroidManifest.xml"
    return True, "ok"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="校验 APK 文件")
    parser.add_argument("files", nargs="+", help="待校验的 APK 文件")
    args = parser.parse_args(argv)

    rc = 0
    for raw in args.files:
        path = Path(raw)
        ok, reason = check_apk(path)
        size = path.stat().st_size if path.is_file() else 0
        digest = sha256_file(path) if path.is_file() and ok else ""
        if ok:
            print("OK   %s\n     size=%d (%s)\n     sha256=%s" % (path, size, _human(size), digest))
        else:
            print("FAIL %s\n     reason=%s" % (path, reason))
            rc = 1
    return rc


def _human(num: int) -> str:
    units = ["B", "KB", "MB", "GB"]
    value = float(num)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            return f"{int(value)} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024
    return f"{num} B"


if __name__ == "__main__":
    raise SystemExit(main())
