/**
 * build/tools/feishu-ws-reply.test.mjs —— 直答多轮上下文的验收（D13，非 AC 增强项）。
 *
 * 钉住六件事：
 * 1. 同一会话按轮拼接「问/答」，旧的在前；
 * 2. DOT_REPLY_HISTORY_TURNS=0（或 turns:0）关闭，什么都不记；
 * 3. 超过总长上限从最旧一轮开始丢；
 * 4. 只存用户原话与直答正文（拼出来每行都是「问：/答：」，没有工具原文）；
 * 5. 群聊不累积；
 * 6. 超过会话上限按最近使用淘汰最旧的（LRU）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  appendHistoryTurn,
  buildFallbackNoticeText,
  historyContext,
  REPLY_HISTORY_DEFAULT_TURNS,
  REPLY_HISTORY_MAX_CHATS,
  restoreHistory,
  serializeHistory,
  stripMarkdownForFeishu,
} from "./feishu-ws-reply.mjs";

test("单聊：按轮拼接，旧的在前", () => {
  const store = new Map();
  appendHistoryTurn(store, "oc_1", "p2p", "今天有什么日程", "今天 10 点开会。");
  appendHistoryTurn(store, "oc_1", "p2p", "明天呢", "明天没安排。");

  const text = historyContext(store, "oc_1");
  assert.ok(text.includes("问：今天有什么日程"));
  assert.ok(text.includes("答：今天 10 点开会。"));
  assert.ok(text.includes("问：明天呢"));
  assert.ok(text.includes("答：明天没安排。"));
  assert.ok(
    text.indexOf("今天有什么日程") < text.indexOf("明天呢"),
    "旧的在前",
  );
});

test("DOT_REPLY_HISTORY_TURNS=0 关闭：不记也不拼", () => {
  const store = new Map();
  const env = { DOT_REPLY_HISTORY_TURNS: "0" };
  assert.equal(appendHistoryTurn(store, "oc_1", "p2p", "问", "答", { env }), false);
  assert.equal(store.size, 0);
  assert.equal(historyContext(store, "oc_1", { env }), "");
  // turns:0 直接覆盖也一样
  appendHistoryTurn(store, "oc_1", "p2p", "问", "答");
  assert.equal(historyContext(store, "oc_1", { turns: 0 }), "");
});

test("超过总长上限：从最旧一轮开始丢，长度不超上限", () => {
  const store = new Map();
  const long = "很".repeat(300);
  appendHistoryTurn(store, "oc_1", "p2p", `旧问题${long}`, `旧回答${long}`);
  appendHistoryTurn(store, "oc_1", "p2p", "新问题", "新回答");

  const text = historyContext(store, "oc_1", { maxChars: 200 });
  assert.ok(text.length <= 200, `长度要收敛：${text.length}`);
  assert.ok(text.includes("新问题"), "最新一轮必须保留");
  assert.equal(text.includes("旧问题"), false, "最旧一轮先丢");
});

test("只存用户原话与直答正文：拼出来每行都是「问：/答：」", () => {
  const store = new Map();
  appendHistoryTurn(store, "oc_1", "p2p", "邮箱里有几封新邮件", "3 封。");
  const text = historyContext(store, "oc_1");
  const body = text.split("\n").slice(1); // 第一行是表头
  assert.ok(body.length > 0);
  for (const line of body) {
    assert.ok(line.startsWith("问：") || line.startsWith("答："), `不该混进别的行：${line}`);
  }
  assert.equal(text.includes("tool"), false, "工具原始输出不进历史");
});

test("群聊不累积：group 类型既不记也拼不出上下文", () => {
  const store = new Map();
  assert.equal(appendHistoryTurn(store, "oc_group", "group", "问", "答"), false);
  assert.equal(store.size, 0);
  assert.equal(historyContext(store, "oc_group"), "");
});

test("会话超过 200 个：按最近使用淘汰最旧的", () => {
  const store = new Map();
  for (let i = 0; i < REPLY_HISTORY_MAX_CHATS + 1; i += 1) {
    appendHistoryTurn(store, `oc_${i}`, "p2p", `问 ${i}`, `答 ${i}`);
  }
  assert.equal(store.size, REPLY_HISTORY_MAX_CHATS);
  assert.equal(store.has("oc_0"), false, "最旧的会话被淘汰");
  assert.equal(store.has(`oc_${REPLY_HISTORY_MAX_CHATS}`), true, "最新的还在");

  // 用过的会话不会被当成最旧：摸一下 oc_1 再塞一个新会话，淘汰的应是 oc_2。
  historyContext(store, "oc_1");
  appendHistoryTurn(store, "oc_new", "p2p", "问", "答");
  assert.equal(store.has("oc_1"), true, "刚用过的不淘汰");
  assert.equal(store.has("oc_2"), false);
});

test("AC2：默认保留至少 12 轮；序列化/恢复只留用户原话与直答正文", () => {
  assert.ok(REPLY_HISTORY_DEFAULT_TURNS >= 12, `默认至少 12 轮：${REPLY_HISTORY_DEFAULT_TURNS}`);
  const store = new Map();
  for (let i = 1; i <= 15; i += 1) {
    appendHistoryTurn(store, "oc_1", "p2p", `问 ${i}`, `答 ${i}`, { env: {} });
  }
  const kept = store.get("oc_1");
  assert.equal(kept.length, 12, "默认保留 12 轮");
  const text = historyContext(store, "oc_1", { env: {} });
  assert.equal(text.includes("问：问 3"), false, "最旧的 3 轮已丢");
  assert.ok(text.includes("问：问 4"));
  assert.ok(text.includes("问：问 15"));

  // 序列化：只含 chatId 与 turns 的 { user, reply }；恢复后内容一致。
  const payload = serializeHistory(store, { env: {} });
  assert.deepEqual(Object.keys(payload).sort(), ["chats", "version"]);
  assert.deepEqual(Object.keys(payload.chats[0]).sort(), ["chatId", "turns"]);
  for (const turn of payload.chats[0].turns) {
    assert.deepEqual(Object.keys(turn).sort(), ["reply", "user"]);
  }
  const restored = restoreHistory(JSON.parse(JSON.stringify(payload)), { env: {} });
  assert.equal(restored.get("oc_1").length, 12);
  assert.deepEqual(restored.get("oc_1"), kept);
  // turns=0 时序列化返回 null（不落盘），恢复回空 Map。
  assert.equal(serializeHistory(store, { env: { DOT_REPLY_HISTORY_TURNS: "0" } }), null);
  assert.equal(restoreHistory(payload, { env: { DOT_REPLY_HISTORY_TURNS: "0" } }).size, 0);
  // 坏结构当空。
  assert.equal(restoreHistory(null, { env: {} }).size, 0);
  assert.equal(restoreHistory({ chats: "bad" }, { env: {} }).size, 0);
});

// ── D12 失败说明：点名哪些来源没查成（旧文案保持不变）──────────────────────────

test("失败说明：桥没给来源 → 只有基础说明（老文案不变）", () => {
  const text = buildFallbackNoticeText(undefined, undefined, undefined);
  assert.equal(text, "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。");
});

test("失败说明：点名没查成的工具，有试过清单就补一句", () => {
  const text = buildFallbackNoticeText(["日程"], ["日程", "待办"], undefined);
  assert.ok(text.startsWith("这次查询没成功，所以没有可靠结果"), text);
  assert.ok(text.includes("没查成的是：日程（这次试过：日程、待办）。"), text);

  const onlyFailed = buildFallbackNoticeText(["邮箱"], undefined, undefined);
  assert.ok(onlyFailed.includes("没查成的是：邮箱。"), onlyFailed);
  assert.ok(!onlyFailed.includes("这次试过"), "没有试过清单就不编");
});

test("失败说明：个人待办来源逐家点名状态，ok 的不提", () => {
  const text = buildFallbackNoticeText(
    undefined,
    undefined,
    [
      { source: "邮箱", status: "ok" },
      { source: "微信", status: "timeout", detail: "30 秒没回" },
      { source: "飞书", status: "not_configured" },
    ],
  );
  assert.ok(text.includes("个人待办来源里没查成：微信（超时：30 秒没回）、飞书（没接上）。"), text);
  assert.ok(!text.includes("邮箱（"), "查成了的来源不点名");
  const allOk = buildFallbackNoticeText(undefined, undefined, [{ source: "邮箱", status: "ok" }]);
  assert.equal(allOk, "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。", "全 ok 不加点名行");
});

// F3（07-r1 功能审查阻断）：日程工具的真实失败前缀是「日程取不到：…」（feishu-schedule.ts），
// 必须被 isToolFailureText 识别，并一路走到失败说明里点名「日程」。
test("F3：日程真实失败前缀「日程取不到」被识别，失败说明点名日程", async () => {
  const { isToolFailureText } = await import("../dot-core/src/reply/index.ts");
  const real = "日程取不到：参数不是合法 JSON。";
  assert.equal(isToolFailureText(real), true, "生产前缀必须被识别");
  const text = buildFallbackNoticeText(["日程"], ["日程"], undefined);
  assert.ok(text.includes("没查成的是：日程"), text);
});

// F1（03-r1 正确性阻断）：新增 partial 状态在飞书失败说明里单独成句，不进「没查成」。
test("F1-a：只有 partial 来源 → 单独成句，不出现英文原词，也不进没查成行", () => {
  const text = buildFallbackNoticeText(undefined, undefined, [
    { source: "微信", status: "partial", detail: "读了 5 个会话，其中 1 个没读成" },
  ]);
  assert.ok(
    text.includes("个人待办来源里只读到一部分：微信（只读到一部分：读了 5 个会话，其中 1 个没读成）。"),
    text,
  );
  assert.equal(text.includes("个人待办来源里没查成："), false, text);
  assert.equal(text.includes("partial"), false, text);
});

test("F1-b：partial 与传统失败混排 → 两行都在，旧行字面与改动前逐字相同", () => {
  const text = buildFallbackNoticeText(undefined, undefined, [
    { source: "邮箱", status: "timeout", detail: "30 秒没回" },
    { source: "微信", status: "partial", detail: "读了 5 个会话，其中 1 个没读成" },
  ]);
  assert.ok(text.includes("个人待办来源里没查成：邮箱（超时：30 秒没回）。"), text);
  assert.ok(
    text.includes("个人待办来源里只读到一部分：微信（只读到一部分：读了 5 个会话，其中 1 个没读成）。"),
    text,
  );
  assert.ok(text.indexOf("没查成：") < text.indexOf("只读到一部分："), "两行按先失败后 partial 的顺序");
});

test("F1-c：无 partial 的回归 → 旧五值整段文本与改动前逐字相等（AC8）", () => {
  const text = buildFallbackNoticeText(undefined, undefined, [
    { source: "邮箱", status: "ok" },
    { source: "微信", status: "timeout", detail: "20 秒没回" },
    { source: "企业微信", status: "not_configured" },
    { source: "飞书", status: "failed" },
    { source: "日程", status: "unparsed" },
  ]);
  assert.equal(
    text,
    "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。\n" +
      "个人待办来源里没查成：微信（超时：20 秒没回）、企业微信（没接上）、飞书（查询失败）、日程（查到了但认不出条目）。",
  );
  const allOk = buildFallbackNoticeText(undefined, undefined, [{ source: "邮箱", status: "ok" }]);
  assert.equal(allOk, "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。", "全 ok 只有基础说明");
});


test("stripMarkdownForFeishu：星号/下划线粗体/反引号/标题/列表符清掉，字不变（2026-12-15 08:12 真机）", () => {
  const src = [
    "企微这边我能看到的是本地解密快照，**滞后约 67 分钟**（快照覆盖到 12-15 07:00）。",
    "`live/base.db` 里共 __30.7 万__ 条消息。",
    "## 概况",
    "- 第一条",
    "  * 第二条",
  ].join("\n");
  const out = stripMarkdownForFeishu(src);
  assert.equal(out.includes("**"), false);
  assert.equal(out.includes("__"), false);
  assert.equal(out.includes("`"), false);
  assert.equal(out.includes("##"), false);
  assert.match(out, /滞后约 67 分钟/);
  assert.match(out, /live\/base\.db/);
  assert.match(out, /30\.7 万/);
  assert.match(out, /^概况$/m);
  assert.match(out, /^· 第一条$/m);
  assert.match(out, /^  · 第二条$/m, "列表符换成「· 」，缩进保留");
  assert.equal(stripMarkdownForFeishu(null), "");
  assert.equal(stripMarkdownForFeishu("已经干净的句子"), "已经干净的句子");
});
