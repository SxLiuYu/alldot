/**
 * src/reply/todo-source.test.ts —— 个人待办（D12）的判定、去重、完成、三态与工具。
 *
 * 全部纯函数 + 注入的假取数器 / 内存账本：不读真邮箱、真微信、真企微库、真飞书（约束 3）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { migrate, openLedger, upsertTodoItem, type LedgerDb } from "../ledger/index.ts";
import { estimateMessageTokens } from "../context/autocompact.ts";
import type { McpHttpClient } from "../mcp/client.ts";
import { fetchWechatRecentMessages } from "./wechat-query.ts";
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
  TODO_RULES_MAX_BYTES,
  type TodoCandidate,
  type TodoCollection,
  type TodoRawRow,
  type TodoSourceName,
  type TodoSourceStatus,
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

test("同一句既含请求又含客套词「收到」→ 保留请求（只认硬完成词才排除，K3）", () => {
  const c = judgeTodoRow(row("麻烦你明天把材料发我，收到请回复"));
  assert.ok(c !== null, "客套词与完整请求同句时仍是待办候选");
  assert.deepEqual(c.matched, { addressee: "麻烦你", action: "发", due: "明天" });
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
  // 非共享 gram 又是桶内最稀有的（df=0 排最前），旧实现的尺寸门控把 ≥|A| 的候选整段跳过 → 漏合并。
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
  // 证据行要含硬完成词：2026-12-13 起 ok 只当独立客套词、不算硬完成，改用中文完成词「搞定」
  // 收尾——core 仍以 abcd 开头、18 个 bigram 与请求共享 16 个（q搞/搞定 是两个新 gram），J=16/20=0.8，等长 → 恰好落在 k1 边界上。
  const item = rawCand("abcdefghijklmnopqrs", "wecom:c1/fp-item");
  const evidence = row("abcdefghijklmnopq搞定", { sourceRef: "wecom:dc9/fp-ev", threadKey: "wecom:dc9" });
  assert.ok(Math.abs(jaccard(normalizeCore(item.text), normalizeCore(evidence.text)) - 0.8) < 1e-12, "样本 J 要恰 0.8");
  const found = findDoneEvidence(item, [item, evidence]);
  assert.ok(found !== null, "J 恰 0.8 的同尺寸跨线程证据必须被找到");
  assert.equal(found.sourceRef, "wecom:dc9/fp-ev");
});

// ── 组合前缀探针（设计包 §6.2）的无损性回归 ─────────────────────────────────
// 探针只换候选生成，验算/合并/阈值全不动。下面几条钉住「换生成方式没漏掉该合并的对」。

test("探针无损：等长 a=45 与更短 b=40（J≈0.89）两个插入方向都合并", () => {
  // 旧实现里更短的候选要走「门控尾段」，深位置的对只有扫到靠后的 pick 才到得了；
  // 新探针按缺失上界 + 稀有池分组，两个方向都要找到（J ≥ 0.8 且长度比 ≥ 0.8）。
  const base = "abcdefghijklmnopqrstuvwxyz0123456789xcvbnmasdf"; // 46 字、45 个互不相同的 bigram
  const a = rawCand(base, "wecom:c1/a45");
  const b = rawCand(base.slice(0, 41), "wecom:c1/b40"); // 41 字 → 40 个 bigram（B ⊂ A）
  const j = jaccard(normalizeCore(a.text), normalizeCore(b.text));
  assert.ok(j >= 0.8 && j < 0.9, `样本 J 要落在 [0.8, 0.9)：实际 ${j}`);
  assert.equal(dedupeCandidates([a, b]).length, 1, "长在前、短在后要合并");
  assert.equal(dedupeCandidates([b, a]).length, 1, "短在前、长在后也要合并");
});

test("探针不改阈值：同线程 J≈0.75 命中（E1 0.6），跨线程 J≈0.75 不命中（E2 0.8）", () => {
  // 同一条证据行只换 threadKey：探针的 0.8 上界与同线程独立全扫的 0.6 阈值都不许被抬高或降低。
  const item = cand("麻烦你明天把周报发我");
  const sameThread = row("麻烦你明天把周报发我，已完成", { sourceRef: "wecom:c1/th" });
  const crossThread = row("麻烦你明天把周报发我，已完成", { sourceRef: "wecom:dc9/th", threadKey: "wecom:dc9" });
  const j = jaccard(normalizeCore(item.text), normalizeCore(sameThread.text));
  assert.ok(j >= 0.6 && j < 0.8, `样本 J 要落在 [0.6, 0.8)：实际 ${j}`);
  assert.ok(findDoneEvidence(item, [item, sameThread]) !== null, "同线程 0.6 阈值要命中");
  assert.equal(findDoneEvidence(item, [item, crossThread]), null, "跨线程 0.8 阈值不许被降到 0.6");
});

test("探针主条目选择：多候选同时满足 J≥0.8 时取输入插入序最小的一条（设计包 §6.3）", () => {
  // A 与 B 互不过 0.8（各自成为一条），C 同时命中两者：新规则取**先插入**的那条，
  // 旧规则取「稀有度序第一个命中 pick 内 postings 插入序」。这里把新规则钉死。
  const a = rawCand("abcdefghijklmnopqrst", "wecom:c1/multi-a");
  const b = rawCand("abcdefghijklmnopqxyz", "wecom:c1/multi-b");
  const c = rawCand("abcdefghijklmnopq", "wecom:c1/multi-c");
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) < 0.8, "A 与 B 必须各自成条");
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(c.text)) >= 0.8, "C 要同时命中 A");
  assert.ok(jaccard(normalizeCore(b.text), normalizeCore(c.text)) >= 0.8, "C 要同时命中 B");

  const firstB = dedupeCandidates([b, a, c]);
  assert.equal(firstB.length, 2, "A、B 两条，C 并进其中一条");
  const mergedB = firstB.find((x) => x.mergedRefs.includes("wecom:c1/multi-c"));
  assert.ok(mergedB !== undefined);
  assert.equal(mergedB.text, b.text, "先插入的是 B：主条目就是 B");
  assert.deepEqual([...mergedB.mergedRefs].sort(), ["wecom:c1/multi-b", "wecom:c1/multi-c"].sort());

  const firstA = dedupeCandidates([a, b, c]);
  assert.equal(firstA.length, 2);
  const mergedA = firstA.find((x) => x.mergedRefs.includes("wecom:c1/multi-c"));
  assert.ok(mergedA !== undefined);
  assert.equal(mergedA.text, a.text, "先插入的是 A：主条目就是 A");
});

test("探针幸存者与同线程全扫重叠：命中只算一次、仍按原行序取最早", () => {
  // 同一批证据行里，一条跨线程（J 恰 0.8，走探针）一条同线程（0.6 阈值，探针与全扫都会碰它）：
  // `checked` 去重后仍按原行序返回第一条命中。
  const item = rawCand("abcdefghijklmnopqrs", "wecom:c1/overlap-item");
  const cross = row("abcdefghijklmnopq搞定", { sourceRef: "wecom:dc9/overlap-cross", threadKey: "wecom:dc9" });
  const same = row("abcdefghijklmnopqrs已完成", { sourceRef: "wecom:c1/overlap-same" });
  const forward = findDoneEvidence(item, [cross, same]);
  assert.ok(forward !== null, "两条证据都命中时不能返回 null");
  assert.equal(forward.sourceRef, "wecom:dc9/overlap-cross", "按原行序取最早（cross 在前）");
  const backward = findDoneEvidence(item, [same, cross]);
  assert.ok(backward !== null);
  assert.equal(backward.sourceRef, "wecom:c1/overlap-same", "按原行序取最早（same 在前）");
});

test("探针稀有池：高频 gram 出池、稀有池不够分组时补足，真配对仍合并", () => {
  // 桶里 9 条诱饵 + B 让公共前缀 gram 的 df 远高于 ⌈N/2⌉（被排除出池），A 只有 2 个稀有 gram
  // 在池里、不够 groupCount → 按稀有度补足；补足进来的高频组是唯一能连上 B 的组。
  const P = "abcdefghijklmnopq"; // 17 字 → 16 个 bigram
  const decoys = Array.from({ length: 9 }, (_, i) =>
    rawCand(`abcdefghijklmnop${String(i)}${String(i)}`, `wecom:c1/hf-decoy-${i}`),
  );
  const b = rawCand(`${P}xy`, "wecom:c1/hf-b");
  const a = rawCand(`${P}rs`, "wecom:c1/hf-a");
  const x = rawCand("abcdstrs", "wecom:c1/hf-x"); // 只带 rs，给 rs 一个 df=1 的来源
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) >= 0.8, "A 与 B 的样本要过 0.8");
  const out = dedupeCandidates([...decoys, x, b, a]);
  assert.equal(out.length, 11, "9 条诱饵 + X + B；A 要并进 B");
  const merged = out.find((c) => c.mergedRefs.includes("wecom:c1/hf-a"));
  assert.ok(merged !== undefined);
  assert.ok(merged.mergedRefs.includes("wecom:c1/hf-b"));
});

test("探针稀有池为空：全部 gram 都高频时退化成 width=1 仍不漏", () => {
  // 桶里 6 条长诱饵让 A 的每个 gram 的 df 都 > ⌈N/2⌉：稀有池为空 → poolSize 退到 groupCount、
  // width=1，逐 gram 扫 postings。B 与 A 共享 18/19 个 gram（只靠高频 gram 连上）仍要合并。
  const base = "abcdefghijklmnopqrst"; // 20 字 → 19 个 bigram
  const decoys = Array.from({ length: 6 }, (_, i) =>
    rawCand(`${base}${createHash("sha256").update(`hf2-${i}`).digest("hex")}`, `wecom:c1/hf2-decoy-${i}`),
  );
  const b = rawCand("abcdefghijklmnopqrsu", "wecom:c1/hf2-b"); // 只换末字：共享 18 个
  const a = rawCand(base, "wecom:c1/hf2-a");
  assert.ok(jaccard(normalizeCore(a.text), normalizeCore(b.text)) >= 0.8, "A 与 B 的样本要过 0.8");
  const out = dedupeCandidates([...decoys, b, a]);
  assert.equal(out.length, 7, "6 条诱饵 + 合并后的一条");
  const merged = out.find((c) => c.mergedRefs.includes("wecom:c1/hf2-a"));
  assert.ok(merged !== undefined, "A 不能被漏掉");
  assert.ok(merged.mergedRefs.includes("wecom:c1/hf2-b"));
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

test("完成 ok 子串与客套：ok 子串不算证据；独立 ok 出现在完整请求句里也不再当完成证据（K3/K8-2）", () => {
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
  // 独立 ok 出现在完整请求句里不再当完成证据（K3/K8-2）：客套混句能成为候选，但不能自证完成。
  for (const text of ["麻烦你明天把周报发我 ok", "麻烦你明天把周报发我，OK！", "麻烦你明天把周报发我 好的 ok 了"]) {
    const evidence = row(text, { sourceRef: "wecom:c1/3" });
    assert.equal(findDoneEvidence(item, [item, evidence]), null, `客套混句不能自证完成：${text}`);
  }
  // T5 侧同一口径：消息里只有 ok 子串时不排除候选。
  const withSub = judgeTodoRow(row("请你今天把发票报销单 Aok3f9 交给我"));
  assert.ok(withSub !== null, "ok 只是订单号子串时这条仍是待办候选");
  // 客套混句带完整请求信号时成为候选（只认硬完成词才排除）。
  const standalone = judgeTodoRow(row("麻烦你把周报发我 ok"));
  assert.ok(standalone !== null, "客套词与完整请求同句时保留请求（K3）");
  assert.deepEqual(standalone.matched, { addressee: "麻烦你", action: "报", due: "周报" });
});

// ── K3/K8-2：客套混句可成为候选，但不能自证完成 ─────────────────────────────

test("K3：客套词与完整请求同句 → 均为候选，判定词齐全", () => {
  const cases: Array<[string, { addressee: string; action: string; due: string }]> = [
    ["好的，麻烦你明天把周报发我", { addressee: "麻烦你", action: "报", due: "明天" }],
    ["麻烦你明天把材料发我，收到请回复", { addressee: "麻烦你", action: "发", due: "明天" }],
    ["麻烦你把周报发我 ok", { addressee: "麻烦你", action: "报", due: "周报" }],
  ];
  for (const [text, matched] of cases) {
    const c = judgeTodoRow(row(text));
    assert.ok(c !== null, `客套混句应成为候选：${text}`);
    assert.deepEqual(c.matched, matched, `判定词要齐全：${text}`);
  }
});

test("K3：纯客套回复不算待办（客套回复不算待办，不回退）", () => {
  for (const text of ["好的", "收到", "谢谢", "辛苦了", "ok"]) {
    assert.equal(judgeTodoRow(row(text)), null, `纯客套不能算待办：${text}`);
  }
});

test("K3/K8-2：客套候选 + 更晚的纯客套同线程消息 → 不能被当完成证据（仍 open）", () => {
  const item = cand("好的，麻烦你明天把周报发我", { sourceRef: "wecom:c1/1", occurredAt: "2026-12-11T02:00:00.000Z" });
  const replies = ["好的", "收到", "好的好的"].map((t, i) =>
    row(t, { sourceRef: `wecom:c1/r${i}`, occurredAt: "2026-12-11T03:00:00.000Z" }),
  );
  assert.equal(findDoneEvidence(item, [item, ...replies]), null, "纯客套不能自证完成");
});

test("K3/K8-2 端到端：同文客套混句在企微与飞书各一条 → 只成一条 open，纯客套不关它", async () => {
  const c = await collectPersonalTodos({
    email: async () => ({ ok: true, items: [] }),
    wechat: async () => ({ ok: true, items: [] }),
    wecom: async () => ({
      ok: true,
      items: [
        {
          messageId: "1",
          conversationId: "c1",
          conversationName: "项目群",
          sender: "老板",
          isSelf: false,
          sendTime: Date.parse("2026-12-11T02:00:00.000Z") / 1000,
          text: "好的，麻烦你明天把周报发我",
        },
      ],
    }),
    feishu: async () => ({
      ok: true,
      items: [
        {
          chatId: "oc_1",
          chatName: "项目群",
          messageId: "9",
          sender: "老板",
          text: "好的，麻烦你明天把周报发我",
          occurredAt: "2026-12-11T03:00:00.000Z",
        },
      ],
    }),
    windowDays: 7,
    now: () => new Date("2026-12-12T00:00:00.000Z"),
  });
  assert.equal(c.items.length, 1, "两条同文只算一条");
  assert.equal(c.open.length, 1, "仍是一条 open 待办");
  assert.equal(c.done.length, 0, "客套混句不能自证完成");
  assert.equal(c.state, "remaining");
  assert.equal(c.items[0]!.doneEvidence, undefined, "没有完成证据");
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
  assert.ok(d.answer.includes("日程和执行任务不算待办"));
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

test("三态 remaining + 非 ok + done>0：清单后补「另外已确认完成 2 条」（S2）", () => {
  const d = deriveTodoAnswer({
    sources: [...OK_SOURCES.slice(0, 3), { source: "wechat", label: "微信", status: "timeout" }],
    open: [cand("麻烦你明天把周报发我")],
    done: [cand("麻烦你明天把材料发我"), cand("麻烦你明天把合同发我")],
    windowDays: 7,
  });
  assert.equal(d.state, "remaining");
  assert.ok(d.answer.includes("还剩 1 条个人待办"), d.answer);
  assert.ok(d.answer.includes("微信（超时）没查成"), d.answer);
  assert.ok(d.answer.includes("只是查到的部分"), d.answer);
  assert.ok(d.answer.includes("另外已确认完成 2 条"), d.answer);
  assert.ok(!d.answer.includes("都完成了"), "有来源没查成时不许说都完成");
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
  assert.ok(!d.answer.includes("已确认完成"), "0 条不提完成数");
});

test("三态 unknown + done=2：带上「已确认完成 2 条」与三件事（K2）", () => {
  const d = deriveTodoAnswer({
    sources: [...OK_SOURCES.slice(0, 3), { source: "feishu", label: "飞书", status: "not_configured" }],
    open: [],
    done: [cand("麻烦你明天把周报发我"), cand("麻烦你明天把材料发我")],
    windowDays: 7,
  });
  assert.equal(d.state, "unknown");
  assert.ok(d.answer.includes("飞书（没接上）没查成"), d.answer);
  assert.ok(d.answer.includes("已确认完成 2 条"), d.answer);
  assert.ok(d.answer.includes("剩下的事项可能不全"), d.answer);
  assert.ok(d.answer.includes("不能说『本来没有』或『都完成了』"), d.answer);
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
  assert.ok(view !== null && view.sources.some((s) => s.source === "微信"), "reply 视图的 source 是中文 label（护栏兜底句点名可直接用）");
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

/**
 * 墙钟用例的固定跑法（设计包 §6.4）：每个形状跑 3 次、取最小样本与阈值比。
 * 阈值不动（2000ms）；语义断言每次都跑（不只最快那次）；每次新建临时目录与 SQLite，
 * migrate 在计时外（与改动前的写法一致）。取最小值的理由：估计没有额外 CPU 争抢时的
 * 实现成本——它只压掉背景负载这个放大器，不能代替实现优化（探针本身在 §6.2）。
 * 失败信息列出 3 个原始耗时，便于区分「持续慢」与「瞬时负载」。
 */
