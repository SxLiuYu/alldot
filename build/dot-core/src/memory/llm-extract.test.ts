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
  MEMORY_EXTRACT_SESSION_ID,
  parseMemoryCandidates,
} from "./llm-extract.ts";
import { buildPoolRequestHeaders } from "../dispatch/local-worker.ts";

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
  assert.match(prompt, /quote.*用户原话/s, "提示词要模型给每条候选带原话 quote");
});

test("提炼提示词：稳定内容在前（已有记忆清单 → 规则 → 输出格式），易变内容在后", () => {
  const prompt = buildMemoryExtractionPrompt({
    existingMemories: [{ id: "m1", kind: "user", content: "用户偏好深色主题", scope: ["主题"], confidence: 0.9, source: "s", created_at: "" }],
    messageCount: 6,
    userMessages: ["以后报告都用中文写"],
    taskIntent: "写周报",
    resultSummary: "周报写好了",
    success: true,
  });
  const existingIndex = prompt.indexOf("## 已有记忆");
  const dialogueIndex = prompt.indexOf("用户在本次任务里说过的话");
  const intentIndex = prompt.indexOf("任务意图：");
  const rulesIndex = prompt.indexOf("规则：");
  assert.ok(existingIndex >= 0, "已有记忆清单要在提示词里");
  assert.ok(existingIndex < dialogueIndex, "已有记忆清单必须在对话之前（稳定前缀才吃得到缓存）");
  assert.ok(existingIndex < intentIndex, "已有记忆清单必须在任务意图之前");
  assert.ok(rulesIndex < dialogueIndex, "规则块也在易变部分之前");
  // 文案没变：关键规则句仍在
  assert.match(prompt, /已经在已有记忆清单里的不要再存/);
  assert.match(prompt, /没有任何值得存的，只输出 NOTHING_TO_SAVE，不要解释/);
  assert.match(prompt, /只用下面给出的内容做判断，不要试图去验证或进一步调查/);
  // 对话段现在排在规则之后，规则里的方位词必须跟着改成「下面」，否则模型会找不到用户原话
  assert.match(prompt, /从下面「用户说过的话」里逐字复制/);
});

test("提炼提示词：没有已有记忆时不留空段", () => {
  const prompt = buildMemoryExtractionPrompt({
    existingMemories: [],
    messageCount: 2,
    userMessages: ["以后报告都用中文写"],
    taskIntent: "写周报",
    success: true,
  });
  assert.ok(!prompt.includes("## 已有记忆"), "没有已有记忆就不出清单段");
  assert.ok(!/\n\n\n/.test(prompt), "段与段之间只空一行，不留空段");
});

test("提炼请求：传给 complete 的入参带固定 sessionId（模型池账号粘性）", async () => {
  const { store, cleanup } = tempStore();
  try {
    let captured: { sessionId?: string } | undefined;
    const complete = async (input: { messages: unknown[]; tools: unknown[]; sessionId?: string }) => {
      captured = { sessionId: input.sessionId };
      return { text: "NOTHING_TO_SAVE" };
    };
    await extractWithModel(
      store,
      { userMessages: ["以后报告都用中文写"], taskIntent: "写周报", success: true, taskId: "task_sid" },
      complete,
      "test-model",
    );
    assert.equal(captured?.sessionId, MEMORY_EXTRACT_SESSION_ID, "提炼请求必须带固定 sessionId");
    assert.equal(MEMORY_EXTRACT_SESSION_ID, "charlie-memory-extract");
  } finally {
    cleanup();
  }
});

test("模型池请求头：传了 sessionId 才有 X-Session-Id，没传与旧请求头一致", () => {
  const plain = buildPoolRequestHeaders("k");
  assert.deepEqual(plain, { "content-type": "application/json", authorization: "Bearer k" });
  assert.equal("X-Session-Id" in plain, false, "没传 sessionId 不能多出头");

  const withSession = buildPoolRequestHeaders("k", MEMORY_EXTRACT_SESSION_ID);
  assert.equal(withSession["X-Session-Id"], "charlie-memory-extract");
  assert.equal(withSession["content-type"], "application/json");
  assert.equal(withSession["authorization"], "Bearer k");
});

