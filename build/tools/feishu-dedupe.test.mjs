// feishu-dedupe.test.mjs —— 飞书消息重投去重与「不漏答」兜底的验收。
// 只用临时目录和假数据：不读真实凭据、不连飞书、不发消息、不碰真实账本。
// 重试/发件箱轮询全部注入假发送与假 sleep，测试不真睡。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
import { FeishuOutbox } from "./feishu-outbox.mjs";
import { acquireInstanceLock, releaseInstanceLock } from "./feishu-single-instance.mjs";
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
const event = (id, chatId = "oc_test", text = "明天发周报给老板") => ({
  message: { message_id: id, chat_id: chatId, message_type: "text", content: JSON.stringify({ text }) },
});

function makeRunner(dedupe, processMessage, extra = {}) {
  return createFeishuMessageRunner({
    dedupe,
    processMessage,
    keepProcessAlive: false, // 测试里不许留 ref'd 定时器拖住进程
    log: () => {},
    sendOnce: async () => true,
    retryDelays: [0],
    sleep: async () => {},
    ...extra,
  });
}

function makeOutbox(t, extra = {}) {
  return new FeishuOutbox({ filePath: join(t.dir, "outbox.json"), log: () => {}, ...extra });
}

function statusOf(filePath, id) {
  return JSON.parse(readFileSync(filePath, "utf8")).entries[id]?.status;
}

// ── 去重账本 ─────────────────────────────────────────────────────────────────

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
    runner.handle(event("om_1")); // 已完成的 id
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
    assert.equal(statusOf(t.filePath, "om_done"), "done");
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
    assert.equal(statusOf(t.filePath, "om_old"), undefined, "启动时过期条目从文件里删掉");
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
    assert.equal(Object.keys(JSON.parse(readFileSync(t.filePath, "utf8")).entries).length, 5);
    assert.ok(readFileSync(t.filePath).length <= 1024);
    assert.equal(store.claim("om_00"), true, "最旧的被淘汰");
    assert.equal(store.claim("om_29"), false, "最新的保留");
  } finally {
    t.cleanup();
  }
});

test("异常：回复前抛错释放占位；已发回复后抛错算完成；无未处理拒绝", async () => {
  const t = tempState();
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const logs = [];
    let markReplied = false;
    const runner = makeRunner(dedupe, async (msg, send) => {
      if (markReplied) await send("答了");
      throw new Error("测试异常");
    }, { log: (...a) => logs.push(a.join(" ")) });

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

// ── 发送结果与发件箱（阻断项）────────────────────────────────────────────────

test("发送三次全失败：进发件箱、占位保持 processing、不重跑处理", async () => {
  const t = tempState();
  try {
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sleeps = [];
    const attempts = [];
    let processCount = 0;
    const runner = makeRunner(dedupe, async (msg, send) => {
      processCount += 1;
      await send("好，办完发你。");
    }, {
      outbox,
      sendOnce: async () => { attempts.push(1); return false; },
      retryDelays: [0, 3, 10],
      sleep: async (ms) => { sleeps.push(ms); },
    });

    runner.handle(event("om_ack_fail"));
    await nextTick();
    assert.equal(processCount, 1);
    assert.equal(attempts.length, 3, "立即、3 秒、10 秒共三次");
    assert.deepEqual(sleeps, [3, 10], "用注入的假 sleep，不真睡");
    assert.equal(outbox.entries.length, 1);
    assert.equal(outbox.entries[0].messageId, "om_ack_fail");
    assert.equal(outbox.entries[0].chatId, "oc_test");
    assert.equal(outbox.entries[0].text, "好，办完发你。", "回复正文进发件箱");
    assert.equal(statusOf(t.filePath, "om_ack_fail"), "processing", "没发出去不能记 done");
    assert.equal(dedupe.claim("om_ack_fail"), false, "仍占位，重投不会重跑");
  } finally {
    t.cleanup();
  }
});

test("发件箱补发成功后记 done；重启时待发消息的 processing 不清", async () => {
  const t = tempState();
  try {
    const first = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(first.claim("om_retry"), true);
    const outbox = makeOutbox(t);
    outbox.enqueue({ messageId: "om_retry", chatId: "oc_test", text: "补发正文" });

    const restarted = new FeishuDedupeStore({ filePath: t.filePath, preserveProcessing: outbox.messageIds() });
    assert.equal(statusOf(t.filePath, "om_retry"), "processing", "重启后待发消息仍占位");
    assert.equal(restarted.claim("om_retry"), false, "重投不会重跑");

    const sent = [];
    await outbox.tick({
      sendOnce: async (msg, text) => { sent.push([msg.chat_id, text]); return true; },
      dedupe: restarted,
    });
    assert.deepEqual(sent, [["oc_test", "补发正文"]]);
    assert.equal(outbox.entries.length, 0, "发出去后清掉发件箱条目");
    assert.equal(statusOf(t.filePath, "om_retry"), "done", "补发成功才记 done");
  } finally {
    t.cleanup();
  }
});

test("不需要回复的消息：正常处理完照旧记 done", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    makeRunner(dedupe, async () => { /* 这条本来就不用回 */ }).handle(event("om_no_reply"));
    await nextTick();
    assert.equal(statusOf(t.filePath, "om_no_reply"), "done");
  } finally {
    t.cleanup();
  }
});

