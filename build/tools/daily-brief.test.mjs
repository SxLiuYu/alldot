/**
 * build/tools/daily-brief.test.mjs —— 每日总报（账本 + 邮件 + 表格）CLI 的验收。
 *
 * 全部用注入的假 builder / 假 now / 假 home，不启动 Python、不连邮箱、不碰真实 home/微信库。
 * 钉住：四段合成与 H1 降级、--no-mail、邮件全失败不致命、账本失败致命、
 * 表格/微信失败不致命、--save 文件名、--json 单条输出、未知参数 exit 2。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { main } from "./daily-brief.mjs";

const NOW = new Date(2026, 11, 2, 15, 30, 0); // 本地 2026-12-02 15:30
const LEDGER_DATE = "2026-12-01";
const MAIL_DATE = "2026-12-01";

function helpers() {
  const logs = [];
  const errors = [];
  const writes = [];
  const calls = { ledger: [], mail: [], wechat: [], table: [], mkdir: [] };
  return {
    logs,
    errors,
    writes,
    calls,
    consoleObj: {
      log: (...args) => logs.push(args.join(" ")),
      error: (...args) => errors.push(args.join(" ")),
    },
    processObj: { exitCode: 0 },
    homeDir: "/fake/home",
    mkdirSync: (dir, opts) => calls.mkdir.push([dir, opts]),
    writeFileSync: (path, content, encoding) => writes.push([path, content, encoding]),
  };
}

function okLedger() {
  return {
    ok: true,
    error: "",
    markdown: "# Charlie 日报（最近 1 天，完整自然日）\n\n## 明细\n\n| 日期 | done |\n|---|---:|\n| 12-01 | 3 |\n\n合计：done 3。",
    days: 1,
    data: {
      reportDate: LEDGER_DATE,
      perDay: [{ day: "12-01", done: 3 }],
      totals: { done: 3, failed: 0, tokens: 1200 },
      otherEventTop: [],
      topFailures: [],
    },
  };
}

function okMail({ withFailures = false } = {}) {
  return {
    ok: true,
    error: "",
    window: { since: "2026-12-01", before: "2026-12-02", reportDate: MAIL_DATE, days: 1 },
    accounts: [
      { id: "a@example.com", label: "A 邮箱", address: "a@example.com", status: "ok", total: 2, unread: 1, attachments: 0, messages: [] },
      ...(withFailures
        ? [{ id: "b@example.com", label: "B 邮箱", address: "b@example.com", status: "error", error: { code: "imap_connect_failed", message: "连 IMAP 失败" }, total: 0, unread: 0, attachments: 0, messages: [] }]
        : []),
    ],
    messages: withFailures
      ? [{ account: "a@example.com", from: ["Alice <alice@example.com>"], subject: "周报", date: "Tue, 1 Dec 2026 10:00:00 +0800", seen: false, has_attachments: false, uid: "1", folder: "INBOX" }]
      : [],
    totals: { accounts: withFailures ? 2 : 1, mails: withFailures ? 1 : 0, unread: withFailures ? 1 : 0, attachments: 0, failedAccounts: withFailures ? 1 : 0 },
    failures: withFailures
      ? [{ id: "b@example.com", label: "B 邮箱", address: "b@example.com", code: "imap_connect_failed", message: "连 IMAP 失败" }]
      : [],
  };
}

function failedMail() {
  return {
    ok: false,
    error: "所有邮箱账号都读取失败：b@example.com（imap_connect_failed：连 IMAP 失败）",
    window: { since: "2026-12-01", before: "2026-12-02", reportDate: MAIL_DATE, days: 1 },
    accounts: [{ id: "b@example.com", label: "B 邮箱", address: "b@example.com", status: "error", error: { code: "imap_connect_failed", message: "连 IMAP 失败" }, total: 0, unread: 0, attachments: 0, messages: [] }],
    messages: [],
    totals: { accounts: 1, mails: 0, unread: 0, attachments: 0, failedAccounts: 1 },
    failures: [{ id: "b@example.com", label: "B 邮箱", address: "b@example.com", code: "imap_connect_failed", message: "连 IMAP 失败" }],
  };
}

function okTable(file = "/tmp/sample.csv") {
  return {
    ok: true,
    error: "",
    message: "",
    file,
    sheet: "",
    sheets: [],
    row_count: 3,
    col_count: 2,
    truncated_rows: false,
    truncated_cols: false,
    headers: ["日期", " done "],
    columns: [
      { name: "日期", index: 0, type: "date", empty: 0 },
      { name: " done ", index: 1, type: "number", empty: 0, min: 1, max: 3, avg: 2, sum: 6 },
    ],
    sample: [["2026-12-01", 1], ["2026-12-02", 2], ["2026-12-03", 3]],
  };
}

function okWechat() {
  return {
    ok: true,
    error: "",
    errorCode: "",
    window: { since: "2026-12-01", until: "2026-12-02", reportDate: "2026-12-01", days: 1, explicit: false },
    chats: [
      { name: "测试会话", wxid: "wxid_test", count: 2, earliest: "10:00", latest: "11:00", topSenders: [], messages: [] },
    ],
    totals: { chats: 1, messages: 2, senders: 1 },
    failures: [],
  };
}

function failedTable(file = "/tmp/broken.csv") {
  return {
    ok: false,
    error: "file_not_found",
    message: `文件不存在：${file}`,
    file,
    sheet: "",
    sheets: [],
    row_count: 0,
    col_count: 0,
    truncated_rows: false,
    truncated_cols: false,
    headers: [],
    columns: [],
    sample: [],
  };
}

function parseSingleJsonOutput(logs) {
  assert.equal(logs.length, 1, `--json stdout 只能有一条输出，实际 ${logs.length} 条`);
  return JSON.parse(logs[0]);
}

function makeDeps(h, { ledger = okLedger(), mail = okMail(), wechat = okWechat(), tables = [okTable()], dbOverride = "" } = {}) {
  let tableIndex = 0;
  return {
    ...h,
    now: NOW,
    buildLedger: (path, opts) => { h.calls.ledger.push([path, opts]); return ledger; },
    buildMail: (opts) => { h.calls.mail.push(opts); return mail; },
    buildWechat: (opts) => { h.calls.wechat.push(opts); return wechat; },
    buildTable: (opts) => { h.calls.table.push(opts); return tables[tableIndex++] ?? okTable(); },
    ...(dbOverride ? { argv: ["--db", dbOverride] } : {}),
  };
}

test("总报：账本 + 邮件都成功，两段 Markdown 都有，子 H1 全降为 H2", async () => {
  const h = helpers();
  const argv = ["--json"];
  const result = await main(argv, makeDeps(h));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.reportDate, LEDGER_DATE);
  assert.deepEqual(data.window, {
    days: 1, completeDays: true, tableCount: 0, period: "day",
    wechat: { enabled: false, maxChats: 10, limit: 200, snippet: 120 },
  });
  assert.equal(data.ledger.data.reportDate, LEDGER_DATE);
  assert.equal(data.mail.window.reportDate, MAIL_DATE);

  const md = data.markdown;
  assert.match(md, /^# Charlie 每日总报（2026-12-01）/m);
  assert.match(md, /^## 任务与花费$/m);
  assert.match(md, /^## 邮件$/m);
  assert.match(md, /^## Charlie 日报（最近 1 天，完整自然日）$/m);
  assert.match(md, /^### 明细$/m);
  assert.match(md, /^## 邮件日报（2026-12-01 → 2026-12-02）$/m);
  assert.equal(md.match(/^# /gm)?.length, 1, "总报只保留一个 H1");

  // 同一个 now 锚点，账本按完整天；邮件参数按约定透传。
  assert.deepEqual(h.calls.ledger[0], [join(h.homeDir, ".allbot", "dot", "ledger", "dot.db"), { days: 1, now: NOW, completeDays: true }]);
  assert.deepEqual(h.calls.mail[0], {
    args: { days: 1, since: "", before: "", accounts: [], limit: 50, bodyTop: 3 },
    now: NOW,
  });
});

test("总报：--no-mail 不调 buildMail，写明未包含邮件，exit 0", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildMail = () => { throw new Error("不该调用 buildMail"); };
  const result = await main(["--no-mail"], deps);
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.mail.length, 0);
  assert.match(result.markdown, /^## 邮件$/m);
  assert.match(result.markdown, /本次未包含邮件（--no-mail）/);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /未包含邮件/);
});

test("总报：邮件全失败不致命，账本仍输出，失败账号列在邮件段里，exit 0", async () => {
  const h = helpers();
  const result = await main(["--json"], makeDeps(h, { ledger: okLedger(), mail: failedMail() }));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.mail.ok, false);
  assert.match(data.markdown, /^## 任务与花费$/m);
  assert.match(data.markdown, /合计：done 3/);
  assert.match(data.markdown, /^## 邮件日报（2026-12-01 → 2026-12-02）$/m);
  assert.match(data.markdown, /^### 失败账号$/m);
  assert.match(data.markdown, /b@example\.com/);
  assert.match(data.markdown, /imap_connect_failed/);
  assert.match(h.errors.join("\n"), /邮件汇总未完全成功/);
});

test("总报：部分账号失败时保留成功账号汇总，失败账号也列出", async () => {
  const h = helpers();
  const result = await main(["--json"], makeDeps(h, { mail: okMail({ withFailures: true }) }));
  assert.equal(result.exitCode, 0);
  const md = parseSingleJsonOutput(h.logs).markdown;
  assert.match(md, /账号 2 个，邮件 1 封/);
  assert.match(md, /A 邮箱/);
  assert.match(md, /失败账号 1 个/);
  assert.match(md, /B 邮箱/);
});

test("总报：账本不存在/失败 → exit 1，JSON ok:false，错误可读", async () => {
  const h = helpers();
  const broken = { ok: false, error: "账本不存在：/fake/broken.db", markdown: "", days: 1, data: null };
  const result = await main(["--json"], makeDeps(h, { ledger: broken }));
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /账本不存在/);
  assert.match(h.errors.join("\n"), /账本不存在/);
  assert.equal(data.mail, null, "账本失败时不应调用邮件汇总");
  assert.equal(h.calls.mail.length, 0);
});

test("总报：账本 ok:false 时即使邮件成功也 exit 1", async () => {
  const h = helpers();
  const broken = { ok: false, error: "账本打不开：文件损坏", markdown: "", days: 1, data: null };
  const result = await main(["--json"], makeDeps(h, { ledger: broken, mail: okMail() }));
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /账本打不开/);
  assert.equal(h.calls.mail.length, 0);
});

test("总报：builder 抛异常也不崩，账本异常 exit 1", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildLedger = () => { throw new Error("sqlite 炸了"); };
  const result = await main(["--json"], deps);
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /sqlite 炸了/);
});

test("总报：--save 用 ledger.data.reportDate 命名，并写 daily-latest.md", async () => {
  const h = helpers();
  const result = await main(["--json", "--save"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  const dir = join(h.homeDir, ".allbot", "dot", "reports");
  assert.deepEqual(h.calls.mkdir[0], [dir, { recursive: true }]);
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes[0][0], join(dir, `${LEDGER_DATE}.md`));
  assert.equal(h.writes[1][0], join(dir, "daily-latest.md"));
  assert.match(h.writes[0][1], /^# Charlie 每日总报（2026-12-01）/);
  assert.equal(h.writes[0][2], "utf8");
  assert.match(h.errors.join("\n"), /已保存/);
  // --json + --save 时 stdout 仍只有一条。
  parseSingleJsonOutput(h.logs);
});

test("总报：报告日期回退到 mail.window.reportDate，再回退到本地今天", async () => {
  const h1 = helpers();
  const noDateLedger = okLedger();
  noDateLedger.data.reportDate = "";
  await main(["--json"], makeDeps(h1, { ledger: noDateLedger, mail: okMail() }));
  assert.equal(parseSingleJsonOutput(h1.logs).reportDate, MAIL_DATE);

  const h2 = helpers();
  const noDateMail = okMail();
  noDateMail.window.reportDate = "";
  await main(["--json"], makeDeps(h2, { ledger: noDateLedger, mail: noDateMail }));
  assert.equal(parseSingleJsonOutput(h2.logs).reportDate, "2026-12-02");
});

test("总报：--save 写失败 → exit 1，JSON ok:false 且原因可读", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.writeFileSync = () => { throw new Error("磁盘只读"); };
  const result = await main(["--json", "--save"], deps);
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /保存总日报失败/);
  assert.match(data.error, /磁盘只读/);
});

test("总报：--json stdout 只有一条输出（按 console.log 次数断言）", async () => {
  const h = helpers();
  await main(["--json", "--save"], makeDeps(h));
  assert.equal(h.logs.length, 1, "stdout 只能有一次 console.log");
  assert.doesNotThrow(() => JSON.parse(h.logs[0]));
});

test("总报：未知参数 exit 2，不调任何 builder", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildLedger = () => { throw new Error("不该调用 buildLedger"); };
  deps.buildMail = () => { throw new Error("不该调用 buildMail"); };
  const result = await main(["--oops"], deps);
  assert.equal(result.exitCode, 2);
  assert.equal(h.calls.ledger.length, 0);
  assert.equal(h.calls.mail.length, 0);
  assert.equal(h.logs.length, 0, "参数错误不应写 stdout");
  assert.match(h.errors.join("\n"), /未知参数/);
});

test("总报：CLI 参数夹取与 --db 覆盖", async () => {
  const h = helpers();
  const argv = ["--json", "--days", "0", "--mail-limit", "999", "--mail-body-top", "-3", "--db", "/tmp/custom.db"];
  await main(argv, makeDeps(h));
  assert.deepEqual(h.calls.ledger[0], ["/tmp/custom.db", { days: 1, now: NOW, completeDays: true }]);
  assert.deepEqual(h.calls.mail[0], {
    args: { days: 1, since: "", before: "", accounts: [], limit: 100, bodyTop: 0 },
    now: NOW,
  });
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.reportDate, LEDGER_DATE);
});

// ---- R9：表格摘要接入 ----

test("总报：两个 --table 调 buildTable 两次，Markdown 有两个小节且无重复 H1", async () => {
  const h = helpers();
  const argv = ["--json", "--table", "/tmp/a.csv", "--table", "/tmp/b.xlsx"];
  const result = await main(argv, makeDeps(h, { tables: [okTable("/tmp/a.csv"), okTable("/tmp/b.xlsx")] }));
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.table.length, 2, "buildTable 应被调用两次");
  assert.deepEqual(h.calls.table[0], {
    args: { file: "/tmp/a.csv", sheet: "", maxRows: 200, maxCols: 50 },
  });
  assert.deepEqual(h.calls.table[1], {
    args: { file: "/tmp/b.xlsx", sheet: "", maxRows: 200, maxCols: 50 },
  });
  const md = parseSingleJsonOutput(h.logs).markdown;
  assert.match(md, /^## 表格$/m);
  assert.match(md, /^### 表格：a\.csv$/m);
  assert.match(md, /^### 表格：b\.xlsx$/m);
  assert.equal(md.match(/^# /gm)?.length, 1, "总报只保留一个 H1（表格摘要自带 H1 已去掉）");
  // 表格摘要原 H2 标题降一级到 H3（自带 H1 已去掉）
  assert.match(md, /^### 列摘要$/m);
  assert.match(md, /^### 前 5 行样例$/m);
  // 表格失败不影响 exitCode
  assert.equal(result.exitCode, 0);
});

test("总报：不给 --table 不调 buildTable，Markdown 写明未包含表格，exit 0", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildTable = () => { throw new Error("不该调用 buildTable"); };
  const result = await main(["--json"], deps);
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.table.length, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.match(data.markdown, /^## 表格$/m);
  assert.match(data.markdown, /本次未包含表格（--table 未给）/);
  assert.deepEqual(data.tables, []);
  assert.equal(data.window.tableCount, 0);
});

test("总报：表格失败不致命，账本和邮件仍输出，小节写失败原因，exit 0", async () => {
  const h = helpers();
  const result = await main(
    ["--json", "--table", "/tmp/broken.csv"],
    makeDeps(h, { tables: [failedTable("/tmp/broken.csv")] }),
  );
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.tables.length, 1);
  assert.equal(data.tables[0].ok, false);
  assert.match(data.markdown, /^## 任务与花费$/m);
  assert.match(data.markdown, /合计：done 3/);
  assert.match(data.markdown, /^## 邮件$/m);
  assert.match(data.markdown, /^### 表格：broken\.csv$/m);
  assert.match(data.markdown, /表格读取失败：file_not_found：文件不存在：\/tmp\/broken\.csv/);
  assert.match(h.errors.join("\n"), /表格读取失败/);
});

test("总报：账本失败 + 表格成功仍 exit 1", async () => {
  const h = helpers();
  const broken = { ok: false, error: "账本不存在：/fake/broken.db", markdown: "", days: 1, data: null };
  const result = await main(
    ["--json", "--table", "/tmp/a.csv"],
    makeDeps(h, { ledger: broken, tables: [okTable("/tmp/a.csv")] }),
  );
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /账本不存在/);
  assert.equal(data.mail, null, "账本失败时不应调用邮件汇总");
  assert.equal(h.calls.mail.length, 0);
  assert.equal(h.calls.table.length, 1, "表格仍会读取（不致命）");
  assert.equal(data.tables.length, 1);
  assert.equal(data.tables[0].ok, true);
  assert.match(data.markdown, /^### 表格：a\.csv$/m);
});

test("总报：--table-max-rows/--table-max-cols 夹取后传给 buildTable", async () => {
  const h = helpers();
  const argv = [
    "--json",
    "--table", "/tmp/a.csv",
    "--table-max-rows", "0",
    "--table-max-cols", "999",
  ];
  await main(argv, makeDeps(h));
  assert.deepEqual(h.calls.table[0], {
    args: { file: "/tmp/a.csv", sheet: "", maxRows: 1, maxCols: 200 },
  });
  // 也支持 --table= 和 --table-max-*= 形式
  const h2 = helpers();
  await main(
    ["--json", "--table=/tmp/x.csv", "--table-max-rows=5000", "--table-max-cols=5"],
    makeDeps(h2),
  );
  assert.deepEqual(h2.calls.table[0], {
    args: { file: "/tmp/x.csv", sheet: "", maxRows: 1000, maxCols: 5 },
  });
});

test("总报：未知参数（含表格参数坏值）exit 2，不调任何 builder", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildLedger = () => { throw new Error("不该调用 buildLedger"); };
  deps.buildMail = () => { throw new Error("不该调用 buildMail"); };
  deps.buildTable = () => { throw new Error("不该调用 buildTable"); };
  const result = await main(["--unknown"], deps);
  assert.equal(result.exitCode, 2);
  assert.equal(h.calls.ledger.length, 0);
  assert.equal(h.calls.mail.length, 0);
  assert.equal(h.calls.table.length, 0);
  assert.equal(h.logs.length, 0, "参数错误不应写 stdout");
  assert.match(h.errors.join("\n"), /未知参数/);
});

test("总报：--json 仍只有一条 stdout，JSON 含 tables 与 window.tableCount", async () => {
  const h = helpers();
  await main(
    ["--json", "--save", "--table", "/tmp/a.csv", "--table", "/tmp/b.xlsx"],
    makeDeps(h, { tables: [okTable("/tmp/a.csv"), okTable("/tmp/b.xlsx")] }),
  );
  assert.equal(h.logs.length, 1, "stdout 只能有一次 console.log");
  const data = parseSingleJsonOutput(h.logs);
  assert.ok(Array.isArray(data.tables));
  assert.equal(data.tables.length, 2);
  assert.equal(data.window.tableCount, 2);
  assert.equal(typeof data.markdown, "string");
  // --save 仍按账本日期命名
  const dir = join(h.homeDir, ".allbot", "dot", "reports");
  assert.equal(h.writes[0][0], join(dir, `${LEDGER_DATE}.md`));
  assert.equal(h.writes[1][0], join(dir, "daily-latest.md"));
});

// ---- R10：周报模式（--period week） ----

test("周报：--period week 标题为每周总报，window.days=7/period=week/起止日期正确", async () => {
  const h = helpers();
  const result = await main(["--json", "--period", "week"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.reportDate, LEDGER_DATE); // 窗口最后一天
  assert.equal(data.window.period, "week");
  assert.equal(data.window.days, 7);
  assert.equal(data.window.startDate, "2026-11-25");
  assert.equal(data.window.endDate, LEDGER_DATE);
  assert.match(data.markdown, /^# Charlie 每周总报（2026-11-25 ~ 2026-12-01）$/m);
  assert.equal(data.markdown.match(/^# /gm)?.length, 1, "周报仍只有一个 H1");
  // 账本/邮件/表格取数按 7 个完整自然日，与日报保持一致的逻辑。
  assert.deepEqual(h.calls.ledger[0][1], { days: 7, now: NOW, completeDays: true });
  assert.deepEqual(h.calls.mail[0], {
    args: { days: 7, since: "", before: "", accounts: [], limit: 50, bodyTop: 3 },
    now: NOW,
  });
});

test("周报：--period=week 等价，且忽略用户传入的 --days", async () => {
  const h = helpers();
  const result = await main(["--json", "--period=week", "--days", "3"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.window.days, 7, "周报固定 7 天，忽略 --days 3");
  assert.equal(data.window.period, "week");
  assert.equal(data.window.endDate, LEDGER_DATE);
  assert.equal(data.window.startDate, "2026-11-25");
  assert.deepEqual(h.calls.ledger[0][1], { days: 7, now: NOW, completeDays: true });
});

test("周报：跨月/跨年边界，reportDate=2026-01-02 时 start=2025-12-27", async () => {
  const h = helpers();
  const crossYearLedger = okLedger();
  crossYearLedger.data.reportDate = "2026-01-02";
  const result = await main(["--json", "--period", "week"], makeDeps(h, { ledger: crossYearLedger }));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.window.startDate, "2025-12-27");
  assert.equal(data.window.endDate, "2026-01-02");
  assert.match(data.markdown, /^# Charlie 每周总报（2025-12-27 ~ 2026-01-02）$/m);
});

test("周报 --save：写 week-<start>_<end>.md + weekly-latest.md，不写日报文件", async () => {
  const h = helpers();
  const result = await main(
    ["--json", "--period", "week", "--save"],
    makeDeps(h, { tables: [] }),
  );
  assert.equal(result.exitCode, 0);
  const dir = join(h.homeDir, ".allbot", "dot", "reports");
  assert.equal(h.writes.length, 2);
  assert.deepEqual(h.writes.map((w) => w[0]), [
    join(dir, `week-2026-11-25_${LEDGER_DATE}.md`),
    join(dir, "weekly-latest.md"),
  ]);
  assert.ok(!h.writes.some((w) => w[0].endsWith("daily-latest.md")), "周报不得写 daily-latest.md");
  assert.ok(!h.writes.some((w) => w[0] === join(dir, `${LEDGER_DATE}.md`)), "周报不得覆盖日报文件");
  assert.match(h.writes[0][1], /^# Charlie 每周总报（2026-11-25 ~ 2026-12-01）/);
  assert.equal(h.writes[0][2], "utf8");
  assert.match(h.errors.join("\n"), /已保存/);
  parseSingleJsonOutput(h.logs); // --json 单条输出仍成立
});

test("日报 --save：仍写 <reportDate>.md + daily-latest.md，不写周报文件", async () => {
  const h = helpers();
  const result = await main(["--json", "--period", "day", "--save"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  const dir = join(h.homeDir, ".allbot", "dot", "reports");
  assert.deepEqual(h.writes.map((w) => w[0]), [
    join(dir, `${LEDGER_DATE}.md`),
    join(dir, "daily-latest.md"),
  ]);
  assert.ok(!h.writes.some((w) => w[0].endsWith("weekly-latest.md")), "日报不得写 weekly-latest.md");
  assert.match(h.writes[0][1], /^# Charlie 每日总报（2026-12-01）/);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.window.period, "day");
  assert.equal(data.window.days, 1);
  assert.equal("startDate" in data.window, false, "日报 window 不含 startDate/endDate");
});

test("日报：--period day 与不写 --period 等价", async () => {
  const withFlag = helpers();
  const withoutFlag = helpers();
  const a = await main(["--json", "--period", "day"], makeDeps(withFlag));
  const b = await main(["--json"], makeDeps(withoutFlag));
  assert.equal(a.exitCode, 0);
  assert.equal(b.exitCode, 0);
  const da = parseSingleJsonOutput(withFlag.logs);
  const db = parseSingleJsonOutput(withoutFlag.logs);
  assert.deepEqual(da, db);
  assert.equal(da.window.period, "day");
  assert.match(da.markdown, /^# Charlie 每日总报（2026-12-01）/m);
});

test("参数错误：--period month exit 2，不调任何 builder，不写 stdout", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildLedger = () => { throw new Error("不该调用 buildLedger"); };
  deps.buildMail = () => { throw new Error("不该调用 buildMail"); };
  deps.buildTable = () => { throw new Error("不该调用 buildTable"); };
  for (const argv of [["--period", "month"], ["--period=month"]]) {
    const result = await main(["--json", ...argv], deps);
    assert.equal(result.exitCode, 2, `${argv.join(" ")} 应 exit 2`);
    assert.equal(h.calls.ledger.length, 0);
    assert.equal(h.calls.mail.length, 0);
    assert.equal(h.calls.table.length, 0);
    assert.equal(h.logs.length, 0, "参数错误不应写 stdout");
    assert.match(h.errors.join("\n"), /非法 period/);
  }
});

test("周报：邮件失败/表格失败不致命，账本、邮件、表格三段仍完整输出", async () => {
  const h = helpers();
  const result = await main(
    ["--json", "--period", "week", "--table", "/tmp/broken.csv"],
    makeDeps(h, { mail: failedMail(), tables: [failedTable("/tmp/broken.csv")] }),
  );
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.mail.ok, false);
  assert.equal(data.tables[0].ok, false);
  assert.match(data.markdown, /^# Charlie 每周总报（2026-11-25 ~ 2026-12-01）$/m);
  assert.match(data.markdown, /^## 任务与花费$/m);
  assert.match(data.markdown, /合计：done 3/);
  assert.match(data.markdown, /^### 失败账号$/m);
  assert.match(data.markdown, /^### 表格：broken\.csv$/m);
  assert.equal(data.markdown.match(/^# /gm)?.length, 1, "周报也只保留一个 H1");
});

// ---- 微信汇总接入（--wechat，全部用注入的假 buildWechat，不读真实微信库） ----

test("总报：不给 --wechat 不调 buildWechat，写明未包含微信，JSON wechat 为 null", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildWechat = () => { throw new Error("不该调用 buildWechat"); };
  const result = await main(["--json"], deps);
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.wechat.length, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.wechat, null);
  assert.equal(data.window.wechat.enabled, false);
  assert.match(data.markdown, /^## 微信$/m);
  assert.match(data.markdown, /本次未包含微信（--wechat 未给）/);
});

test("总报：--wechat 输出 ## 微信 段，会话名/消息数可见，位于邮件之后、表格之前，无第二个 H1", async () => {
  const h = helpers();
  const result = await main(["--json", "--wechat"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  const md = parseSingleJsonOutput(h.logs).markdown;
  assert.match(md, /^## 微信$/m);
  assert.match(md, /测试会话/);
  assert.match(md, /消息 2 条/);
  assert.ok(md.indexOf("## 邮件") < md.indexOf("## 微信"), "微信段在邮件之后");
  assert.ok(md.indexOf("## 微信") < md.indexOf("## 表格"), "微信段在表格之前");
  assert.equal(md.match(/^# /gm)?.length, 1, "总报只保留一个 H1（微信自带 H1 已去掉）");
  assert.doesNotMatch(md, /^# 微信汇总/m, "不得出现微信子报告自带的 H1");
});

test("总报：--wechat-max-chats/limit/snippet 夹取后传给 buildWechat，days 与 now 一致", async () => {
  const h = helpers();
  const argv = [
    "--json", "--wechat", "--days", "4",
    "--wechat-max-chats", "0", "--wechat-limit", "9999", "--wechat-snippet", "5",
  ];
  await main(argv, makeDeps(h));
  assert.deepEqual(h.calls.wechat[0], {
    args: {
      days: 4, since: "", until: "", chats: [],
      maxChats: 1, limit: 1000, snippet: 20,
      dbdecrypt: "", json: false, save: false,
    },
    now: NOW,
  });
  const data = parseSingleJsonOutput(h.logs);
  assert.deepEqual(data.window.wechat, { enabled: true, maxChats: 1, limit: 1000, snippet: 20 });

  // 也支持 --flag=value 形式，夹取上界
  const h2 = helpers();
  await main(
    ["--json", "--wechat", "--wechat-max-chats=99", "--wechat-limit=0", "--wechat-snippet=999"],
    makeDeps(h2),
  );
  assert.deepEqual(h2.calls.wechat[0].args, {
    days: 1, since: "", until: "", chats: [],
    maxChats: 50, limit: 1, snippet: 500,
    dbdecrypt: "", json: false, save: false,
  });
});

test("总报：微信抛异常不致命，exit 0，Markdown 写失败原因且账本/邮件段照常在", async () => {
  const h = helpers();
  const deps = makeDeps(h);
  deps.buildWechat = () => { throw new Error("微信 helper 启动失败"); };
  const result = await main(["--json", "--wechat"], deps);
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.wechat.ok, false);
  assert.match(data.wechat.error, /微信 helper 启动失败/);
  assert.match(data.markdown, /微信汇总失败：/);
  assert.match(data.markdown, /微信 helper 启动失败/);
  assert.match(data.markdown, /^## 任务与花费$/m);
  assert.match(data.markdown, /合计：done 3/);
  assert.match(data.markdown, /^## 邮件$/m);
  assert.match(h.errors.join("\n"), /微信汇总失败/);
  assert.equal(data.error, "", "微信失败不进 errors");
});

test("总报：微信返回 ok:false 不致命，exit 0，写明原因，不泄漏 errorCode 之外的细节", async () => {
  const h = helpers();
  const notOk = {
    ok: false, error: "窗口内没有可汇总的会话消息", errorCode: "no_chats",
    window: { since: "2026-12-01", until: "2026-12-02" }, chats: [],
    totals: { chats: 0, messages: 0, senders: 0 }, failures: [],
  };
  const result = await main(["--json", "--wechat"], makeDeps(h, { wechat: notOk }));
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.match(data.markdown, /微信汇总失败：no_chats：窗口内没有可汇总的会话消息/);
  assert.doesNotMatch(data.markdown, /Error:|at Object\.|node:internal/);
  assert.match(data.markdown, /^## 任务与花费$/m);
  assert.match(data.markdown, /^## 邮件$/m);
  assert.match(h.errors.join("\n"), /微信汇总失败/);
});

test("周报：--period week --wechat 传 days=7 给 buildWechat，标题仍是每周总报", async () => {
  const h = helpers();
  const result = await main(["--json", "--period", "week", "--wechat"], makeDeps(h));
  assert.equal(result.exitCode, 0);
  assert.equal(h.calls.wechat[0].args.days, 7);
  assert.equal(h.calls.wechat[0].now, NOW);
  const data = parseSingleJsonOutput(h.logs);
  assert.match(data.markdown, /^# Charlie 每周总报（2026-11-25 ~ 2026-12-01）$/m);
  assert.match(data.markdown, /^## 微信$/m);
  assert.equal(data.markdown.match(/^# /gm)?.length, 1);
  assert.equal(data.window.days, 7);
  assert.equal(data.window.wechat.enabled, true);
});
