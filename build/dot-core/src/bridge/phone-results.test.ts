/**
 * src/bridge/phone-results.test.ts —— 手机任务结果拉取（账本按 endpoint_id 投递）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { appendEvent, createTask, migrate, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import {
  PHONE_RESULT_DELIVERED_EVENT,
  ackPhoneResults,
  listPhoneResults,
} from "./phone-results.ts";

function phoneTask(
  db: ReturnType<typeof makeTempDb>["db"],
  opts: {
    id?: string;
    state?: string;
    endpoint?: string;
    channel?: string;
    conclusion?: string;
    stateReason?: string;
    intent?: string;
  } = {},
): string {
  const created = createTask(db, {
    ...(opts.id === undefined ? {} : { id: opts.id }),
    state: (opts.state ?? "done") as "done",
    intent: opts.intent ?? "查一下快递",
    declared: {},
    ...(opts.stateReason === undefined ? {} : { state_reason: opts.stateReason }),
    source: "phone",
    source_ref: {
      via: "dot-bridge",
      channel: opts.channel ?? "phone",
      endpoint_id: opts.endpoint ?? "ios-stardive-1",
      conversation_id: "main",
    },
  });
  const id = created.id;
  if (opts.conclusion !== undefined) {
    appendEvent(db, { type: "worker_conclusion", task_id: id, payload: { text: opts.conclusion } });
  }
  return id;
}

test("listPhoneResults：只返回该端点 phone 通道的终态任务，按 endpoint 隔离", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const a = phoneTask(t.db, { id: "task_a", conclusion: "快递明天到" });
    const b = phoneTask(t.db, { id: "task_b", state: "failed", conclusion: "没查到", stateReason: "无数据" });
    phoneTask(t.db, { id: "task_c", endpoint: "other-phone", conclusion: "别人的" });
    phoneTask(t.db, { id: "task_d", channel: "feishu", conclusion: "飞书的" });
    phoneTask(t.db, { id: "task_e", state: "running", conclusion: "还在跑" });
    phoneTask(t.db, { id: "task_f", endpoint: "other-phone", state: "done", conclusion: "其他端" });

    const events = listPhoneResults(t.db, "ios-stardive-1");
    assert.deepEqual(events.map((e) => e.task_id).sort(), [a, b].sort());
    assert.equal(events.find((e) => e.task_id === a)?.text, "快递明天到");
    assert.equal(events.find((e) => e.task_id === b)?.text, "没查到");
    assert.equal(events.every((e) => e.kind === "result"), true);
    assert.equal(listPhoneResults(t.db, "ios-stardive-1", 1).length, 1);
    assert.deepEqual(listPhoneResults(t.db, "  "), []);
  } finally {
    t.cleanup();
  }
});

test("listPhoneResults：没有 worker_conclusion 时用状态和原因兜底，超长截断", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = phoneTask(t.db, { id: "task_done", intent: "打开蓝牙" });
    const failed = phoneTask(t.db, {
      id: "task_failed",
      intent: "发邮件",
      state: "failed",
      stateReason: "网络不通",
    });
    const events = listPhoneResults(t.db, "ios-stardive-1");
    assert.equal(events.find((e) => e.task_id === done)?.text, "做完了：打开蓝牙");
    assert.equal(events.find((e) => e.task_id === failed)?.text, "没做成：发邮件。原因：网络不通");

    const long = phoneTask(t.db, { id: "task_long", conclusion: "长".repeat(2000) });
    const longEvent = listPhoneResults(t.db, "ios-stardive-1").find((e) => e.task_id === long);
    assert.equal(longEvent?.text.length, 1500);
  } finally {
    t.cleanup();
  }
});

test("ackPhoneResults：幂等、按端点隔离，写完账本不再返回", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const a = phoneTask(t.db, { id: "task_a", conclusion: "结果 A" });
    const b = phoneTask(t.db, { id: "task_b", conclusion: "结果 B" });
    assert.equal(ackPhoneResults(t.db, "ios-stardive-1", [`result:${a}`, `result:${a}`, "bad-id"]), 1);
    assert.equal(ackPhoneResults(t.db, "ios-stardive-1", [`result:${a}`]), 1, "重复 ack 仍回 1 且不再写事件");
    assert.deepEqual(listPhoneResults(t.db, "ios-stardive-1").map((e) => e.task_id), [b]);

    // 另一端不能确认这个端点的任务
    assert.equal(ackPhoneResults(t.db, "other-phone", [`result:${b}`]), 0);
    assert.deepEqual(listPhoneResults(t.db, "ios-stardive-1").map((e) => e.task_id), [b]);

    const rows = queryEvents(t.db, { type: PHONE_RESULT_DELIVERED_EVENT, taskId: a, limit: 10 });
    assert.equal(rows.length, 1);
    assert.equal((JSON.parse(rows[0]!.payload_json) as { endpoint_id?: string }).endpoint_id, "ios-stardive-1");
  } finally {
    t.cleanup();
  }
});
