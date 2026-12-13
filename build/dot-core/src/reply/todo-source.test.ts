/**
 * src/reply/todo-source.test.ts —— 个人待办（D12）的判定、去重、完成、三态与工具。
 *
 * 全部纯函数 + 注入的假取数器 / 内存账本：不读真邮箱、真微信、真企微库、真飞书（约束 3）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { migrate, openLedger, upsertTodoItem, type LedgerDb } from "../ledger/index.ts";
import { estimateMessageTokens } from "../context/autocompact.ts";
import {
  collectPersonalTodos,
  createPersonalTodoToolRunner,
  dedupeCandidates,
  dedupeKeyOf,
  deriveTodoAnswer,
  emailThreadSubject,
  findDoneEvidence,
  judgeTodoRow,
  jaccard,
  normalizeCore,
  todoCaveatText,
  wecomLagDetail,
  type TodoCandidate,
  type TodoRawRow,
  type TodoSourceName,
  type EmailLikeRow,
  type WechatLikeRow,
  type WecomLikeRow,
  type FeishuLikeRow,
} from "./todo-source.ts";

function makeDb(): LedgerDb {
  const db = openLedger(":memory:");
  migrate(db);
  return db;
}

function row(text: string, extra: Partial<TodoRawRow> = {}): TodoRawRow {
  return {
    source: "wecom",
    sourceRef: "wecom:c1/1",
    threadKey: "wecom:c1",
    text,
    sender: "老板",
    occurredAt: "2026-12-11T02:00:00.000Z",
    ...extra,
  };
}

function cand(text: string, extra: Partial<TodoRawRow> = {}): TodoCandidate {
  const c = judgeTodoRow(row(text, extra));
  assert.ok(c !== null, `这条应当判成待办：${text}`);
  return c;
}

const LONG_ITEM = "麻烦你明天下午三点前把季度周报发我";

// ── 判定 8 条 ───────────────────────────────────────────────────────────────

test("T1：没有稳定 sourceRef 不算待办", () => {
  assert.equal(judgeTodoRow(row("麻烦你明天把周报发我", { sourceRef: "" })), null);
});

test("T2：不指向我（没有「请你/麻烦你/发我」这类词）不算待办", () => {
  assert.equal(judgeTodoRow(row("明天把周报发了")), null);
});

test("T3：没有动作不算待办", () => {
  assert.equal(judgeTodoRow(row("麻烦你明天到公司")), null);
});

test("T4：没有时限也没有交付物不算待办", () => {
  assert.equal(judgeTodoRow(row("麻烦你处理一下")), null);
});

test("T5：已完成/回执不算待办", () => {
  assert.equal(judgeTodoRow(row("麻烦你明天把周报发我，已完成")), null);
});

test("T6：问句与闲聊不算待办", () => {
  assert.equal(judgeTodoRow(row("麻烦你把这个处理一下？")), null, "问句（不含时限）排除");
  assert.equal(judgeTodoRow(row("在吗")), null, "闲聊排除");
});

test("正文含「失败」二字不是完成/回执标记，照样算待办", () => {
  const c = judgeTodoRow(row("麻烦你今天把失败日志发我"));
  assert.ok(c !== null);
  assert.equal(c.matched.action, "发");
  assert.equal(c.matched.due, "今天");
});

test("同一句既含请求又含「收到」→ 按 T5 排除", () => {
  assert.equal(judgeTodoRow(row("麻烦你明天把材料发我，收到请回复")), null);
});

// ── 去重 3 条 ───────────────────────────────────────────────────────────────

test("去重：同 sourceRef 只算一条", () => {
  const a = cand("麻烦你明天把周报发我");
  const b = cand("麻烦你明天把周报发我");
  const out = dedupeCandidates([a, b]);
  assert.equal(out.length, 1);
});

test("去重：跨来源同文合并成一条，出处都留着", () => {
  const a = cand("麻烦你明天把周报发我", { source: "email", sourceRef: "email:公司/INBOX/uid:1", threadKey: "email:周报" });
  const b = cand("麻烦你明天把周报发我", { source: "wecom", sourceRef: "wecom:c1/9", threadKey: "wecom:c1" });
  const out = dedupeCandidates([a, b]);
  assert.equal(out.length, 1);
  assert.deepEqual([...out[0]!.mergedRefs].sort(), ["email:公司/INBOX/uid:1", "wecom:c1/9"].sort());
});

test("去重：文本高度重合（Jaccard ≥ 0.8）也合并", () => {
  const a = cand(LONG_ITEM);
  const b = cand(LONG_ITEM.replace("发我", "发给我"));
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) >= 0.8, "这组样本要过 0.8");
  const out = dedupeCandidates([a, b]);
  assert.equal(out.length, 1);
});

test("R2-PERF-1：同前缀大量诱饵下，Jaccard ≥ 0.8 的两条仍能合并（倒排预筛不漏）", () => {
  const prefix = "麻烦你明天把材料发我";
  const h = (tag: string): string => createHash("sha256").update(tag).digest("hex");
  const decoys = Array.from({ length: 200 }, (_, i) =>
    cand(`${prefix} ${h(`decoy-${i}`)}`, { sourceRef: `wecom:c1/decoy-${i}` }),
  );
  const a = cand(`${prefix} ${h("target")}`, { sourceRef: "wecom:c1/target-a" });
  const b = cand(`${prefix} ${h("target")}发给我`, { sourceRef: "wecom:c1/target-b" });
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) >= 0.8, "样本要过 0.8");
  const out = dedupeCandidates([...decoys, a, b]);
  assert.equal(out.length, 201, "200 条诱饵保留，目标两条合并成一条");
  const merged = out.find((c) => c.mergedRefs.includes("wecom:c1/target-a"));
  assert.ok(merged !== undefined);
  assert.ok(merged.mergedRefs.includes("wecom:c1/target-b"));
});

test("R4-P1：bigram 集合几乎全同、4-gram 几乎不相交的星形反例仍要合并（两个方向都验）", () => {
  // 星形图的两条欧拉路径（中心 0、叶子 a..5）：bigram 集合几乎完全相同（J≈0.99），
  // 4-gram 集合几乎不相交。旧的 4-gram 预筛（0.75 缺失上界对 bigram 验算不成立）会
  // 漏掉这对；bigram 候选必须找到它们（07-r2 R4-P1 的回归）。
  const leaves = "abcdefghijklmnopqrstuvwxyz012345".split("");
  const e1 = leaves.map((m) => `0${m}`).join("");
  const e2 = "0" + leaves.slice().reverse().map((m) => `${m}0`).join("");
  const a = cand(`麻烦你明天把材料发我${e1}`, { sourceRef: "wecom:c1/star-a" });
  const b = cand(`麻烦你明天把材料发我${e2}`, { sourceRef: "wecom:c1/star-b" });
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) >= 0.9, `星形样本 J 要 ≥0.9`);
  assert.equal(dedupeCandidates([a, b]).length, 1, "顺序插入要合并");
  assert.equal(dedupeCandidates([b, a]).length, 1, "倒序插入也要合并");
});

// 直接构造 TodoCandidate（不走 judgeTodoRow）：k1 边界回归的样本是裸字母串，判不过六条规则，
// 但去重/完成判定的数学口径与真实数据一致（10-复核 2-1 的两个反例形状）。
function rawCand(text: string, sourceRef: string): TodoCandidate {
  return {
    source: "wecom",
    sourceRef,
    threadKey: "wecom:c1",
    text,
    sender: "老板",
    occurredAt: "2026-12-11T02:00:00.000Z",
    title: text.slice(0, 60),
    snippet: text.slice(0, 120),
    matched: { addressee: "你", action: "发", due: "明天" },
    dedupeKey: dedupeKeyOf(text),
    mergedRefs: [sourceRef],
    latestOccurredAt: "2026-12-11T02:00:00.000Z",
    status: "open",
  };
}

test("10-复核 2-1：|A| 是 9 的倍数、J 恰 0.8 的等长同桶对要合并（k1 整数化，两个方向都验）", () => {
  // (1-0.8)/(1+0.8) 的浮点值略小于 1/9：旧实现 floor(9×0.111…) + 1 = 1（应为 2），
  // 非共享 gram 又是桶内最稀有的（df=0 排最前），≥ 尺寸的候选被 gateShorter 全部跳过 → 漏合并。
  const a9a = rawCand("abcdefghij", "wecom:c1/fp-a9-a");
  const a9b = rawCand("abcdefghik", "wecom:c1/fp-a9-b"); // 只换末字：|A\B|=1=9/9，J=8/10=0.8
  assert.ok(Math.abs(jaccard(normalizeCore(a9a.text), normalizeCore(a9b.text)) - 0.8) < 1e-12, "a=9 样本 J 要恰 0.8");
  assert.equal(dedupeCandidates([a9a, a9b]).length, 1, "a=9 顺序插入要合并");
  assert.equal(dedupeCandidates([a9b, a9a]).length, 1, "a=9 倒序插入也要合并");
  const a18a = rawCand("abcdefghijklmnopqrs", "wecom:c1/fp-a18-a");
  const a18b = rawCand("abcdefghijklmnopqxy", "wecom:c1/fp-a18-b"); // 换末两字：|A\B|=2=18/9，J=16/20=0.8
  assert.ok(Math.abs(jaccard(normalizeCore(a18a.text), normalizeCore(a18b.text)) - 0.8) < 1e-12, "a=18 样本 J 要恰 0.8");
  assert.equal(dedupeCandidates([a18a, a18b]).length, 1, "a=18 顺序插入要合并");
  assert.equal(dedupeCandidates([a18b, a18a]).length, 1, "a=18 倒序插入也要合并");
});

test("10-复核 2-1：findDoneEvidence 跨线程 J 恰 0.8 的同尺寸证据不被 k1 门控漏掉", () => {
  // 证据行要含 DONE_RE：2026-12-13 起 ok 只当独立词，「qok」不再命中，改用中文完成词「搞定」
  // 收尾——core 仍以 abcd 开头、18 个 bigram 与请求共享 16 个（q搞/搞定 是两个新 gram），J=16/20=0.8，等长 → 恰好落在 k1 边界上。
  const item = rawCand("abcdefghijklmnopqrs", "wecom:c1/fp-item");
  const evidence = row("abcdefghijklmnopq搞定", { sourceRef: "wecom:dc9/fp-ev", threadKey: "wecom:dc9" });
  assert.ok(Math.abs(jaccard(normalizeCore(item.text), normalizeCore(evidence.text)) - 0.8) < 1e-12, "样本 J 要恰 0.8");
  const found = findDoneEvidence(item, [item, evidence]);
  assert.ok(found !== null, "J 恰 0.8 的同尺寸跨线程证据必须被找到");
  assert.equal(found.sourceRef, "wecom:dc9/fp-ev");
});

// ── 完成判定 4 条 ───────────────────────────────────────────────────────────

test("完成 E1：同线程里「请求原句 + 已完成」→ 判完成", () => {
  const item = cand("麻烦你明天把周报发我");
  const evidence = row("麻烦你明天把周报发我，已完成", { sourceRef: "wecom:c1/2" });
  const found = findDoneEvidence(item, [item, evidence]);
  assert.ok(found !== null);
  assert.equal(found.sourceRef, "wecom:c1/2");
});

test("完成 E2：跨线程里高度重合的「已完成」→ 判完成", () => {
  const item = cand(LONG_ITEM);
  const evidence = row(`${LONG_ITEM}，已完成`, { sourceRef: "feishu:oc_1/9", threadKey: "feishu:oc_1", source: "feishu" });
  const found = findDoneEvidence(item, [item, evidence]);
  assert.ok(found !== null);
  assert.equal(found.source, "feishu");
});

test("完成：没有证据就保持 open（短「周报已完成」重合不够不算证据）", () => {
  const item = cand("麻烦你明天把周报发我");
  const evidence = row("周报已完成", { sourceRef: "wecom:c1/2" });
  assert.equal(findDoneEvidence(item, [item, evidence]), null);
});

test("完成 ok 独立词：订单号/URL/base64 里的 ok 子串不算完成证据，独立 ok 才算（2026-12-13 修）", () => {
  const item = cand("麻烦你明天把周报发我");
  // 三种「ok 只是子串」的证据行：长前缀同线程（E1 路径，0.6 阈值）+ 订单号 + URL。
  for (const text of [
    "麻烦你明天把周报发我 订单号 Aok3f9 已下单",
    "麻烦你明天把周报发我 https://book.example.com/report",
    "麻烦你明天把周报发我 签名 base64xQok9z2w",
  ]) {
    const evidence = row(text, { sourceRef: "wecom:c1/2" });
    assert.equal(findDoneEvidence(item, [item, evidence]), null, `ok 子串不该关掉待办：${text}`);
  }
  // 独立的 ok（前后只有标点/空格/中文字）才算。
  for (const text of ["麻烦你明天把周报发我 ok", "麻烦你明天把周报发我，OK！", "麻烦你明天把周报发我 好的 ok 了"]) {
    const evidence = row(text, { sourceRef: "wecom:c1/3" });
    assert.ok(findDoneEvidence(item, [item, evidence]) !== null, `独立 ok 该算证据：${text}`);
  }
  // T5 侧同一口径：消息里只有 ok 子串时不排除候选，独立 ok 才排除。
  const withSub = judgeTodoRow(row("请你今天把发票报销单 Aok3f9 交给我"));
  assert.ok(withSub !== null, "ok 只是订单号子串时这条仍是待办候选");
  const standalone = judgeTodoRow(row("麻烦你把周报发我 ok"));
  assert.equal(standalone, null, "独立 ok 是回执，不算待办");
});

test("完成：账本里 done 的条目被重新提一次（更晚的出现）→ 重新 open", () => {
  const db = makeDb();
  const base = {
    source: "wecom",
    sourceRef: "wecom:c1/1",
    threadKey: "wecom:c1",
    title: "麻烦你明天把周报发我",
    snippet: "麻烦你明天把周报发我",
    sender: "老板",
    dedupeKey: dedupeKeyOf("麻烦你明天把周报发我"),
    mergedRefs: ["wecom:c1/1"],
  };
  const first = upsertTodoItem(db, {
    ...base,
    occurredAt: "2026-12-10T02:00:00.000Z",
    status: "done",
    doneAt: "2026-12-10T05:00:00.000Z",
  });
  assert.equal(first.row.status, "done");
  const again = upsertTodoItem(db, {
    ...base,
    occurredAt: "2026-12-11T02:00:00.000Z",
    status: "open",
    nowIso: "2026-12-11T03:00:00.000Z",
  });
  assert.equal(again.reopened, true);
  assert.equal(again.row.status, "open");
  const events = db.prepare("SELECT type FROM events WHERE type LIKE 'todo_item_%' ORDER BY seq").all() as Array<{
    type: string;
  }>;
  assert.deepEqual(events.map((e) => e.type), ["todo_item_opened", "todo_item_done", "todo_item_opened"]);
});

// ── 三态 4 条 ───────────────────────────────────────────────────────────────

const OK_SOURCES: Array<{ source: TodoSourceName; label: string; status: "ok" }> = [
  { source: "email", label: "邮箱", status: "ok" },
  { source: "wechat", label: "微信", status: "ok" },
  { source: "wecom", label: "企业微信", status: "ok" },
  { source: "feishu", label: "飞书", status: "ok" },
];

test("三态 none：四个来源都 ok 且一条没有 → 「本来没有」", () => {
  const d = deriveTodoAnswer({ sources: OK_SOURCES, open: [], done: [], windowDays: 7 });
  assert.equal(d.state, "none");
  assert.ok(d.answer.includes("最近 7 天没有你的待办"));
  assert.ok(d.answer.includes("四个来源都查过了"));
  assert.ok(d.answer.includes("日程和 alldot 自己的执行任务不算待办"));
});

test("三态 all_done：四个来源都 ok、有已完成 → 「都做完了」", () => {
  const item = { ...cand("麻烦你明天把周报发我"), status: "done" as const };
  const d = deriveTodoAnswer({ sources: OK_SOURCES, open: [], done: [item], windowDays: 7 });
  assert.equal(d.state, "all_done");
  assert.ok(d.answer.includes("都已经做完了"));
  assert.ok(d.answer.includes("四个来源都查过了"));
});

test("三态 remaining：有 open 就逐条列，来源没全查成时说明只是查到的部分", () => {
  const item = cand("麻烦你明天把周报发我");
  const d = deriveTodoAnswer({
    sources: [...OK_SOURCES.slice(0, 3), { source: "wechat", label: "微信", status: "timeout" }],
    open: [item],
    done: [],
    windowDays: 7,
  });
  assert.equal(d.state, "remaining");
  assert.ok(d.answer.includes("还剩 1 条个人待办"));
  assert.ok(d.answer.includes("微信（超时）没查成"));
  assert.ok(d.answer.includes("只是查到的部分"));
  assert.ok(!d.answer.includes("都完成了"), "没查全时不许说都完成");
});

test("三态 unknown：open=0 但来源没全 ok → 不许说「本来没有」或「都完成了」", () => {
  const d = deriveTodoAnswer({
    sources: [...OK_SOURCES.slice(0, 3), { source: "feishu", label: "飞书", status: "not_configured" }],
    open: [],
    done: [],
    windowDays: 7,
  });
  assert.equal(d.state, "unknown");
  assert.ok(d.answer.includes("飞书（没接上）没查成"));
  assert.ok(d.answer.includes("不能说『本来没有』或『都完成了』"));
});

const LAG_DETAIL = "快照滞后约 12 分钟，这之后的消息可能没看到";

test("三态：来源查成了但数据是旧快照（企微快照滞后）→ 不算失败，但回答里注明结论可能不全", () => {
  const lagging = OK_SOURCES.map((s) => (s.source === "wecom" ? { ...s, detail: LAG_DETAIL } : s));
  const none = deriveTodoAnswer({ sources: lagging, open: [], done: [], windowDays: 7 });
  assert.equal(none.state, "none", "滞后不是失败，不改三态");
  assert.ok(none.answer.includes(`企业微信：${LAG_DETAIL}`));
  assert.ok(none.answer.includes("结论可能不全"));
  const allDone = deriveTodoAnswer({
    sources: lagging,
    open: [],
    done: [{ ...cand("麻烦你明天把周报发我"), status: "done" }],
    windowDays: 7,
  });
  assert.equal(allDone.state, "all_done");
  assert.ok(allDone.answer.includes("结论可能不全"));
  const remaining = deriveTodoAnswer({ sources: lagging, open: [cand("麻烦你明天把周报发我")], done: [], windowDays: 7 });
  assert.ok(remaining.answer.includes("结论可能不全"));
  const fresh = deriveTodoAnswer({ sources: OK_SOURCES, open: [], done: [], windowDays: 7 });
  assert.ok(!fresh.answer.includes("结论可能不全"), "快照是新的就不多说这一句");
});

test("企微快照滞后的说明文字：不滞后不说话，滞后按分钟取整、至少 1 分钟", () => {
  assert.equal(wecomLagDetail(0), undefined);
  assert.equal(wecomLagDetail(-3), undefined);
  assert.equal(wecomLagDetail(Number.NaN), undefined);
  assert.equal(wecomLagDetail(30), "快照滞后约 1 分钟，这之后的消息可能没看到");
  assert.equal(wecomLagDetail(12 * 60), LAG_DETAIL);
});

test("收集器：取数成功时带的说明原样进来源结果，回答里跟着出现", async () => {
  const c = await collectPersonalTodos({
    email: async () => ({ ok: true, items: [] }),
    wecom: async () => ({ ok: true, items: [], detail: LAG_DETAIL }),
    feishu: async () => ({ ok: true, items: [] }),
    wechat: async () => ({ ok: true, items: [] }),
    windowDays: 7,
    now: () => new Date("2026-12-12T00:00:00Z"),
  });
  const wecom = c.sources.find((s) => s.source === "wecom");
  assert.equal(wecom?.status, "ok");
  assert.equal(wecom?.detail, LAG_DETAIL);
  assert.equal(c.state, "none");
  assert.ok(c.answer.includes("结论可能不全"), c.answer);
});

// ── 收集器：并行、每源状态、超时、工具护栏（补充） ─────────────────────────

test("收集器：四来源并行，状态如实（ok / not_configured / timeout / unparsed）", async () => {
  const c = await collectPersonalTodos({
    email: async () => ({
      ok: true,
      items: [
        { uid: "1", subject: "麻烦你明天把周报发我", from: ["老板"], date: "2026-12-11", accountLabel: "公司", folder: "INBOX" },
      ],
    }),
    wecom: async () => ({ ok: false, status: "not_configured", detail: "解密库不在" }),
    feishu: async () => ({ ok: false, status: "unparsed", detail: "结构认不出" }),
    wechat: () => new Promise(() => {}), // 永不回 → timeout
    timeouts: { wechat: 20 },
    windowDays: 7,
    now: () => new Date("2026-12-12T00:00:00Z"),
  });
  const status = Object.fromEntries(c.sources.map((s) => [s.source, s.status]));
  assert.deepEqual(status, { email: "ok", wechat: "timeout", wecom: "not_configured", feishu: "unparsed" });
  assert.equal(c.state, "remaining");
  assert.equal(c.open.length, 1);
  assert.ok(c.answer.includes("微信（超时"), c.answer);
  assert.ok(c.answer.includes("企业微信（没接上"), c.answer);
  assert.ok(c.answer.includes("飞书（查到了但认不出条目"), c.answer);
});

test("收集器：邮箱主题去掉 Re/回复前缀后当归一化线程键", () => {
  assert.equal(emailThreadSubject("Re: 周报"), "周报");
  assert.equal(emailThreadSubject("回复：Re: 周报"), "周报");
});

test("护栏点名句：来源全 ok → null；有非 ok → 点名", () => {
  assert.equal(todoCaveatText(null), null);
  assert.equal(todoCaveatText({ sources: [{ source: "微信", status: "ok" }] }), null);
  const text = todoCaveatText({ sources: [{ source: "微信", status: "timeout" }] });
  assert.ok(text !== null && text.includes("微信（超时）"));
});

test("待办工具：无参数、返回三态回答、lastCollection 每次 run 都刷新", async () => {
  let mode = "ok";
  const runner = createPersonalTodoToolRunner({
    email: async () => ({ ok: true, items: [] }),
    // bad 模式永不回 → 收集器按每源超时如实记 timeout（取数器自己不返回 timeout，超时归收集器管）
    wechat: () => (mode === "bad" ? new Promise(() => {}) : Promise.resolve({ ok: true, items: [] })),
    wecom: async () => ({ ok: true, items: [] }),
    feishu: async () => ({ ok: true, items: [] }),
    timeouts: { wechat: 20 },
  });
  assert.equal(runner.lastCollection(), null, "还没跑过就没有结果");
  const text = await runner.run("query_personal_todo", "{}");
  assert.ok(text.includes("没有你的待办"), text);
  assert.ok(runner.lastCollection() !== null);
  mode = "bad";
  await runner.run("query_personal_todo", "{}");
  const view = runner.lastCollection();
  assert.ok(view !== null && view.sources.some((s) => s.status === "timeout"), "每次 run 都要刷新成这次的结果");
});

// ── F4/L3：完成证据的时间先后 + 重复请求保留最新实例 ─────────────────────────

test("F4/L3：旧完成回执（早于请求）不能把新待办判成已完成；时间不明也不判完成", () => {
  const item = cand("麻烦你明天把周报发我", { occurredAt: "2026-12-12T10:00:00.000Z" });
  const oldEvidence = row("麻烦你明天把周报发我，已完成", {
    sourceRef: "wecom:c1/old",
    occurredAt: "2026-12-10T02:00:00.000Z",
  });
  assert.equal(findDoneEvidence(item, [item, oldEvidence]), null, "证据早于请求，不许判完成");
  const sameTime = row("麻烦你明天把周报发我，已完成", {
    sourceRef: "wecom:c1/same",
    occurredAt: "2026-12-12T10:00:00.000Z",
  });
  assert.ok(findDoneEvidence(item, [item, sameTime]) !== null, "同一时间（>=）可以判完成");
  const noTime = row("麻烦你明天把周报发我，已完成", { sourceRef: "wecom:c1/nt", occurredAt: "" });
  assert.equal(findDoneEvidence(item, [item, noTime]), null, "证据时间不明保守不判完成");
});

test("L3：相同文本重复提出 → 保留最新实例时间，旧回执不关掉新请求", () => {
  const first = cand("麻烦你明天把周报发我", {
    source: "email",
    sourceRef: "email:a",
    threadKey: "email:weekly",
    occurredAt: "2026-12-11T09:00:00.000Z",
  });
  const second = cand("麻烦你明天把周报发我", {
    source: "email",
    sourceRef: "email:b",
    threadKey: "email:weekly",
    occurredAt: "2026-12-12T09:00:00.000Z",
  });
  const merged = dedupeCandidates([first, second]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.latestOccurredAt, "2026-12-12T09:00:00.000Z", "最新实例时间不能丢");
  const oldDone: TodoRawRow = {
    source: "email",
    sourceRef: "email:old-done",
    threadKey: "email:weekly",
    text: "麻烦你明天把周报发我，已完成",
    sender: "老板",
    occurredAt: "2026-12-06T09:00:00.000Z",
  };
  assert.equal(findDoneEvidence(merged[0]!, [oldDone]), null, "旧证据早于最新请求，不判完成");
});

// ── CODE-02：旧 open 输入不能把 done 静默翻回 open ──────────────────────────

test("CODE-02/L3：已 done 遇到同一条旧 open 输入 → 保持 done、无 reopen 事件；更晚出现才 reopen", () => {
  const db = makeDb();
  const base = {
    source: "wecom",
    sourceRef: "wecom:c1/1",
    threadKey: "wecom:c1",
    title: "麻烦你明天把周报发我",
    snippet: "麻烦你明天把周报发我",
    sender: "老板",
    dedupeKey: dedupeKeyOf("麻烦你明天把周报发我"),
    mergedRefs: ["wecom:c1/1"],
  };
  upsertTodoItem(db, {
    ...base,
    occurredAt: "2026-12-10T02:00:00.000Z",
    status: "done",
    doneAt: "2026-12-10T05:00:00.000Z",
  });
  // 完成消息滑出窗口/被截断：下一轮传回同一条旧请求的 open。
  const again = upsertTodoItem(db, {
    ...base,
    occurredAt: "2026-12-10T02:00:00.000Z",
    status: "open",
    nowIso: "2026-12-11T03:00:00.000Z",
  });
  assert.equal(again.row.status, "done", "没有更晚的出现就必须保持 done");
  assert.equal(again.reopened, false);
  assert.equal(again.row.done_at, "2026-12-10T05:00:00.000Z", "完成时间不能丢");
  let events = db.prepare("SELECT type FROM events WHERE type LIKE 'todo_item_%' ORDER BY seq").all() as Array<{ type: string }>;
  assert.deepEqual(events.map((e) => e.type), ["todo_item_opened", "todo_item_done"], "不许有静默 reopen");

  const later = upsertTodoItem(db, {
    ...base,
    occurredAt: "2026-12-12T02:00:00.000Z",
    status: "open",
    nowIso: "2026-12-12T03:00:00.000Z",
  });
  assert.equal(later.reopened, true, "真正更晚的出现才 reopen");
  assert.equal(later.row.status, "open");
  events = db.prepare("SELECT type FROM events WHERE type LIKE 'todo_item_%' ORDER BY seq").all() as Array<{ type: string }>;
  assert.deepEqual(events.map((e) => e.type), ["todo_item_opened", "todo_item_done", "todo_item_opened"]);
});

// ── R2-CODE-02 / R2-L3：收集器级单一状态真源（回答、DB、事件三者一致） ─────────

function wecomRow(messageId: string, text: string, occurredAt: string): WecomLikeRow {
  return {
    messageId,
    conversationId: "c1",
    conversationName: "c1",
    sender: "老板",
    isSelf: false,
    sendTime: Math.floor(Date.parse(occurredAt) / 1000),
    text,
  };
}

function emptySources(): Pick<Parameters<typeof collectPersonalTodos>[0], "email" | "wechat" | "feishu"> {
  return {
    email: async () => ({ ok: true, items: [] }),
    wechat: async () => ({ ok: true, items: [] }),
    feishu: async () => ({ ok: true, items: [] }),
  };
}

test("R2-CODE-02/L3：第一轮 done、第二轮完成证据滑出窗口 → 回答与库都保持 done", async () => {
  const db = makeDb();
  const now = new Date("2026-12-12T12:00:00Z");
  const request = wecomRow("old", "麻烦你明天把周报发我", "2026-12-11T09:00:00Z");
  const done = wecomRow("done", "麻烦你明天把周报发我已完成", "2026-12-11T10:00:00Z");
  const first = await collectPersonalTodos({
    db,
    now: () => now,
    ...emptySources(),
    wecom: async () => ({ ok: true, items: [request, done] }),
  });
  assert.equal(first.state, "all_done", "第一轮有完成证据 → all_done");
  assert.equal(first.done.length, 1);

  // 第二轮：完成消息滑出窗口/被截掉，只剩同一条旧请求。
  const second = await collectPersonalTodos({
    db,
    now: () => now,
    ...emptySources(),
    wecom: async () => ({ ok: true, items: [request] }),
  });
  assert.equal(second.state, "all_done", "库里已是 done，回答不能又变回 remaining");
  assert.equal(second.open.length, 0);
  assert.equal(second.done.length, 1);
  assert.ok(second.answer.includes("都已经做完了"), second.answer);
  const stored = db.prepare("SELECT status FROM todo_items").get() as { status?: string };
  assert.equal(stored.status, "done", "数据库与回答保持一致");
});

test("R2-CODE-02/L3：新旧两个 ref 同时在窗口 → 按 latestOccurredAt 判 reopen，回答/库/事件一致", async () => {
  const db = makeDb();
  const now = new Date("2026-12-12T12:00:00Z");
  const oldRequest = wecomRow("old", "麻烦你明天把周报发我", "2026-12-10T09:00:00Z");
  const done = wecomRow("done", "麻烦你明天把周报发我已完成", "2026-12-10T10:00:00Z");
  const first = await collectPersonalTodos({
    db,
    now: () => now,
    ...emptySources(),
    wecom: async () => ({ ok: true, items: [oldRequest, done] }),
  });
  assert.equal(first.state, "all_done");

  // 第二轮：新旧两个引用同时在窗口、完成证据不在；主条目仍是最早那条，但 latest 是 12-12。
  const newRequest = wecomRow("new", "麻烦你明天把周报发我", "2026-12-12T09:00:00Z");
  const second = await collectPersonalTodos({
    db,
    now: () => now,
    ...emptySources(),
    wecom: async () => ({ ok: true, items: [oldRequest, newRequest] }),
  });
  assert.equal(second.state, "remaining", "更晚的重复提出必须 reopen");
  assert.equal(second.open.length, 1);
  assert.equal(second.done.length, 0);
  assert.ok(second.answer.includes("还剩 1 条个人待办"), second.answer);
  const stored = db.prepare("SELECT status FROM todo_items").get() as { status?: string };
  assert.equal(stored.status, "open", "数据库与回答一致（已 reopen）");
  const opened = db
    .prepare("SELECT payload_json FROM events WHERE type = 'todo_item_opened' ORDER BY seq")
    .all() as Array<{ payload_json?: string }>;
  const reopenedCount = opened.filter((e) => {
    try {
      return (JSON.parse(e.payload_json ?? "{}") as { reason?: string }).reason === "reopened";
    } catch {
      return false;
    }
  }).length;
  assert.equal(reopenedCount, 1, "reopen 事件恰好一次");
});

// ── PERF-1：上限形状的收集/落库耗时与工具回答收口 ───────────────────────────

test("PERF-1：1150 条上限形状 → 收集+落库 <2s，回答 ≤8000 字符/≤4000 估算 token，明说「其余 N 条」", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const text = (i: number): string => `${createHash("sha256").update(String(i)).digest("hex")} 麻烦你明天把材料发我`;
  const makeEmail = (start: number, count: number): EmailLikeRow[] =>
    Array.from({ length: count }, (_, j) => {
      const i = start + j;
      return { uid: String(i), subject: text(i), from: ["fake@example.invalid"], date: now.toISOString(), accountLabel: "fake", folder: "INBOX" };
    });
  const makeWechat = (start: number, count: number): WechatLikeRow[] =>
    Array.from({ length: count }, (_, j) => {
      const i = start + j;
      return { conversationName: `c${i % 5}`, sender: "fake", text: text(i), occurredAt: now.toISOString(), line: j + 1 };
    });
  const makeWecom = (start: number, count: number): WecomLikeRow[] =>
    Array.from({ length: count }, (_, j) => {
      const i = start + j;
      return { messageId: String(i), conversationId: `c${i % 10}`, conversationName: `c${i % 10}`, sender: "fake", isSelf: false, sendTime: Math.floor(now.getTime() / 1000), text: text(i) };
    });
  const makeFeishu = (start: number, count: number): FeishuLikeRow[] =>
    Array.from({ length: count }, (_, j) => {
      const i = start + j;
      return { chatId: `c${i % 10}`, chatName: `c${i % 10}`, messageId: String(i), sender: "fake", text: text(i), occurredAt: now.toISOString() };
    });

  const dir = mkdtempSync(join(tmpdir(), "dot-todo-perf-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  try {
    const t0 = performance.now();
    const c = await collectPersonalTodos({
      db,
      now: () => now,
      email: async () => ({ ok: true, items: makeEmail(0, 50) }),
      wechat: async () => ({ ok: true, items: makeWechat(50, 200) }),
      wecom: async () => ({ ok: true, items: makeWecom(250, 400) }),
      feishu: async () => ({ ok: true, items: makeFeishu(650, 500) }),
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(c.items.length, 1150, "条数不变：全部条目仍要保留");
    assert.equal(c.open.length, 1150);
    assert.ok(c.answer.length <= 8000, `工具回答要 ≤8000 字符，实际 ${c.answer.length}`);
    const tokens = estimateMessageTokens([{ role: "tool", content: c.answer }]);
    assert.ok(tokens <= 4000, `工具回答估算要 ≤4000 token，实际 ${tokens}`);
    assert.match(c.answer, /其余 \d+ 条/, `要明说其余多少条：${c.answer.slice(0, 200)}`);
    assert.ok(elapsedMs < 2000, `收集+落库要 <2s，实际 ${Math.round(elapsedMs)}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2-PERF-1：同前缀 1150 条（不互相合并）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const prefix = "麻烦你明天把材料发我";
  const text = (i: number): string => `${prefix} ${createHash("sha256").update(String(i)).digest("hex")}`;
  const email = (start: number, count: number): EmailLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      uid: String(start + j),
      subject: text(start + j),
      from: ["fake@example.invalid"],
      date: now.toISOString(),
      accountLabel: "fake",
      folder: "INBOX",
    }));
  const wechat = (start: number, count: number): WechatLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      conversationName: `c${(start + j) % 5}`,
      sender: "fake",
      text: text(start + j),
      occurredAt: now.toISOString(),
      line: j + 1,
    }));
  const wecom = (start: number, count: number): WecomLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      messageId: String(start + j),
      conversationId: `c${(start + j) % 10}`,
      conversationName: `c${(start + j) % 10}`,
      sender: "fake",
      isSelf: false,
      sendTime: Math.floor(now.getTime() / 1000),
      text: text(start + j),
    }));
  const feishu = (start: number, count: number): FeishuLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      chatId: `c${(start + j) % 10}`,
      chatName: `c${(start + j) % 10}`,
      messageId: String(start + j),
      sender: "fake",
      text: text(start + j),
      occurredAt: now.toISOString(),
    }));

  const dir = mkdtempSync(join(tmpdir(), "dot-todo-prefix-perf-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  try {
    const t0 = performance.now();
    const c = await collectPersonalTodos({
      db,
      now: () => now,
      email: async () => ({ ok: true, items: email(0, 50) }),
      wechat: async () => ({ ok: true, items: wechat(50, 200) }),
      wecom: async () => ({ ok: true, items: wecom(250, 400) }),
      feishu: async () => ({ ok: true, items: feishu(650, 500) }),
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(c.items.length, 1150, "同前缀但正文不同，不能互相合并");
    assert.ok(elapsedMs < 2000, `同前缀收集+落库要 <2s，实际 ${Math.round(elapsedMs)}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2-PERF-1：大量完成证据行（1150 open + 1000 done）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const openText = (i: number): string => `麻烦你明天把材料发我 ${createHash("sha256").update(`o${i}`).digest("hex")}`;
  const doneText = (i: number): string => `已完成 处理完成 ${createHash("sha256").update(`d${i}`).digest("hex")}`;
  const wechat = (count: number): WechatLikeRow[] =>
    Array.from({ length: count }, (_, i) => ({
      conversationName: `c${i % 5}`,
      sender: "fake",
      text: openText(i),
      occurredAt: now.toISOString(),
      line: i + 1,
    }));
  const wecomDone = (count: number): WecomLikeRow[] =>
    Array.from({ length: count }, (_, i) => ({
      messageId: `d${i}`,
      conversationId: `dc${i % 10}`,
      conversationName: `dc${i % 10}`,
      sender: "fake",
      isSelf: false,
      sendTime: Math.floor(now.getTime() / 1000),
      text: doneText(i),
    }));

  const dir = mkdtempSync(join(tmpdir(), "dot-todo-done-perf-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  try {
    const t0 = performance.now();
    const c = await collectPersonalTodos({
      db,
      now: () => now,
      ...emptySources(),
      wechat: async () => ({ ok: true, items: wechat(1150) }),
      wecom: async () => ({ ok: true, items: wecomDone(1000) }),
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(c.items.length, 1150, "1000 条完成证据行不应变成待办");
    assert.ok(elapsedMs < 2000, `大量完成证据下收集+落库要 <2s，实际 ${Math.round(elapsedMs)}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("05-r4 §4.2：长公共前缀+唯一单号（37 字/55 字前缀 × 1150 条）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  // base64url 滤掉 o/k 再取 12 位：字母表大（撞出 J≥0.8 的假重复少），且随机后缀里
  // 不可能出现 DONE_RE 的 "ok" 子串（不然 E1 会拿同线程另一条请求误当完成证据）。
  const sfx = (tag: string): string => createHash("sha256").update(tag).digest("base64url").replace(/[oOkK]/g, "").slice(0, 12);
  const p37 = "麻烦你明天下午三点前把第三季度的渠道复盘材料整理好发我和王总并抄送财务部门";
  const p55 = `${p37}留档编号归档备查审计追踪统一口径全程`;
  const text = (prefix: string, i: number): string => `${prefix}${sfx(`n${i}`)}`;
  const email = (prefix: string, start: number, count: number): EmailLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      uid: String(start + j),
      subject: text(prefix, start + j),
      from: ["fake@example.invalid"],
      date: now.toISOString(),
      accountLabel: "fake",
      folder: "INBOX",
    }));
  const wechat = (prefix: string, start: number, count: number): WechatLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      conversationName: `c${(start + j) % 5}`,
      sender: "fake",
      text: text(prefix, start + j),
      occurredAt: now.toISOString(),
      line: j + 1,
    }));
  const wecom = (prefix: string, start: number, count: number): WecomLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      messageId: String(start + j),
      conversationId: `c${(start + j) % 10}`,
      conversationName: `c${(start + j) % 10}`,
      sender: "fake",
      isSelf: false,
      sendTime: Math.floor(now.getTime() / 1000),
      text: text(prefix, start + j),
    }));
  const feishu = (prefix: string, start: number, count: number): FeishuLikeRow[] =>
    Array.from({ length: count }, (_, j) => ({
      chatId: `c${(start + j) % 10}`,
      chatName: `c${(start + j) % 10}`,
      messageId: String(start + j),
      sender: "fake",
      text: text(prefix, start + j),
      occurredAt: now.toISOString(),
    }));

  for (const [label, prefix, minItems] of [["37字前缀", p37, 1140], ["55字前缀", p55, 1100]] as const) {
    const dir = mkdtempSync(join(tmpdir(), `dot-todo-longprefix-${prefix.length}-`));
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    try {
      const t0 = performance.now();
      const c = await collectPersonalTodos({
        db,
        now: () => now,
        email: async () => ({ ok: true, items: email(prefix, 0, 50) }),
        wechat: async () => ({ ok: true, items: wechat(prefix, 50, 200) }),
        wecom: async () => ({ ok: true, items: wecom(prefix, 250, 400) }),
        feishu: async () => ({ ok: true, items: feishu(prefix, 650, 500) }),
      });
      const elapsedMs = performance.now() - t0;
      // 55 字前缀下个别 base64url 后缀仍可能随机撞到 J≥0.8（那是判定本身的语义，不是漏保护），
      // 所以这里只兜下限；37 字前缀实测一条不合并。
      assert.ok(c.items.length >= minItems, `${label}：保留条数 ${c.items.length} 不应低于 ${minItems}`);
      assert.ok(elapsedMs < 2000, `${label}：收集+落库要 <2s，实际 ${Math.round(elapsedMs)}ms`);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("05-r4 §4.2：长公共前缀的完成证据行（1150 open + 1150 done 同前缀）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  // 后缀滤掉 o/k：DONE_RE 含 "ok"，随机后缀里撞出 ok 子串的行会被 E1 当成同线程完成
  // 证据（长前缀下两条不同请求 J≈0.69 ≥ 0.6），把 open 误关——这是夹具要避开的坑。
  const sfx = (tag: string): string => createHash("sha256").update(tag).digest("base64url").replace(/[oOkK]/g, "").slice(0, 12);
  const p55 = "麻烦你明天下午三点前把第三季度的渠道复盘材料整理好发我和王总并抄送财务部门留档编号归档备查审计追踪统一口径全程";
  const openText = (i: number): string => `${p55}${sfx(`o${i}`)}`;
  const doneText = (i: number): string => `已完成 处理完成 ${p55}${sfx(`d${i}`)}`;
  const wechat = (count: number): WechatLikeRow[] =>
    Array.from({ length: count }, (_, i) => ({
      conversationName: `c${i % 5}`,
      sender: "fake",
      text: openText(i),
      occurredAt: now.toISOString(),
      line: i + 1,
    }));
  const wecomDone = (count: number): WecomLikeRow[] =>
    Array.from({ length: count }, (_, i) => ({
      messageId: `d${i}`,
      conversationId: `dc${i % 10}`,
      conversationName: `dc${i % 10}`,
      sender: "fake",
      isSelf: false,
      sendTime: Math.floor(now.getTime() / 1000),
      text: doneText(i),
    }));

  const dir = mkdtempSync(join(tmpdir(), "dot-todo-longprefix-done-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  try {
    const t0 = performance.now();
    const c = await collectPersonalTodos({
      db,
      now: () => now,
      ...emptySources(),
      wechat: async () => ({ ok: true, items: wechat(1150) }),
      wecom: async () => ({ ok: true, items: wecomDone(1150) }),
    });
    const elapsedMs = performance.now() - t0;
    // 后缀滤掉 o/k 后没有任何 open 被完成证据误关；条数下限兜的是 1150² 规模下
    // 随机后缀撞出 J≥0.8 的合法合并（实测约 3 条）。
    assert.ok(c.open.length + c.done.length >= 1140, `open 不该被长前缀完成证据整批误关：open=${c.open.length} done=${c.done.length}`);
    assert.ok(elapsedMs < 2000, `长前缀完成证据下收集+落库要 <2s，实际 ${Math.round(elapsedMs)}ms`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2-PERF-1：出处单条限长、来源 detail 限长、第一条也受字符预算", () => {
  const item = cand("麻烦你明天把周报发我");
  item.mergedRefs = Array.from({ length: 10 }, (_, i) => `email:acct/INBOX/uid:${"x".repeat(400)}${i}`);
  const longDetail = "超长说明".repeat(500);
  const out = deriveTodoAnswer({
    sources: [{ source: "email", label: "邮箱", status: "ok", detail: longDetail }],
    open: [item],
    done: [],
    windowDays: 7,
  });
  assert.ok(out.answer.length <= 8000, `回答总长要有界：${out.answer.length}`);
  assert.ok(!out.answer.includes("x".repeat(200)), "出处单条要限长");
  assert.ok(!out.answer.includes("超长说明".repeat(100)), "来源 detail 要限长");
});
