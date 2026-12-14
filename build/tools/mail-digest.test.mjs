/**
 * build/tools/mail-digest.test.mjs —— 邮件日报工具的验收。
 *
 * 全部用假 helper 输出，不启动 Python、不连邮箱、不碰真实 home。
 * 钉住：完整自然日窗口、多账号汇总与分组、部分/全部失败、账号内去重、
 * 未读/附件计数、read --peek 摘要、--json 单条输出、--save 文件名、未知参数。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main, parseArgv, buildMailDigest, computeWindow, defaultRunEmail } from "./mail-digest.mjs";

const NOW = new Date(2026, 11, 2, 15, 30, 0); // 本地 2026-12-02 15:30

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

function okAccounts(ids = ["a@example.com", "b@example.com"], hosts = {}) {
  return {
    ok: true,
    action: "accounts",
    accounts: ids.map((id) => ({ id, label: `${id} 邮箱`, address: id, imap_host: hosts[id] ?? "", default: id === ids[0] })),
  };
}

function mail(overrides = {}) {
  return {
    uid: "1",
    folder: "INBOX",
    subject: "测试邮件",
    from: ["Alice <alice@example.com>"],
    date: "Tue, 1 Dec 2026 10:00:00 +0800",
    seen: false,
    has_attachments: false,
    message_id: "<mid-1@example.com>",
    ...overrides,
  };
}

/** 按账号返回 list；read 统一回一个短正文。 */
function runEmailFrom(calls, { accounts = okAccounts(), lists = {}, reads = {} } = {}) {
  return (args) => {
    calls.push(args);
    if (args[0] === "accounts") return accounts;
    const action = args.find((a) => ["list", "read"].includes(a));
    const idx = args.indexOf("--account");
    const account = idx >= 0 ? args[idx + 1] : "";
    if (action === "list") return lists[account] ?? { ok: true, messages: [] };
    if (action === "read") {
      const uid = args[args.indexOf("--uid") + 1];
      return reads[`${account}:${uid}`] ?? { ok: true, body: "正文摘要测试" };
    }
    return { ok: false, error: "unexpected", message: "未知命令" };
  };
}

function findValues(args, flag) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) out.push(args[i + 1]);
  }
  return out;
}

function parseSingleJsonOutput(logs) {
  assert.equal(logs.length, 1, `--json stdout 只能有一条输出，实际 ${logs.length} 条`);
  return JSON.parse(logs[0]);
}

test("默认窗口：昨天 00:00 → 今天 00:00，传给 helper 的 since/before 正确", async () => {
  const win = computeWindow({ days: 1, now: NOW });
  assert.equal(win.since, "2026-12-01");
  assert.equal(win.before, "2026-12-02");
  assert.equal(win.reportDate, "2026-12-01");

  const calls = [];
  const runEmail = runEmailFrom(calls, { accounts: okAccounts(["a@example.com"]), lists: { "a@example.com": { ok: true, messages: [] } } });
  await buildMailDigest({ args: parseArgv([]), now: NOW, runEmail });
  const listCall = calls.find((args) => args.includes("list"));
  assert.deepEqual(findValues(listCall, "--since"), ["2026-12-01"]);
  assert.deepEqual(findValues(listCall, "--before"), ["2026-12-02"]);
  assert.ok(listCall.includes("--peek") === false);
});

test("--since/--before 显式覆盖窗口，优先于 --days", async () => {
  const win = computeWindow({ days: 3, since: "2026-01-01", before: "2026-01-31", now: NOW });
  assert.equal(win.since, "2026-01-01");
  assert.equal(win.before, "2026-01-31");
  assert.equal(win.reportDate, "2026-01-30"); // 窗口最后一天（本地日期）
});

