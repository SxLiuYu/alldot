/**
 * build/tools/table-digest.test.mjs —— 表格摘要工具的验收。
 *
 * 全部用假 reader 输出，不启动 Python、不读真实表格、不碰真实 home。
 * 钉住：列类型/数字统计/Top5/空值、Markdown、--json 单条输出、--save、
 * helper 失败退出码、未知参数、max-rows/max-cols 夹取。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main, parseArgv, buildTableDigest, renderMarkdown, safeFileName } from "./table-digest.mjs";

const NOW = new Date(2026, 11, 2, 15, 30, 0); // 本地 2026-12-02

function helpers() {
  const calls = [];
  const files = new Map();
  const logs = [];
  const errors = [];
  return {
    calls,
    files,
    logs,
    errors,
    consoleObj: {
      log: (...args) => logs.push(args.join(" ")),
      error: (...args) => errors.push(args.join(" ")),
    },
    processObj: { exitCode: 0 },
    homeDir: "/fake/home",
    mkdirSync: () => {},
    writeFileSync: (path, content) => files.set(path, content),
  };
}

/** 经典混合表：数字列、文本列、日期列、空值列。 */
function fakeTable() {
  return {
    ok: true,
    action: "read",
    file: "C:\\tmp\\样例 表格.csv",
    sheet: "Sheet1",
    sheets: ["Sheet1", "Other"],
    headers: ["数量", "城市", "日期", "备注"],
    rows: [
      [1, "上海", "2026-01-01", "a"],
      [2, "北京", "2026-01-02", null],
      [3, "上海", "2026-01-03", ""],
      [4, "广州", "2026-01-04", "b"],
      [5, "北京", "2026-01-05", "a"],
      [6, "上海", "2026-01-06", "a"],
    ],
    row_count: 6,
    col_count: 4,
    truncated_rows: true,
    truncated_cols: false,
  };
}

function readerFrom(calls, out = fakeTable()) {
  return (args) => {
    calls.push(args);
    return out;
  };
}

function parseSingleJsonOutput(logs) {
  assert.equal(logs.length, 1, `--json stdout 只能有一条输出，实际 ${logs.length} 条`);
  return JSON.parse(logs[0]);
}

test("列类型判断 + 数字统计 + 文本 Top5 + 空值计数", () => {
  const data = buildTableDigest({ args: parseArgv(["--file", "x.csv"]), runReader: readerFrom([]) });
  assert.equal(data.ok, true);
  assert.deepEqual(data.headers, ["数量", "城市", "日期", "备注"]);
  assert.equal(data.row_count, 6);
  assert.equal(data.col_count, 4);
  assert.equal(data.truncated_rows, true);
  assert.equal(data.truncated_cols, false);

  const [number, text, date, notes] = data.columns;
  assert.equal(number.name, "数量");
  assert.equal(number.index, 0);
  assert.equal(number.type, "number");
  assert.equal(number.empty, 0);
  assert.deepEqual(
    { min: number.min, max: number.max, avg: number.avg, sum: number.sum },
    { min: 1, max: 6, avg: 3.5, sum: 21 },
  );

  assert.equal(text.type, "text");
  assert.equal(text.empty, 0);
  assert.deepEqual(text.top, [
    { value: "上海", count: 3 },
    { value: "北京", count: 2 },
    { value: "广州", count: 1 },
  ]);

  assert.equal(date.type, "date");
  assert.equal(date.empty, 0);
  assert.equal(date.top, undefined);
  assert.equal(notes.type, "text");
  assert.equal(notes.empty, 2); // null + "" 都算空
});

test("mixed / empty / 数字字符串类型，Top 只取前 5，数字列跳过空值", () => {
  const table = fakeTable();
  table.headers = ["混合", "全空", "数字串"];
  table.rows = [
    ["A", null, "1.5"],
    [1, "", "2"],
    ["B", null, ""],
    ["C", null, null],
    ["D", null, "3.5"],
    ["E", null, "4"],
    ["A", null, "5"],
  ];
  table.row_count = 7;
  table.col_count = 3;
  const data = buildTableDigest({ args: parseArgv(["--file", "x.csv"]), runReader: readerFrom([], table) });
  assert.equal(data.columns[0].type, "mixed");
  assert.equal(data.columns[1].type, "empty");
  assert.equal(data.columns[1].empty, 7);
  assert.equal(data.columns[2].type, "number");
  assert.equal(data.columns[2].empty, 2);
  assert.deepEqual(
    { min: data.columns[2].min, max: data.columns[2].max, avg: data.columns[2].avg, sum: data.columns[2].sum },
    { min: 1.5, max: 5, avg: 3.2, sum: 16 },
  );
  assert.equal(data.columns[0].top.length, 5);
  assert.equal(data.columns[0].top[0].value, "A");
  assert.equal(data.columns[0].top[0].count, 2);
});