test("候选解析：fenced/plain 都认、非法条目丢弃、字段收敛", () => {
  const fenced = "```json\n[{\"kind\":\"user\",\"content\":\"偏好中文\",\"scope\":[\"中文\"],\"confidence\":1.5,\"quote\":\"偏好中文\"},{\"kind\":\"bad\",\"content\":\"x\"},{\"kind\":\"task\",\"content\":\"\"}]\n```";
  const parsed = parseMemoryCandidates(fenced);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.confidence, 1);
  assert.deepEqual(parsed[0]?.scope, ["中文"]);
  assert.equal(parsed[0]?.quote, "偏好中文");

  const plain = '[{"kind":"context","content":"机器是 Windows"}]';
  assert.equal(parseMemoryCandidates(plain).length, 1);
  assert.equal(parseMemoryCandidates(plain)[0]?.quote, "", "没给 quote 就空字符串，由直答入口决定丢不丢");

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

test("整理：较晚条目置信度更高时，content/confidence/source 取高者，id/created_at 取最早者", () => {
  const entries = [
    { id: "early", kind: "user" as const, content: "偏好中文", scope: ["旧"], confidence: 0.4, source: "s-early", created_at: "2026-01-01", quote: "旧原话" },
    { id: "late", kind: "user" as const, content: "偏好  中文 ", scope: ["新"], confidence: 0.95, source: "s-late", created_at: "2026-06-01", quote: "新原话" },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.merged, 1);
  assert.equal(result.entries.length, 1);
  const merged = result.entries[0]!;
  assert.equal(merged.id, "early", "id 必须取最早那条，不被高置信度的较晚条目顶掉");
  assert.equal(merged.created_at, "2026-01-01", "created_at 必须取最早那条");
  assert.equal(merged.content, "偏好  中文 ", "content 取置信度高者的原文（含其空白差异）");
  assert.equal(merged.confidence, 0.95);
  assert.equal(merged.source, "s-late", "source 跟着高置信度内容走");
  assert.equal(merged.quote, "新原话", "quote 出处跟着高置信度内容走");
  assert.deepEqual(merged.scope.sort(), ["新", "旧"]);
});

test("整理：supersedes 链把旧条标 status=superseded（不删）", () => {
  const entries = [
    { id: "old_1", kind: "user" as const, content: "先写骨架文件", scope: ["写文档"], confidence: 0.7, source: "s1", created_at: "2026-01-01" },
    { id: "new_1", kind: "user" as const, content: "一次性写出整篇", scope: ["写文档"], confidence: 0.9, source: "s2", created_at: "2026-02-01", supersedes: "old_1" },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.entries.length, 2, "两条都在（不删）");
  assert.equal(result.supersededCount, 1);
  const old = result.entries.find((e) => e.id === "old_1");
  assert.equal(old?.status, "superseded");
  const fresh = result.entries.find((e) => e.id === "new_1");
  assert.equal(fresh?.status, undefined, "新条保持默认 active");
  assert.equal(fresh?.supersedes, "old_1");
});

test("提炼入库：新发现和旧条目是矛盾（同 kind+scope 交集+对立词）时，新条 supersedes 旧条", async () => {
  const { store, cleanup } = tempStore();
  try {
    store.add("user", "先写骨架文件建出来再补内容", {
      scope: ["写文档", "骨架"], confidence: 0.7, source: "user-said",
    });
    let calls = 0;
    const complete = async () => {
      calls += 1;
      return {
        text:
          '[{"kind":"user","content":"以后写文档都一次性写出整篇，不要先建骨架文件，推翻之前的做法","scope":["写文档","一次性写"],"confidence":0.9}]',
      };
    };
    const added = await extractWithModel(
      store,
      {
        userMessages: ["推翻之前的做法，一次性写出整篇文档"],
        taskIntent: "写一篇文档",
        success: true,
        taskId: "task_cx",
      },
      complete,
      "test-model",
    );
    assert.equal(added, 1);
    assert.equal(calls, 1);
    const all = store.all();
    assert.equal(all.length, 2);
    const old = all.find((e) => e.content.includes("骨架"))!;
    const fresh = all.find((e) => e.content.includes("一次性写出"))!;
    assert.ok(fresh.supersedes === old.id, "新条应写 supersedes 指向旧条");
  } finally {
    cleanup();
  }
});

test("提炼入库：施工单点名的真实矛盾对（scope 只共享「写文档」1 词）判成 supersedes", async () => {
  const { store, cleanup } = tempStore();
  try {
    store.add("user", "先写后补——第一步先用 files 的 write 建出骨架文件，之后逐段补内容", {
      scope: ["先写后补", "骨架文件", "写文档", "使用说明"], confidence: 0.8, source: "user-said",
    });
    const complete = async () => ({
      text:
        '[{"kind":"user","content":"以后写文档一次性写出整篇，不要先建骨架文件，推翻此前「先写后补」的做法","scope":["写文档","用户手册","使用指南","一次性写完"],"confidence":0.9}]',
    });
    const added = await extractWithModel(
      store,
      { userMessages: ["一次性写出整篇，不要先建骨架文件"], taskIntent: "写文档", success: true, taskId: "task_pair" },
      complete,
      "test-model",
    );
    assert.equal(added, 1);
    const all = store.all();
    const old = all.find((e) => e.content.includes("先写后补"))!;
    const fresh = all.find((e) => e.content.includes("一次性写出整篇"))!;
    assert.equal(fresh.supersedes, old.id);
  } finally {
    cleanup();
  }
});

test("提炼入库：纯中文同对象「用中文回复 / 别用中文回复」判矛盾（N1）", async () => {
  const { store, cleanup } = tempStore();
  try {
    const old = store.add("user", "用中文回复", {
      scope: ["回复", "中文"], confidence: 0.8, source: "user-said",
    });
    const complete = async () => ({
      text: '[{"kind":"user","content":"以后别用中文回复，改用英文回复","scope":["回复","中文"],"confidence":0.9}]',
    });
    await extractWithModel(
      store,
      { userMessages: ["别用中文回复，改用英文回复"], taskIntent: "写回复", success: true, taskId: "task_n1" },
      complete,
      "test-model",
    );
    const fresh = store.all().find((e) => e.content.includes("别用中文回复"));
    assert.ok(fresh && fresh.supersedes === old.id, "纯中文同对象否定对要判矛盾（去 \\b、认「别用」）");
  } finally {
    cleanup();
  }
});

test("提炼入库：B5 收窄后「要/不要」不同对象不误标 superseded", async () => {
  const { store, cleanup } = tempStore();
  try {
    store.add("user", "要用中文回复，总是检查文件是否存在", {
      scope: ["回复", "文件"], confidence: 0.8, source: "user-said",
    });
    const complete = async () => ({
      text: '[{"kind":"user","content":"不要用 Python 写脚本，别用浏览器打开本地文件","scope":["回复","脚本"],"confidence":0.9}]',
    });
    await extractWithModel(
      store,
      { userMessages: ["不要用 Python 写脚本"], taskIntent: "写脚本", success: true, taskId: "task_b5" },
      complete,
      "test-model",
    );
    assert.ok(store.all().every((e) => e.supersedes === undefined), "不同对象的要/不要不算矛盾");
  } finally {
    cleanup();
  }
});

test("提炼入库：scope 无交集的不同 user 条目不算矛盾（不误合并）", async () => {
  const { store, cleanup } = tempStore();
  try {
    store.add("user", "回复风格要用中文", {
      scope: ["回复", "语言"], confidence: 0.8, source: "user-said",
    });
    const complete = async () => ({
      text:
        '[{"kind":"user","content":"用英文写文档更容易被别人看懂","scope":["文档","英文"],"confidence":0.9}]',
    });
    await extractWithModel(
      store,
      {
        userMessages: ["写文档直接用英文"],
        taskIntent: "写 README",
        success: true,
        taskId: "task_x",
      },
      complete,
      "test-model",
    );
    const all = store.all();
    assert.equal(all.length, 2);
    assert.ok(all.every((e) => e.supersedes === undefined), "scope 无交集时不应写 supersedes");
  } finally {
    cleanup();
  }
});

test("整理时机：24 小时最小间隔 + 10 分钟扫描节流", () => {
  const now = 1_000_000_000_000;
  assert.equal(evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: now - 25 * 3600_000, lastScanAtMs: now - 11 * 60_000, nowMs: now }).decision, "run");
  assert.equal(evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: now - 2 * 3600_000, lastScanAtMs: now - 11 * 60_000, nowMs: now }).decision, "skip");
  const throttled = evaluateAutoConsolidateTiming({ lastConsolidatedAtMs: 0, lastScanAtMs: now - 60_000, nowMs: now });
  assert.equal(throttled.decision, "skip");
  assert.equal((throttled as { reason?: string }).reason, "scan-throttled");
});