test("多账号：两个账号都成功，输出按账号分组，总计正确", async () => {
  const lists = {
    "a@example.com": { ok: true, messages: [mail({ uid: "1" }), mail({ uid: "2", seen: true, has_attachments: true, message_id: "<mid-2>" })] },
    "b@example.com": { ok: true, messages: [mail({ uid: "1", message_id: "<mid-3>" })] },
  };
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, { lists });
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(data.ok, true);
  assert.equal(data.accounts.length, 2);
  assert.deepEqual(data.accounts.map((a) => a.id), ["a@example.com", "b@example.com"]);
  assert.equal(data.accounts[0].total, 2);
  assert.equal(data.accounts[0].unread, 1);
  assert.equal(data.accounts[0].attachments, 1);
  assert.equal(data.accounts[1].total, 1);
  assert.deepEqual(data.totals, { accounts: 2, mails: 3, unread: 2, attachments: 1, failedAccounts: 0 });
  assert.equal(data.failures.length, 0);
  assert.deepEqual([...new Set(data.messages.map((m) => m.account))], ["a@example.com", "b@example.com"]);
});

test("一个账号失败、一个成功：exit 0，失败账号出现在结果里", async () => {
  const h = helpers();
  const calls = h.calls;
  const runEmail = runEmailFrom(calls, {
    lists: {
      "a@example.com": { ok: false, error: "imap_connect_failed", message: "连 IMAP 失败（timeout）" },
      "b@example.com": { ok: true, messages: [mail()] },
    },
  });
  const result = await main(["--json", "--body-top", "0"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.totals.failedAccounts, 1);
  assert.equal(data.accounts.find((a) => a.id === "a@example.com").status, "error");
  assert.equal(data.failures[0].id, "a@example.com");
  assert.equal(data.failures[0].code, "imap_connect_failed");
  assert.match(result.markdown, /失败账号/);
  assert.match(result.markdown, /imap_connect_failed/);
});

test("所有账号失败：exit 1", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: false, error: "imap_connect_failed", message: "连 IMAP 失败" } },
  });
  const result = await main(["--json"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /所有邮箱账号都读取失败/);
  assert.equal(data.failures.length, 1);
});

test("没有配置任何账号：exit 1，JSON 带 ok:false 和中文错误", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, { accounts: { ok: true, accounts: [] } });
  const result = await main(["--json"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /未配置邮箱账号/);
});

test("同账号内重复 message_id 去重；无 message_id 用 folder+uid", async () => {
  const calls = [];
  const runEmail = runEmailFrom(calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: {
      "a@example.com": {
        ok: true,
        messages: [
          mail({ uid: "10", message_id: "<dup>" }),
          mail({ uid: "2", message_id: " <dup> " }), // 首尾空白也算重复
          mail({ uid: "1", message_id: "" }),
          mail({ uid: "1", message_id: "", folder: "Archive" }), // 不同 folder，不去重
          mail({ uid: "3", message_id: "" }),
        ],
      },
    },
  });
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(data.totals.mails, 4);
  assert.deepEqual(data.messages.map((m) => `${m.folder}:${m.uid}`), ["INBOX:10", "INBOX:1", "Archive:1", "INBOX:3"]);
});

test("跨账号不去重：同一 Message-ID 在两个账号各显示一次", async () => {
  const calls = [];
  const runEmail = runEmailFrom(calls, {
    lists: {
      "a@example.com": { ok: true, messages: [mail({ message_id: "<same>" })] },
      "b@example.com": { ok: true, messages: [mail({ message_id: "<same>" })] },
    },
  });
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(data.totals.mails, 2);
});

test("未读/附件计数正确，按日期倒序给前 N 封未读取正文摘要", async () => {
  const h = helpers();
  const old = mail({ uid: "1", message_id: "<old>", date: "Mon, 30 Nov 2026 10:00:00 +0800" });
  const newUnread = mail({ uid: "2", message_id: "<new>", date: "Tue, 1 Dec 2026 20:00:00 +0800", has_attachments: true });
  const read = mail({ uid: "3", message_id: "<read>", seen: true });
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [old, newUnread, read] } },
    reads: { "a@example.com:2": { ok: true, body: "这是最新未读的正文".repeat(50) } },
  });
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "1"]), now: NOW, runEmail });
  assert.equal(data.totals.unread, 2);
  assert.equal(data.totals.attachments, 1);

  const readCalls = h.calls.filter((args) => args.includes("read"));
  assert.equal(readCalls.length, 1, "只对前 N 封未读取正文");
  assert.equal(readCalls[0][readCalls[0].indexOf("--uid") + 1], "2", "按日期倒序取最新那封");
  assert.ok(readCalls[0].includes("--peek"), "read 必须带 --peek");
  assert.equal(data.messages.find((m) => m.uid === "2").snippet.length, 300);
  assert.equal(data.messages.find((m) => m.uid === "1").snippet, undefined, "未进前 N 的邮件不取正文");
  assert.ok(!data.messages.some((m) => "body" in m), "消息里不贴完整正文");
});