const PERF_RUNS = 3;
const PERF_LIMIT_MS = 2000;

interface PerfRun {
  dir: string;
  db: LedgerDb;
  collect: () => Promise<TodoCollection>;
  check: (c: TodoCollection) => void;
}

async function perfCollect(label: string, makeRun: () => PerfRun): Promise<void> {
  const samples: number[] = [];
  for (let i = 0; i < PERF_RUNS; i += 1) {
    const { dir, db, collect, check } = makeRun();
    try {
      const t0 = performance.now();
      const c = await collect();
      samples.push(performance.now() - t0);
      check(c); // 语义断言每次都跑，不只最快那次
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const best = Math.min(...samples);
  assert.ok(
    best < PERF_LIMIT_MS,
    `${label}：收集+落库要 <${PERF_LIMIT_MS}ms（${PERF_RUNS} 次取最小），实际 ${samples.map((s) => Math.round(s)).join(" / ")} ms`,
  );
}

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

  await perfCollect("1150 条上限形状", () => {
    const dir = mkdtempSync(join(tmpdir(), "dot-todo-perf-"));
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    return {
      dir,
      db,
      collect: () =>
        collectPersonalTodos({
          db,
          now: () => now,
          email: async () => ({ ok: true, items: makeEmail(0, 50) }),
          wechat: async () => ({ ok: true, items: makeWechat(50, 200) }),
          wecom: async () => ({ ok: true, items: makeWecom(250, 400) }),
          feishu: async () => ({ ok: true, items: makeFeishu(650, 500) }),
        }),
      check: (c) => {
        assert.equal(c.items.length, 1150, "条数不变：全部条目仍要保留");
        assert.equal(c.open.length, 1150);
        assert.ok(c.answer.length <= 8000, `工具回答要 ≤8000 字符，实际 ${c.answer.length}`);
        const tokens = estimateMessageTokens([{ role: "tool", content: c.answer }]);
        assert.ok(tokens <= 4000, `工具回答估算要 ≤4000 token，实际 ${tokens}`);
        assert.match(c.answer, /其余 \d+ 条/, `要明说其余多少条：${c.answer.slice(0, 200)}`);
      },
    };
  });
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

  await perfCollect("同前缀 1150 条", () => {
    const dir = mkdtempSync(join(tmpdir(), "dot-todo-prefix-perf-"));
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    return {
      dir,
      db,
      collect: () =>
        collectPersonalTodos({
          db,
          now: () => now,
          email: async () => ({ ok: true, items: email(0, 50) }),
          wechat: async () => ({ ok: true, items: wechat(50, 200) }),
          wecom: async () => ({ ok: true, items: wecom(250, 400) }),
          feishu: async () => ({ ok: true, items: feishu(650, 500) }),
        }),
      check: (c) => {
        assert.equal(c.items.length, 1150, "同前缀但正文不同，不能互相合并");
      },
    };
  });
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

  await perfCollect("1150 open + 1000 done", () => {
    const dir = mkdtempSync(join(tmpdir(), "dot-todo-done-perf-"));
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    return {
      dir,
      db,
      collect: () =>
        collectPersonalTodos({
          db,
          now: () => now,
          ...emptySources(),
          wechat: async () => ({ ok: true, items: wechat(1150) }),
          wecom: async () => ({ ok: true, items: wecomDone(1000) }),
        }),
      check: (c) => {
        assert.equal(c.items.length, 1150, "1000 条完成证据行不应变成待办");
      },
    };
  });
});

