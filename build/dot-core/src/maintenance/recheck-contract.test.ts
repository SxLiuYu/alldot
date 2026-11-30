/** maintenance/recheck-contract.test.ts —— 契约重验运维入口的回归测试（用临时账本，不碰真实账本）。 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { createTask, getTask, setTaskState } from "../ledger/records.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";

function freshDb() {
  const t = makeTempDb();
  migrate(t.db);
  return t;
}
import {
  isContractPaused,
  listContractPaused,
  recheckOne,
} from "./recheck-contract.ts";

function pausedWithDeliverable(minBytes = 20, forbid = "待补：占位") {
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
  // 走到 paused，并带上「契约没完成」的理由（模拟当时的误伤）。
  setTaskState(f.db, task.id, "paused", {
    reason: "契约没完成：还有 1 个交付物没交（d1）",
    expect: ["running"],
  });
  return { f, ws, taskId: task.id };
}

test("isContractPaused：只认带「契约没完成」理由的暂停", () => {
  assert.equal(isContractPaused("契约没完成：还有 1 个交付物"), true);
  assert.equal(isContractPaused("等审批"), false);
  assert.equal(isContractPaused(null), false);
});

test("契约重验：交付物补全后转 done，并写 state_reason", () => {
  const { f, ws, taskId } = pausedWithDeliverable();
  try {
    writeFileSync(join(ws, "说明.md"), "实质内容，讲清楚一件事。".repeat(10), "utf8");
    const r = recheckOne(f.db, taskId);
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
    const r = recheckOne(f.db, taskId);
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
    const r = recheckOne(f.db, taskId, true);
    assert.equal(r.action, "done");
    assert.equal(getTask(f.db, taskId)!.state, "paused", "dry 不能改状态");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    f.cleanup();
  }
});

test("契约重验：非契约暂停的任务跳过，list 只列契约暂停", () => {
  const f = freshDb();
  const task = createTask(f.db, { intent: "x", source: "test", state: "running", declared: {} });
  setTaskState(f.db, task.id, "paused", { reason: "等审批", expect: ["running"] });
  try {
    assert.deepEqual(listContractPaused(f.db), []);
    assert.equal(recheckOne(f.db, task.id).action, "skipped");
  } finally {
    f.cleanup();
  }
});
