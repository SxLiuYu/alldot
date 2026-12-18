/**
 * src/dispatch/worker-router-localmcp.test.ts —— 本机引擎任务不派无头工人。
 *
 * 2026-12-18：localmcp 手（把编码任务派给本机 ZCode 等引擎）只挂在本机工人身上，
 * 无头工人的工具表里没有它。所以意图/声明里点到 localmcp、本机 ZCode、本机引擎时
 * 一律按 4 档判，路由回落本机工人；普通的只读任务不受影响。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createTask, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { taskTierOf } from "./worker-router.ts";

test("带 localmcp / 本机 ZCode 词的意图判 4 档（不派无头工人），普通只读任务仍是 1 档", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    for (const intent of [
      "用 localmcp 的 agents 动作看本机引擎和最近会话",
      "让本机 ZCode 改一下 README 并跑测试",
      "让本机引擎帮我看下这个项目",
    ]) {
      const task = createTask(tmp.db, {
        intent,
        declared: { workspace: "C:/Users/user/Documents/研究/dot" },
        source: "test",
      });
      const verdict = taskTierOf(task);
      assert.equal(verdict.tier, 4, intent);
      assert.equal(verdict.rule, "localmcp_hand_local_only", intent);
    }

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
