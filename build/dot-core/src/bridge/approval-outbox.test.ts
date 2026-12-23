/**
 * 审批只留一条通知路：桥轮询 → 出口 → 发送；老的通知转发通道不再发送。
 * 覆盖同 id 去重、失效卡折叠、pending 不折叠、折叠开关互斥、低危不出卡。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startPushLoop, pickPushEvents, type PushEvent, type PushSend } from "./push.ts";
import { createOutbox } from "../outbox/outbox.ts";
import { SeenFileStore } from "../outbox/seen-store.ts";
import type { OutboxConfig, OutboxEvent, OutboxStore } from "../outbox/types.ts";
import { appendEvent, createTask, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { judgeTier } from "../gate/judge.ts";

const oneTick = () => new Promise((r) => setTimeout(r, 30));

function memStore(): OutboxStore {
  const seen = new Set<string>();
  return { has: (k) => seen.has(k), add: (k) => { seen.add(k); }, keys: () => [...seen] };
}

/** 起一轮推送循环；事件固定，走注入的 submitEvent 捕获出口提交。 */
function loopWith(opts: {
  dir: string;
  events: PushEvent[];
  seenPath: string;
  submit: (event: OutboxEvent) => void;
  sender?: PushSend;
}) {
  const sender = opts.sender ?? (async () => ({ ok: true, detail: "已发" }));
  return startPushLoop({
    ledgerPath: join(opts.dir, "unused.db"),
    sender,
    seenPath: opts.seenPath,
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    pickEvents: () => opts.events,
    submitEvent: opts.submit,
  });
}

