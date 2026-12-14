// feishu-dedupe.test.mjs —— 飞书消息重投去重与「不漏答/不重答」兜底的验收。
// 只用临时目录和假数据：不读真实凭据、不连飞书、不发消息、不碰真实账本。
// 重试/发件箱轮询/子进程全部注入假的，测试不真睡、不起子进程。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { makeFakeChild, runDispatch } from "./feishu-dispatch-spawn.mjs";
import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
import { backoffMs, FeishuOutbox } from "./feishu-outbox.mjs";
import {
  callSendWithTimeout,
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
    keepProcessAlive: false,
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
  const entries = JSON.parse(readFileSync(filePath, "utf8")).entries;
  return entries[id]?.status ?? null;
}

// ── 去重账本 ─────────────────────────────────────────────────────────────────

test("路径：默认在 dot 目录下，环境变量可覆盖（带空白会 trim）", () => {
  assert.equal(resolveDedupeFilePath({}, "C:/home"), join("C:/home", ".allbot", "dot", "feishu-dedupe.json"));
  assert.equal(resolveDedupeFilePath({ DOT_FEISHU_DEDUPE_FILE: "  D:/tmp/x.json  " }, "C:/home"), "D:/tmp/x.json");
});

test("同一条 id 并发/重投只处理一次；不同 id 都处理；完成后再投也不答", async () => {
  const t = tempState();
  try {
    let releaseGate;
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    const calls = [];
    const runner = makeRunner(
      new FeishuDedupeStore({ filePath: t.filePath }),
      async (msg) => { calls.push(msg.message_id); await gate; },
    );
    assert.equal(runner.handle(event("om_1")), undefined, "handler 同步返回，不给 SDK 挂 Promise");
    assert.deepEqual(calls, [], "耗时处理在后台，handler 返回时还没跑");
    runner.handle(event("om_1"));
    runner.handle(event("om_2"));
    await nextTick();
    assert.deepEqual(calls, ["om_1", "om_2"]);
    releaseGate();
    await nextTick();
    runner.handle(event("om_1"));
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
    assert.equal(restarted.claim("om_done"), false);
    assert.equal(restarted.claim("om_fresh"), true);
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
    assert.equal(store.claim("om_processing"), true);
    assert.equal(store.claim("om_done"), false);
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
    assert.equal(store.claim("om_x"), true);
    assert.equal(store.claim("om_x"), false);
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
    assert.equal(statusOf(t.filePath, "om_old"), null);
    assert.equal(store.claim("om_old"), true);
    assert.equal(store.claim("om_recent"), false);
  } finally {
    t.cleanup();
  }
});

test("文件有上限：旧条目先淘汰，体积不超上限", () => {
  const t = tempState();
  try {
    const now = Date.now();
    const entries = {};
    for (let i = 0; i < 30; i += 1) entries[`om_${String(i).padStart(2, "0")}`] = { status: "done", at: now - (30 - i) * 1000 };
    writeFileSync(t.filePath, JSON.stringify({ version: 1, entries }));
    const store = new FeishuDedupeStore({ filePath: t.filePath, maxEntries: 5, maxBytes: 1024 });
    assert.equal(Object.keys(JSON.parse(readFileSync(t.filePath, "utf8")).entries).length, 5);
    assert.ok(readFileSync(t.filePath).length <= 1024);
    assert.equal(store.claim("om_00"), true);
    assert.equal(store.claim("om_29"), false);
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
    assert.equal(dedupe.claim("om_before_reply"), true, "没发回复就抛错，释放占位");
    markReplied = true;
    runner.handle(event("om_after_reply"));
    await nextTick();
    assert.equal(dedupe.claim("om_after_reply"), false, "已发过回复，异常也不再答第二遍");
    assert.ok(logs.some((line) => line.includes("消息后台处理异常")));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await nextTick();
    assert.deepEqual(unhandled, []);
    t.cleanup();
  }
});