test("提炼入库：对象包含不算矛盾（「用中文回复」vs「不用回复」不误标 superseded）", async () => {
  const { store, cleanup } = tempStore();
  try {
    const old = store.add("user", "用中文回复", {
      scope: ["回复", "中文"], confidence: 0.8, source: "user-said",
    });
    const complete = async () => ({
      text: '[{"kind":"user","content":"不用回复，少打字","scope":["回复","中文"],"confidence":0.9}]',
    });
    await extractWithModel(
      store,
      { userMessages: ["不用回复，少打字"], taskIntent: "写回复", success: true, taskId: "task_contain" },
      complete,
      "test-model",
    );
    const fresh = store.all().find((e) => e.content.includes("不用回复"));
    assert.ok(fresh, "新条目要入库");
    assert.notEqual(fresh.supersedes, old.id, "对象不同（中文回复 vs 回复）不算矛盾，不能把旧偏好标 superseded");
  } finally {
    cleanup();
  }
});

test("整理：没有 supersedes 字段的历史矛盾条目，主动扫描补链并标 superseded", () => {
  // 真账本 2026-12-08 的两条：模型提炼写的，但没有 supersedes 链（矛盾词对是后加的）。
  const entries = [
    {
      id: "old_sk", kind: "user" as const,
      content: "写文档类任务的固定做法：先写后补——第一步先用 files 的 write 建出骨架文件",
      scope: ["先写后补", "骨架文件", "写文档"], confidence: 0.85, source: "llm:task_a",
      created_at: "2026-11-30T00:28:15.113Z",
    },
    {
      id: "new_one", kind: "user" as const,
      content: "写文档类任务改为：把源码全部读完之后一次性写出整篇，不要先建骨架文件",
      scope: ["写文档", "一次性写完"], confidence: 0.85, source: "llm:task_b",
      created_at: "2026-11-30T01:36:05.367Z",
    },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.entries.length, 2, "两条都在（不删）");
  assert.equal(result.supersededCount, 1, "主动扫描应标 1 条 superseded");
  const old = result.entries.find((e) => e.id === "old_sk")!;
  const fresh = result.entries.find((e) => e.id === "new_one")!;
  assert.equal(old.status, "superseded", "较早那条被标 superseded");
  assert.equal(fresh.supersedes, "old_sk", "较晚那条记 supersedes 指向较早那条");
  assert.equal(fresh.status, undefined, "较晚那条保持 active");
});