test("05-r4 §4.2：长公共前缀+唯一单号（37 字/55 字前缀 × 1150 条）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  // base64url 滤掉 o/k 再取 12 位：字母表大（撞出 J≥0.8 的假重复少），且随机后缀里
  // 不会拼出独立 ok（沿用旧夹具形状；K3/K8-2 后完整请求句里的独立 ok 已不作完成证据）。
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
    await perfCollect(label, () => {
      const dir = mkdtempSync(join(tmpdir(), `dot-todo-longprefix-${prefix.length}-`));
      const db = openLedger(join(dir, "dot.db"));
      migrate(db);
      return {
        dir,
        db,
        collect: () =>
          collectPersonalTodos({
            db,
            now: () => now,
            email: async () => ({ ok: true, items: email(prefix, 0, 50) }),
            wechat: async () => ({ ok: true, items: wechat(prefix, 50, 200) }),
            wecom: async () => ({ ok: true, items: wecom(prefix, 250, 400) }),
            feishu: async () => ({ ok: true, items: feishu(prefix, 650, 500) }),
          }),
        check: (c) => {
          // 55 字前缀下个别 base64url 后缀仍可能随机撞到 J≥0.8（那是判定本身的语义，不是漏保护），
          // 所以这里只兜下限；37 字前缀实测一条不合并。
          assert.ok(c.items.length >= minItems, `${label}：保留条数 ${c.items.length} 不应低于 ${minItems}`);
        },
      };
    });
  }
});

