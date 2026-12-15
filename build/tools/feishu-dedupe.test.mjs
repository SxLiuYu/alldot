// feishu-dedupe.test.mjs —— 飞书消息重投去重与发送失败的验收。
// 只用临时目录和假数据：不读真实凭据、不连飞书、不发消息、不碰真实账本。
// 重试和子进程全部注入假的，测试不真睡、不起子进程。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic } from "./feishu-atomic-write.mjs";
import { makeFakeChild, runDispatch } from "./feishu-dispatch-spawn.mjs";
import { createMessageProcessor } from "./feishu-message-pipeline.mjs";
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
    keepProcessAlive: false,
    log: () => {},
    sendOnce: async () => true,
    retryDelays: [0],
    sleep: async () => {},
    ...extra,
  });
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
    let openGate;
    const gate = new Promise((resolve) => { openGate = resolve; });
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
    openGate();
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

// ── 发送失败：释放占位，不记 done ────────────────────────────────────────────

test("发送三次都失败：释放占位、不记 done，错误日志带 message_id 和会话", async () => {
  const t = tempState();
  try {
    const logs = [];
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const delays = [];
    let attempts = 0;
    const runner = makeRunner(dedupe, async (msg, send) => { await send("三次都发不出去"); }, {
      log: (...a) => logs.push(a.join(" ")),
      sendOnce: async () => { attempts += 1; return false; },
      retryDelays: [0, 3, 10],
      sleep: async (ms) => { delays.push(ms); },
    });
    runner.handle(event("om_lost", "oc_chat_9"));
    await nextTick();
    assert.equal(attempts, 3, "立即、3 秒、10 秒共三次");
    assert.deepEqual(delays, [3, 10], "注入假 sleep，不真睡");
    assert.equal(statusOf(t.filePath, "om_lost"), null, "释放占位，不记 done");
    const line = logs.find((l) => l.includes("回复三次发送失败"));
    assert.ok(line, "要记错误日志");
    assert.ok(line.includes("om_lost") && line.includes("oc_chat_9"), "日志写清 message_id 和会话");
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
      onTask: async (msg, text, state) => { taskCount += 1; state.taskCreated = true; await state.send("好，办完发你。"); },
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

test("建任务成功但回执三次失败：记 done，任务只建一次", async () => {
  const t = tempState();
  try {
    const logs = [];
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sends = [];
    let taskCount = 0;
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async (msg, text, state) => {
        taskCount += 1;
        state.taskCreated = true; // 真实 createTask 只在找到 task id 后设
        await state.send("好，办完发你。");
      },
    });
    const runner = makeRunner(dedupe, processMessage, {
      log: (...a) => logs.push(a.join(" ")),
      sendOnce: async (msg, text) => { sends.push(text); return false; },
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_task_ok", "oc_test", "明天发周报给老板"));
    await nextTick();
    assert.equal(taskCount, 1, "任务只建一次");
    assert.deepEqual(sends, ["好，办完发你。", "好，办完发你。", "好，办完发你。"]);
    assert.equal(statusOf(t.filePath, "om_task_ok"), "done", "回执丢了也记 done，重投不重复建任务");
    assert.ok(logs.some((line) => line.includes("建任务回执三次发送失败")), "要记错误日志");
  } finally {
    t.cleanup();
  }
});

test("建任务失败且失败说明三次发不出去：释放占位，不记 done", async () => {
  const t = tempState();
  try {
    const logs = [];
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sends = [];
    let taskCount = 0;
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async (msg, text, state) => {
        taskCount += 1;
        // 没找到 task id：不设 taskCreated，只发失败说明
        await state.send("没建成：dispatcher 失败");
      },
    });
    const runner = makeRunner(dedupe, processMessage, {
      log: (...a) => logs.push(a.join(" ")),
      sendOnce: async (msg, text) => { sends.push(text); return false; },
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_task_fail", "oc_test", "明天发周报给老板"));
    await nextTick();
    assert.equal(taskCount, 1);
    assert.equal(sends.length, 3, "失败说明也最多三次");
    assert.ok(sends.every((text) => text.includes("没建成")), "发的是失败说明");
    assert.equal(statusOf(t.filePath, "om_task_fail"), null, "释放占位，不记 done");
    assert.ok(logs.some((line) => line.includes("回复三次发送失败") && line.includes("om_task_fail")));
  } finally {
    t.cleanup();
  }
});

test("直答：桥生成了回答但发不出去 → 不再发「这次查询没成功…」失败说明", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sends = [];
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
      sendOnce: async (msg, text) => { sends.push(text); return false; },
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_direct", "oc_test", "今天天气怎么样"));
    await nextTick();
    assert.equal(sends.length, 3, "只重试答案这一条");
    assert.ok(sends.every((text) => text === "今天晴，26 度"), "不许发假话失败说明");
    assert.equal(statusOf(t.filePath, "om_direct"), null, "释放占位");
  } finally {
    t.cleanup();
  }
});

test("直答：桥没生成回答 → 失败说明照旧发，发不出去就释放占位", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sends = [];
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false, // 桥没生成回答，dispatch 走 fallbackNotice
      onTask: async () => {},
    });
    const runner = makeRunner(dedupe, processMessage, {
      sendOnce: async (msg, text) => { sends.push(text); return false; },
      retryDelays: [0, 0, 0],
    });
    runner.handle(event("om_no_answer", "oc_test", "今天天气怎么样"));
    await nextTick();
    assert.equal(sends.length, 3, "失败说明也重试三次");
    assert.ok(sends.every((text) => text.includes("这次查询没成功")), "失败说明照旧发");
    assert.equal(statusOf(t.filePath, "om_no_answer"), null);
  } finally {
    t.cleanup();
  }
});

// ── 顺手修：spawn 上限/超时、原子写回退 ───────────────────────────────────────

test("spawn：UTF-8 setEncoding、输出超 8 MB 杀进程、超时有兜底", async () => {
  const capped = makeFakeChild({ kill: (child) => child.emit("close") });
  const overflowPromise = runDispatch({
    spawn: () => capped,
    args: [],
    maxOutputBytes: 8,
    timeoutMs: 1000,
    fallbackMs: 20,
  });
  capped.stdout.emit("data", "中".repeat(20));
  const overflow = await overflowPromise;
  assert.equal(overflow.overflow, true);
  assert.equal(capped.stdout.encoding, "utf8", "按 UTF-8 解码，多字节不被切坏");

  const stuck = makeFakeChild({ kill: () => {} });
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


test("陈述句短路：handler 没挂时走 state.send 回「收到了。」，不建任务（2026-12-15「模型我改了」）", async () => {
  const t = tempState();
  try {
    const dedupe = new FeishuDedupeStore({ filePath: t.filePath });
    const sends = [];
    let taskCount = 0;
    const processMessage = createMessageProcessor({
      log: () => {},
      reply: async () => { throw new Error("不该绕过 state.send"); },
      onStatus: async () => {},
      onDirect: async () => false,
      onTask: async () => { taskCount += 1; },
    });
    const runner = makeRunner(dedupe, processMessage, { sendOnce: async (_msg, text) => { sends.push(text); return true; } });
    runner.handle(event("om_statement", "oc_test", "模型我改了"));
    await nextTick();
    assert.deepEqual(sends, ["收到了。"]);
    assert.equal(taskCount, 0, "陈述句不建任务");
  } finally {
    t.cleanup();
  }
});
