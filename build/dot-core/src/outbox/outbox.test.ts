/**
 * src/outbox/outbox.test.ts —— 出口模块的验收：只断言「提交什么事件 → 发出几条/什么/何时」。
 * 假时钟（传 now 给 flush，不 sleep）+ 假 sender（同步记录调用）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach } from "node:test";

import { createChannelSender, createOutbox } from "./outbox.ts";
import type { OutboxChannel, OutboxConfig, OutboxEvent, OutboxHandle, OutboxSender, OutboxStore } from "./types.ts";
import { normalizeOutboxChannel } from "./types.ts";

const T = 1_000_000;
const ALL_ON: OutboxConfig = { merge: true, dedupe: true, approvalFold: true };
const ALL_OFF: OutboxConfig = { merge: false, dedupe: false, approvalFold: false };

interface Call {
  channel: OutboxChannel;
  chatId: string;
  text: string;
  batchId?: string;
  card?: unknown;
}

function fakeSender(): { sender: OutboxSender; calls: Call[] } {
  const calls: Call[] = [];
  const sender: OutboxSender = {
    async send(channel, chatId, text, opts) {
      calls.push({ channel, chatId, text, batchId: opts?.batchId, card: opts?.card });
    },
  };
  return { sender, calls };
}

function memoryStore(): OutboxStore & { data: Set<string> } {
  const data = new Set<string>();
  return {
    data,
    has: (k) => data.has(k),
    add: (k) => {
      data.add(k);
    },
    keys: () => [...data],
  };
}

let h: OutboxHandle | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

function setup(config: OutboxConfig = ALL_ON) {
  const fx = fakeSender();
  const store = memoryStore();
  let now = T;
  h = createOutbox({ sender: fx.sender, config, clock: () => now, store });
  return {
    calls: fx.calls,
    store,
    at: (n: number) => {
      now = n;
    },
    flush: (n: number) => h!.flush(n),
  };
}

test("同任务 10 条进度在 20 秒窗口内只发 1 条，正文取最后一条、不重置计时", () => {
  const f = setup();
  for (let i = 0; i < 10; i += 1) {
    f.at(T + i * 1000);
    h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: `第 ${i} 步` });
  }
  f.flush(T + 19_999);
  assert.equal(f.calls.length, 0);
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.text, "第 9 步");
});

test("每 5 秒一条持续 60 秒发 3 条，不饿死", () => {
  const f = setup();
  for (let s = 0; s <= 60; s += 5) {
    f.at(T + s * 1000);
    if (s <= 55) h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: `步 ${s / 5}` });
    f.flush(T + s * 1000);
  }
  assert.equal(f.calls.length, 3);
});

test("两个任务同时报进度不合并，各发各的", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "甲的第一步" });
  h!.submit({ kind: "progress", chatId: "c2", taskId: "t2", text: "乙的第一步" });
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(
    f.calls.map((c) => c.text).sort(),
    ["甲的第一步", "乙的第一步"].sort(),
  );
});

test("result 到达取消同任务窗口进度，只发一条且以 userQuote 开头", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "正在查" });
  f.at(T + 5_000);
  h!.submit({ kind: "result", chatId: "c1", taskId: "t1", text: "查完了，3 只", userQuote: "帮我查一下涨停" });
  f.flush(T + 25_000);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0]!.text.startsWith("帮我查一下涨停"));
  assert.ok(f.calls[0]!.text.includes("查完了"));
});

test("30 秒静默兜底只在任务在跑时发，主 agent 出 result 后不再出", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "第一步\n细节" });
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 1);
  f.flush(T + 50_000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.text, "还在办：第一步");
  f.at(T + 51_000);
  h!.submit({ kind: "result", chatId: "c1", taskId: "t1", text: "好了", userQuote: "查一下" });
  f.flush(T + 90_000);
  assert.equal(f.calls.length, 3);
});

test("静默兜底：进度首行已带「还在办：」不再重复加前缀", () => {
  const f = setup();
  f.at(T);
  h!.submit({
    kind: "progress",
    chatId: "c1",
    taskId: "t1",
    text: "还在办：交易时段行情监控。先看当前北京时间：只在工作日\n已做 1 步",
  });
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 1);
  f.flush(T + 50_000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.text, "还在办：交易时段行情监控。先看当前北京时间：只在工作日");
  assert.equal(f.calls[1]!.text.startsWith("还在办：还在办："), false, "不得双前缀");
});

test("静默兜底：同一文案不重复发，进度文案变了能再发", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "还在办：A\n已做 1 步" });
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 1);
  f.flush(T + 50_000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.text, "还在办：A");
  f.flush(T + 80_000);
  assert.equal(f.calls.length, 2, "同一文案不再重复发");
  // 进度文案变了 → 窗口先结算新文案，随后静默兜底再补一条「还在办」
  f.at(T + 81_000);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "还在办：B\n已做 2 步" });
  f.flush(T + 111_000);
  assert.equal(f.calls.length, 3, "新文案经进度窗口结算发出");
  f.flush(T + 141_000);
  assert.equal(f.calls.length, 4, "进度文案变了，静默兜底再发一条");
  assert.equal(f.calls[3]!.text, "还在办：B");
});

test("approval 同 key 只发一次；换 store 实例模拟重启（同一 seen 文件）仍只发一次", () => {
  const dir = mkdtempSync(join(tmpdir(), "outbox-seen-"));
  const seenPath = join(dir, "seen.json");
  try {
    const first = fakeSender();
    h = createOutbox({ sender: first.sender, config: ALL_ON, clock: () => T, seenPath });
    h.submit({ kind: "approval", chatId: "c1", key: "ap-1", text: "批一下" });
    h.submit({ kind: "approval", chatId: "c1", key: "ap-1", text: "批一下" });
    assert.equal(first.calls.length, 1);

    h.dispose();
    const second = fakeSender();
    h = createOutbox({ sender: second.sender, config: ALL_ON, clock: () => T, seenPath });
    h.submit({ kind: "approval", chatId: "c1", key: "ap-1", text: "批一下" });
    assert.equal(second.calls.length, 0);
    assert.equal(first.calls.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("approval_cleanup 三张失效卡折叠成一条，含「另有 2 张」", () => {
  const f = setup();
  f.at(T);
  for (let i = 0; i < 3; i += 1) {
    h!.submit({ kind: "approval_cleanup", chatId: "c1", key: "ask-1", text: `失效卡 ${i}` });
  }
  f.flush(T);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0]!.text.includes("另有 2 张"));
});

test("approval_cleanup 带 pending 的卡永不折叠", () => {
  const f = setup();
  f.at(T);
  for (let i = 0; i < 3; i += 1) {
    const e: OutboxEvent = {
      kind: "approval_cleanup",
      chatId: "c1",
      key: `ask-${i}`,
      text: `待决策卡 ${i}`,
      pending: true,
    };
    h!.submit(e);
  }
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => !c.text.includes("另有")));
});

test("notice 同文 15 分钟内只发一次，超过 15 分钟重发；result 同文照样都发", () => {
  const f = setup();
  f.at(T);
  const notice: OutboxEvent = { kind: "notice", chatId: "c1", text: "行情早报：三大指数齐涨" };
  h!.submit(notice);
  f.at(T + 5 * 60_000);
  h!.submit({ ...notice });
  assert.equal(f.calls.length, 1);
  f.at(T + 16 * 60_000);
  h!.submit({ ...notice });
  assert.equal(f.calls.length, 2);
  h!.submit({ kind: "result", chatId: "c1", taskId: "r1", text: "同样的话", userQuote: "问一句" });
  h!.submit({ kind: "result", chatId: "c1", taskId: "r2", text: "同样的话", userQuote: "问一条" });
  assert.equal(f.calls.length, 4);
});

test("notice 带 key：同 key 跨重建/重启不重发并记 dedup_hit；无 key 仍按正文 15 分钟去重", () => {
  const dir = mkdtempSync(join(tmpdir(), "outbox-notice-key-"));
  const seenPath = join(dir, "seen.json");
  try {
    const logs: string[] = [];
    const first = fakeSender();
    h = createOutbox({
      sender: first.sender,
      config: ALL_ON,
      clock: () => T,
      seenPath,
      log: (m) => logs.push(m),
    });
    const keyed: OutboxEvent = {
      kind: "notice",
      chatId: "c1",
      key: "notice:market:2026-12-25|change|1|1030",
      text: "行情异动",
    };
    h.submit(keyed);
    h.submit({ ...keyed });
    assert.equal(first.calls.length, 1);
    assert.match(logs.join("\n"), /dedup_hit notice key=notice:market:2026-12-25\|change\|1\|1030/);

    // 无 key 的 notice 仍走正文 15 分钟内存去重
    const plain: OutboxEvent = { kind: "notice", chatId: "c1", text: "无 key 通知" };
    h.submit(plain);
    h.submit({ ...plain });
    assert.equal(first.calls.length, 2);
    assert.equal(first.calls[1]!.text, "无 key 通知");

    // 重建出口（同一 seen 文件）：同 key 不再发；新 key 照发；同文案不同 key 不被正文去重吞
    h.dispose();
    const secondLogs: string[] = [];
    const second = fakeSender();
    h = createOutbox({
      sender: second.sender,
      config: ALL_ON,
      clock: () => T,
      seenPath,
      log: (m) => secondLogs.push(m),
    });
    h.submit({ ...keyed });
    assert.equal(second.calls.length, 0, "同 key 跨重建不重发");
    assert.match(secondLogs.join("\n"), /dedup_hit notice/);
    h.submit({ kind: "notice", chatId: "c1", key: "notice:market:other-1", text: "另一条" });
    h.submit({ kind: "notice", chatId: "c1", key: "notice:market:other-2", text: "另一条" });
    assert.equal(second.calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notice key 与审批 key 前缀互不干扰", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "approval", chatId: "c1", key: "ap-9", text: "审批卡" });
  h!.submit({ kind: "notice", chatId: "c1", key: "notice:ap-9", text: "行情通知" });
  assert.equal(f.calls.length, 2);
  h!.submit({ kind: "approval", chatId: "c1", key: "ap-9", text: "审批卡" });
  h!.submit({ kind: "notice", chatId: "c1", key: "notice:ap-9", text: "行情通知" });
  assert.equal(f.calls.length, 2, "各自 key 去重，互不误伤");
  assert.ok(f.store.data.has("ap-9"));
  assert.ok(f.store.data.has("notice:ap-9"));
});

test("9000 字正文按 8000 切 2 段，同事件共用 batchId，第 2 段带（续 2/2）", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "notice", chatId: "c1", text: "字".repeat(9000) });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0]!.text.length, 8000);
  assert.equal(f.calls[1]!.text.length, 1000 + "（续 2/2）".length);
  assert.ok(f.calls[1]!.text.startsWith("（续 2/2）"));
  assert.ok(f.calls[0]!.batchId);
  assert.equal(f.calls[0]!.batchId, f.calls[1]!.batchId);
});

test("三开关全关时每条事件各发一条，不合并不去重不折叠", () => {
  const f = setup(ALL_OFF);
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "进度" });
  h!.submit({ kind: "result", chatId: "c1", taskId: "t1", text: "结果", userQuote: "问" });
  h!.submit({ kind: "approval", chatId: "c1", key: "a1", text: "审批" });
  h!.submit({ kind: "approval_cleanup", chatId: "c1", key: "a1", text: "失效" });
  h!.submit({ kind: "notice", chatId: "c1", text: "通知" });
  h!.submit({ kind: "notice", chatId: "c1", text: "通知" });
  f.flush(T + 60_000);
  assert.equal(f.calls.length, 6);
  assert.ok(f.calls.every((c) => !c.text.includes("另有")));
});

test("进程内单例：起两份实例拿到同一个对象，只有第一份发出消息", () => {
  const a = fakeSender();
  const b = fakeSender();
  const first = createOutbox({ sender: a.sender, config: ALL_ON, clock: () => T, store: memoryStore() });
  h = first;
  const second = createOutbox({ sender: b.sender, config: ALL_OFF, clock: () => T, store: memoryStore() });
  assert.equal(second, first);
  first.submit({ kind: "notice", chatId: "c1", text: "只有一份" });
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 0);
});

test("事件不带 channel 走飞书，正文逐字不变", () => {
  const f = setup(ALL_OFF);
  f.at(T);
  const body = "原样正文 **不加修饰**";
  h!.submit({ kind: "notice", chatId: "c1", text: body });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.channel, "feishu");
  assert.equal(f.calls[0]!.text, body);
});

test("事件带 channel 时按通道分派，进度窗口与静默兜底沿用同一通道", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "progress", chatId: "c1", taskId: "t1", text: "语音在办", channel: "voice" });
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.channel, "voice");
  assert.equal(f.calls[0]!.text, "语音在办");
  f.flush(T + 50_000);
  assert.equal(f.calls[1]!.channel, "voice");
  assert.equal(f.calls[1]!.text, "还在办：语音在办");
});

test("带 card 的事件按卡片发一条（不按 8000 字拆段），text 留给回落通道", () => {
  const f = setup(ALL_OFF);
  f.at(T);
  const card = { header: { title: { content: "卡" } } };
  h!.submit({ kind: "approval", chatId: "c1", key: "ap-card", text: "字".repeat(9000), card });
  assert.equal(f.calls.length, 1, "卡片只发一条");
  assert.equal(f.calls[0]!.card, card);
  assert.equal(f.calls[0]!.text.length, 9000, "text 原样留着，给不认卡片的通道回落");
  assert.equal(f.calls[0]!.batchId, undefined);
});

test("paused 走出口：同 key 只发一次，不同 key 同文案 15 分钟内照发", () => {
  const f = setup();
  f.at(T);
  h!.submit({ kind: "paused", chatId: "c1", key: "paused:t1:a", text: "停住了" });
  assert.equal(f.calls.length, 1);
  h!.submit({ kind: "paused", chatId: "c1", key: "paused:t1:a", text: "停住了" });
  assert.equal(f.calls.length, 1, "同 key 去重");
  f.at(T + 60_000);
  h!.submit({ kind: "paused", chatId: "c1", key: "paused:t1:b", text: "停住了" });
  assert.equal(f.calls.length, 2, "新暂停时刻（新 key）同文案不被 notice 去重吞");
  f.flush(T + 20_000);
  assert.equal(f.calls.length, 2, "flush 不重发");
});

test("卡片只透传给已注册通道；降级通道回落 text（丢 card、带前缀）", async () => {
  const got: Array<{ text: string; card?: unknown }> = [];
  const sender = createChannelSender({
    feishu: async (_chatId, text, opts) => {
      got.push({ text, card: opts?.card });
    },
  });
  const card = { header: { title: { content: "卡" } } };
  await sender.send("feishu", "c1", "审批正文", { card });
  await sender.send("voice", "c1", "审批正文", { card });
  assert.deepEqual(got, [
    { text: "审批正文", card },
    { text: "（来自言出）审批正文", card: undefined },
  ]);
});

test("通道注册表：已注册发送器收原文，未注册通道降级飞书并带来源前缀", async () => {
  const got: Array<{ channel: string; text: string }> = [];
  const sender = createChannelSender({
    feishu: async (_chatId, text) => {
      got.push({ channel: "feishu", text });
    },
    voice: async (_chatId, text) => {
      got.push({ channel: "voice", text });
    },
  });
  await sender.send("feishu", "c1", "飞书原文");
  await sender.send("voice", "c1", "语音原文");
  await sender.send("tmall", "c1", "天猫原文");
  await sender.send("screen", "c1", "屏幕原文");
  assert.deepEqual(got, [
    { channel: "feishu", text: "飞书原文" },
    { channel: "voice", text: "语音原文" },
    { channel: "feishu", text: "（来自天猫精灵）天猫原文" },
    { channel: "feishu", text: "（来自展示屏）屏幕原文" },
  ]);
});

test("降级到飞书时前缀加在正文前，批次选项原样透传", async () => {
  let got: { text: string; batchId?: string } | undefined;
  const sender = createChannelSender({
    feishu: async (_chatId, text, opts) => {
      got = { text, batchId: opts?.batchId };
    },
  });
  await sender.send("voice", "c1", "办完了", { batchId: "b1" });
  assert.equal(got?.text, "（来自言出）办完了");
  assert.equal(got?.batchId, "b1");
});

test("入口来源归一到出口通道：xiaozhi/opensky 归语音，认不出来归飞书", () => {
  assert.equal(normalizeOutboxChannel("xiaozhi"), "voice");
  assert.equal(normalizeOutboxChannel("opensky"), "voice");
  assert.equal(normalizeOutboxChannel("voice"), "voice");
  assert.equal(normalizeOutboxChannel("feishu"), "feishu");
  assert.equal(normalizeOutboxChannel("tmall"), "tmall");
  assert.equal(normalizeOutboxChannel("screen"), "screen");
  assert.equal(normalizeOutboxChannel(undefined), "feishu");
  assert.equal(normalizeOutboxChannel("web"), "feishu");
});
