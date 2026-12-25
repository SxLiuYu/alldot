/**
 * src/reply/todo-realcases.test.ts —— 真账本里两条待办缺陷的回归用例（2026-12-21）。
 *
 * 两条都来自 `~/.allbot/dot/ledger/dot.db` 的真实数据：
 * 1. 企微 范久霜 同一请求发了两遍（第二遍引用原文 + 追加 @人），没被去重合并成一条；
 * 2. charlie 自己通过企微应用账号发的回话被当成「别人派的活」落成待办。
 *
 * 用例只钉行为，不依赖账本文件：文本与 sender 都是真值，其余字段用假值。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { dedupeCandidates, judgeTodoRow, normalizeCore } from "./todo-source.ts";
import { WECOM_SELF_IDS } from "../hands/wecom.ts";

/** 范久霜 2026-12-09 00:57 的原话（消息 298846）。 */
const FIRST = "26年咱们修复系统漏洞（是咱们自己修复的，不是发给业务修复的）和增加自定义拦截策略的情况，统计一下数量发我。11点前。";

/** 18 分钟后她引用原文又发一遍，尾部追加 @人 与另一条要求（消息 298876）。 */
const QUOTED =
  "“范久霜：\n\n26年咱们修复系统漏洞（是咱们自己修复的，不是发给业务修复的）和增加自定义拦截策略的情况，统计一下数量发我。11点前。 @于金泽  @杨德新  @庄春凯  @杨超月  Oa的也一下 郑家景";

function row(text: string, messageId: string, occurredAt: string) {
  return {
    source: "wecom" as const,
    sourceRef: `wecom:R:277598025153888/${messageId}`,
    threadKey: "wecom:R:277598025153888",
    conversationName: "R:277598025153888",
    text,
    sender: "范久霜",
    occurredAt,
  };
}

test("真案例：引用原文 + 追加 @人 的重复请求合并成一条", () => {
  const judged = [row(FIRST, "298846", "2026-12-09T00:57:52.000Z"), row(QUOTED, "298876", "2026-12-09T01:15:39.000Z")]
    .map((r) => judgeTodoRow(r))
    .filter((c) => c !== null);
  assert.equal(judged.length, 2, "两条都要先被判成待办（判定环节本来就都过）");

  const merged = dedupeCandidates(judged);
  assert.equal(merged.length, 1, "同一请求被引用重发一次，必须合并成一条");
  assert.equal(merged[0]?.occurredAt, "2026-12-09T00:57:52.000Z", "主条目保留最早那次的发生时间");
  assert.equal(merged[0]?.latestOccurredAt, "2026-12-09T01:15:39.000Z", "最新一次单独记，供完成证据判定");
  assert.deepEqual(
    [...(merged[0]?.mergedRefs ?? [])].sort(),
    ["wecom:R:277598025153888/298846", "wecom:R:277598025153888/298876"],
    "两处出处都要留在 mergedRefs 里",
  );
});

test("真案例：引用前缀与 @人 不参与归一化指纹", () => {
  const bare = normalizeCore(FIRST);
  const quoted = normalizeCore(QUOTED);
  assert.equal(quoted.startsWith(bare.slice(0, 12)), true, "去掉引用前缀后应与原话同一开头（不再以「范久霜」开头）");
  assert.equal(/@/.test(quoted), false, "@人 不进归一化文本");
});

test("真案例：企微应用账号发的回话算「我」，不会被当成待办", () => {
  // 36131023332812341 不在 user_table（1084 人）里，是 charlie 发企微消息用的应用账号；
  // 2026-12-14 它的回话被落成 todo_1e884a5d4b0d7c73。
  assert.equal(
    WECOM_SELF_IDS.includes("36131023332812341"),
    true,
    "应用账号必须算「我」，否则自己的回话会被当成别人派的活",
  );
  assert.equal(WECOM_SELF_IDS.includes("1688850036254680"), false, "真人（范久霜）不能被误当成「我」");
});
