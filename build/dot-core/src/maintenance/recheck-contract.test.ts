/** maintenance/recheck-contract.test.ts —— 契约重验运维入口的回归测试（用临时账本，不碰真实账本）。 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { createTask, getTask, setTaskState } from "../ledger/records.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { declaredWorkspaceOf } from "../hands/files.ts";
import { checkContract, parseContract } from "../plan/contract.ts";

const deps = { declaredWorkspaceOf, checkContract, parseContract };

function freshDb() {
  const t = makeTempDb();
  migrate(t.db);
  return t;
}
import {
  isRecheckable,
  listRecheckable,
  parseRecheckArgs,
  recheckOne,
} from "./recheck-contract.ts";

function settledWithDeliverable(
  target: "paused" | "failed",
  reason: string,
  minBytes = 20,
  forbid = "待补：占位",
) {
  const f = freshDb();
  const ws = mkdtempSync(join(tmpdir(), "dot-recheck-"));
  const task = createTask(f.db, {
    intent: "写说明",
    source: "test",
    state: "running",
    declared: {
      workspace: ws,
      contract: {
        version: 1,
        goal: "",
        constraints: [],
        deliverables: [
          {
            id: "d1",
            description: "说明文件",
            type: "file",
            path: "说明.md",
            done_when: "写完",
            min_bytes: minBytes,
            content_forbid: forbid,
          },
        ],
      },
    },
  });
  // 走到目标状态，带上对应的理由。
  setTaskState(f.db, task.id, target, { reason, expect: ["running"] });
  return { f, ws, taskId: task.id };
}

function pausedWithDeliverable(minBytes = 20, forbid = "待补：占位") {
  return settledWithDeliverable("paused", "契约没完成：还有 1 个交付物没交（d1）", minBytes, forbid);
}

test("isRecheckable：契约暂停、步数耗尽、模型中断可重验，其它失败不行", () => {
  assert.equal(isRecheckable("契约没完成：还有 1 个交付物"), true);
  assert.equal(isRecheckable("工人会话报错：到 40 步还没收工"), true);
  assert.equal(isRecheckable("工人会话报错：模型调用失败"), true);
  assert.equal(isRecheckable("等审批"), false);
  assert.equal(isRecheckable("有 2 步没成功"), false);
  assert.equal(isRecheckable(null), false);
});

test("契约重验：交付物补全后转 done，并写 state_reason", () => {
  const { f, ws, taskId } = pausedWithDeliverable();
  try {
    writeFileSync(join(ws, "说明.md"), "实质内容，讲清楚一件事。".repeat(10), "utf8");
    const r = recheckOne(f.db, taskId, deps);
    assert.equal(r.action, "done", r.detail);
    const after = getTask(f.db, taskId)!;
    assert.equal(after.state, "done");
    assert.match(after.state_reason ?? "", /契约重验通过/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：内容还是占位骨架时保持 paused", () => {
  const { f, ws, taskId } = pausedWithDeliverable();
  try {
    writeFileSync(join(ws, "说明.md"), "（待补：占位）".repeat(20), "utf8");
    const r = recheckOne(f.db, taskId, deps);
    assert.equal(r.action, "kept", r.detail);
    assert.equal(getTask(f.db, taskId)!.state, "paused");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：dry 不写库，但仍报告可处理", () => {
  const { f, ws, taskId } = pausedWithDeliverable();
  try {
    writeFileSync(join(ws, "说明.md"), "实质内容，讲清楚一件事。".repeat(10), "utf8");
    const r = recheckOne(f.db, taskId, deps, true);
    assert.equal(r.action, "done");
    assert.equal(getTask(f.db, taskId)!.state, "paused", "dry 不能改状态");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：旧禁词误伤「占位符」，按收敛规则复核后转 done", () => {
  const { f, ws, taskId } = settledWithDeliverable(
    "paused",
    "契约没完成：还有 1 个交付物没交（d1）",
    20,
    "待补|待填|占位|TODO",
  );
  try {
    writeFileSync(join(ws, "说明.md"), "正文用了占位符这个技术术语，内容扎实。".repeat(10), "utf8");
    const r = recheckOne(f.db, taskId, deps);
    assert.equal(r.action, "done", r.detail);
    assert.match(getTask(f.db, taskId)!.state_reason ?? "", /禁词过时误伤/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：真有偷懒标记时不翻案，保持 paused", () => {
  const { f, ws, taskId } = settledWithDeliverable(
    "paused",
    "契约没完成：还有 1 个交付物没交（d1）",
    20,
    "待补|待填|占位|TODO",
  );
  try {
    writeFileSync(join(ws, "说明.md"), "正文第一段。\n（待补内容：稍后写）\n" + "实质内容。".repeat(20), "utf8");
    const r = recheckOne(f.db, taskId, deps);
    assert.equal(r.action, "kept", r.detail);
    assert.equal(getTask(f.db, taskId)!.state, "paused");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：failed 步数耗尽但交付达标，合法转 done", () => {
  const { f, ws, taskId } = settledWithDeliverable(
    "failed",
    "工人会话报错：到 40 步还没收工",
  );
  try {
    writeFileSync(join(ws, "说明.md"), "实质内容，讲清楚一件事。".repeat(10), "utf8");
    const r = recheckOne(f.db, taskId, deps);
    assert.equal(r.action, "done", r.detail);
    const after = getTask(f.db, taskId)!;
    assert.equal(after.state, "done");
    assert.match(after.state_reason ?? "", /原 failed 因会话中断/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：非可重验理由的任务跳过，list 只列可重验的", () => {
  const f = freshDb();
  const task = createTask(f.db, { intent: "x", source: "test", state: "running", declared: {} });
  setTaskState(f.db, task.id, "failed", { reason: "有 2 步没成功", expect: ["running"] });
  try {
    assert.deepEqual(listRecheckable(f.db), []);
    assert.equal(recheckOne(f.db, task.id, deps).action, "skipped");
  } finally {
    f.cleanup();
  }
});

test("parseRecheckArgs：--help 不触发全量翻案，未知 flag 报错", () => {
  // 真机踩坑：敲 --help 想看用法，旧逻辑过滤 -- 开头参数后执行了全量写库。
  const help = parseRecheckArgs(["--help"]);
  assert.equal(help.help, true);
  assert.deepEqual(help.ids, [], "帮助请求不能带任何任务 id");
  assert.equal(help.error, null);

  const shortHelp = parseRecheckArgs(["-h", "task_x"]);
  assert.equal(shortHelp.help, true);
  assert.deepEqual(shortHelp.ids, [], "帮助请求优先，不解析任务 id");

  const unknown = parseRecheckArgs(["--force", "task_x"]);
  assert.equal(unknown.error, "未知参数：--force");
  assert.deepEqual(unknown.ids, [], "未知 flag 不能悄悄退化成全量");

  const normal = parseRecheckArgs(["--dry", "task_a", "task_b"]);
  assert.equal(normal.dry, true);
  assert.equal(normal.help, false);
  assert.equal(normal.error, null);
  assert.deepEqual(normal.ids, ["task_a", "task_b"]);
});
