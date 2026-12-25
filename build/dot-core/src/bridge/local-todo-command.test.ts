/**
 * local-todo-command.test.ts —— 本机待办固定命令（记待办 / 本机待办 / 完成待办）。
 *
 * 覆盖：命令解析不误伤普通待办问句；命令走统一消息入口直接回结果、不建任务；
 * 记 → 看 → 完成全周期；重复记不新建；超长拒绝。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { listTodoItems, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { parseLocalTodoCommand } from "./message-commands.ts";
import { createMessageRouter } from "./message-router.ts";

function fixture() {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const router = createMessageRouter({
    db: () => tmp.db,
    invoke: async () => ({ status: 404, body: {} }),
    log: () => {},
  });
  const say = (text: string) =>
    router.processMessage({ text, channel: "desktop", messageId: "m1" });
  return { db: tmp.db, say, cleanup: tmp.cleanup };
}

test("parseLocalTodoCommand：只认本机待办固定句式，不抢通用待办问句", () => {
  assert.deepEqual(parseLocalTodoCommand("记待办 明天交电费"), { kind: "todo_add", text: "明天交电费" });
  assert.deepEqual(parseLocalTodoCommand("帮我记个待办：下午取快递。"), { kind: "todo_add", text: "下午取快递" });
  assert.deepEqual(parseLocalTodoCommand("本机待办"), { kind: "todo_list" });
  assert.deepEqual(parseLocalTodoCommand("看看本地待办清单"), { kind: "todo_list" });
  assert.deepEqual(parseLocalTodoCommand("完成待办 #1"), { kind: "todo_done", key: "#1" });
  assert.deepEqual(parseLocalTodoCommand("把待办完成"), null);
  assert.deepEqual(parseLocalTodoCommand("我的待办有哪些"), null);
  assert.deepEqual(parseLocalTodoCommand("帮我记个提醒明天交电费"), null);
});

test("本机待办命令：记 → 重复记 → 看 → 完成全周期，不建任务", async () => {
  const f = fixture();
  try {
    const added = await f.say("记待办 明天交电费");
    assert.equal(added.body.kind, "command");
    assert.match(String(added.body.text), /已记下待办：明天交电费/);
    assert.equal(listTodoItems(f.db).filter((r) => r.source === "local").length, 1);

    const dup = await f.say("记待办 明天交电费");
    assert.match(String(dup.body.text), /待办已在清单里/);
    assert.equal(listTodoItems(f.db).filter((r) => r.source === "local").length, 1, "重复记不新建行");

    await f.say("记待办 下午取快递");
    const listed = await f.say("本机待办");
    assert.match(String(listed.body.text), /本机未完成待办（2 条）/);
    assert.match(String(listed.body.text), /1\. 明天交电费/);
    assert.match(String(listed.body.text), /2\. 下午取快递/);

    const done = await f.say("完成待办 #1");
    assert.match(String(done.body.text), /已完成待办：明天交电费/);
    const after = await f.say("本机待办");
    assert.match(String(after.body.text), /1\. 下午取快递/);
  } finally {
    f.cleanup();
  }
});

test("本机待办命令：超长拒绝、没找到给提示", async () => {
  const f = fixture();
  try {
    const tooLong = await f.say(`记待办 ${"字".repeat(201)}`);
    assert.match(String(tooLong.body.text), /最多 200 字/);
    const missing = await f.say("完成待办 不存在的事");
    assert.match(String(missing.body.text), /没找到/);
    const empty = await f.say("本机待办");
    assert.match(String(empty.body.text), /本机没有未完成的待办/);
  } finally {
    f.cleanup();
  }
});