test("05-r4 §4.2：长公共前缀的完成证据行（1150 open + 1150 done 同前缀）→ 收集+落库 <2s", async () => {
  const now = new Date("2026-12-12T12:00:00Z");
  // 后缀滤掉 o/k：沿用旧夹具形状，避免随机后缀拼出独立 ok。K3/K8-2 后完整请求句里的独立 ok
  // 已不作完成证据，滤掉只为保持与旧基线同一批输入（耗时对比不受形状变化干扰）。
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

  await perfCollect("1150 open + 1150 done 同前缀", () => {
    const dir = mkdtempSync(join(tmpdir(), "dot-todo-longprefix-done-"));
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    return {
      dir,
      db,
      collect: () =>
        collectPersonalTodos({
          db,
          now: () => now,
          ...emptySources(),
          wechat: async () => ({ ok: true, items: wechat(1150) }),
          wecom: async () => ({ ok: true, items: wecomDone(1150) }),
        }),
      check: (c) => {
        // 后缀滤掉 o/k 后没有任何 open 被完成证据误关；条数下限兜的是 1150² 规模下
        // 随机后缀撞出 J≥0.8 的合法合并（实测约 3 条）。
        assert.ok(c.open.length + c.done.length >= 1140, `open 不该被长前缀完成证据整批误关：open=${c.open.length} done=${c.done.length}`);
      },
    };
  });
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

// ── W1/W2：微信自发消息跳过、partial 三态、无 partial 时逐字回归（全假数据） ─────

const ITEM_LINE = "1. [企业微信 12-11 10:00] 麻烦你明天把周报发我";
const TAIL = "（日程和执行任务不算待办。）";
const ITEM_HEAD = "还剩 1 条个人待办（最近 7 天）：";

/** 微信「只读到一部分」的四来源夹具：只有微信非 ok。 */
const PARTIAL_SOURCES: TodoCollection["sources"] = [
  { source: "email", label: "邮箱", status: "ok" },
  { source: "wechat", label: "微信", status: "partial", detail: "读了 5 个会话，其中 1 个没读成" },
  { source: "wecom", label: "企业微信", status: "ok" },
  { source: "feishu", label: "飞书", status: "ok" },
];

function statusSources(status: Exclude<TodoSourceStatus, "partial">): TodoCollection["sources"] {
  return [
    { source: "email", label: "邮箱", status: "ok" },
    { source: "wechat", label: "微信", status },
    { source: "wecom", label: "企业微信", status: "ok" },
    { source: "feishu", label: "飞书", status: "ok" },
  ];
}

/** 两个来源同时没查成（邮箱超时 + 飞书没接上），用于 T6 逐字回归。 */
const TWO_BAD_SOURCES: TodoCollection["sources"] = [
  { source: "email", label: "邮箱", status: "timeout", detail: "20 秒没回" },
  { source: "wechat", label: "微信", status: "ok" },
  { source: "wecom", label: "企业微信", status: "ok" },
  { source: "feishu", label: "飞书", status: "not_configured" },
];

test("T1 微信 isMe：自己发的派活和完成回执都跳过，别人发的照常映射且行号不变", async () => {
  const rows: WechatLikeRow[] = [
    { conversationName: "假群甲", sender: "假联系人乙", text: "麻烦你明天把假周报发我", occurredAt: "2026-12-11T02:00:00.000Z", line: 1, isMe: false },
    { conversationName: "假群甲", sender: "假联系人乙", text: "麻烦你明天把假周报发我，已完成", occurredAt: "2026-12-11T03:00:00.000Z", line: 2, isMe: true },
    { conversationName: "假群甲", sender: "假联系人乙", text: "麻烦你今天把假材料发我", occurredAt: "2026-12-11T04:00:00.000Z", line: 3, isMe: true },
  ];
  const c = await collectPersonalTodos({
    now: () => new Date("2026-12-12T00:00:00Z"),
    email: async () => ({ ok: true, items: [] }),
    wechat: async () => ({ ok: true, items: rows }),
    wecom: async () => ({ ok: true, items: [] }),
    feishu: async () => ({ ok: true, items: [] }),
  });
  assert.equal(c.items.length, 1, "两条自发消息都不进候选");
  assert.equal(c.items[0]!.sourceRef, "wechat:假群甲#L1", "别人的行号照旧");
  assert.equal(c.items[0]!.status, "open", "自己的完成回执不能把别人的待办关掉");
  assert.ok(c.answer.includes("还剩 1 条"), c.answer);
  assert.ok(c.answer.includes("假周报"), c.answer);
});

test("T2 SourceFetch partial + 一条真实 open：状态 partial，整句与期望逐字相等", () => {
  const d = deriveTodoAnswer({
    sources: PARTIAL_SOURCES,
    open: [cand("麻烦你明天把周报发我")],
    done: [],
    windowDays: 7,
  });
  assert.equal(d.state, "remaining");
  assert.equal(
    d.answer,
    [
      ITEM_HEAD,
      ITEM_LINE,
      "注意：微信只读到一部分（读了 5 个会话，其中 1 个没读成），下面这些只是查到的部分，结论可能不全。",
      TAIL,
    ].join("\n"),
  );
  assert.ok(!d.answer.includes("没有你的待办"));
});

test("T3 partial 且 open=0：done=0 与 done>0 都是 unknown，整句逐字相等", () => {
  const withoutDone = deriveTodoAnswer({ sources: PARTIAL_SOURCES, open: [], done: [], windowDays: 7 });
  assert.equal(withoutDone.state, "unknown");
  assert.equal(
    withoutDone.answer,
    [
      "查到的来源里没有还没做的事，但微信只读到一部分（读了 5 个会话，其中 1 个没读成），剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
      TAIL,
    ].join("\n"),
  );

  const withDone = deriveTodoAnswer({
    sources: PARTIAL_SOURCES,
    open: [],
    done: [{ ...cand("麻烦你明天把周报发我"), status: "done" as const }],
    windowDays: 7,
  });
  assert.equal(withDone.state, "unknown");
  assert.equal(
    withDone.answer,
    [
      "查到的来源里没有还没做的事，已确认完成 1 条；但微信只读到一部分（读了 5 个会话，其中 1 个没读成），剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
      TAIL,
    ].join("\n"),
  );
  assert.ok(withDone.answer.includes("已确认完成 1 条"));
});

test("T4 partial + 邮箱传统失败：旧点名句逐字不变，partial 说明另起一句，微信行不丢", async () => {
  const c = await collectPersonalTodos({
    now: () => new Date("2026-12-12T00:00:00Z"),
    email: async () => ({ ok: false, status: "failed", detail: "取信失败" }),
    wechat: async () => ({
      ok: true,
      partial: true,
      items: [
        {
          conversationName: "假群甲",
          sender: "假联系人乙",
          text: "麻烦你明天把假周报发我",
          occurredAt: "2026-12-11T02:00:00.000Z",
          line: 1,
        },
      ],
      detail: "读了 5 个会话，其中 1 个没读成",
    }),
    wecom: async () => ({ ok: true, items: [] }),
    feishu: async () => ({ ok: true, items: [] }),
  });
  assert.equal(c.sources.find((s) => s.source === "wechat")?.status, "partial");
  assert.ok(c.answer.includes("注意：邮箱（查询失败：取信失败）没查成，下面这些只是查到的部分。"), c.answer);
  assert.ok(c.answer.includes("注意：微信只读到一部分（读了 5 个会话，其中 1 个没读成），结论可能不全。"), c.answer);
  assert.ok(c.answer.includes("假周报"), "已读微信行不丢");
});

test("T5 无 partial 的四类传统状态：8 句整句 assert.equal（期望值硬编码，不反推实现）", () => {
  const item = () => cand("麻烦你明天把周报发我");
  const done1 = () => [{ ...cand("麻烦你明天把周报发我"), status: "done" as const }];
  const tail = [TAIL];

  const cases: Array<{ label: string; status: Exclude<TodoSourceStatus, "partial">; text: string }> = [
    { label: "timeout", status: "timeout", text: "超时" },
    { label: "not_configured", status: "not_configured", text: "没接上" },
    { label: "failed", status: "failed", text: "查询失败" },
    { label: "unparsed", status: "unparsed", text: "查到了但认不出条目" },
  ];
  for (const c of cases) {
    const remaining = deriveTodoAnswer({ sources: statusSources(c.status), open: [item()], done: [], windowDays: 7 });
    assert.equal(remaining.state, "remaining", c.label);
    assert.equal(
      remaining.answer,
      [ITEM_HEAD, ITEM_LINE, `注意：微信（${c.text}）没查成，下面这些只是查到的部分。`, ...tail].join("\n"),
      c.label + " remaining",
    );
    const unknown = deriveTodoAnswer({ sources: statusSources(c.status), open: [], done: [], windowDays: 7 });
    assert.equal(unknown.state, "unknown", c.label);
    assert.equal(
      unknown.answer,
      [
        `查到的来源里没有还没做的事，但微信（${c.text}）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。`,
        ...tail,
      ].join("\n"),
      c.label + " unknown",
    );
  }

  // 实验五另外两句：timeout + done>0，确认「另外已确认完成」只在旧句尾出现一次。
  const timeoutDoneRemaining = deriveTodoAnswer({
    sources: statusSources("timeout"),
    open: [item()],
    done: done1(),
    windowDays: 7,
  });
  assert.equal(
    timeoutDoneRemaining.answer,
    [ITEM_HEAD, ITEM_LINE, "注意：微信（超时）没查成，下面这些只是查到的部分。另外已确认完成 1 条。", ...tail].join("\n"),
  );
  const timeoutDoneUnknown = deriveTodoAnswer({
    sources: statusSources("timeout"),
    open: [],
    done: done1(),
    windowDays: 7,
  });
  assert.equal(
    timeoutDoneUnknown.answer,
    [
      "查到的来源里没有还没做的事，已确认完成 1 条；但微信（超时）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
      ...tail,
    ].join("\n"),
  );
});

test("T6 无 partial、两个来源同时没查成：remaining 与 unknown 整句逐字相等", () => {
  const remaining = deriveTodoAnswer({
    sources: TWO_BAD_SOURCES,
    open: [cand("麻烦你明天把周报发我")],
    done: [],
    windowDays: 7,
  });
  assert.equal(remaining.state, "remaining");
  assert.equal(
    remaining.answer,
    [
      ITEM_HEAD,
      ITEM_LINE,
      "注意：邮箱（超时：20 秒没回）、飞书（没接上）没查成，下面这些只是查到的部分。",
      TAIL,
    ].join("\n"),
  );
  assert.equal(remaining.answer.split("没查成").length - 1, 1, "「没查成」只在句末出现一次");

  const unknown = deriveTodoAnswer({ sources: TWO_BAD_SOURCES, open: [], done: [], windowDays: 7 });
  assert.equal(unknown.state, "unknown");
  assert.equal(
    unknown.answer,
    [
      "查到的来源里没有还没做的事，但邮箱（超时：20 秒没回）、飞书（没接上）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
      TAIL,
    ].join("\n"),
  );
});

test("T7 收集器 30 秒预算：微信内部 28 秒先汇总成 partial，已读行不丢", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const stamp = (h: number) => Math.floor(new Date(2026, 11, 13, h, 0, 0).getTime() / 1000);
    const names = ["假群甲", "假群乙", "假联系人丙", "假群丁", "假群戊"];
    const chats = names.map((name, i) => ({ name, last_ts: stamp(13 - i) }));
    const result = (value: unknown) => ({
      ok: true as const,
      result: { content: [{ type: "text", text: JSON.stringify(value) }] },
      sessionId: null,
    });
    const client = {
      callTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === "wx_chats") return result({ count: chats.length, chats });
        const name = String(args["name"]);
        if (name === "假群甲") return new Promise(() => undefined);
        const text = name === "假群乙" ? "麻烦你明天把假周报发我" : "假闲聊内容";
        return result({
          name,
          count: 1,
          since: "2026-12-07",
          until: "2026-12-14",
          messages: [
            {
              ts: stamp(13 - names.indexOf(name)),
              time: "2026-12-13 10:00:00",
              sender: "假联系人甲",
              sender_name: "假联系人乙",
              text,
              is_me: false,
            },
          ],
        });
      },
    } as unknown as McpHttpClient;
    const pending = collectPersonalTodos({
      now: () => new Date("2026-12-14T00:00:00Z"),
      email: async () => ({ ok: true, items: [] }),
      wechat: () => fetchWechatRecentMessages({ enabled: true, client, since: "2026-12-07" }),
      wecom: async () => ({ ok: true, items: [] }),
      feishu: async () => ({ ok: true, items: [] }),
    });
    for (let i = 0; i < 400; i += 1) {
      t.mock.timers.tick(100);
      await new Promise((resolve) => setImmediate(resolve));
    }
    const c = await pending;
    const wechat = c.sources.find((s) => s.source === "wechat");
    assert.equal(wechat?.status, "partial", "28 秒内部结果先于 30 秒外层，不能变成 timeout");
    assert.equal(wechat?.detail, "读了 5 个会话，其中 1 个没读成");
    assert.equal(c.open.length, 1, "已读到的待办不丢");
    assert.equal(c.open[0]!.sourceRef, "wechat:假群乙#L1");
    assert.ok(c.answer.includes("微信只读到一部分"), c.answer);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    t.mock.timers.reset();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test("T8 只有 partial、有剩余、有已完成：完成数挂在 partial 句尾，整句逐字相等", () => {
  const d = deriveTodoAnswer({
    sources: PARTIAL_SOURCES,
    open: [cand("麻烦你明天把周报发我")],
    done: [cand("麻烦你明天把材料发我"), cand("麻烦你明天把合同发我")],
    windowDays: 7,
  });
  assert.equal(d.state, "remaining");
  assert.equal(
    d.answer,
    [
      ITEM_HEAD,
      ITEM_LINE,
      "注意：微信只读到一部分（读了 5 个会话，其中 1 个没读成），下面这些只是查到的部分，结论可能不全。另外已确认完成 2 条。",
      TAIL,
    ].join("\n"),
  );
});

// ── 用户自定义口径：三条规则、坏文件降级、忽略会话不产生完成证据（全假数据） ───

const RULE_NOW = (): Date => new Date("2026-12-12T00:00:00.000Z");

function ruleDeps(extra: Partial<Parameters<typeof collectPersonalTodos>[0]> = {}): Parameters<typeof collectPersonalTodos>[0] {
  return {
    now: RULE_NOW,
    email: async () => ({ ok: true, items: [] }),
    wechat: async () => ({ ok: true, items: [] }),
    wecom: async () => ({ ok: true, items: [] }),
    feishu: async () => ({ ok: true, items: [] }),
    ...extra,
  };
}

function ruleWecom(messageId: string, text: string, occurredAt: string, conversationName = "正常群"): WecomLikeRow {
  return {
    messageId,
    conversationId: conversationName,
    conversationName,
    sender: "假联系人",
    isSelf: false,
    sendTime: Math.floor(Date.parse(occurredAt) / 1000),
    text,
  };
}

function ruleWechat(conversationName: string, line: number, text: string, occurredAt: string): WechatLikeRow {
  return { conversationName, sender: "假联系人", text, occurredAt, line };
}

test("口径1 忽略会话：高重合完成句也不能当完成证据，被忽略会话的派活也不进候选", async () => {
  const request = "麻烦你明天把本周的党建舆情监测宣传材料整理好发给我";
  const doneText = `${request}，已完成`;
  assert.ok(jaccard(normalizeCore(request), normalizeCore(doneText)) >= 0.8, "这组夹具要真的高重合");
  const rows: WechatLikeRow[] = [
    ruleWechat("正常群", 1, request, "2026-12-11T02:00:00.000Z"),
    ruleWechat("5.245 推送群", 1, "麻烦你明天把党委材料发我", "2026-12-11T02:30:00.000Z"),
    ruleWechat("5.245 推送群", 2, doneText, "2026-12-11T03:00:00.000Z"),
  ];
  const withoutRule = await collectPersonalTodos(ruleDeps({ wechat: async () => ({ ok: true, items: rows }) }));
  const openItem = withoutRule.items.find((i) => i.text === request);
  assert.ok(openItem !== undefined);
  assert.equal(openItem.status, "done", "不加规则时这条高重合回执要真的把请求关掉");

  const c = await collectPersonalTodos(ruleDeps({
    wechat: async () => ({ ok: true, items: rows }),
    rules: { ignoreConversations: [{ source: "wechat", nameContains: "5.245" }] },
  }));
  assert.equal(c.items.length, 1, "被忽略会话里的派活不进候选");
  assert.equal(c.items[0]!.text, request);
  assert.equal(c.items[0]!.status, "open", "被忽略会话里的完成回执不能当证据");
  assert.equal(c.items[0]!.doneEvidence, undefined);
  assert.equal(c.done.length, 0);
  assert.ok(!c.answer.includes("5.245"), c.answer);
  assert.ok(!c.answer.includes("党委材料"), c.answer);
});

test("口径2 明确要求才提醒：没有请求信号的舆情监测不进待办，有请求信号才保留", async () => {
  const rows = [
    ruleWecom("a", "舆情监测周报", "2026-12-11T02:00:00.000Z"),
    ruleWecom("b", "麻烦你明天把舆情监测周报发我", "2026-12-11T03:00:00.000Z"),
  ];
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: rows }),
    rules: { explicitOnlyTopics: [{ keywords: ["舆情监测"] }] },
  }));
  assert.equal(c.items.length, 1);
  assert.ok(c.items[0]!.text.includes("麻烦你"), c.items[0]!.text);
  assert.equal(c.items[0]!.status, "open");
});

