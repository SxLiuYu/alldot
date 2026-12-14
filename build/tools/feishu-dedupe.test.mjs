// feishu-dedupe.test.mjs —— 飞书消息重投去重的验收（落盘占位 + 后台执行）。
// 只用临时目录和假数据：不读真实凭据、不连飞书、不发消息、不碰真实账本。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createFeishuMessageRunner,
  DEDUPE_TTL_MS,
  FeishuDedupeStore,
  resolveDedupeFilePath,
} from "./feishu-dedupe.mjs";

function tempState() {
  const dir = mkdtempSync(join(tmpdir(), "feishu-dedupe-test-"));
  return { dir, filePath: join(dir, "dedupe.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const event = (id) => ({ message: { message_id: id, chat_id: "oc_test", message_type: "text", content: "{}" } });

function makeRunner(dedupe, processMessage, extra = {}) {
  return createFeishuMessageRunner({
    dedupe,
    processMessage,
    keepProcessAlive: false, // 测试里不许留 ref'd 定时器拖住进程
    log: () => {},
    ...extra,
  });
}

test("路径：默认在 dot 目录下，环境变量可覆盖（带空白会 trim）", () => {
  assert.equal(
    resolveDedupeFilePath({}, "C:/home"),
    join("C:/home", ".allbot", "dot", "feishu-dedupe.json"),
  );
  assert.equal(resolveDedupeFilePath({ DOT_FEISHU_DEDUPE_FILE: "  D:/tmp/x.json  " }, "C:/home"), "D:/tmp/x.json");
});

test("同一条 id 并发/重投只处理一次；不同 id 都处理；完成后再投也不答", async () => {
  const t = tempState();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const runner = makeRunner(
      new FeishuDedupeStore({ filePath: t.filePath }),
      async (msg) => {
        calls.push(msg.message_id);
        await gate;
      },
    );

    assert.equal(runner.handle(event("om_1")), undefined, "handler 同步返回，不给 SDK 挂 Promise");
    assert.deepEqual(calls, [], "耗时处理在后台，handler 返回时还没跑");
    runner.handle(event("om_1")); // 重投在后台处理期间到达
    runner.handle(event("om_2"));
    await nextTick();
    assert.deepEqual(calls, ["om_1", "om_2"], "同 id 只进一次，另一个 id 照常进");

    release();
    await nextTick();
    runner.handle(event("om_1")); // 6 小时后的重投：已完成的 id
    await nextTick();
    assert.deepEqual(calls, ["om_1", "om_2"], "已完成的不处理第二遍");
  } finally {
    t.cleanup();
  }
});

test("重启后已完成的 id 仍去重", () => {
  const t = tempState();
  try {
    const first = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(first.claim("om_done"), true);
    first.markDone("om_done");

    const restarted = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(restarted.claim("om_done"), false, "换进程实例后仍挡住");
    assert.equal(restarted.claim("om_fresh"), true, "新 id 不受影响");
  } finally {
    t.cleanup();
  }
});

test("启动时清掉处理中占位，已完成的保留", () => {
  const t = tempState();
  try {
    writeFileSync(t.filePath, JSON.stringify({
      version: 1,
      entries: {
        om_processing: { status: "processing", at: Date.now() },
        om_done: { status: "done", at: Date.now() },
      },
    }));
    const store = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(store.claim("om_processing"), true, "重启时没有还在跑的处理，占位要清掉");
    assert.equal(store.claim("om_done"), false, "已完成的不能被顺手清掉");
    const onDisk = JSON.parse(readFileSync(t.filePath, "utf8"));
    assert.equal(onDisk.entries.om_done.status, "done");
  } finally {
    t.cleanup();
  }
});

test("状态文件损坏当空的处理，不崩", () => {
  const t = tempState();
  try {
    writeFileSync(t.filePath, "{ 这不是 json");
    const store = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(store.claim("om_x"), true, "坏文件按空账本起步");
    assert.equal(store.claim("om_x"), false, "起步后内存去重照常生效");
  } finally {
    t.cleanup();
  }
});

test("过期条目被清理，TTL 内的还挡着", () => {
  const t = tempState();
  try {
    const now = Date.now();
    writeFileSync(t.filePath, JSON.stringify({
      version: 1,
      entries: {
        om_old: { status: "done", at: now - DEDUPE_TTL_MS - 1000 },
        om_recent: { status: "done", at: now - 1000 },
      },
    }));
    const store = new FeishuDedupeStore({ filePath: t.filePath, ttlMs: 60_000 });
    const onDisk = JSON.parse(readFileSync(t.filePath, "utf8"));
    assert.equal(onDisk.entries.om_old, undefined, "启动时过期条目从文件里删掉");
    assert.equal(store.claim("om_old"), true, "过期的可以重投再处理");
    assert.equal(store.claim("om_recent"), false, "TTL 内仍去重");
  } finally {
    t.cleanup();
  }
});

test("文件有上限：旧条目先淘汰，体积不超上限", () => {
  const t = tempState();
  try {
    const now = Date.now();
    const entries = {};
    for (let i = 0; i < 30; i += 1) {
      entries[`om_${String(i).padStart(2, "0")}`] = { status: "done", at: now - (30 - i) * 1000 };
    }
    writeFileSync(t.filePath, JSON.stringify({ version: 1, entries }));
    const store = new FeishuDedupeStore({ filePath: t.filePath, maxEntries: 5, maxBytes: 1024 });
    const onDisk = JSON.parse(readFileSync(t.filePath, "utf8"));
    assert.equal(Object.keys(onDisk.entries).length, 5, "条数收到上限内");
    assert.ok(readFileSync(t.filePath).length <= 1024, "字节数不超上限");
    assert.equal(store.claim("om_00"), true, "最旧的被淘汰");
    assert.equal(store.claim("om_29"), false, "最新的保留");
  } finally {
    t.cleanup();
  }
});

test("异常：回复前抛错释放占位可重试；已回复后抛错算完成；无未处理拒绝", async () => {
  const t = tempState();
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const replyState = new WeakMap();
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const logs = [];
    let markReplied = false;
    const runner = makeRunner(
      dedupe,
      async (msg) => {
        if (markReplied) replyState.get(msg).replied = true; // 模拟 replyText 已发出
        throw new Error("测试异常");
      },
      { replyState, log: (...a) => logs.push(a.join(" ")) },
    );

    runner.handle(event("om_before_reply"));
    await nextTick();
    assert.equal(dedupe.claim("om_before_reply"), true, "没发回复就抛错，释放占位让重投重试");

    markReplied = true;
    runner.handle(event("om_after_reply"));
    await nextTick();
    assert.equal(dedupe.claim("om_after_reply"), false, "已发过回复，异常也不再答第二遍");

    assert.ok(logs.some((line) => line.includes("消息后台处理异常")), "后台异常要记日志");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await nextTick();
    assert.deepEqual(unhandled, [], "不许出现未处理的 Promise 拒绝");
    t.cleanup();
  }
});
