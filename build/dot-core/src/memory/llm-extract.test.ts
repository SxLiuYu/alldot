/**
 * src/memory/llm-extract.test.ts —— 模型提炼 + 记忆整理（移植自 ZCode memory）的验收。
 *
 * 钉住：提炼提示词带防重清单与 NOTHING_TO_SAVE 哨兵；候选解析逐条校验不全盘失败；
 * 提炼防重（内容规范化相同不入库）；整理只合并完全重复、scope 并集、置信度取高；
 * 整理时机门槛（24h 最小间隔 + 10 分钟扫描节流）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryStore } from "./index.ts";
import {
  buildMemoryExtractionPrompt,
  consolidateMemories,
  evaluateAutoConsolidateTiming,
  extractWithModel,
  hasEligibleUserProse,
  parseMemoryCandidates,
} from "./llm-extract.ts";

function tempStore(): { store: MemoryStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "dot-llm-memory-"));
  const store = new MemoryStore(join(dir, "memory.jsonl"));
  return { store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("提炼提示词：带已有记忆清单、任务上下文与 NOTHING_TO_SAVE 约定", () => {
  const prompt = buildMemoryExtractionPrompt({
    existingMemories: [{ id: "m1", kind: "user", content: "用户偏好深色主题", scope: ["主题"], confidence: 0.9, source: "s", created_at: "" }],
    messageCount: 6,
    userMessages: ["以后报告都用中文写"],
    taskIntent: "写周报",
    success: true,
  });
  assert.match(prompt, /已有记忆/);
  assert.match(prompt, /用户偏好深色主题/);
  assert.match(prompt, /NOTHING_TO_SAVE/);
  assert.match(prompt, /以后报告都用中文写/);
});

test("候选解析：fenced/plain 都认、非法条目丢弃、字段收敛", () => {
  const fenced = "```json\n[{\"kind\":\"user\",\"content\":\"偏好中文\",\"scope\":[\"中文\"],\"confidence\":1.5},{\"kind\":\"bad\",\"content\":\"x\"},{\"kind\":\"task\",\"content\":\"\"}]\n```";
  const parsed = parseMemoryCandidates(fenced);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.confidence, 1);
  assert.deepEqual(parsed[0]?.scope, ["中文"]);

  const plain = '[{"kind":"context","content":"机器是 Windows"}]';
  assert.equal(parseMemoryCandidates(plain).length, 1);

  assert.deepEqual(parseMemoryCandidates("NOTHING_TO_SAVE"), []);
  assert.deepEqual(parseMemoryCandidates("模型胡说八道，没有 JSON"), []);
});

test("用户消息全部太短时跳过提炼（no-user-prose）", () => {
  assert.equal(hasEligibleUserProse(["好", "行"]), false);
  assert.equal(hasEligibleUserProse(["以后报告都用中文写"]), true);
  assert.equal(hasEligibleUserProse([]), false);
});

test("提炼入库：候选入 store、内容规范化相同的不重复入库", async () => {
  const { store, cleanup } = tempStore();
  try {
    store.add("user", "偏好中文", { scope: ["中文"], confidence: 0.9, source: "seed" });
    let calls = 0;
    const complete = async () => {
      calls += 1;
      return {
        text: '[{"kind":"user","content":"偏好 中文","scope":["中文"],"confidence":0.95},{"kind":"task","content":"周报模板在 docs/","scope":["周报"],"confidence":0.7}]',
        usage: { input_tokens: 100, output_tokens: 50 },
      };
    };
    const added = await extractWithModel(
      store,
      { userMessages: ["以后报告都用中文写"], taskIntent: "写周报", success: true, taskId: "task_x" },
      complete,
      "test-model",
    );
    assert.equal(calls, 1);
    assert.equal(added, 1, "与已有「偏好中文」规范化相同的不入库，只入新的一条");
    const all = store.all().map((entry) => entry.content);
    assert.ok(all.includes("周报模板在 docs/"));
    assert.equal(store.all().filter((entry) => entry.source === "llm:task_x").length, 1);
  } finally {
    cleanup();
  }
});

test("整理：只合并完全重复、scope 并集、置信度取高、时间序保持", () => {
  const entries = [
    { id: "a", kind: "user" as const, content: "偏好中文", scope: ["中文"], confidence: 0.9, source: "s1", created_at: "2026-01-01" },
    { id: "b", kind: "user" as const, content: "偏好  中文 ", scope: ["报告"], confidence: 0.7, source: "s2", created_at: "2026-01-02" },
    { id: "c", kind: "task" as const, content: "周报模板在 docs/", scope: [], confidence: 0.6, source: "s3", created_at: "2026-01-03" },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.merged, 1);
  assert.equal(result.entries.length, 2);
  const merged = result.entries.find((entry) => entry.id === "a")!;
  assert.deepEqual(merged.scope.sort(), ["中文", "报告"]);
  assert.equal(merged.confidence, 0.9);
  // 不同 kind 同内容不算重复
  assert.ok(result.entries.some((entry) => entry.kind === "task"));
});

test("整理时机：24 小时最小间隔 + 10 分钟扫描节流", () => {
  const now = 1_000_000_000_000;
  assert.equal(evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: now - 25 * 3600_000, lastScanAtMs: now - 11 * 60_000, nowMs: now }).decision, "run");
  assert.equal(evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: now - 2 * 3600_000, lastScanAtMs: now - 11 * 60_000, nowMs: now }).decision, "skip");
  const throttled = evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: 0, lastScanAtMs: now - 60_000, nowMs: now });
  assert.equal(throttled.decision, "skip");
  assert.equal((throttled as { reason?: string }).reason, "scan-throttled");
});