// ── 发送失败、发件箱 ─────────────────────────────────────────────────────────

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
      await send("补发正文");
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
    assert.deepEqual(sleeps, [3, 10], "注入假 sleep，不真睡");
    assert.equal(outbox.entries.length, 1);
    assert.equal(outbox.entries[0].messageId, "om_ack_fail");
    assert.equal(outbox.entries[0].chatId, "oc_test");
    assert.equal(outbox.entries[0].text, "补发正文");
    assert.equal(statusOf(t.filePath, "om_ack_fail"), "processing", "没发出去不能记 done");
    assert.equal(dedupe.claim("om_ack_fail"), false, "仍占位，重投不会重跑");
  } finally {
    t.cleanup();
  }
});

test("发件箱补发成功后记 done；重启时待发消息的 processing 不清", async () => {
  const t = tempState();
  try {
    let clock = Date.now();
    const first = new FeishuDedupeStore({ filePath: t.filePath });
    assert.equal(first.claim("om_retry"), true);
    const outbox = makeOutbox(t, { now: () => clock });
    outbox.enqueue({ messageId: "om_retry", chatId: "oc_test", text: "补发正文" });
    const restarted = new FeishuDedupeStore({ filePath: t.filePath, preserveProcessing: outbox.messageIds() });
    assert.equal(statusOf(t.filePath, "om_retry"), "processing");
    assert.equal(restarted.claim("om_retry"), false);

    clock += 61_000; // 第一次补发间隔 1 分钟
    const sent = [];
    await outbox.tick({
      sendOnce: async (msg, text) => { sent.push([msg.chat_id, text]); return true; },
      dedupe: restarted,
    });
    assert.deepEqual(sent, [["oc_test", "补发正文"]]);
    assert.equal(outbox.entries.length, 0);
    assert.equal(statusOf(t.filePath, "om_retry"), "done");
  } finally {
    t.cleanup();
  }
});

test("不需要回复的消息：正常处理完照旧记 done", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    makeRunner(dedupe, async () => {}).handle(event("om_no_reply"));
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
    assert.equal(taskCount, 1);
    assert.equal(statusOf(t.filePath, "om_once"), "done");
  } finally {
    t.cleanup();
  }
});

test("建任务回执三次失败：记 done、不进发件箱、不重跑处理", async () => {
  const t = tempState();
  try {
    const logs = [];
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    let taskCount = 0;
    const sends = [];
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async (msg, text, state) => {
        taskCount += 1;
        state.noOutbox = true; // 真实 createTask 里设的：任务已建成
        await state.send("好，办完发你。");
      },
    });
    const runner = makeRunner(dedupe, processMessage, {
      outbox,
      log: (...a) => logs.push(a.join(" ")),
      sendOnce: async (msg, text) => { sends.push(text); return false; },
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_task_ack", "oc_test", "明天发周报给老板"));
    await nextTick();
    assert.equal(taskCount, 1, "任务只建一次");
    assert.equal(sends.length, 3, "回执最多三次");
    assert.equal(outbox.entries.length, 0, "建任务回执不进发件箱");
    assert.equal(statusOf(t.filePath, "om_task_ack"), "done", "回执丢了也记 done，重投不重复建任务");
    assert.ok(logs.some((line) => line.includes("建任务回执三次发送失败")), "要记错误日志");
  } finally {
    t.cleanup();
  }
});

test("直答：桥生成了回答但发不出去 → 只把回答进发件箱，不再发失败说明", async () => {
  const t = tempState();
  try {
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async (msg, text, state) => {
        await state.send("今天晴，26 度"); // 真实 directAnswer：发出失败返回 false
        return false;
      },
      onTask: async () => {},
    });
    const runner = makeRunner(dedupe, processMessage, {
      outbox,
      sendOnce: async () => false,
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_direct", "oc_test", "今天天气怎么样"));
    await nextTick();
    assert.equal(outbox.entries.length, 1, "只留一条待补发正文");
    assert.equal(outbox.entries[0].text, "今天晴，26 度");
    assert.equal(outbox.entries.some((e) => e.text.includes("没查成")), false, "不许一真一假两条");
  } finally {
    t.cleanup();
  }
});

