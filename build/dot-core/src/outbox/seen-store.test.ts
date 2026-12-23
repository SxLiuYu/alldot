/**
 * src/outbox/seen-store.test.ts —— 去重收敛（④-3）：统一 key 空间、旧文件迁移幂等、
 * 双进程追加不互相覆盖、迁移后不重推/不漏推。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createOutbox } from "./outbox.ts";
import {
  SeenFileStore,
  appendSeenKey,
  legacySeenPathsFor,
  migrateSeenFile,
  normalizeSeenKey,
  readSeenKeys,
} from "./seen-store.ts";
import type { OutboxSender } from "./types.ts";

const ALL_ON = { merge: true, dedupe: true, approvalFold: true } as const;

function lines(path: string): string[] {
  try {
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "");
  } catch {
    return [];
  }
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "dot-seen-store-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("normalizeSeenKey：旧出口裸审批 id 归一到 approval:<id>，已有前缀/折叠 key 原样", () => {
  assert.equal(normalizeSeenKey("apv_123"), "approval:apv_123");
  assert.equal(normalizeSeenKey("approval:apv_123"), "approval:apv_123");
  assert.equal(normalizeSeenKey("orphan:apv_123"), "orphan:apv_123");
  assert.equal(normalizeSeenKey("paused:t1:2026-12-23T10:00:00Z"), "paused:t1:2026-12-23T10:00:00Z");
  assert.equal(normalizeSeenKey("progress:t1:3"), "progress:t1:3");
  assert.equal(normalizeSeenKey("result:t1:part:2"), "result:t1:part:2");
  assert.equal(normalizeSeenKey("approval_cleanup_batch"), "approval_cleanup_batch");
  assert.equal(normalizeSeenKey("  "), "");
});

test("readSeenKeys 兼容旧 JSON 数组（裸 id 归一）与追加式 JSONL", () => {
  withDir((dir) => {
    const arr = join(dir, "old.json");
    writeFileSync(arr, JSON.stringify(["apv_old", "paused:t1:a", "approval_cleanup_batch"]));
    assert.deepEqual(readSeenKeys(arr), [
      "approval:apv_old",
      "paused:t1:a",
      "approval_cleanup_batch",
    ]);
    const jsonl = join(dir, "new.jsonl");
    writeFileSync(jsonl, [
      JSON.stringify({ key: "approval:apv_new", at: "2026-12-23T00:00:00Z" }),
      JSON.stringify({ key: "apv_bare", at: "2026-12-23T00:00:00Z" }),
    ].join("\n") + "\n");
    assert.deepEqual(readSeenKeys(jsonl), ["approval:apv_new", "approval:apv_bare"]);
  });
});

test("旧 seen 判据路径：默认 push-seen.jsonl 对应旧 outbox/seen.json", () => {
  const seen = join("home", ".allbot", "dot", "state", "push-seen.jsonl");
  assert.deepEqual(legacySeenPathsFor(seen), [join("home", ".allbot", "dot", "outbox", "seen.json")]);
});

test("迁移：旧 outbox 裸 id 与旧 push seen 预置进统一文件，幂等不重复追加", () => {
  withDir((dir) => {
    const target = join(dir, "outbox", "seen.json");
    const legacyPush = join(dir, "state", "push-seen.jsonl");
    const legacyOutbox = join(dir, "outbox", "old.json");
    mkdirSync(join(dir, "state"), { recursive: true });
    mkdirSync(join(dir, "outbox"), { recursive: true });
    writeFileSync(legacyOutbox, JSON.stringify(["apv_old", "paused:t1:2026-12-23T10:00:00Z", "approval_cleanup_batch"]));
    writeFileSync(legacyPush, JSON.stringify({ key: "approval:apv_push", at: "2026-12-23T00:00:00Z" }) + "\n");

    const store = new SeenFileStore(target, [legacyOutbox, legacyPush]);
    assert.equal(store.has("approval:apv_old"), true, "旧裸 id 归一后可命中");
    assert.equal(store.has("paused:t1:2026-12-23T10:00:00Z"), true);
    assert.equal(store.has("approval:apv_push"), true, "旧 push seen 预置进来");
    assert.equal(store.has("approval:apv_new"), false, "没见过的 key 不误判为已推（不漏推）");

    const firstLines = lines(target);
    assert.equal(firstLines.length, 4, "迁移写成 JSONL 行");
    assert.ok(firstLines.some((l) => JSON.parse(l).key === "approval:apv_old"));
    assert.ok(firstLines.some((l) => JSON.parse(l).key === "approval:apv_push"));

    // 第二次构造（重启）同一批旧文件：不重复追加
    new SeenFileStore(target, [legacyOutbox, legacyPush]);
    assert.equal(lines(target).length, firstLines.length, "迁移幂等");
  });
});

test("统一文件本身是旧 JSON 数组：启动迁移改写成 JSONL，后续追加不损坏文件", () => {
  withDir((dir) => {
    const target = join(dir, "seen.json");
    writeFileSync(target, JSON.stringify(["apv_old"]));
    const store = new SeenFileStore(target, []);
    assert.equal(store.has("approval:apv_old"), true);
    store.add("approval:apv_new");
    const raw = readFileSync(target, "utf8");
    assert.equal(raw.trimStart().startsWith("["), false, "已改写成 JSONL");
    const re = new SeenFileStore(target, []);
    assert.equal(re.has("approval:apv_old"), true);
    assert.equal(re.has("approval:apv_new"), true);
  });
});

test("双进程同写一个 seen 文件：各追加各的 key，不互相覆盖，彼此能读到对方写的", () => {
  withDir((dir) => {
    const path = join(dir, "state", "push-seen.jsonl");
    const procA = new SeenFileStore(path, []); // 模拟 8799
    const procB = new SeenFileStore(path, []); // 模拟 18789
    procA.add("approval:apv_a");
    procB.add("paused:t1:2026-12-23T10:00:00Z");
    assert.equal(procA.has("paused:t1:2026-12-23T10:00:00Z"), true, "A 刷新后看到 B 的 key");
    assert.equal(procB.has("approval:apv_a"), true, "B 刷新后看到 A 的 key");
    assert.equal(lines(path).length, 2, "两份 key 都在，没有整文件覆盖");
    const fresh = new SeenFileStore(path, []);
    assert.deepEqual(fresh.keys().sort(), ["approval:apv_a", "paused:t1:2026-12-23T10:00:00Z"]);
  });
});

test("出口用统一 key 落盘：approval:<id> 重启不重推，旧裸 id 迁移后也不重推", () => {
  withDir((dir) => {
    const seenPath = join(dir, "state", "push-seen.jsonl");
    mkdirSync(join(dir, "outbox"), { recursive: true });
    writeFileSync(join(dir, "outbox", "seen.json"), JSON.stringify(["apv_legacy"]));

    const calls: string[] = [];
    const sender: OutboxSender = {
      async send(_channel, _chatId, text) {
        calls.push(text);
      },
    };
    const box = createOutbox({ sender, config: ALL_ON, clock: () => 0, seenPath });
    try {
      box.submit({ kind: "approval", chatId: "c", key: "approval:apv_legacy", text: "旧的" });
      assert.equal(calls.length, 0, "旧 outbox seen 的裸 id 迁移后不再重推");
      box.submit({ kind: "approval", chatId: "c", key: "approval:apv_new", text: "新的" });
      assert.equal(calls.length, 1, "没记录过的新审批照发（不漏推）");
    } finally {
      box.dispose();
    }
    const keys = readSeenKeys(seenPath);
    assert.ok(keys.includes("approval:apv_legacy"), "旧 key 已迁入统一文件");
    assert.ok(keys.includes("approval:apv_new"), "新 key 用统一全键落盘");

    const secondCalls: string[] = [];
    const second = createOutbox({
      sender: { send: async (_c, _chat, text) => { secondCalls.push(text); } },
      config: ALL_ON,
      clock: () => 0,
      seenPath,
    });
    try {
      second.submit({ kind: "approval", chatId: "c", key: "approval:apv_new", text: "新的" });
      assert.equal(secondCalls.length, 0, "重启后同一个 key 不再发");
    } finally {
      second.dispose();
    }
  });
});

test("appendSeenKey 同 key 只落一行：出口 store.add 与 push 推循环重复登记不产生重复行", () => {
  withDir((dir) => {
    const path = join(dir, "state", "push-seen.jsonl");
    const store = new SeenFileStore(path, []);
    store.add("approval:apv_dup");
    appendSeenKey(path, "approval:apv_dup");
    appendSeenKey(path, "apv_dup");
    assert.equal(lines(path).length, 1, "同 key 归一后只保留一行");
  });
});

test("migrateSeenFile 返回本次新迁入的 key，二次调用返回空", () => {
  withDir((dir) => {
    const target = join(dir, "state", "push-seen.jsonl");
    const legacy = join(dir, "outbox", "seen.json");
    mkdirSync(join(dir, "outbox"), { recursive: true });
    writeFileSync(legacy, JSON.stringify(["apv_1"]));
    assert.deepEqual(migrateSeenFile(target, [legacy]), ["approval:apv_1"]);
    assert.deepEqual(migrateSeenFile(target, [legacy]), []);
  });
});