test("党支部优先：同时命中显式与总是提醒时，没有请求信号也保留；判定行换成规则文案", async () => {
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: [ruleWecom("a", "党支部舆情监测工作通知", "2026-12-11T02:00:00.000Z")] }),
    rules: {
      explicitOnlyTopics: [{ keywords: ["舆情监测"] }],
      alwaysRemindTopics: [{ keywords: ["党支部"] }],
    },
  }));
  assert.equal(c.items.length, 1);
  assert.equal(c.items[0]!.text, "党支部舆情监测工作通知");
  assert.ok(!c.answer.includes("判定："), `用户可见回答不能带内部判定：${c.answer}`);
  assert.ok(!c.answer.includes("wecom:"), `用户可见回答不能带出处编号：${c.answer}`);
  assert.ok(!c.answer.includes("指向我「规则」"), c.answer);
});

test("口径3 总是提醒：党支部相关行没写成请求也进待办，关键词大小写不敏感", async () => {
  const rows = [
    ruleWecom("a", "党支部宣传委员名单", "2026-12-11T02:00:00.000Z"),
    ruleWecom("b", "party branch 通知", "2026-12-11T03:00:00.000Z"),
  ];
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: rows }),
    rules: { alwaysRemindTopics: [{ keywords: ["党支部", "PARTY"] }] },
  }));
  assert.equal(c.items.length, 2);
  const texts = c.items.map((i) => i.text);
  assert.ok(texts.includes("党支部宣传委员名单"));
  assert.ok(texts.some((t) => t.includes("party branch")));
  assert.ok(c.items.every((i) => i.matched.action === "总是提醒"));
});