test("审批卡同 id 只发一次：两个 seen 实例跨重启也不重发，sender 不调", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-once-"));
  const seenPath = join(dir, "state", "push-seen.jsonl");
  const submitted: OutboxEvent[] = [];
  let senderCalls = 0;
  const event: PushEvent = { key: "approval:apv_same", kind: "approval", text: "要你批一下" };
  const first = loopWith({
    dir, seenPath, events: [event], submit: (e) => submitted.push(e),
    sender: async () => { senderCalls += 1; return { ok: true, detail: "已发" }; },
  });
  try {
    await oneTick();
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.kind, "approval");
    assert.equal(submitted[0]?.key, "approval:apv_same");
    const second = loopWith({ dir, seenPath, events: [event], submit: (e) => submitted.push(e) });
    try {
      await oneTick();
      assert.equal(submitted.length, 1, "第二个 seen 实例从磁盘读到已发标记，不再提交");
      assert.equal(senderCalls, 0, "审批卡不许走 sender");
    } finally {
      second();
    }
  } finally {
    first();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审批卡只从出口提交：不出现 sender 调用，卡片随事件进提交口", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-path-"));
  const submitted: OutboxEvent[] = [];
  let senderCalls = 0;
  const card = { header: { title: { content: "卡" } } };
  const stop = loopWith({
    dir,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    events: [{ key: "approval:apv_path", kind: "approval", text: "批一下", card }],
    submit: (e) => submitted.push(e),
    sender: async () => { senderCalls += 1; return { ok: true, detail: "已发" }; },
  });
  try {
    await oneTick();
    assert.equal(submitted.length, 1);
    assert.equal(senderCalls, 0);
    assert.deepEqual(Object.keys(submitted[0] ?? {}).sort(), ["card", "channel", "chatId", "key", "kind", "text"]);
    assert.equal(submitted[0]?.channel, "feishu");
    assert.equal(submitted[0]?.card, card);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("审批卡经出口发送：发送端口收到 card，按卡片发而不是纯文本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-card-out-"));
  const calls: Array<{ text: string; card?: unknown }> = [];
  const box = createOutbox({
    sender: { send: async (_channel, _chatId, text, opts) => { calls.push({ text, card: opts?.card }); } },
    config: { merge: true, dedupe: true, approvalFold: true },
    store: memStore(),
    clock: () => 0,
  });
  const card = { header: { title: { content: "卡" } } };
  const stop = loopWith({
    dir,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    events: [{ key: "approval:apv_card", kind: "approval", text: "批一下", card }],
    submit: (e) => box.submit(e),
  });
  try {
    await oneTick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.card, card);
    assert.equal(calls[0]?.text, "批一下");
  } finally {
    stop();
    box.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paused 走出口：push 把 paused 事件提交进出口，出口发出消息", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-paused-outbox-"));
  const submitted: OutboxEvent[] = [];
  let senderCalls = 0;
  const events: PushEvent[] = [];
  const stop = loopWith({
    dir,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    events,
    submit: (e) => submitted.push(e),
    sender: async () => { senderCalls += 1; return { ok: true, detail: "已发" }; },
  });
  try {
    await oneTick(); // 启动只登记；事件要在登记之后才出现
    events.push({ key: "paused:task_x:2026-12-23T10:00:00Z", kind: "paused", channel: "voice", text: "停住了" });
    await oneTick();
    assert.equal(senderCalls, 0, "paused 不再直发 sender");
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.kind, "paused");
    assert.equal(submitted[0]?.key, "paused:task_x:2026-12-23T10:00:00Z");
    assert.equal(submitted[0]?.channel, "voice");
    assert.equal(submitted[0]?.text, "停住了");

    const got: string[] = [];
    const box = createOutbox({
      sender: { send: async (_channel, _chatId, text) => { got.push(text); } },
      config: { merge: true, dedupe: true, approvalFold: true },
      store: memStore(),
      clock: () => 0,
    });
    try {
      const e = submitted[0]!;
      box.submit({ ...e, chatId: "c1" });
      assert.deepEqual(got, ["停住了"]);
    } finally {
      box.dispose();
    }
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("三张失效卡折叠成一条：1 条含「另有 2 张」", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-fold-"));
  const got: string[] = [];
  const box = createOutbox({
    sender: { send: async (_channel, _chatId, text) => { got.push(text); } },
    config: { merge: true, dedupe: true, approvalFold: true },
    store: memStore(),
    clock: () => 0,
  });
  const events: PushEvent[] = [1, 2, 3].map((i) => ({ key: `orphan:apv_${i}`, kind: "orphan_approval", text: `失效卡 ${i}` }));
  const stop = loopWith({ dir, seenPath: join(dir, "state", "push-seen.jsonl"), events, submit: (e) => box.submit(e) });
  try {
    await oneTick();
    box.flush(0);
    assert.equal(got.length, 1, `三张只发一条：${JSON.stringify(got)}`);
    assert.match(got[0] ?? "", /另有 2 张/);
    assert.match(got[0] ?? "", /失效卡 1/);
  } finally {
    stop();
    box.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("待决策卡带 pending:true 永不折叠", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-pending-"));
  const submitted: OutboxEvent[] = [];
  const stop = loopWith({
    dir,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    events: [{ key: "orphan:apv_pending", kind: "orphan_approval", text: "还在等决策", pending: true }],
    submit: (e) => submitted.push(e),
  });
  try {
    await oneTick();
    assert.equal(submitted[0]?.kind, "approval_cleanup");
    assert.equal(submitted[0]?.pending, true);

    const got: string[] = [];
    const box = createOutbox({
      sender: { send: async (_channel, _chatId, text) => { got.push(text); } },
      config: { merge: true, dedupe: true, approvalFold: true },
      store: memStore(),
      clock: () => 0,
    });
    try {
      box.submit({ kind: "approval_cleanup", key: "orphan:apv_pending", chatId: "c", text: "还在等决策", pending: true });
      box.flush(0);
      assert.equal(got.length, 1);
      assert.equal(got[0], "还在等决策");
      assert.equal(got[0]?.includes("另有"), false);
    } finally {
      box.dispose();
    }
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("折叠开/关互斥：开时只走摘要，关时只走逐张", async () => {
  const config: OutboxConfig = { merge: true, dedupe: true, approvalFold: true };
  const events: OutboxEvent[] = [1, 2, 3].map((i) => ({
    kind: "approval_cleanup", key: "approval_cleanup_batch", chatId: "c", text: `失效卡 ${i}`,
  }));
  const on: string[] = [];
  const boxOn = createOutbox({
    sender: { send: async (_channel, _c, text) => { on.push(text); } },
    config, store: memStore(), clock: () => 0,
  });
  events.forEach((e) => boxOn.submit(e));
  boxOn.flush(0);
  boxOn.dispose();

  const off: string[] = [];
  const boxOff = createOutbox({
    sender: { send: async (_channel, _c, text) => { off.push(text); } },
    config: { ...config, approvalFold: false }, store: memStore(), clock: () => 0,
  });
  events.forEach((e) => boxOff.submit(e));
  boxOff.flush(0);
  boxOff.dispose();

  assert.equal(on.length, 1, "折叠开：只有一条摘要");
  assert.match(on[0] ?? "", /另有 2 张/);
  assert.equal(off.length, 3, "折叠关：三条逐张发");
  assert.ok(off.every((t) => !t.includes("另有")), "折叠关：不写摘要");
});

test("低危只读在档位处放行：不建卡，理由可列一行「已自动放行」", () => {
  for (const cmd of [
    'python -c "import datetime; print(datetime.datetime.now())"',
    "date",
    "ls -la",
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command: cmd } });
    assert.equal(verdict.tier, 1, cmd);
    assert.equal(verdict.handling, "allow", cmd);
    assert.notEqual(verdict.handling, "ask", cmd);
    if (cmd.startsWith("ls")) assert.equal(verdict.rule, "exec_readonly", "ls 走闸门只读白名单");
    else assert.equal(verdict.rule, "low_risk_readonly", cmd);
  }
  const python = judgeTier({ tool: "exec", action: "exec", args: { command: "date" } });
  assert.match(python.reason, /^已自动放行：/);
});

test("push 挑事件时从任务来源定通道：言出归 voice，来源不明归 feishu", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const voice = createTask(t.db, {
      intent: "言出发起的报表", declared: {}, source: "dsbot", state: "done",
      source_ref: { via: "dot-bridge", channel: "xiaozhi" },
    });
    appendEvent(t.db, { task_id: voice.id, type: "worker_conclusion", payload: { text: "语音结果" } });
    const plain = createTask(t.db, {
      intent: "来源不明的报表", declared: {}, source: "dsbot", state: "done",
    });
    appendEvent(t.db, { task_id: plain.id, type: "worker_conclusion", payload: { text: "普通结果" } });
    const picked = pickPushEvents(t.path, new Date(), undefined, 0).filter((e) => e.kind === "result");
    assert.equal(picked.length, 2);
    assert.equal(picked.find((e) => e.taskId === voice.id)?.channel, "voice");
    assert.equal(picked.find((e) => e.taskId === plain.id)?.channel, "feishu");
  } finally {
    t.cleanup();
  }
});

