/**
 * build/tools/wechat-digest.test.mjs —— 微信汇总工具的验收。
 *
 * 全部用假 reader，不启动 Python、不读真实微信库、不碰真实 home。
 * 钉住：默认窗口、Totals/Top5/最早最晚/摘要截断、--chat 过滤、
 * 参数夹取、部分/全部失败、--json 单条输出、--save 文件名、未知参数。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { main, parseArgv, buildWechatDigest, computeWindow, renderMarkdown } from "./wechat-digest.mjs";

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

function message(overrides = {}) {
  return {
    ts: 1764556800,
    time: "2026-12-01 10:00:00",
    sender: "wxid_a",
    sender_name: "Alice",
    text: "测试正文",
    is_me: false,
    ...overrides,
  };
}

function chat(name, messages, extra = {}) {
  return { name, wxid: `wxid_${name}`, count: messages.length, messages, ...extra };
}

function readerFrom(calls, out) {
  return (args) => {
    calls.push(args);
    return out;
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

test("默认窗口：昨天 00:00 → 今天 00:00，传给 reader 的 since/until 正确", () => {
  const win = computeWindow({ days: 1, now: NOW });
  assert.equal(win.since, "2026-12-01");
  assert.equal(win.until, "2026-12-02");
  assert.equal(win.reportDate, "2026-12-01");

  const h = helpers();
  buildWechatDigest({ args: parseArgv([]), now: NOW, runReader: readerFrom(h.calls, { ok: true, chats: [] }) });
  assert.deepEqual(findValues(h.calls[0], "--since"), ["2026-12-01"]);
  assert.deepEqual(findValues(h.calls[0], "--until"), ["2026-12-02"]);
});

test("--since/--until 显式覆盖窗口，优先于 --days", () => {
  const win = computeWindow({ days: 3, since: "2026-11-09", until: "2026-11-11", now: NOW });
  assert.equal(win.since, "2026-11-09");
  assert.equal(win.until, "2026-11-11");
  assert.equal(win.reportDate, "2026-11-10");
});

test("两个会话、多个发送者：totals、Top5、最早/最晚、摘要截断正确", async () => {
  const msgsA = [
    message({ ts: 1, time: "2026-12-01 10:00:00", sender: "a", sender_name: "Alice", text: "A".repeat(60) }),
    message({ ts: 2, time: "2026-12-01 10:01:00", sender: "b", sender_name: "Bob" }),
    message({ ts: 3, time: "2026-12-01 10:02:00", sender: "a", sender_name: "Alice", is_me: true }),
  ];
  const msgsB = [message({ ts: 4, time: "2026-12-01 11:00:00", sender: "c", sender_name: " Carol ", text: "B".repeat(100) })];
  const out = { ok: true, chats: [chat("甲", msgsA), chat("乙", msgsB)] };
  const h = helpers();
  const data = buildWechatDigest({ args: parseArgv(["--snippet", "20"]), now: NOW, runReader: readerFrom(h.calls, out) });
  assert.equal(data.ok, true);
  assert.deepEqual(data.totals, { chats: 2, messages: 4, senders: 3, truncatedChats: 0 });
  const a = data.chats.find((c) => c.name === "甲");
  assert.deepEqual(a.topSenders, [
    { name: "Alice", count: 2 },
    { name: "Bob", count: 1 },
  ]);
  assert.equal(a.earliest, "2026-12-01 10:00:00");
  assert.equal(a.latest, "2026-12-01 10:02:00");

  const result = await main(["--json", "--snippet", "20"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 0);
  const md = result.markdown;
  assert.match(md, /微信汇总（2026-12-01 ~ 2026-12-02）/);
  assert.match(md, /会话 2 个，消息 4 条，发送者 3 人/);
  assert.match(md, /发送者 Top5：Alice（2）、Bob（1）/);
  assert.ok(md.includes("A".repeat(20)) && !md.includes("A".repeat(21)), "摘要截断到 20 字");
  assert.match(md, /- 2026-12-01 10:02:00 我：/);
  assert.match(md, /Carol/);
  // JSON 保留完整正文，Markdown 不保留。
  const json = parseSingleJsonOutput(h.logs);
  assert.equal(json.chats[0].messages[0].text.length, 60);
  assert.ok(!md.includes("B".repeat(21)));
});

test("chat 带 truncated：totals.truncatedChats 计数与 Markdown 提示", async () => {
  const out = {
    ok: true,
    chats: [
      chat("甲", [message({ ts: 2, time: "2026-12-01 10:02:00" }), message({ ts: 1, time: "2026-12-01 10:01:00" })], { truncated: true }),
      chat("乙", [message({ ts: 3 })], { truncated: false }),
      chat("丙", [], { truncated: true }),
    ],
  };
  const h = helpers();
  const data = buildWechatDigest({ args: parseArgv(["--chat", "甲,乙,丙"]), now: NOW, runReader: readerFrom(h.calls, out) });
  assert.equal(data.totals.truncatedChats, 2);
  assert.equal(data.chats[0].truncated, true);
  assert.equal(data.chats[1].truncated, false);
  assert.equal(data.chats[2].truncated, true);

  const h2 = helpers();
  const result = await main(["--json", "--chat", "甲,乙,丙"], { ...h2, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 0);
  const md = result.markdown;
  assert.match(md, /消息 2 条，最早 2026-12-01 10:01:00，最晚 2026-12-01 10:02:00。\n（仅列窗口内最近 2 条，更早的未计入）/);
  assert.match(md, /消息 0 条，最早 无，最晚 无。\n（仅列窗口内最近 0 条，更早的未计入）/);
  const yiSection = md.split("## 乙")[1].split("## 丙")[0];
  assert.ok(!yiSection.includes("仅列窗口内最近"), "非 truncated 会话不应有提示");
});

test("未点名会话：窗口内 0 条的空会话不进汇总；全空时 ok=true 且提示没有新消息", async () => {
  const out = {
    ok: true,
    chats: [
      chat("甲", [message({ ts: 2 })]),
      chat("乙", []),
    ],
  };
  const h = helpers();
  const data = buildWechatDigest({ args: parseArgv([]), now: NOW, runReader: readerFrom(h.calls, out) });
  assert.equal(data.ok, true);
  assert.deepEqual(data.chats.map((c) => c.name), ["甲"]);
  assert.equal(data.totals.chats, 1);

  const empty = { ok: true, chats: [chat("乙", [])] };
  const h2 = helpers();
  const result = await main(["--json"], { ...h2, runReader: readerFrom([], empty), now: NOW });
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.ok, true);
  assert.equal(result.data.totals.messages, 0);
  assert.match(result.markdown, /窗口内没有新消息/);
});

test("--chat 可重复或逗号分隔，去重后传给 reader", () => {
  const h = helpers();
  const args = parseArgv(["--chat", "甲", "--chat", "乙,甲", "--chat", " 丙 "]);
  assert.deepEqual(args.chats, ["甲", "乙", "甲", "丙"]);
  buildWechatDigest({ args, now: NOW, runReader: readerFrom(h.calls, { ok: true, chats: [] }) });
  assert.deepEqual(findValues(h.calls[0], "--chat"), ["甲", "乙", "甲", "丙"]);
});

test("--max-chats/--limit 夹取并传给 reader，--snippet 也夹取", () => {
  const h = helpers();
  const args = parseArgv(["--max-chats", "999", "--limit", "0", "--snippet", "1", "--dbdecrypt", "D:/tmp/dec"]);
  assert.equal(args.maxChats, 50);
  assert.equal(args.limit, 1);
  assert.equal(args.snippet, 20);
  assert.equal(args.dbdecrypt, "D:/tmp/dec");
  buildWechatDigest({ args, now: NOW, runReader: readerFrom(h.calls, { ok: true, chats: [] }) });
  assert.deepEqual(findValues(h.calls[0], "--max-chats"), ["50"]);
  assert.deepEqual(findValues(h.calls[0], "--limit"), ["1"]);
  assert.deepEqual(findValues(h.calls[0], "--dbdecrypt"), ["D:/tmp/dec"]);
});

test("单会话失败：成功会话仍汇总，失败段出现在 Markdown，exit 0", async () => {
  const out = {
    ok: true,
    chats: [
      chat("甲", [message()]),
      { name: "乙", wxid: "wxid_乙", count: 0, error: "read_failed", message: "读取会话失败（RuntimeError）", messages: [] },
    ],
  };
  const h = helpers();
  const result = await main(["--json"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 0);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, true);
  assert.equal(data.totals.messages, 1);
  assert.equal(data.failures.length, 1);
  assert.match(result.markdown, /## 失败会话/);
  assert.match(result.markdown, /read_failed/);
});

test("全部失败：exit 1，Markdown 有错误段；无 chats 用 no_chats", async () => {
  const h = helpers();
  const out = { ok: false, error: "wxdb_missing", message: "找不到 wxdb.py", chats: [], totals: { chats: 0, messages: 0, senders: 0, truncatedChats: 0 } };
  const result = await main(["--json"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.match(result.markdown, /## 错误/);
  assert.match(result.markdown, /no_chats：窗口内没有可汇总的会话/);

  const h2 = helpers();
  const r2 = await main(["--json"], { ...h2, runReader: readerFrom([], { ok: true, chats: [] }), now: NOW });
  assert.equal(r2.exitCode, 1);
  assert.match(r2.markdown, /没有可汇总的会话消息/);
});

test("reader ok:false 且 chats 为空：errorCode=no_chats，Markdown 有说明", async () => {
  const h = helpers();
  const out = { ok: false, message: "没有可用会话", chats: [], totals: { chats: 0, messages: 0, senders: 0, truncatedChats: 0 } };
  const result = await main(["--json"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.equal(data.errorCode, "no_chats");
  assert.equal(data.error, "窗口内没有可汇总的会话");
  assert.match(result.markdown, /no_chats：窗口内没有可汇总的会话/);
});

test("reader ok:false 且每个 chat 都带 error：errorCode=chats_failed，exit 1", async () => {
  const h = helpers();
  const out = {
    ok: false,
    chats: [
      { name: "甲", error: "read_failed", message: "读取会话失败", messages: [] },
      { name: "乙", error: "chat_not_found", message: "找不到会话", messages: [] },
    ],
  };
  const result = await main(["--json"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 1);
  const data = parseSingleJsonOutput(h.logs);
  assert.equal(data.ok, false);
  assert.equal(data.errorCode, "chats_failed");
  assert.equal(data.error, "窗口内所有会话都读取失败");
  assert.match(result.markdown, /chats_failed：窗口内所有会话都读取失败/);
});

test("--json 单条 stdout；--save 写日期文件和 latest；写失败 exit 1", async () => {
  const h = helpers();
  const out = { ok: true, chats: [chat("甲", [message()])] };
  const result = await main(["--json", "--save"], { ...h, runReader: readerFrom([], out), now: NOW });
  assert.equal(result.exitCode, 0);
  parseSingleJsonOutput(h.logs);
  assert.ok(h.files.has(join("/fake/home", ".allbot", "dot", "reports", "wechat-2026-12-01.md")));
  assert.ok(h.files.has(join("/fake/home", ".allbot", "dot", "reports", "wechat-latest.md")));

  const h2 = helpers();
  h2.writeFileSync = () => { throw new Error("盘满了"); };
  const r2 = await main(["--json", "--save"], { ...h2, runReader: readerFrom([], out), now: NOW });
  assert.equal(r2.exitCode, 1);
  const data = parseSingleJsonOutput(h2.logs);
  assert.equal(data.ok, false);
  assert.match(data.error, /保存微信汇总失败/);
});

test("未知参数 exit 2，stdout 无输出", async () => {
  for (const argv of [["--wat"], ["--since"], ["--chat"]]) {
    const h = helpers();
    const result = await main(argv, { ...h, runReader: readerFrom([], { ok: true, chats: [] }), now: NOW });
    assert.equal(result.exitCode, 2);
    assert.equal(h.logs.length, 0);
    assert.equal(h.calls.length, 0);
    assert.equal(h.errors.length, 1);
  }
});

test("renderMarkdown 单独调用时保留标题与失败会话", () => {
  const data = buildWechatDigest({
    args: parseArgv([]),
    now: NOW,
    runReader: () => ({ ok: true, chats: [{ name: "甲", count: 0, error: "chat_not_found", message: "找不到会话", messages: [] }] }),
  });
  const md = renderMarkdown(data);
  assert.match(md, /微信汇总（2026-12-01 ~ 2026-12-02）/);
  assert.match(md, /读取失败：chat_not_found/);
});