test("总是提醒不受完成词和闲聊词误伤；纯客套回执仍不提醒", async () => {
  const rows = [
    ruleWecom("a", "党支部下班前把材料交一下", "2026-12-11T02:00:00.000Z"),
    ruleWecom("b", "党支部活动通知已发布", "2026-12-11T03:00:00.000Z"),
    ruleWecom("c", "收到", "2026-12-11T04:00:00.000Z"),
    ruleWecom("d", "好的，收到", "2026-12-11T05:00:00.000Z"),
  ];
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: rows }),
    rules: { alwaysRemindTopics: [{ keywords: ["党支部", "收到"] }] },
  }));
  assert.equal(c.items.length, 2, "完成词/闲聊词不再误伤，纯客套回执仍排除");
  const texts = c.items.map((i) => i.text);
  assert.ok(texts.includes("党支部下班前把材料交一下"));
  assert.ok(texts.includes("党支部活动通知已发布"));
  assert.ok(!texts.some((t) => t === "收到" || t === "好的，收到"));
  assert.equal(c.items.find((i) => i.text.includes("已发布"))?.status, "open");
});

test("规则文件不存在：按没有规则运行，并打一条不带文件内容的警告", async () => {
  const rows = [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")];
  const baseline = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }) }));
  const warnings: string[] = [];
  const withMissing = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: rows }),
    rulesPath: "C:/fake/dot/todo-rules-missing.json",
    readRulesFile: () => { throw new Error("ENOENT: no such file"); },
    ruleWarning: (message) => warnings.push(message),
  }));
  assert.equal(withMissing.items.length, 1);
  assert.equal(withMissing.items[0]!.text, baseline.items[0]!.text);
  assert.equal(withMissing.answer, baseline.answer);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes("按没有规则处理"), warnings[0]);
  assert.ok(!warnings[0]!.includes("ENOENT"), warnings[0]);
});

