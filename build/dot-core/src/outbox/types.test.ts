/**
 * src/outbox/types.test.ts —— 出口事件类型单源的验收（④-1）。
 * 只验证类型/常量定义与「④-1 不改运行时行为」：card/key/paused 进类型，发送路径不变。
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createOutbox } from "./outbox.ts";
import { OUTBOX_EVENT_KINDS, type OutboxChannel, type OutboxEvent, type OutboxStore } from "./types.ts";
import type { PushEvent } from "../bridge/push.ts";

const SRC_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...sourceFiles(full));
    else if (ent.name.endsWith(".ts") && !ent.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function memStore(): OutboxStore {
  const seen = new Set<string>();
  return { has: (k) => seen.has(k), add: (k) => { seen.add(k); }, keys: () => [...seen] };
}

// 类型级校验：PushEvent 与 OutboxEvent 的共享字段必须完全一致（任一边加字段另一边漏加会编译失败）。
type SharedPushFields = Omit<PushEvent, "key" | "kind" | "chatId">;
type SharedOutboxFields = Omit<OutboxEvent, "kind" | "chatId" | "key">;
const _sharedFields: SharedPushFields extends SharedOutboxFields
  ? SharedOutboxFields extends SharedPushFields
    ? true
    : never
  : never = true;

test("OUTBOX_EVENT_KINDS 单源：六种 kind、无重复、只有 types.ts 定义", () => {
  assert.deepEqual([...OUTBOX_EVENT_KINDS], [
    "progress", "result", "approval", "approval_cleanup", "notice", "paused",
  ]);
  assert.equal(new Set(OUTBOX_EVENT_KINDS).size, OUTBOX_EVENT_KINDS.length, "kind 不许重复");
  assert.ok((OUTBOX_EVENT_KINDS as readonly string[]).includes("paused"));
  const defs = sourceFiles(SRC_DIR)
    .filter((f) => /\bconst\s+OUTBOX_EVENT_KINDS\b/.test(readFileSync(f, "utf8")))
    .map((f) => relative(SRC_DIR, f).split("\\").join("/"));
  assert.deepEqual(defs, ["outbox/types.ts"], "其他文件只能 import，不能再定义第二份");
  const routes = readFileSync(join(SRC_DIR, "bridge", "routes.ts"), "utf8");
  assert.match(routes, /import\s*\{[^}]*\bOUTBOX_EVENT_KINDS\b[^}]*\}\s*from\s*["']\.\.\/outbox\/types\.ts["']/);
});

test("OutboxEvent 带 card/key/paused：类型可表达", () => {
  const approval: OutboxEvent = {
    kind: "approval",
    chatId: "c1",
    key: "apv_1",
    text: "批一下",
    card: { header: { title: { content: "卡" } } },
  };
  const paused: OutboxEvent = { kind: "paused", chatId: "c1", key: "paused:task_x:2026-12-23", text: "停住了" };
  assert.equal(approval.card !== undefined, true);
  assert.equal(paused.kind, "paused");
  assert.ok([...OUTBOX_EVENT_KINDS].includes(approval.kind));
  assert.ok([...OUTBOX_EVENT_KINDS].includes(paused.kind));
});

test("④-2 卡片过出口：approval 带 card/key 进出口按卡片发送，同 key 只发一次", () => {
  const calls: Array<{ channel: OutboxChannel; chatId: string; text: string; card?: unknown }> = [];
  const box = createOutbox({
    sender: {
      send: async (channel, chatId, text, opts) => {
        calls.push({ channel, chatId, text, card: opts?.card });
      },
    },
    config: { merge: true, dedupe: true, approvalFold: true },
    store: memStore(),
    clock: () => 0,
  });
  try {
    const card = { header: { title: { content: "卡" } } };
    const event: OutboxEvent = {
      kind: "approval",
      chatId: "c1",
      key: "apv_same",
      text: "批一下",
      card,
    };
    box.submit(event);
    box.submit(event);
    assert.equal(calls.length, 1, "同 key 只发一次");
    assert.equal(calls[0]?.card, card, "卡片随事件送进发送端口");
    assert.equal(calls[0]?.text, "批一下", "text 保留给不认卡片的回落通道");
  } finally {
    box.dispose();
  }
});

test("④-2 paused 走出口：提交进出口产生消息，同 key 只发一次，不同时刻同文案不被 15 分钟去重吞", () => {
  const calls: string[] = [];
  const box = createOutbox({
    sender: {
      send: async (_channel, _chatId, text) => {
        calls.push(text);
      },
    },
    config: { merge: true, dedupe: true, approvalFold: true },
    store: memStore(),
    clock: () => 0,
  });
  try {
    const first: OutboxEvent = { kind: "paused", chatId: "c1", key: "paused:task_x:2026-12-23T10:00:00Z", text: "停住了" };
    box.submit(first);
    assert.equal(calls.length, 1, "paused 提交进出口立刻产生消息");
    box.submit({ ...first });
    assert.equal(calls.length, 1, "同 key 只发一次");
    box.flush(0);
    box.flush(60_000);
    assert.equal(calls.length, 1, "flush 不重复发");
    box.submit({ kind: "paused", chatId: "c1", key: "paused:task_x:2026-12-23T10:05:00Z", text: "停住了" });
    assert.equal(calls.length, 2, "不同时刻的同文案照发，不被 notice 的 15 分钟去重吞");
  } finally {
    box.dispose();
  }
});

test("PushEvent 与 OutboxEvent 字段一致（仅 key 必填、kind 多 orphan_approval、无 chatId）", () => {
  assert.equal(_sharedFields, true);
  const pe: PushEvent = {
    key: "approval:apv_1",
    kind: "approval",
    text: "批一下",
    card: { header: { title: { content: "卡" } } },
  };
  assert.deepEqual(Object.keys(pe).sort(), ["card", "key", "kind", "text"]);
});
