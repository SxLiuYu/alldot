import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { archiveTaskUserMemory, isTaskSourcedUser, planTaskUserArchive } from "./archive-task-user-memory.mjs";

const rows = [
  { id: "m1", kind: "user", source: "task:t1", content: "[禁止] 别翻旧邮件", status: "active" },
  { id: "m2", kind: "user", source: "llm:task_t2", content: "[习惯] 先给结论", status: "active" },
  { id: "m3", kind: "user", source: "user-said", content: "我喜欢喝咖啡", status: "active" },
  { id: "m4", kind: "task", source: "task:t1", content: "任务经验", status: "active" },
  { id: "m5", kind: "user", source: "task:t3", content: "已归档过", status: "deprecated" },
];

test("planTaskUserArchive：只归档 task 来源的 active user 条目，不删内容", () => {
  const plan = planTaskUserArchive(rows);
  assert.deepEqual(plan.archivedIds.sort(), ["m1", "m2"]);
  assert.equal(plan.entries.length, rows.length, "条数不变（归档不是删除）");
  assert.equal(plan.entries.find((e) => e.id === "m1").status, "deprecated");
  assert.equal(plan.entries.find((e) => e.id === "m1").content, rows[0].content);
  assert.equal(plan.entries.find((e) => e.id === "m3").status, "active", "用户亲口说的不动");
  assert.equal(plan.entries.find((e) => e.id === "m4").status, "active", "非 user 不动");
  assert.equal(isTaskSourcedUser({ kind: "user", source: "llm:task_x" }), true);
  assert.equal(isTaskSourcedUser({ kind: "user", source: "feishu" }), false);
});

test("archiveTaskUserMemory：dryRun 不写文件；真跑先备份再写，非 JSON 行原样保留", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-archive-mem-"));
  try {
    const file = join(dir, "memory.jsonl");
    const original = rows.map((r) => JSON.stringify(r)).join("\n") + "\nnot json line\n";
    writeFileSync(file, original, "utf8");

    const dry = archiveTaskUserMemory({ filePath: file, dryRun: true });
    assert.equal(dry.archived, 2);
    assert.equal(dry.backupPath, null);
    assert.equal(readFileSync(file, "utf8"), original, "dryRun 不能改文件");

    const r = archiveTaskUserMemory({ filePath: file, now: new Date("2026-12-16T06:00:00Z") });
    assert.equal(r.archived, 2);
    assert.ok(r.backupPath !== null);
    assert.ok(r.backupPath.includes("bak-archive-"));
    const backups = readdirSync(dir).filter((f) => f.includes("bak-archive-"));
    assert.equal(backups.length, 1);
    const after = readFileSync(file, "utf8");
    assert.ok(after.includes("not json line"), "坏行原样留着");
    const parsed = after.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
    assert.equal(parsed.find((e) => e.id === "m1").status, "deprecated");
    assert.equal(parsed.find((e) => e.id === "m2").status, "deprecated");
    assert.equal(parsed.find((e) => e.id === "m3").status, "active");
    assert.equal(parsed.length, rows.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