test("Markdown 有标题、行列数、截断信息、列摘要和前 5 行样例", () => {
  const data = buildTableDigest({ args: parseArgv(["--file", "x.csv"]), runReader: readerFrom([]) });
  const md = renderMarkdown(data);
  assert.match(md, /^# 表格摘要（样例 表格\.csv）/);
  assert.match(md, /Sheet：Sheet1/);
  assert.match(md, /行数：6，列数：4/);
  assert.match(md, /截断：行是，列否/);
  assert.match(md, /\| 数量 \| number \| 0 \| 1 ~ 6（avg 3\.5，合计 21） \|/);
  assert.match(md, /上海\(3\)/);
  assert.match(md, /## 前 5 行样例/);
  assert.match(md, /\| 1 \| 上海 \| 2026-01-01 \| a \|/);
  assert.equal(md.split("\n").filter((line) => line.startsWith("| 1 |") || line.startsWith("| 2 |") || line.startsWith("| 3 |") || line.startsWith("| 4 |") || line.startsWith("| 5 |")).length, 5);
  assert.doesNotMatch(md, /\| 6 \|/); // 第 6 行不是样例
});

test("--json stdout 只有一条输出，人类提示走 stderr", async () => {
  const h = helpers();
  const result = await main(["--file", "x.csv", "--json"], { ...h, runReader: readerFrom(h.calls) });
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.sheet, "Sheet1");
  assert.deepEqual(data.sheets, ["Sheet1", "Other"]);
  assert.equal(data.sample.length, 5);
  assert.match(data.markdown, /# 表格摘要/);
  assert.equal(h.errors.length, 0);
  assert.equal(h.logs.length, 1);
  assert.deepEqual(Object.keys(data).sort(), [
    "col_count", "columns", "file", "headers", "markdown", "ok", "row_count", "sample",
    "sheet", "sheets", "truncated_cols", "truncated_rows",
  ].sort());
  assert.match(data.markdown, /# 表格摘要/);
});

test("--save 写安全化文件名 + table-latest.md，提示走 stderr", async () => {
  const h = helpers();
  const result = await main(["--file", "C:\\tmp\\样例 表格.csv", "--save", "--json"], { ...h, runReader: readerFrom(h.calls), now: NOW });
  assert.equal(result.exitCode, 0);
  assert.equal(safeFileName("C:\\tmp\\样例 表格.csv"), "样例_表格");
  const dated = join("/fake/home", ".allbot", "dot", "reports", "table-样例_表格-2026-12-02.md");
  const latest = join("/fake/home", ".allbot", "dot", "reports", "table-latest.md");
  assert.ok(h.files.has(dated), `应写 ${dated}`);
  assert.ok(h.files.has(latest));
  assert.match(h.files.get(dated), /# 表格摘要/);
  assert.equal(h.files.get(dated), h.files.get(latest));
  assert.equal(h.logs.length, 1, "--json stdout 仍只有一条");
  assert.match(h.errors.join("\n"), /已保存/);
});

test("写文件失败 exit 1，JSON 带 ok:false", async () => {
  const h = helpers();
  h.writeFileSync = () => { throw new Error("磁盘只读"); };
  const result = await main(["--file", "x.csv", "--save", "--json"], { ...h, runReader: readerFrom(h.calls) });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /保存表格摘要失败/);
  assert.match(h.errors.join("\n"), /磁盘只读/);
});

test("helper ok:false / 抛异常都转结构化错误，exit 1，不抛栈", async () => {
  for (const out of [
    { ok: false, error: "file_not_found", message: "文件不存在：x.csv" },
    { ok: false, error: "missing_dependency", message: "缺少 openpyxl" },
  ]) {
    const h = helpers();
    const result = await main(["--file", "x.csv", "--json"], { ...h, runReader: readerFrom(h.calls, out) });
    assert.equal(result.exitCode, 1);
    const data = parseSingleJsonOutput(h.logs);
    assert.equal(data.ok, false);
    assert.match(data.error, new RegExp(out.error));
    assert.match(data.message, new RegExp(out.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  const h = helpers();
  const result = await main(["--file", "x.csv", "--json"], {
    ...h,
    runReader: () => { throw new Error("boom"); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(parseSingleJsonOutput(h.logs).error, "spawn_failed：boom");
});

test("未知参数 / 缺 --file exit 2，stdout 无输出", async () => {
  for (const argv of [["--file", "x.csv", "--wat"], ["--json"]]) {
    const h = helpers();
    const result = await main(argv, { ...h, runReader: readerFrom(h.calls) });
    assert.equal(result.exitCode, 2);
    assert.equal(h.logs.length, 0);
    assert.equal(h.calls.length, 0);
    assert.ok(h.errors.length > 0);
  }
  assert.throws(() => parseArgv(["--file"]), /缺值/);
});

test("--max-rows / --max-cols 夹取后传给 reader（含等号形式）", () => {
  const calls = [];
  const args = parseArgv(["--file", "x.csv", "--max-rows=9999", "--max-cols=0"]);
  assert.equal(args.maxRows, 1000);
  assert.equal(args.maxCols, 1);
  buildTableDigest({ args, runReader: readerFrom(calls) });
  assert.deepEqual(calls[0], ["--file", "x.csv", "--max-rows", "1000", "--max-cols", "1"]);

  const calls2 = [];
  buildTableDigest({
    args: parseArgv(["--file", "x.csv", "--sheet", "我的表", "--max-rows", "-3", "--max-cols", "500"]),
    runReader: readerFrom(calls2),
  });
  assert.deepEqual(calls2[0], ["--file", "x.csv", "--max-rows", "1", "--max-cols", "200", "--sheet", "我的表"]);
});

test("safeFileName 去掉扩展名并替换路径/空白/特殊字符", () => {
  assert.equal(safeFileName("C:\\data\\季度 报表 (1).xlsx"), "季度_报表_1");
  assert.equal(safeFileName("/tmp/plain.csv"), "plain");
  assert.equal(safeFileName("../..///"), "table");
});
