/**
 * src/dispatch/worker-phone-prompt.test.ts —— 工人的系统提示词要认识手机两只手。
 *
 * 2026-12-17 线上实测：任务原话点名 phone_task，工人还是用 exec 翻了 23 步——
 * 因为提示词里没有「手机任务用 phone_task」这一条，只有工具名躺在工具表里。
 * 这里钉住：有这只手才给这句，没有就不提。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { getTask, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { systemPrompt } from "./local-worker.ts";

test("手机两只手：有 phone/phone_task 才注入指引，没有就不提", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const taskId = createTask(tmp.db, { intent: "让手机打开设置" });
    const task = getTask(tmp.db, taskId);
    assert.ok(task);

    const withPhone = systemPrompt(tmp.db, task, ["practice", "phone", "phone_task"]);
    assert.match(withPhone, /读手机上的屏幕文字/);
    assert.match(withPhone, /让手机去做事/);
    assert.match(withPhone, /run\/answer\/steer\/cancel 会出请示卡/);
    assert.match(withPhone, /说手机就调 phone/);

    const without = systemPrompt(tmp.db, task, ["practice", "files"]);
    assert.doesNotMatch(without, /phone_task/);
    assert.doesNotMatch(without, /读手机上的屏幕文字/);
  } finally {
    tmp.cleanup();
  }
});
