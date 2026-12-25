/**
 * src/hands/goal-track.test.ts —— 长期目标手（goal_track）验收。
 *
 * 覆盖：动作分发、读 1 档写 2 档、参数校验、registry/catalog 注册与运行时 dotDir 接线。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../config.ts";
import { migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { resetGoalServiceCache } from "../agenda/goals.ts";
import { createGoalTrackHand, GOAL_TRACK_TOOL_NAME } from "./goal-track.ts";
import { GOAL_TRACK_TOOL_NAME as NAME_FROM_TOOL_NAMES } from "./tool-names.ts";
import { HAND_REGISTRY, toHandToolSpec, toHandToolNames } from "./registry.ts";
import { HAND_CATALOG } from "./catalog.ts";
import type { HandDeps, HandOutcome } from "./hand.ts";

function fixture() {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dotDir = mkdtempSync(join(tmpdir(), "dot-goal-track-"));
  const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
  const hand = createGoalTrackHand(deps, { dotDir });
  const taskId = createTask(tmp.db, { intent: "跟踪长期目标" });
  const run = (action: string, params?: Record<string, unknown>): Promise<HandOutcome> =>
    hand.run({ taskId, action, ...(params === undefined ? {} : { params }) });
  return {
    dotDir,
    deps,
    taskId,
    run,
    cleanup: () => {
      resetGoalServiceCache();
      tmp.cleanup();
      rmSync(dotDir, { recursive: true, force: true });
    },
  };
}

test("goal_track：create → list → get → update → report 全流程与分档", async () => {
  const f = fixture();
  try {
    const empty = await f.run("list");
    assert.equal(empty.ok, true, empty.text);
    assert.equal(empty.tier, 1, "list 只读 1 档");
    assert.match(empty.text, /还没有长期目标/);

    const created = await f.run("create", { title: "项目 A", milestones: "设计, 开发" });
    assert.equal(created.ok, true, created.text);
    assert.equal(created.tier, 2, "create 写动作 2 档");
    assert.match(created.text, /已新建长期目标：项目 A/);
    const data = created.data as { goal?: { id: string; milestones: Array<{ id: string }> } };
    const goalId = data.goal?.id ?? "";
    assert.match(goalId, /^goal_/);
    assert.ok(existsSync(join(f.dotDir, "state", "goals.json")), "落盘到 <dotDir>/state/goals.json");

    const listed = await f.run("list");
    assert.equal(listed.ok, true);
    assert.equal(listed.tier, 1);
    assert.match(listed.text, /项目 A/);

    const got = await f.run("get", { id: goalId });
    assert.equal(got.ok, true, got.text);
    assert.equal(got.tier, 1);
    assert.match(got.text, /项目 A/);
    assert.match(got.text, /设计/);

    const msId = data.goal?.milestones[0]?.id ?? "";
    const updated = await f.run("update", {
      id: goalId,
      note: "设计完成",
      milestoneId: msId,
      milestoneDone: true,
      linkTaskId: "task_001",
    });
    assert.equal(updated.ok, true, updated.text);
    assert.equal(updated.tier, 2, "update 写动作 2 档");
    assert.match(updated.text, /50%/);

    const reported = await f.run("report", { id: goalId });
    assert.equal(reported.ok, true, reported.text);
    assert.equal(reported.tier, 1, "report 只读 1 档");
    assert.match(reported.text, /项目 A/);
    assert.match(reported.text, /跨会话续接简报/);
    assert.match(reported.text, /task_001/);
  } finally {
    f.cleanup();
  }
});

test("goal_track：动作与参数校验", async () => {
  const f = fixture();
  try {
    const badAction = await f.run("nope");
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, "bad_action");

    const noTitle = await f.run("create", {});
    assert.equal(noTitle.ok, false);
    assert.match(noTitle.text, /title/);

    const longTitle = await f.run("create", { title: "字".repeat(201) });
    assert.equal(longTitle.ok, false);
    assert.match(longTitle.text, /最多 200 字/);

    const noIdGet = await f.run("get", {});
    assert.equal(noIdGet.ok, false);
    assert.match(noIdGet.text, /id/);

    const missingGet = await f.run("get", { id: "goal_nope" });
    assert.equal(missingGet.ok, false);
    assert.match(missingGet.text, /没找到/);

    const missingUpdate = await f.run("update", { id: "goal_nope", note: "x" });
    assert.equal(missingUpdate.ok, false);
    assert.match(missingUpdate.text, /没找到/);

    const created = await f.run("create", { title: "校验目标" });
    const goalId = (created.data as { goal?: { id: string } }).goal?.id ?? "";

    const badStatus = await f.run("update", { id: goalId, status: "bogus" });
    assert.equal(badStatus.ok, false);
    assert.match(badStatus.text, /status/);

    const badProgress = await f.run("update", { id: goalId, progress: "abc" });
    assert.equal(badProgress.ok, false);

    const badMilestone = await f.run("update", { id: goalId, milestoneId: "ms_nope", milestoneDone: true });
    assert.equal(badMilestone.ok, false);
    assert.match(badMilestone.text, /里程碑/);

    const missingReport = await f.run("report", { id: "goal_nope" });
    assert.equal(missingReport.ok, false);
    assert.match(missingReport.text, /没找到/);
  } finally {
    f.cleanup();
  }
});

test("goal_track：注册到 registry / catalog，运行时从 triggersPath 推导 dotDir", async () => {
  assert.equal(GOAL_TRACK_TOOL_NAME, "goal_track");
  assert.equal(NAME_FROM_TOOL_NAMES, "goal_track");
  const reg = HAND_REGISTRY.find((h) => h.name === GOAL_TRACK_TOOL_NAME);
  assert.ok(reg, "registry 里要有 goal_track");
  assert.equal(reg.kind, "hand");
  assert.deepEqual([...reg.readOnlyActions].sort(), ["get", "list", "report"]);
  assert.ok(reg.actions?.includes("create") && reg.actions?.includes("update"));
  assert.ok(reg.description !== undefined && reg.parameters !== undefined);
  assert.ok(toHandToolNames().includes(GOAL_TRACK_TOOL_NAME));
  const entry = HAND_CATALOG.find((e) => e.name === GOAL_TRACK_TOOL_NAME);
  assert.ok(entry, "catalog 派生里要有 goal_track");
  assert.deepEqual(entry.replyTools, [], "不给直答挂只读工具");

  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "dot-goal-track-reg-"));
  try {
    const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
    const taskId = createTask(tmp.db, { intent: "注册接线" });
    const spec = toHandToolSpec(reg, deps, {
      config: defaultConfig(),
      feishuCreds: null,
      todoRulesPath: join(dir, "todo-rules.json"),
      triggersPath: join(dir, "triggers.json"),
    });
    assert.equal(spec.name, "goal_track");
    const outcome = await spec.run({ taskId, action: "create", params: { title: "运行时目标" } });
    assert.equal(outcome.ok, true, outcome.text);
    assert.ok(existsSync(join(dir, "state", "goals.json")), "dotDir 取 triggersPath 所在目录");
  } finally {
    resetGoalServiceCache();
    tmp.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