test("直答：桥根本没生成回答 → 失败说明自己进发件箱", async () => {
  const t = tempState();
  try {
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false, // 桥没生成回答，dispatch 走 fallbackNotice
      onTask: async () => {},
    });
    const runner = makeRunner(dedupe, processMessage, {
      outbox,
      sendOnce: async () => false,
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_no_answer", "oc_test", "今天天气怎么样"));
    await nextTick();
    assert.equal(outbox.entries.length, 1);
    assert.ok(outbox.entries[0].text.includes("这次查询没成功"), "失败说明照旧进发件箱");
  } finally {
    t.cleanup();
  }
});

test("补发前查状态：去重账已 done 就删条目，不再发", async () => {
  const t = tempState();
  try {
    let clock = Date.now();
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    dedupe.claim("om_done_ack");
    dedupe.markDone("om_done_ack");
    const outbox = makeOutbox(t, { now: () => clock });
    outbox.enqueue({ messageId: "om_done_ack", chatId: "oc", text: "别再发" });
    clock += 61_000;
    let calls = 0;
    await outbox.tick({ sendOnce: async () => { calls += 1; return true; }, dedupe });
    assert.equal(calls, 0, "done 的消息一次都不发");
    assert.equal(outbox.entries.length, 0, "条目清掉");
  } finally {
    t.cleanup();
  }
});

test("补发成功：先写 dedupe done 落盘，再删发件箱条目落盘", async () => {
  const t = tempState();
  try {
    let clock = Date.now();
    const order = [];
    const dedupe = {
      statusOf: () => "processing",
      markDone: () => { order.push("dedupe.done"); return true; },
    };
    const outbox = new FeishuOutbox({
      filePath: join(t.dir, "outbox.json"),
      now: () => clock,
      log: () => {},
      write: (p, value) => {
        if (value.entries.length === 0) order.push("outbox.drop");
        return true;
      },
    });
    outbox.enqueue({ messageId: "om_order", chatId: "oc", text: "正文" });
    order.length = 0; // 只记录补发阶段的顺序
    clock += 61_000;
    await outbox.tick({ sendOnce: async () => true, dedupe });
    assert.deepEqual(order.slice(0, 2), ["dedupe.done", "outbox.drop"]);
  } finally {
    t.cleanup();
  }
});

test("补发成功但 dedupe 写失败：标 sent，下一轮只补写 done 不重发正文", async () => {
  const t = tempState();
  try {
    let clock = Date.now();
    let markCalls = 0;
    let sendCalls = 0;
    const dedupe = {
      statusOf: () => "processing",
      markDone: () => { markCalls += 1; return markCalls > 1; },
    };
    const outbox = makeOutbox(t, { now: () => clock });
    outbox.enqueue({ messageId: "om_sent", chatId: "oc", text: "只发一次" });
    clock += 61_000;
    await outbox.tick({ sendOnce: async () => { sendCalls += 1; return true; }, dedupe });
    assert.equal(sendCalls, 1);
    assert.equal(markCalls, 1);
    assert.equal(outbox.entries[0].sent, true, "发出去但 done 没落盘要留 sent 标记");
    clock += 61_000;
    await outbox.tick({ sendOnce: async () => { sendCalls += 1; return true; }, dedupe });
    assert.equal(sendCalls, 1, "绝不重发正文");
    assert.equal(outbox.entries.length, 0, "补写 done 成功后清条目");
  } finally {
    t.cleanup();
  }
});

