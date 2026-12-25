/**
 * src/memory/recall-filter.test.ts —— DONG-5 按人/项目/时间召回 + 老数据兼容测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./index.ts";
import {
  inferMemoryMeta,
  parseMemoryTimeRange,
  filterMemoriesByMeta,
  applyMemoryQueryFilter,
} from "./recall-filter.ts";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0); // 2026-12-25T12:00:00Z

// ── inferMemoryMeta ──────────────────────────────────────────────────────────

test("inferMemoryMeta：普通闲聊不乱猜人名/项目", () => {
  const meta = inferMemoryMeta("今天天气不错，随便聊聊，记得晚上买菜", NOW);
  assert.equal(meta.person, undefined);
  assert.equal(meta.project, undefined);
  assert.deepEqual(meta.topics ?? [], []);
});

test("inferMemoryMeta：@张三 / 和李四确认 / 跟王五聊 提 person", () => {
  assert.equal(inferMemoryMeta("@张三 明天把报告发我", NOW).person, "张三");
  assert.equal(inferMemoryMeta("和李四确认了交付时间", NOW).person, "李四");
  assert.equal(inferMemoryMeta("跟王五确认一下预算", NOW).person, "王五");
});

test("inferMemoryMeta：项目 Alpha / 「项目X」/ 在 龙腾 项目里 提 project", () => {
  assert.equal(inferMemoryMeta("项目 Alpha 的进度更新", NOW).project, "Alpha");
  assert.equal(inferMemoryMeta("「项目X」本周要上线", NOW).project, "X");
  assert.equal(inferMemoryMeta("在 龙腾 项目里修了登录页", NOW).project, "龙腾");
});

test("inferMemoryMeta：#标签 与 主题： 提 topics，时间词换 occurred_at", () => {
  const meta = inferMemoryMeta("复盘 #发布 #监控 主题：稳定性", NOW);
  assert.ok((meta.topics ?? []).includes("发布"));
  assert.ok((meta.topics ?? []).includes("监控"));
  assert.ok((meta.topics ?? []).includes("稳定性"));
  assert.equal(inferMemoryMeta("昨天跟进了合同", NOW).occurred_at, "2026-12-24");
  assert.equal(inferMemoryMeta("2026-12-20 上线了新版本", NOW).occurred_at, "2026-12-20");
});

// ── parseMemoryTimeRange ─────────────────────────────────────────────────────

test("parseMemoryTimeRange：今天/昨天/近7天/起止日期", () => {
  assert.deepEqual(parseMemoryTimeRange("今天", NOW), { from: "2026-12-25", to: "2026-12-25" });
  assert.deepEqual(parseMemoryTimeRange("昨天", NOW), { from: "2026-12-24", to: "2026-12-24" });
  assert.deepEqual(parseMemoryTimeRange("近7天", NOW), { from: "2026-12-19", to: "2026-12-25" });
  assert.deepEqual(parseMemoryTimeRange("2026-12-20～2026-12-22", NOW), {
    from: "2026-12-20",
    to: "2026-12-22",
  });
  assert.deepEqual(parseMemoryTimeRange("2026-12-20", NOW), { from: "2026-12-20", to: "2026-12-20" });
  assert.deepEqual(parseMemoryTimeRange("随便什么", NOW), {});
});

// ── 老数据兼容 + 新字段落盘 ──────────────────────────────────────────────────

test("999 条无新字段老 JSONL：加载不丢字段不报错，新字段可落盘重读", () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-filter-test-"));
  try {
    const file = join(dir, "memory.jsonl");
    const lines: string[] = [];
    for (let i = 0; i < 999; i++) {
      lines.push(
        JSON.stringify({
          id: `old_${i}`,
          kind: i % 3 === 0 ? "user" : "task",
          content: `老记忆内容 ${i}`,
          scope: ["老scope"],
          confidence: 0.8,
          source: "session",
          created_at: "2026-12-01T00:00:00.000Z",
        }),
      );
    }
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    const store = new MemoryStore(file);
    assert.equal(store.count(), 999);
    const first = store.all()[0];
    assert.equal(first.content, "老记忆内容 0");
    assert.equal(first.person, undefined);
    assert.deepEqual(first.scope, ["老scope"]);

    const added = store.add("task", "跟进客户反馈", {
      person: "赵六",
      project: "Alpha",
      topics: ["反馈"],
      occurred_at: "2026-12-24",
    });
    assert.equal(added.person, "赵六");

    const store2 = new MemoryStore(file);
    const reread = store2.all().find((e) => e.id === added.id);
    assert.ok(reread);
    assert.equal(reread!.person, "赵六");
    assert.equal(reread!.project, "Alpha");
    assert.deepEqual(reread!.topics, ["反馈"]);
    assert.equal(reread!.occurred_at, "2026-12-24");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("add 未显式提供新字段时从内容推断，显式提供时不覆盖", () => {
  const dir = mkdtempSync(join(tmpdir(), "recall-filter-test-"));
  try {
    const store = new MemoryStore(join(dir, "memory.jsonl"));
    const inferred = store.add("task", "和李四确认了项目 Alpha 的排期 #排期");
    assert.equal(inferred.person, "李四");
    assert.equal(inferred.project, "Alpha");
    assert.ok((inferred.topics ?? []).includes("排期"));

    const plain = store.add("context", "今天天气不错，随便聊聊");
    assert.equal(plain.person, undefined);
    assert.equal(plain.project, undefined);

    const explicit = store.add("task", "和孙七确认项目 Beta", { person: "王五", project: "Gamma" });
    assert.equal(explicit.person, "王五");
    assert.equal(explicit.project, "Gamma");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── filterMemoriesByMeta / applyMemoryQueryFilter ────────────────────────────

type Item = {
  id: string;
  content?: string;
  person?: string;
  project?: string;
  topics?: string[];
  scope?: string[];
  kind?: string;
  created_at?: string;
  occurred_at?: string;
};

const ITEMS: Item[] = [
  {
    id: "a",
    content: "和张三确认项目 Alpha 的交付计划 #交付",
    person: "张三",
    project: "Alpha",
    topics: ["交付"],
    created_at: "2026-12-20T10:00:00.000Z",
    occurred_at: "2026-12-21",
  },
  {
    id: "b",
    content: "项目 Alpha 日常维护",
    project: "Alpha",
    created_at: "2026-12-24T10:00:00.000Z",
  },
  {
    id: "c",
    content: "#交付 流程复盘",
    topics: ["交付"],
    created_at: "2026-12-10T10:00:00.000Z",
  },
  {
    id: "d",
    content: "老数据没字段",
    created_at: "2026-12-25T00:00:00.000Z",
  },
];

test("filterMemoriesByMeta：person/project/topic/时间窗 组合过滤且纯函数", () => {
  const snapshot = JSON.stringify(ITEMS);
  const byPerson = filterMemoriesByMeta(ITEMS, { person: "张三" }, NOW);
  assert.deepEqual(byPerson.map((x) => x.id), ["a"]);

  const byProject = filterMemoriesByMeta(ITEMS, { project: "Alpha" }, NOW);
  assert.deepEqual(byProject.map((x) => x.id).sort(), ["a", "b"]);

  const byTopic = filterMemoriesByMeta(ITEMS, { topic: "交付" }, NOW);
  assert.deepEqual(byTopic.map((x) => x.id).sort(), ["a", "c"]);

  const combined = filterMemoriesByMeta(
    ITEMS,
    { person: "张三", project: "Alpha", topic: "交付", from: "2026-12-21", to: "2026-12-21" },
    NOW,
  );
  assert.deepEqual(combined.map((x) => x.id), ["a"]);

  // 边界日期闭区间：created_at 2026-12-24 纳入；occurred_at 优先于 created_at
  const boundary = filterMemoriesByMeta(ITEMS, { from: "2026-12-24", to: "2026-12-24" }, NOW);
  assert.deepEqual(boundary.map((x) => x.id).sort(), ["b"]);
  const withEnds = filterMemoriesByMeta(ITEMS, { from: "2026-12-21", to: "2026-12-24" }, NOW);
  assert.deepEqual(withEnds.map((x) => x.id).sort(), ["a", "b"]);
  // a 的 occurred_at=2026-12-21 优先于 created_at=2026-12-20
  const byOccurred = filterMemoriesByMeta(ITEMS, { from: "2026-12-20", to: "2026-12-20" }, NOW);
  assert.deepEqual(byOccurred.map((x) => x.id), []);

  const byQuery = filterMemoriesByMeta(ITEMS, { query: "交付计划" }, NOW);
  assert.deepEqual(byQuery.map((x) => x.id), ["a"]);

  // 纯函数不改原数组/原对象
  assert.equal(JSON.stringify(ITEMS), snapshot);
});

test("applyMemoryQueryFilter：有 query 按相关性降序，无 query 按 created_at 倒序", () => {
  const items: Item[] = [
    { id: "low", content: "股票 偶尔提及", scope: [], kind: "task", created_at: "2026-12-25T00:00:00.000Z" },
    { id: "high", content: "股票短线 弱转强 股票 竞价量", scope: ["股票"], kind: "user", created_at: "2026-12-01T00:00:00.000Z" },
    { id: "none", content: "完全无关的内容", scope: [], kind: "task", created_at: "2026-12-24T00:00:00.000Z" },
  ];
  const ranked = applyMemoryQueryFilter(items, { query: "股票短线 竞价量" }, NOW);
  assert.equal(ranked[0]?.id, "high");
  assert.ok(!ranked.some((x) => x.id === "none"));

  const sorted = applyMemoryQueryFilter(items, {}, NOW);
  assert.deepEqual(sorted.map((x) => x.id), ["low", "none", "high"]);
});