test("升级迁移：旧 outbox/seen.json 的裸 id 预置进 push seen，旧审批不重推、新审批照推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-migrate-"));
  const seenPath = join(dir, "state", "push-seen.jsonl");
  mkdirSync(join(dir, "outbox"), { recursive: true });
  writeFileSync(join(dir, "outbox", "seen.json"), JSON.stringify(["apv_old"]));
  const submitted: OutboxEvent[] = [];
  const events: PushEvent[] = [];
  const stop = loopWith({ dir, seenPath, events, submit: (e) => submitted.push(e) });
  try {
    await oneTick(); // 启动时迁移旧 seen
    events.push(
      { key: "approval:apv_old", kind: "approval", text: "升级前发过的审批" },
      { key: "approval:apv_new", kind: "approval", text: "升级后新的审批" },
    );
    await oneTick();
    assert.deepEqual(submitted.map((e) => e.key), ["approval:apv_new"], "旧审批不重推、新审批不漏推");
    const keys = readFileSync(seenPath, "utf8").split(/\r?\n/).filter((l) => l !== "").map((l) => JSON.parse(l).key as string);
    assert.ok(keys.includes("approval:apv_old"), "旧裸 id 已迁成统一全键");
    assert.ok(keys.includes("approval:apv_new"));
    assert.equal(submitted[0]?.key, "approval:apv_new", "出口事件 key 与 push seen 同口径");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("双进程共享 seen：另一进程写入的 key 下一轮就被 push 看到，不再重推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-approval-crossproc-"));
  const seenPath = join(dir, "state", "push-seen.jsonl");
  const events: PushEvent[] = [];
  const submitted: OutboxEvent[] = [];
  const stop = loopWith({ dir, seenPath, events, submit: (e) => submitted.push(e) });
  try {
    await oneTick();
    const other = new SeenFileStore(seenPath, []); // 另一进程（如 18789 出口）
    other.add("approval:apv_other");
    events.push({ key: "approval:apv_other", kind: "approval", text: "别的进程已发" });
    await oneTick();
    assert.equal(submitted.length, 0, "读到另一个进程追加的 key，不重推");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push 构造的出口事件带 channel，没给就是飞书", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-channel-"));
  const submitted: OutboxEvent[] = [];
  const events: PushEvent[] = [];
  const stop = loopWith({
    dir,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    events,
    submit: (e) => submitted.push(e),
  });
  try {
    await oneTick(); // 启动只登记；事件要在登记之后才出现
    events.push(
      { key: "progress:v", kind: "progress", text: "语音进度", taskId: "t1", channel: "voice" },
      { key: "result:f", kind: "result", text: "飞书结果", taskId: "t2", userQuote: "问一句" },
    );
    await oneTick();
    assert.equal(submitted.length, 2);
    assert.equal(submitted[0]?.channel, "voice");
    assert.equal(submitted[1]?.channel, "feishu");
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