test("发件箱写不进去：记日志并释放占位，不假装 done", async () => {
  const t = tempState();
  try {
    const logs = [];
    const outbox = makeOutbox(t, { write: () => false });
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const runner = makeRunner(dedupe, async (msg, send) => { await send("发不出去"); }, {
      outbox,
      log: (...a) => logs.push(a.join(" ")),
      sendOnce: async () => false,
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_bad_disk"));
    await nextTick();
    assert.equal(statusOf(t.filePath, "om_bad_disk"), null, "占位释放，不假装进箱或 done");
    assert.ok(logs.some((line) => line.includes("发件箱写不进去")), "要记错误日志");
  } finally {
    t.cleanup();
  }
});

test("发件箱：超过 24 小时放弃；加载时裁剪过期与超量；上限生效", async () => {
  const t = tempState();
  try {
    const logs = [];
    const old = Date.now() - 25 * 60 * 60 * 1000;
    const p = join(t.dir, "outbox.json");
    writeFileSync(p, JSON.stringify({ version: 1, entries: [
      { id: "old", messageId: "om_old", chatId: "oc", text: "老正文", createdAt: old, attempts: 0 },
      { id: "fresh", messageId: "om_fresh", chatId: "oc", text: "新正文", createdAt: Date.now(), attempts: 0 },
    ] }));
    const outbox = new FeishuOutbox({ filePath: p, log: (...a) => logs.push(a.join(" ")), maxEntries: 1 });
    assert.deepEqual(outbox.entries.map((e) => e.messageId), ["om_fresh"], "加载时就裁掉过期和超量");

    let calls = 0;
    await outbox.tick({ sendOnce: async () => { calls += 1; return true; }, dedupe: null });
    assert.equal(calls, 0, "只剩的条目还没到补发间隔");
    for (const id of ["a", "b", "c"]) outbox.enqueue({ messageId: id, chatId: "oc", text: `正文${id}` });
    assert.equal(outbox.entries.length, 1, "条数上限生效");
  } finally {
    t.cleanup();
  }
});

test("发件箱补发间隔按 1、2、4、8、15、30、60 分钟递增并封顶", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(backoffMs), [
    60_000, 60_000, 120_000, 240_000, 480_000, 900_000, 1_800_000, 3_600_000,
  ]);
  const t = tempState();
  try {
    let clock = Date.now();
    const outbox = makeOutbox(t, { now: () => clock });
    const dedupe = { statusOf: () => "processing", markDone: () => true };
    outbox.enqueue({ messageId: "om_backoff", chatId: "oc", text: "正文" });
    let sends = 0;
    const sendOnce = async () => { sends += 1; return false; };
    clock += 61_000;
    await outbox.tick({ sendOnce, dedupe });
    assert.equal(sends, 1);
    assert.equal(outbox.entries[0].attempts, 1);
    clock += 59_000;
    await outbox.tick({ sendOnce, dedupe });
    assert.equal(sends, 1, "1 分钟间隔内不重试");
    clock += 62_000;
    await outbox.tick({ sendOnce, dedupe });
    assert.equal(sends, 2, "两分钟后重试");
    assert.ok(outbox.entries[0].nextAttemptAt - clock >= 120_000, "下一次间隔拉长到 2 分钟");
  } finally {
    t.cleanup();
  }
});

// ── 顺手修：发送超时、spawn 上限/超时、原子写回退 ────────────────────────────

test("单次发送 10 秒超时：挂起的发送按失败算", async () => {
  const never = () => new Promise(() => {});
  assert.equal(await callSendWithTimeout(never, {}, "x", 5), false, "超时返回 false，进重试/发件箱");

  const t = tempState();
  try {
    const outbox = makeOutbox(t);
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const runner = makeRunner(dedupe, async (msg, send) => { await send("挂住了"); }, {
      outbox,
      sendOnce: never,
      sendTimeoutMs: 5,
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_timeout"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(outbox.entries.length, 1, "发送超时也进发件箱");
    assert.equal(outbox.entries[0].text, "挂住了");
  } finally {
    t.cleanup();
  }
});

test("spawn：UTF-8 setEncoding、输出超 8 MB 杀进程、超时有兜底", async () => {
  const capped = makeFakeChild({ kill: (child) => child.emit("close") });
  const overflowPromise = runDispatch({
    spawn: () => capped,
    args: [],
    maxOutputBytes: 8,
    timeoutMs: 1000,
    fallbackMs: 20,
  });
  capped.stdout.emit("data", "中".repeat(20)); // 60 字节，超上限
  const overflow = await overflowPromise;
  assert.equal(overflow.overflow, true);
  assert.equal(capped.stdout.encoding, "utf8", "按 UTF-8 解码，多字节不被切坏");

  const stuck = makeFakeChild({ kill: () => {} }); // 不退出，走超时兜底
  const timedOut = await runDispatch({ spawn: () => stuck, args: [], timeoutMs: 5, fallbackMs: 5 });
  assert.equal(timedOut.timedOut, true, "超时兜底让 Promise 一定 resolve");
});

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