test("--body-top 0 不调 read；任何 read 都必须带 --peek", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [mail()] } },
  });
  await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(h.calls.filter((args) => args.includes("read")).length, 0);

  const h2 = helpers();
  const runEmail2 = runEmailFrom(h2.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [mail()] } },
  });
  await buildMailDigest({ args: parseArgv(["--body-top", "3"]), now: NOW, runEmail: runEmail2 });
  const readCalls = h2.calls.filter((args) => args.includes("read"));
  assert.equal(readCalls.length, 1);
  assert.ok(readCalls.every((args) => args.includes("--peek")));
  assert.equal(readCalls.some((args) => !args.includes("--peek")), false);
});

test("read 失败只记该条 snippet_error，不影响列表", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [mail()] } },
    reads: { "a@example.com:1": { ok: false, error: "imap_fetch_failed", message: "取正文失败" } },
  });
  const result = await main(["--json"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.totals.mails, 1);
  assert.match(data.messages[0].snippet_error, /imap_fetch_failed/);
  assert.equal(data.messages[0].snippet, undefined);
  assert.match(result.markdown, /摘要读取失败/);
});

test("--json stdout 只有一条 JSON；save 提示走 stderr", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [] } },
  });
  const result = await main(["--json", "--save"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 0);
  assert.equal(h.logs.length, 1, "stdout 只有一条 JSON");
  assert.equal(typeof parseSingleJsonOutput(h.logs).totals, "object");
  assert.ok(h.errors.some((e) => e.includes("已保存")), "提示走 stderr");
});

test("--save 文件名用窗口最后一天，写 mail-latest.md", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [mail()] } },
  });
  const result = await main(["--save", "--body-top", "0"], { ...h, runEmail, now: NOW });
  assert.equal(result.exitCode, 0);
  const reportDir = join(h.homeDir, ".allbot", "dot", "reports");
  const dated = join(reportDir, "mail-2026-12-01.md");
  const latest = join(reportDir, "mail-latest.md");
  assert.ok(h.files.has(dated), [...h.files.keys()].join(","));
  assert.ok(h.files.has(latest));
  assert.equal(h.files.get(dated), h.files.get(latest));
  assert.match(h.files.get(latest), /# 邮件日报（2026-12-01 → 2026-12-02）/);
  assert.doesNotMatch(h.files.get(latest), /这是未读邮件正文/);
});

test("显式窗口 --save 用 before 的前一天命名", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [] } },
  });
  await main(["--save", "--since", "2026-01-01", "--before", "2026-01-31"], { ...h, runEmail, now: NOW });
  assert.ok(h.files.has(join(h.homeDir, ".allbot", "dot", "reports", "mail-2026-01-30.md")));
  assert.match(h.files.get(join(h.homeDir, ".allbot", "dot", "reports", "mail-latest.md")), /2026-01-01 → 2026-01-31/);
});

test("--save 写失败：exit 1", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [] } },
  });
  const result = await main(["--json", "--save"], {
    ...h,
    runEmail,
    now: NOW,
    writeFileSync: () => { throw new Error("disk full"); },
  });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /disk full/);
});

test("--limit 夹在 1..100，并传给 helper", async () => {
  const calls = [];
  const runEmail = runEmailFrom(calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: true, messages: [] } },
  });
  for (const [raw, expected] of [["0", "1"], ["999", "100"], ["20", "20"]]) {
    calls.length = 0;
    await buildMailDigest({ args: parseArgv(["--limit", raw, "--body-top", "0"]), now: NOW, runEmail });
    const listCall = calls.find((args) => args.includes("list"));
    assert.deepEqual(findValues(listCall, "--limit"), [expected]);
  }
});

