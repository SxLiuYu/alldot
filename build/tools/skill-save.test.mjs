/**
 * build/tools/skill-save.test.mjs —— 任务沉淀为技能（J5）的验收。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openLedger } from "../dot-core/src/ledger/db.ts";
import { migrate } from "../dot-core/src/ledger/schema.ts";
import {
  buildSkillMarkdown,
  main,
  saveSkillFromTask,
  slugifySkillName,
} from "./skill-save.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "dot-skill-save-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  return {
    db,
    dbPath,
    dir,
    cleanup: () => {
      try { db.close(); } catch { /* 已关 */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function insertTask(db, { id, state, reason = null, intent }) {
  const ts = "2026-12-25T01:00:00.000Z";
  db.prepare(
    "INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason, blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens, source, source_ref, run_epoch, created_at, updated_at) VALUES (?, NULL, ?, NULL, '{}', ?, ?, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)",
  ).run(id, intent, state, reason, ts, ts);
}

function insertEvent(db, seq, taskId, type, payload) {
  db.prepare(
    "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, '0', ?)",
  ).run(seq, "2026-12-25T01:05:00.000Z", taskId, type, JSON.stringify(payload), `h${seq}`);
}

test("skill-save：slug 归一与 Markdown 生成（frontmatter 名字/描述 + 来源 + 结论）", () => {
  assert.equal(slugifySkillName("Weekly Report!", "task-fallback"), "weekly-report");
  assert.equal(slugifySkillName("中文 名字", "task-fallback"), "task-fallback");
  const md = buildSkillMarkdown({
    taskId: "task_abcd1234",
    intent: "每周  汇总\n销售表格",
    conclusion: '先读 data.csv，再写 "summary.md"；\n检查空行。',
    createdAt: "2026-12-24T10:00:00.000Z",
    slug: "weekly-report",
    title: "每周汇总销售表格",
    savedAt: "2026-12-25T01:00:00.000Z",
  });
  assert.ok(md.startsWith("---\nname: weekly-report\ndescription: \""), md);
  assert.ok(md.includes("每周 汇总 销售表格：先读 data.csv"), md);
  assert.ok(!md.includes('"summary.md"') || md.includes("'summary.md'"), "description 里的双引号换成单引号");
  assert.ok(md.includes("# 每周汇总销售表格"), md);
  assert.ok(md.includes("来源：已完成任务 task_abcd1234（2026-12-24）；沉淀于 2026-12-25。"), md);
  assert.ok(md.includes("## 做法与结论"), md);
  assert.ok(md.includes("检查空行。"), md);
});

test("skill-save：只沉淀 done 任务，写 SKILL.md，重名拒绝，--force 覆盖，--dry-run 不写", () => {
  const ledger = makeLedger();
  const userDir = join(ledger.dir, "skills-user");
  try {
    insertTask(ledger.db, { id: "task_done1234", state: "done", intent: "整理报销单" });
    insertEvent(ledger.db, 1, "task_done1234", "worker_conclusion", { text: "按日期分组后逐张核对金额。" });
    insertTask(ledger.db, { id: "task_fail5678", state: "failed", intent: "写周报", reason: "步还没收工" });

    const dry = saveSkillFromTask({
      dbPath: ledger.dbPath,
      taskId: "task_done1234",
      name: "报销单整理",
      userSkillsDir: userDir,
      dryRun: true,
    });
    assert.equal(dry.slug, "task-done1234", "中文名归一失败回落 task-短id");
    assert.equal(existsSync(dry.path), false, "dry-run 不落盘");

    const saved = saveSkillFromTask({
      dbPath: ledger.dbPath,
      taskId: "task_done1234",
      name: "expense-sort",
      title: "报销单整理",
      userSkillsDir: userDir,
      now: new Date("2026-12-25T01:30:00.000Z"),
    });
    assert.equal(saved.slug, "expense-sort");
    const text = readFileSync(saved.path, "utf8");
    assert.ok(text.includes("name: expense-sort"), text);
    assert.ok(text.includes("按日期分组后逐张核对金额。"), text);
    assert.ok(text.includes("来源：已完成任务 task_done1234"), text);

    assert.throws(
      () => saveSkillFromTask({ dbPath: ledger.dbPath, taskId: "task_done1234", name: "expense-sort", userSkillsDir: userDir }),
      /已存在/,
    );
    const forced = saveSkillFromTask({
      dbPath: ledger.dbPath,
      taskId: "task_done1234",
      name: "expense-sort",
      title: "第二版标题",
      userSkillsDir: userDir,
      force: true,
    });
    assert.ok(readFileSync(forced.path, "utf8").includes("# 第二版标题"));
    assert.throws(
      () => saveSkillFromTask({ dbPath: ledger.dbPath, taskId: "task_fail5678", userSkillsDir: userDir }),
      /只沉淀已完成（done）的任务/,
    );
    assert.throws(
      () => saveSkillFromTask({ dbPath: ledger.dbPath, taskId: "task_nope", userSkillsDir: userDir }),
      /没有任务 task_nope/,
    );
  } finally {
    ledger.cleanup();
  }
});

test("skill-save：main --dry-run --json 输出预览、缺 --task 报用法", () => {
  const ledger = makeLedger();
  const userDir = join(ledger.dir, "skills-user");
  try {
    insertTask(ledger.db, { id: "task_dry0001", state: "done", intent: "发周报" });
    insertEvent(ledger.db, 1, "task_dry0001", "worker_conclusion", { text: "整理后发出。" });
    const out = [];
    const rc = main(
      ["--task", "task_dry0001", "--name", "send-weekly", "--db", ledger.dbPath, "--dir", userDir, "--dry-run", "--json"],
      { log: (s) => out.push(s), error: (s) => out.push(`ERR ${s}`) },
    );
    assert.equal(rc, 0);
    const parsed = JSON.parse(out.join("\n"));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dry_run, true);
    assert.equal(parsed.slug, "send-weekly");
    assert.equal(existsSync(join(userDir, "send-weekly", "SKILL.md")), false);
    const errs = [];
    const rc2 = main([], { log: () => {}, error: (s) => errs.push(s) });
    assert.equal(rc2, 2);
    assert.ok(errs.join("\n").includes("缺少 --task"), errs.join("\n"));
  } finally {
    ledger.cleanup();
  }
});