test("规则文件为空或格式不对：不崩，行为与没有规则一致；只有解析失败才警告", async () => {
  const rows = [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")];
  const baseline = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }) }));
  const badFiles: Array<[string, boolean]> = [
    ["", false],
    ["   ", false],
    ["{oops", true],
    ["[]", false],
    ["null", false],
    ['{"alwaysRemindTopics":"党支部"}', false],
  ];
  for (const [bad, shouldWarn] of badFiles) {
    const warnings: string[] = [];
    const c = await collectPersonalTodos(ruleDeps({
      wecom: async () => ({ ok: true, items: rows }),
      rulesPath: "C:/fake/dot/todo-rules.json",
      readRulesFile: () => bad,
      ruleWarning: (message) => warnings.push(message),
    }));
    assert.equal(c.items.length, 1, `坏文件内容：${bad}`);
    assert.equal(c.items[0]!.text, baseline.items[0]!.text, `坏文件内容：${bad}`);
    assert.equal(c.answer, baseline.answer, `坏文件内容：${bad}`);
    assert.equal(warnings.length, shouldWarn ? 1 : 0, `警告条数：${bad}`);
  }
});

test("坏 JSON 的警告不带文件内容", async () => {
  const secret = "TOPSECRET-DO-NOT-LOG";
  const warnings: string[] = [];
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")] }),
    rulesPath: "C:/fake/dot/todo-rules.json",
    readRulesFile: () => `{ "note": "${secret}", oops`,
    ruleWarning: (message) => warnings.push(message),
  }));
  assert.equal(c.items.length, 1);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes("格式不对"), warnings[0]);
  assert.ok(!warnings[0]!.includes(secret), warnings[0]);
});

