/**
 * src/dispatch/worker-router-phone.test.ts —— 手机任务不派无头工人。
 *
 * 2026-12-17 线上实测：意图点名 phone_task，无头工人（工具表里没有这只手）拿
 * read/exec 翻了 23 步；只读的 list 任务零步骤就回了一句结论。手机两只手只挂在
 * 本机工人身上，所以带手机词的意图一律按 4 档判，路由回落本机工人。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTask, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { taskTierOf } from "./worker-router.ts";

test("带手机词的意图判 4 档（不派无头工人），普通只读任务仍是 1 档", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const phoneTask = createTask(tmp.db, {
      intent: "用 phone_task 的 list 动作看手机上最近 3 个任务",
      declared: {},
      source: "test",
    });
    const phoneVerdict = taskTierOf(phoneTask);
    assert.equal(phoneVerdict.tier, 4);
    assert.equal(phoneVerdict.rule, "phone_hand_local_only");

    const plain = createTask(tmp.db, {
      intent: "read the config and summarize",
      declared: { workspace: "C:/Users/user/Documents/练习" },
      source: "test",
    });
    assert.equal(taskTierOf(plain).tier, 1);
  } finally {
    tmp.cleanup();
  }
});