test("整理：主动矛盾扫描不误伤 scope 无交集的条目", () => {
  const entries = [
    {
      id: "a", kind: "user" as const,
      content: "先写骨架文件再补内容", scope: ["写文档"],
      confidence: 0.8, source: "s1", created_at: "2026-01-01",
    },
    {
      id: "b", kind: "user" as const,
      content: "一次性写出整篇", scope: ["发邮件"],
      confidence: 0.8, source: "s2", created_at: "2026-02-01",
    },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.supersededCount, 0, "scope 无交集不构成矛盾");
  assert.ok(result.entries.every((e) => e.supersedes === undefined));
});

test("整理：task 类条目之间不跑矛盾消解（任务流水互相不是矛盾）", () => {
  const entries = [
    {
      id: "t1", kind: "task" as const,
      content: "成功完成：只读分析，不要写文件、不要改代码", scope: ["只读分析"],
      confidence: 0.8, source: "task:a", created_at: "2026-01-01",
    },
    {
      id: "t2", kind: "task" as const,
      content: "失败教训：写文件、改代码都试过了", scope: ["只读分析"],
      confidence: 0.6, source: "task:b", created_at: "2026-02-01",
    },
  ];
  const result = consolidateMemories(entries);
  assert.equal(result.supersededCount, 0, "task 流水不做矛盾消解");
});

test("提炼入库：任务来源、无承诺词的 user 候选压成 task（防污染偏好）", async () => {
  const { store, cleanup } = tempStore();
  try {
    // 模型可能把「这次任务里的要求」标成 user；没有「以后/记住/每次」就不该算偏好。
    const complete = async () => ({
      text: '[{"kind":"user","content":"只用 rg/grep 看代码，不要跑探针脚本","scope":["只读分析"],"confidence":0.8}]',
    });
    await extractWithModel(
      store,
      { userMessages: ["只用 rg/grep 看代码，不要跑探针脚本"], taskIntent: "只读看代码", success: true, taskId: "task_coerce" },
      complete,
      "test-model",
    );
    const entry = store.all()[0]!;
    assert.equal(entry.kind, "task", "无承诺词的任务来源偏好压成 task");
    assert.equal(entry.source, "llm:task_coerce");
  } finally {
    cleanup();
  }
});