test("--account 可重复/逗号分隔，按账号过滤", async () => {
  const calls = [];
  const runEmail = runEmailFrom(calls, {
    lists: {
      "a@example.com": { ok: true, messages: [] },
      "b@example.com": { ok: true, messages: [] },
    },
  });
  const data = await buildMailDigest({
    args: parseArgv(["--account", "a@example.com,b@example.com", "--body-top", "0"]),
    now: NOW,
    runEmail,
  });
  assert.deepEqual(data.accounts.map((a) => a.id), ["a@example.com", "b@example.com"]);

  calls.length = 0;
  await buildMailDigest({ args: parseArgv(["--account", "a@example.com", "--body-top", "0"]), now: NOW, runEmail });
  assert.deepEqual(calls.filter((args) => args.includes("list")).length, 1);
  assert.deepEqual(findValues(calls.find((args) => args.includes("list")), "--account"), ["a@example.com"]);
});

test("helper ok:false 的错误码/消息带进账号错误，不抛栈", async () => {
  const calls = [];
  const runEmail = runEmailFrom(calls, {
    accounts: okAccounts(["a@example.com"]),
    lists: { "a@example.com": { ok: false, error: "imap_search_failed", message: "IMAP 搜索失败" } },
  });
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(data.ok, false);
  assert.equal(data.failures[0].code, "imap_search_failed");
  assert.equal(data.failures[0].message, "IMAP 搜索失败");
  assert.equal(data.accounts[0].error.code, "imap_search_failed");
});

test("未知参数 exit 2，不调用 helper", async () => {
  for (const argv of [["--bogus"], ["--days"], ["--account"]]) {
    const h = helpers();
    const runEmail = () => { throw new Error("不该调用 helper"); };
    const result = await main(argv, { ...h, runEmail, now: NOW });
    assert.equal(result.exitCode, 2, argv.join(" "));
    assert.equal(h.calls.length, 0);
    assert.equal(h.logs.length, 0);
  }
});

