// table_read.py 的验收：临时 CSV/XLSX + 真实 python helper，不联网、不读真实业务文件。
// 用 -I 隔离脚本目录，子进程 HOME/TEMP 指向临时目录。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "table_read.py");
const PYTHON = process.env.DOT_PYTHON || "python";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "dot-table-"));
  return {
    root,
    env: { ...process.env, HOME: root, USERPROFILE: root, PYTHONDONTWRITEBYTECODE: "1" },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** 调真实 helper；失败也返回 stdout 文本供断言 JSON 形状。 */
function run(box, args) {
  const result = spawnSync(PYTHON, ["-I", HELPER, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
    env: box.env,
  });
  if (result.error || result.status !== 0) {
    return { raw: String(result.stdout ?? ""), failed: result.error?.message || `exit ${result.status}` };
  }
  return { raw: String(result.stdout ?? ""), failed: null };
}

function lastJson(raw) {
  const line = raw.trim().split(/\r?\n/).filter(Boolean).reverse().find((s) => s.startsWith("{"));
  assert.ok(line, "helper 应输出 JSON 行，实际：" + raw);
  return JSON.parse(line);
}

test("真实 CSV：UTF-8 中文表头、数字/文本列、空单元格", () => {
  const box = sandbox();
  try {
    const file = join(box.root, "样例.csv");
    writeFileSync(file, "数量,城市,备注\n1,上海,好\n2,北京,\n3,广州,好\n", "utf8");
    const { raw, failed } = run(box, ["--file", file]);
    assert.equal(failed, null);
    const out = lastJson(raw);
    assert.equal(out.ok, true);
    assert.equal(out.action, "read");
    assert.deepEqual(out.headers, ["数量", "城市", "备注"]);
    assert.deepEqual(out.rows, [[1, "上海", "好"], [2, "北京", null], [3, "广州", "好"]]);
    assert.equal(out.row_count, 3);
    assert.equal(out.col_count, 3);
    assert.equal(out.truncated_rows, false);
    assert.equal(out.truncated_cols, false);
  } finally {
    box.cleanup();
  }
});

test("不存在的文件：exit 0 + JSON ok:false，不抛栈", () => {
  const box = sandbox();
  try {
    const { raw, failed } = run(box, ["--file", join(box.root, "missing.csv")]);
    assert.equal(failed, null, "helper 失败也必须 exit 0");
    const out = lastJson(raw);
    assert.equal(out.ok, false);
    assert.equal(out.error, "file_not_found");
    assert.match(out.message, /文件不存在/);
  } finally {
    box.cleanup();
  }
});

test("真实 XLSX：openpyxl 可用时读表头/日期/空值；不可用则 skip", (t) => {
  const probe = spawnSync(PYTHON, ["-I", "-c", "import openpyxl"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("本机没有 openpyxl，跳过 XLSX 测试");
    return;
  }
  const box = sandbox();
  try {
    const setup = `
import openpyxl, sys
wb = openpyxl.Workbook()
ws = wb.active
ws.title = "数据表"
ws.append(["名称", "分数", "日期"])
ws.append(["甲", 10, __import__("datetime").date(2026, 1, 2)])
ws.append(["乙", None, None])
wb.save(sys.argv[1])
`;
    const file = join(box.root, "数据.xlsx");
    const made = spawnSync(PYTHON, ["-I", "-c", setup, file], { encoding: "utf8", env: box.env });
    assert.equal(made.status, 0, made.stderr);

    const { raw, failed } = run(box, ["--file", file]);
    assert.equal(failed, null);
    const out = lastJson(raw);
    assert.equal(out.ok, true);
    assert.equal(out.sheet, "数据表");
    assert.deepEqual(out.sheets, ["数据表"]);
    assert.deepEqual(out.headers, ["名称", "分数", "日期"]);
    assert.deepEqual(out.rows, [["甲", 10, "2026-01-02T00:00:00"], ["乙", null, null]]);
    assert.equal(out.row_count, 2);
    assert.equal(out.col_count, 3);

    const missing = lastJson(run(box, ["--file", file, "--sheet", "不存在"]).raw);
    assert.equal(missing.ok, false);
    assert.equal(missing.error, "sheet_not_found");
  } finally {
    box.cleanup();
  }
});

test("max-rows / max-cols 夹取并标记截断", () => {
  const box = sandbox();
  try {
    const file = join(box.root, "wide.csv");
    writeFileSync(file, "a,b,c\n1,2,3\n4,5,6\n", "utf8");
    const out = lastJson(run(box, ["--file", file, "--max-rows=1", "--max-cols=2"]).raw);
    assert.equal(out.ok, true);
    assert.deepEqual(out.headers, ["a", "b"]);
    assert.deepEqual(out.rows, [[1, 2]]);
    assert.equal(out.row_count, 1);
    assert.equal(out.col_count, 2);
    assert.equal(out.truncated_rows, true);
    assert.equal(out.truncated_cols, true);
    const clamped = lastJson(run(box, ["--file", file, "--max-rows=0", "--max-cols=999"]).raw);
    assert.equal(clamped.row_count, 1); // --max-rows=0 夹到 1
    assert.equal(clamped.col_count, 3); // --max-cols=999 夹到 200，实际只有 3 列
  } finally {
    box.cleanup();
  }
});
