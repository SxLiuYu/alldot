#!/usr/bin/env python3
"""build/tools/table_read.py —— 只读表格 helper（CSV/TSV/XLSX/XLSM）。

只依赖标准库 + openpyxl；缺失 openpyxl 时返回结构化错误，不抛栈。
所有失败都 exit 0 + 单条 JSON（和 email.py 一致），退出码由调用方决定。
输出 ensure_ascii=True，避免 Windows 控制台 GBK 编码崩。
"""

from __future__ import annotations

import argparse
import csv
import datetime
import io
import json
import math
import os
import sys
from decimal import Decimal
from typing import Any, Sequence


class TableError(Exception):
    """可预期的读取失败，统一转成 {ok:false,error,message}。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def json_value(value: Any, sniff_numbers: bool = False) -> Any:
    """单元格 -> JSON 友好值：None 保留，日期时间转 ISO，其余数字/字符串。"""
    if value is None:
        return None
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, Decimal):
        try:
            number = float(value)
        except (ValueError, OverflowError):
            return str(value)
        return number if math.isfinite(number) else str(value)
    if sniff_numbers and isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text and text.lstrip("+-").isdigit():
            try:
                return int(text)
            except ValueError:
                pass
        elif text:
            try:
                number = float(text)
            except ValueError:
                pass
            else:
                if math.isfinite(number):
                    return number
    return str(value)


def header_text(value: Any) -> str:
    """表头统一输出字符串；空单元格用空串表示。"""
    if value is None:
        return ""
    if isinstance(value, (datetime.datetime, datetime.date, datetime.time)):
        return value.isoformat()
    return str(value)


def is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def pad_row(values: Sequence[Any], col_count: int, sniff_numbers: bool = False) -> list[Any]:
    cells = [json_value(v, sniff_numbers) for v in list(values)[:col_count]]
    while len(cells) < col_count:
        cells.append(None)
    return cells


def read_delimited(path: str, max_rows: int, max_cols: int, ext: str) -> dict[str, Any]:
    try:
        with open(path, "rb") as handle:
            raw = handle.read()
    except OSError as exc:
        raise TableError("read_failed", "读文件失败（%s）" % type(exc).__name__) from exc

    text = None
    for encoding in ("utf-8-sig", "gbk"):
        try:
            text = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        raise TableError("decode_failed", "文件既不是 UTF-8 也不是 GBK 编码")

    delimiter = "\t" if ext == ".tsv" else ","
    try:
        dialect = csv.Sniffer().sniff(text[:8192], delimiters=",\t;|")
        if dialect.delimiter:
            delimiter = dialect.delimiter
    except csv.Error:
        pass  # 猜不出就按扩展名兜底

    try:
        all_rows = list(csv.reader(io.StringIO(text, newline=""), delimiter=delimiter))
    except csv.Error as exc:
        raise TableError("csv_parse_failed", "CSV 解析失败（%s）" % type(exc).__name__) from exc

    if not all_rows:
        raise TableError("empty_table", "文件里没有数据行")
    raw_header = list(all_rows[0])
    if not raw_header or all(is_blank(cell) for cell in raw_header):
        raise TableError("no_header", "第一行是空的，没有可用表头")

    headers = [header_text(cell) for cell in raw_header[:max_cols]]
    col_count = len(headers)
    data_rows = all_rows[1:]
    truncated_cols = any(len(row) > max_cols for row in all_rows)
    truncated_rows = len(data_rows) > max_rows
    rows = [pad_row(row, col_count, sniff_numbers=True) for row in data_rows[:max_rows]]
    return {
        "sheet": "",
        "sheets": [],
        "headers": headers,
        "rows": rows,
        "row_count": len(rows),
        "col_count": col_count,
        "truncated_rows": truncated_rows,
        "truncated_cols": truncated_cols,
    }


def read_excel(path: str, sheet: str | None, max_rows: int, max_cols: int) -> dict[str, Any]:
    try:
        import openpyxl  # type: ignore[import-not-found]
    except ImportError as exc:
        raise TableError(
            "missing_dependency",
            "缺少 openpyxl，无法读取 Excel（可安装：pip install openpyxl）",
        ) from exc

    try:
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:
        raise TableError(
            "excel_open_failed",
            "无法打开 Excel（%s）" % type(exc).__name__,
        ) from exc

    try:
        sheets = list(workbook.sheetnames)
        if not sheets:
            raise TableError("no_sheet", "工作簿里没有工作表")
        name = sheet or sheets[0]
        if name not in sheets:
            raise TableError("sheet_not_found", "找不到工作表：%s" % name)
        worksheet = workbook[name]

        iterator = worksheet.iter_rows(values_only=True)
        first = next(iterator, None)
        if first is None:
            raise TableError("empty_table", "工作表里没有数据行")
        raw_header = list(first)
        if not raw_header or all(is_blank(cell) for cell in raw_header):
            raise TableError("no_header", "第一行是空的，没有可用表头")

        headers = [header_text(cell) for cell in raw_header[:max_cols]]
        col_count = len(headers)
        truncated_cols = len(raw_header) > max_cols
        rows: list[list[Any]] = []
        truncated_rows = False
        for row in iterator:
            values = list(row)
            if len(values) > max_cols:
                truncated_cols = True
            if len(rows) < max_rows:
                rows.append(pad_row(values, col_count))
            else:
                truncated_rows = True
        return {
            "sheet": name,
            "sheets": sheets,
            "headers": headers,
            "rows": rows,
            "row_count": len(rows),
            "col_count": col_count,
            "truncated_rows": truncated_rows,
            "truncated_cols": truncated_cols,
        }
    finally:
        try:
            workbook.close()
        except Exception:
            pass


class JsonArgumentParser(argparse.ArgumentParser):
    """参数错误也回 JSON，保持与 email.py 一致的失败契约。"""

    def error(self, message: str) -> None:
        print(json.dumps({"ok": False, "error": "bad_arguments", "message": message}, ensure_ascii=True))
        raise SystemExit(0)


def main(argv: Sequence[str] | None = None) -> None:
    parser = JsonArgumentParser(description="charlie read-only table helper")
    parser.add_argument("--file", required=True, help="CSV/TSV/XLSX/XLSM 路径")
    parser.add_argument("--sheet", default=None, help="工作表名；xlsx 不写用第一个")
    parser.add_argument("--max-rows", type=int, default=200)
    parser.add_argument("--max-cols", type=int, default=50)
    args = parser.parse_args(argv)

    max_rows = clamp(args.max_rows, 1, 1000)
    max_cols = clamp(args.max_cols, 1, 200)
    try:
        if not os.path.isfile(args.file):
            raise TableError("file_not_found", "文件不存在：%s" % args.file)
        ext = os.path.splitext(args.file)[1].lower()
        if ext in (".csv", ".tsv"):
            detail = read_delimited(args.file, max_rows, max_cols, ext)
        elif ext in (".xlsx", ".xlsm"):
            detail = read_excel(args.file, args.sheet, max_rows, max_cols)
        else:
            raise TableError("unsupported_format", "不支持的格式：%s（只支持 csv/tsv/xlsx/xlsm）" % ext)
        out: dict[str, Any] = {"ok": True, "action": "read", "file": args.file}
        out.update(detail)
    except TableError as exc:
        out = {"ok": False, "error": exc.code, "message": str(exc)}
    except Exception as exc:
        out = {"ok": False, "error": "unexpected", "message": "读取表格失败（%s）" % type(exc).__name__}
    print(json.dumps(out, ensure_ascii=True))


if __name__ == "__main__":
    main()