test("handler 层：同一条 id 两次只处理一次", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    let taskCount = 0;
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async (msg, text, state) => { taskCount += 1; await state.send("好，办完发你。"); },
    });
    const runner = makeRunner(dedupe, processMessage);
    runner.handle(event("om_once", "oc_test", "明天发周报给老板"));
    runner.handle(event("om_once", "oc_test", "明天发周报给老板"));
    await nextTick();
    assert.equal(taskCount, 1, "同一 id 只建一次任务");
    assert.equal(statusOf(t.filePath, "om_once"), "done");
  } finally {
    t.cleanup();
  }
});

test("handler 层：建任务成功但回执失败 → 只补发回执，不重复建任务", async () => {
  const t = tempState();
  try {
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sent = [];
    let taskCount = 0;
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async (msg, text, state) => { taskCount += 1; await state.send("好，办完发你。"); },
    });
    const runner = makeRunner(dedupe, processMessage, {
      outbox,
      sendOnce: async (msg, text) => { sent.push(text); return false; },
      retryDelays: [0, 0, 0],
    });

    runner.handle(event("om_task_ack", "oc_test", "明天发周报给老板"));
    await nextTick();
    assert.equal(taskCount, 1, "任务只建一次");
    assert.deepEqual(sent, ["好，办完发你。", "好，办完发你。", "好，办完发你。"]);
    assert.equal(outbox.entries.length, 1, "回执进发件箱");

    let ackSent = 0;
    await outbox.tick({ sendOnce: async () => { ackSent += 1; return true; }, dedupe });
    assert.equal(ackSent, 1);
    assert.equal(taskCount, 1, "补发回执绝不重跑处理，否则会重复建任务");
    assert.equal(statusOf(t.filePath, "om_task_ack"), "done");
  } finally {
    t.cleanup();
  }
});

test("发件箱：超过 24 小时放弃并记日志；条数有上限", async () => {
  const t = tempState();
  try {
    const logs = [];
    const outbox = makeOutbox(t, { log: (...a) => logs.push(a.join(" ")), maxEntries: 2 });
    const old = Date.now() - 25 * 60 * 60 * 1000;
    outbox.entries.push({ id: "old", messageId: "om_old", chatId: "oc", text: "老正文", createdAt: old, attempts: 0, lastAttemptAt: null });
    outbox.persist();
    let calls = 0;
    await outbox.tick({ sendOnce: async () => { calls += 1; return true; }, dedupe: null });
    assert.equal(calls, 0, "超时的不再发");
    assert.equal(outbox.has("om_old"), false, "超时条目清掉");
    assert.ok(logs.some((line) => line.includes("超过 24 小时")), "放弃要记日志");

    for (const id of ["a", "b", "c"]) outbox.enqueue({ messageId: id, chatId: "oc", text: `正文${id}` });
    assert.equal(outbox.entries.length, 2, "条数上限生效");
  } finally {
    t.cleanup();
  }
});

// ── 顺手修：原子写回退、单实例 ────────────────────────────────────────────────

test("原子写：rename 三次失败后退回直接写，不崩", () => {
  const t = tempState();
  try {
    const p = join(t.dir, "state.json");
    const logs = [];
    let renames = 0;
    const fakeFs = {
      mkdirSync: () => {},
      writeFileSync: (path, body) => writeFileSync(path, body),
      renameSync: () => { renames += 1; throw Object.assign(new Error("EPERM"), { code: "EPERM" }); },
      rmSync: () => {},
    };
    assert.equal(writeJsonAtomic(p, { a: 1 }, (...a) => logs.push(a.join(" ")), fakeFs), true);
    assert.equal(renames, 3);
    assert.deepEqual(JSON.parse(readFileSync(p, "utf8")), { a: 1 });
    assert.ok(logs.some((line) => line.includes("退回直接写")));
  } finally {
    t.cleanup();
  }
});

test("单实例：活实例拒绝、死进程/过期心跳接管、退出删锁", () => {
  const t = tempState();
  try {
    const p = join(t.dir, "lock.json");
    const now = Date.now();
    assert.equal(acquireInstanceLock({ filePath: p, pid: 111, now: () => now, pidAlive: () => true }).ok, true);
    assert.equal(
      acquireInstanceLock({ filePath: p, pid: 222, now: () => now, pidAlive: () => true }).ok,
      false,
      "已有活实例就不挂第二个",
    );
    assert.equal(
      acquireInstanceLock({ filePath: p, pid: 333, now: () => now, pidAlive: (pid) => pid !== 111 }).ok,
      true,
      "旧锁里的进程死了就接管",
    );

    const p2 = join(t.dir, "lock2.json");
    writeJsonAtomic(p2, { pid: 444, startedAt: now - 1e6, heartbeatAt: now - 10 * 60 * 1000 }, null);
    assert.equal(
      acquireInstanceLock({ filePath: p2, pid: 555, now: () => now, pidAlive: () => true }).ok,
      true,
      "心跳过期就接管",
    );
    releaseInstanceLock(p2, 555);
    assert.equal(existsSync(p2), false, "退出时删锁");
  } finally {
    t.cleanup();
  }
});