test("markdown 标题写窗口，包含总计/每账号一行汇总/需要你看/失败账号", async () => {
  const h = helpers();
  const runEmail = runEmailFrom(h.calls, {
    lists: {
      "a@example.com": { ok: true, messages: [mail({ has_attachments: true, message_id: "<m1>" })] },
      "b@example.com": { ok: false, error: "imap_connect_failed", message: "连接失败" },
    },
  });
  const result = await main(["--body-top", "0"], { ...h, runEmail, now: NOW });
  const md = result.markdown;
  assert.match(md, /# 邮件日报（2026-12-01 → 2026-12-02）/);
  assert.match(md, /账号 2 个，邮件 1 封（未读 1，带附件 1），失败账号 1 个/);
  assert.match(md, /\| 账号 \| 地址 \| 邮件 \| 未读 \| 带附件 \| 状态 \|/);
  assert.match(md, /## 需要你看/);
  assert.match(md, /有附件/);
  assert.match(md, /## 失败账号/);
  assert.match(md, /imap_connect_failed/);
});


// ── 2026-12-14 本批：日报自己的预算 argv、错误映射与一次重试 ──────────────────

test("defaultRunEmail：list/read 传 --budget-ms 117000（120s 外层），accounts 不传；deps 可注入", async () => {
  const seen = [];
  const fake = (python, argv, options) => {
    seen.push({ python, argv, options });
    return { status: 0, stdout: '{"ok":true,"accounts":[]}' };
  };
  const base = ["--account", "a@example.com", "list", "--limit", "5"];
  await defaultRunEmail(base, { action: "list", helperPath: "/fake/email.py", spawnSync: fake });
  assert.deepEqual(seen[0].argv, ["-I", "/fake/email.py", "--budget-ms", "117000", ...base]);
  assert.equal(seen[0].options.timeout, 120000);
  await defaultRunEmail(["accounts"], { action: "accounts", helperPath: "/fake/email.py", spawnSync: fake });
  assert.deepEqual(seen[1].argv, ["-I", "/fake/email.py", "accounts"]);
  await defaultRunEmail(["read", "--uid", "1"], { action: "read", helperPath: "/fake/email.py", timeoutMs: 4000, spawnSync: fake });
  assert.equal(seen[2].argv[3], "1000");
  assert.equal(seen[2].options.timeout, 4000);
});

test("defaultRunEmail：成功透传；退出码/坏输出/超时/启动失败四类错误码与文案，且不回显凭据", async () => {
  const base = ["--account", "a@example.com", "list"];
  const deps = { action: "list", helperPath: "/fake/email.py" };
  const good = { ok: true, action: "list", count: 0 };
  assert.deepEqual(
    await defaultRunEmail(base, { ...deps, spawnSync: () => ({ status: 0, stdout: JSON.stringify(good) }) }),
    good,
  );
  const failed = await defaultRunEmail(base, { ...deps, spawnSync: () => ({ status: 3, stdout: "" }) });
  assert.equal(failed.error, "helper_failed");
  assert.match(failed.message, /helper 退出码 3/);
  assert.match(failed.message, /a@example\.com/);
  assert.match(failed.message, /列邮件/);
  const noJson = await defaultRunEmail(base, { ...deps, spawnSync: () => ({ status: 0, stdout: "not json" }) });
  assert.equal(noJson.error, "bad_helper_output");
  assert.match(noJson.message, /没回 JSON/);
  const timeout = await defaultRunEmail(base, {
    ...deps,
    spawnSync: () => ({ error: Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null, signal: "SIGTERM" }),
  });
  assert.equal(timeout.error, "timeout");
  assert.match(timeout.message, /超过 120000 毫秒没结束/);
  assert.match(timeout.message, /a@example\.com/, "超时要说清哪个邮箱");
  const spawn = await defaultRunEmail(base, {
    ...deps,
    spawnSync: () => ({ error: Object.assign(new Error("ENOENT fake-password"), { code: "ENOENT" }) }),
  });
  assert.equal(spawn.error, "spawn_failed");
  assert.equal(spawn.message.includes("fake-password"), false);
  assert.match(spawn.message, /没启动起来/);
});

test("defaultRunEmail：spawnSync 抛错不回显原文；safeCall 的 catch 也不回显原文", async () => {
  const deps = { action: "list", helperPath: "/fake/email.py", spawnSync: () => { throw new Error("boom fake-password"); } };
  const out = await defaultRunEmail(["--account", "a@example.com", "list"], deps);
  assert.equal(out.error, "spawn_failed");
  assert.equal(out.message.includes("fake-password"), false);

  const calls = [];
  const runEmail = () => { calls.push(1); throw new Error("boom fake-password"); };
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  assert.equal(data.ok, false);
  assert.match(data.error, /邮箱 helper/);
  assert.equal(data.error.includes("fake-password"), false);
});

test("buildMailDigest：list/read 瞬时故障只重试一次，明确失败与 accounts 不重试", async () => {
  const seq = [];
  const lists = { "a@example.com": { ok: true, messages: [mail()] } };
  const runEmail = (args) => {
    seq.push(args);
    const action = args.includes("list") ? "list" : args.includes("read") ? "read" : "accounts";
    if (action === "accounts") return okAccounts(["a@example.com"]);
    if (action === "list") {
      return seq.filter((a) => a.includes("list")).length === 1
        ? { ok: false, error: "imap_io_error", message: "连接断" }
        : lists["a@example.com"];
    }
    return seq.filter((a) => a.includes("read")).length === 1
      ? { ok: false, error: "imap_timeout", message: "卡住" }
      : { ok: true, body: "摘要正文" };
  };
  const data = await buildMailDigest({ args: parseArgv(["--body-top", "1"]), now: NOW, runEmail });
  assert.equal(data.ok, true);
  assert.equal(seq.filter((a) => a.includes("list")).length, 2);
  assert.equal(seq.filter((a) => a.includes("read")).length, 2);
  assert.equal(seq.filter((a) => a[0] === "accounts").length, 1);
  assert.equal(data.messages[0].snippet, "摘要正文");
  assert.equal(data.messages[0].snippet_error, undefined);

  for (const error of ["imap_fetch_all_failed", "imap_fetch_failed", "imap_search_failed"]) {
    const seen = [];
    const failing = (args) => {
      seen.push(args);
      if (args[0] === "accounts") return okAccounts(["a@example.com"]);
      return { ok: false, error, message: "明确失败" };
    };
    const out = await buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail: failing });
    assert.equal(out.ok, false);
    assert.equal(seen.filter((a) => a.includes("list")).length, 1, `${error} 不重试`);
  }
});

test("多邮箱并行取信：慢邮箱悬着时其他邮箱的 list 已发出；失败写清邮箱名", async () => {
  const started = [];
  const resolvers = new Map();
  const ids = ["a@example.com", "b@example.com", "c@example.com"];
  const hosts = { "a@example.com": "imap-a", "b@example.com": "imap-b", "c@example.com": "imap-c" };
  const runEmail = (args) => {
    if (args[0] === "accounts") return okAccounts(ids, hosts);
    const action = args.includes("list") ? "list" : "read";
    const account = args[args.indexOf("--account") + 1];
    if (action === "list") {
      started.push(account);
      return new Promise((resolve) => resolvers.set(account, resolve));
    }
    return { ok: true, body: "摘要" };
  };

  const pending = buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  await new Promise((resolve) => setImmediate(resolve)); // 只让 accounts 的 await 让出一次
  assert.deepEqual(started, ["a@example.com", "b@example.com", "c@example.com"], "三个 list 都发出去了");

  resolvers.get("a@example.com")({ ok: true, messages: [mail({ uid: "1", message_id: "<a>" })] });
  resolvers.get("b@example.com")({ ok: true, messages: [] });
  resolvers.get("c@example.com")({
    ok: false,
    error: "imap_search_failed",
    message: "邮箱「c@example.com」列邮件：搜索失败",
  });

  const data = await pending;
  assert.equal(data.ok, true);
  assert.deepEqual(data.accounts.map((a) => a.id), ["a@example.com", "b@example.com", "c@example.com"], "顺序不变");
  assert.deepEqual(data.accounts.map((a) => a.status), ["ok", "ok", "error"]);
  assert.equal(data.failures.length, 1);
  assert.match(data.failures[0].message, /c@example\.com/);
});

test("默认运行：输出超过 8 MB 归 output_too_large，不误导成 helper 没启动", async () => {
  const out = await defaultRunEmail(["--account", "a@example.com", "list"], {
    action: "list",
    helperPath: "/fake/email.py",
    spawnSync: () => ({ error: Object.assign(new Error("spawn ENOBUFS"), { code: "ENOBUFS" }), status: null }),
  });
  assert.equal(out.error, "output_too_large");
  assert.match(out.message, /输出超过 8 MB/);
  assert.match(out.message, /a@example\.com/);
});

test("按 host 取信：同 host 串行不重叠，不同 host 并行有重叠（假 helper 记起止）", async () => {
  const rows = [];
  const releases = new Map();
  const hosts = { "a1@x": "imap-a", "a2@x": "imap-a", "b1@x": "imap-b" };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const runEmail = (args) => {
    if (args[0] === "accounts") return okAccounts(Object.keys(hosts), hosts);
    const account = args[args.indexOf("--account") + 1];
    if (!args.includes("list")) return { ok: true, body: "摘要" };
    const host = hosts[account];
    rows.push({ account, host, event: "start", at: Date.now() });
    return new Promise((resolve) => {
      releases.set(account, () => {
        rows.push({ account, host, event: "end", at: Date.now() });
        resolve({ ok: true, messages: [] });
      });
    });
  };

  const pending = buildMailDigest({ args: parseArgv(["--body-top", "0"]), now: NOW, runEmail });
  await tick();
  assert.deepEqual(rows.filter((r) => r.event === "start").map((r) => r.account), ["a1@x", "b1@x"], "同 host 的第二个不启动");

  releases.get("b1@x")(); // 另一个 host 先结束，同 host 的第二个仍不能启动
  await tick();
  assert.deepEqual(rows.filter((r) => r.event === "start").map((r) => r.account), ["a1@x", "b1@x"]);

  releases.get("a1@x")(); // 同 host 前一个结束，后一个才启动
  await tick();
  assert.deepEqual(rows.filter((r) => r.event === "start").map((r) => r.account), ["a1@x", "b1@x", "a2@x"]);
  releases.get("a2@x")();
  const data = await pending;
  assert.equal(data.ok, true);

  const span = (account) => {
    const start = rows.find((r) => r.account === account && r.event === "start").at;
    const end = rows.find((r) => r.account === account && r.event === "end").at;
    return [start, end];
  };
  const [a1s, a1e] = span("a1@x");
  const [a2s] = span("a2@x");
  const [b1s, b1e] = span("b1@x");
  assert.ok(a1e <= a2s, "同 host 区间不重叠");
  assert.ok(b1s >= a1s && b1e <= a1e, "不同 host 区间重叠");
});