test("规则从文件读：示例内容生效（假读文件，不碰用户目录）", async () => {
  const file = JSON.stringify({
    version: 1,
    ignoreConversations: [{ source: "wechat", nameContains: "5.245" }],
    explicitOnlyTopics: [{ keywords: ["舆情监测"] }],
    alwaysRemindTopics: [{ keywords: ["党支部"] }],
  });
  const rows: WechatLikeRow[] = [
    ruleWechat("5.245 推送群", 1, "麻烦你明天把假材料发我", "2026-12-11T02:00:00.000Z"),
    ruleWechat("党支部通知群", 1, "党支部组织委员名单", "2026-12-11T03:00:00.000Z"),
  ];
  const c = await collectPersonalTodos(ruleDeps({
    wechat: async () => ({ ok: true, items: rows }),
    rulesPath: "C:/fake/dot/todo-rules.json",
    readRulesFile: () => file,
    ruleWarning: () => {},
  }));
  assert.equal(c.items.length, 1);
  assert.ok(c.items[0]!.text.includes("党支部"), c.items[0]!.text);
});

test("UTF-8 BOM：剥掉开头 BOM 后规则照常生效", async () => {
  const file = `\uFEFF${JSON.stringify({ alwaysRemindTopics: [{ keywords: ["党支部"] }] })}`;
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: [ruleWecom("a", "党支部名单", "2026-12-11T02:00:00.000Z")] }),
    rulesPath: "C:/fake/dot/todo-rules.json",
    readRulesFile: () => file,
    ruleWarning: () => {},
  }));
  assert.equal(c.items.length, 1);
  assert.equal(c.items[0]!.text, "党支部名单");
});

test("来源字段写错：原型链上的键不通过校验，规则不生效", async () => {
  const rows = [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")];
  const baseline = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }) }));
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({ ok: true, items: rows }),
    rules: { ignoreConversations: [{ source: "toString" as unknown as "wechat", nameContains: "正常群" }] },
  }));
  assert.equal(c.items.length, 1);
  assert.equal(c.answer, baseline.answer);
});

test("关键词不是字符串：坏条目跳过，同一条里的有效关键词仍生效", async () => {
  const c = await collectPersonalTodos(ruleDeps({
    wecom: async () => ({
      ok: true,
      items: [
        ruleWecom("a", "党支部名单", "2026-12-11T02:00:00.000Z"),
        ruleWecom("b", "123", "2026-12-11T03:00:00.000Z"),
      ],
    }),
    rulesPath: "C:/fake/dot/todo-rules.json",
    readRulesFile: () => JSON.stringify({ alwaysRemindTopics: [{ keywords: ["党支部", 123, null] }] }),
    ruleWarning: () => {},
  }));
  assert.equal(c.items.length, 1);
  assert.equal(c.items[0]!.text, "党支部名单");
});

test("规则为 null 或空对象：行为与没有规则完全一样", async () => {
  const rows = [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")];
  const baseline = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }) }));
  for (const rules of [null, {}] as const) {
    const c = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }), rules }));
    assert.equal(c.items.length, 1);
    assert.equal(c.answer, baseline.answer);
  }
});

test("邮箱按文件夹忽略：folder 命中 nameContains 时邮件不进待办", async () => {
  const items: EmailLikeRow[] = [{
    uid: "1",
    subject: "麻烦你明天把周报发我",
    from: ["假联系人"],
    date: "2026-12-11",
    accountLabel: "假账号",
    folder: "广告",
  }];
  const withoutRule = await collectPersonalTodos(ruleDeps({ email: async () => ({ ok: true, items }) }));
  assert.equal(withoutRule.items.length, 1, "没有规则时邮件主题照常进待办");
  const c = await collectPersonalTodos(ruleDeps({
    email: async () => ({ ok: true, items }),
    rules: { ignoreConversations: [{ source: "email", nameContains: "广告" }] },
  }));
  assert.equal(c.items.length, 0);
  assert.equal(c.state, "none");
});

test("规则文件超过 1 MB：默认读取器不读，按没有规则处理并打警告", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-todo-rules-size-"));
  const path = join(dir, "todo-rules.json");
  const warnings: string[] = [];
  try {
    writeFileSync(path, "x".repeat(TODO_RULES_MAX_BYTES + 1), "utf8");
    const rows = [ruleWecom("a", "麻烦你明天把周报发我", "2026-12-11T02:00:00.000Z")];
    const baseline = await collectPersonalTodos(ruleDeps({ wecom: async () => ({ ok: true, items: rows }) }));
    const c = await collectPersonalTodos(ruleDeps({
      wecom: async () => ({ ok: true, items: rows }),
      rulesPath: path,
      ruleWarning: (message) => warnings.push(message),
    }));
    assert.equal(c.items.length, 1);
    assert.equal(c.answer, baseline.answer);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0]!.includes("超过 1 MB"), warnings[0]);
    assert.ok(!warnings[0]!.includes("x".repeat(100)), warnings[0]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
