/**
 * src/hands/personal-todo.test.ts —— 本机个人待办手（personal_todo）验收。
 *
 * 覆盖：add/list/done 周期、重复 add 不新建、按序号/标题完成、参数校验、
 * 本机待办接进 query_personal_todo 的三态回答。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { defaultConfig } from "../config.ts";
import { listTodoItems, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { createPersonalTodoHand } from "./personal-todo.ts";
import type { HandDeps, HandOutcome } from "./hand.ts";
import { createPersonalTodoToolRunner } from "../reply/todo-source.ts";

function fixture() {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
  const hand = createPersonalTodoHand(deps);
  const taskId = createTask(tmp.db, { intent: "记个待办" });
  const run = (action: string, params?: Record<string, unknown>): Promise<HandOutcome> =>
    hand.run({ taskId, action, ...(params === undefined ? {} : { params }) });
  return {
    db: tmp.db,
    taskId,
    run,
    cleanup: tmp.cleanup,
  };
}

test("personal_todo：add → list → done 全周期，重复 add 不新建", async () => {
  const f = fixture();
  try {
    const empty = await f.run("list");
    assert.equal(empty.ok, true, empty.text);
    assert.match(empty.text, /本机没有未完成的待办/);

    const added = await f.run("add", { text: "明天交电费" });
    assert.equal(added.ok, true, added.text);
    assert.match(added.text, /已记下待办：明天交电费/);
    const rows = listTodoItems(f.db).filter((r) => r.source === "local");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "open");

    const dup = await f.run("add", { text: "明天交电费" });
    assert.equal(dup.ok, true, dup.text);
    assert.match(dup.text, /待办已在清单里/);
    assert.equal(listTodoItems(f.db).filter((r) => r.source === "local").length, 1, "重复 add 不新建行");

    const listed = await f.run("list");
    assert.match(listed.text, /1\. 明天交电费/);

    const done = await f.run("done", { key: "#1" });
    assert.equal(done.ok, true, done.text);
    assert.match(done.text, /已完成待办：明天交电费/);
    assert.equal(listTodoItems(f.db).find((r) => r.source === "local")?.status, "done");

    const after = await f.run("list");
    assert.match(after.text, /本机没有未完成的待办/);
  } finally {
    f.cleanup();
  }
});

test("personal_todo：参数校验与找不到待办", async () => {
  const f = fixture();
  try {
    const noText = await f.run("add", {});
    assert.equal(noText.ok, false);
    assert.match(noText.text, /params\.text/);

    const tooLong = await f.run("add", { text: "字".repeat(201) });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.text, /最多 200 字/);

    const noKey = await f.run("done", {});
    assert.equal(noKey.ok, false);
    assert.match(noKey.text, /params\.id 或 params\.key/);

    const missing = await f.run("done", { key: "不存在的事" });
    assert.equal(missing.ok, false);
    assert.match(missing.text, /没找到/);
  } finally {
    f.cleanup();
  }
});

test("personal_todo：本机待办进入 query_personal_todo 回答", async () => {
  const f = fixture();
  try {
    await f.run("add", { text: "明天交电费" });
    await f.run("add", { text: "下午取快递" });
    const runner = createPersonalTodoToolRunner({
      db: f.db,
      email: async () => ({ ok: true, items: [] }),
      wechat: async () => ({ ok: true, items: [] }),
      wecom: async () => ({ ok: true, items: [] }),
      feishu: async () => ({ ok: true, items: [] }),
      local: async () => ({
        ok: true,
        items: listTodoItems(f.db)
          .filter((r) => r.source === "local" && r.status === "open")
          .map((r) => ({ id: r.id, title: r.title, occurredAt: r.occurred_at })),
      }),
    });
    const text = await runner.run("query_personal_todo", "{}");
    assert.match(text, /本机待办/);
    assert.match(text, /明天交电费/);
    assert.match(text, /下午取快递/);
    const view = runner.lastCollection();
    assert.ok(view?.sources.some((s) => s.source === "本机待办" && s.status === "ok"));
  } finally {
    f.cleanup();
  }
});
