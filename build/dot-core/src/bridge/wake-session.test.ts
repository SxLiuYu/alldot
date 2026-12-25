/**
 * src/bridge/wake-session.test.ts —— 唤醒状态机（ZAI-6）验收。
 * 纯状态机：零 IO、时间全从参数传入。
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createWakeSession } from "./wake-session.ts";

test("初始 listening；空白转写不产事件；seq 从 1 连续自增", () => {
  const s = createWakeSession();
  assert.equal(s.getState(), "listening");
  assert.deepEqual(s.onTranscript("   ", 1000), []);
  assert.deepEqual(s.onTranscript("", 1000), []);
  const ev = s.onTranscript("吃了吗", 1000);
  assert.deepEqual(ev, []);
});

test("listening 收到纯唤醒词：产 wake 并进入 awaiting_command", () => {
  const s = createWakeSession();
  const ev = s.onTranscript("你好查理", 1000);
  assert.equal(ev.length, 1);
  assert.equal(ev[0]?.type, "wake");
  assert.equal(ev[0]?.seq, 1);
  assert.equal(ev[0]?.at, 1000);
  assert.ok(ev[0]?.text !== "你好查理", "wake 文本应去掉唤醒词本身");
  assert.equal(s.getState(), "awaiting_command");
});

test("listening 唤醒词+指令一句话：先 wake 再 command 并回 listening", () => {
  const s = createWakeSession();
  const ev = s.onTranscript("查理现在几点", 2000);
  assert.deepEqual(ev.map((e) => e.type), ["wake", "command"]);
  assert.deepEqual(ev.map((e) => e.seq), [1, 2]);
  assert.equal(ev[1]?.text, "现在几点");
  assert.equal(s.getState(), "listening");
});

test("awaiting_command 窗口内收指令 → command 并回 listening", () => {
  const s = createWakeSession({ commandWindowMs: 5000 });
  s.onTranscript("查理", 1000);
  assert.equal(s.getState(), "awaiting_command");
  const ev = s.onTranscript("打开浏览器", 3000);
  assert.deepEqual(ev.map((e) => e.type), ["command"]);
  assert.equal(ev[0]?.text, "打开浏览器");
  assert.equal(ev[0]?.seq, 2);
  assert.equal(s.getState(), "listening");
});

test("awaiting_command 重复纯唤醒词刷新窗口、不产 command", () => {
  const s = createWakeSession({ commandWindowMs: 5000 });
  s.onTranscript("查理", 1000);
  assert.deepEqual(s.onTranscript("查理", 4000), []);
  assert.equal(s.getState(), "awaiting_command");
  // 刷新后到 8000 仍在窗口内（从 4000 算），能接指令
  const ev = s.onTranscript("关灯", 8000);
  assert.deepEqual(ev.map((e) => e.type), ["command"]);
  assert.equal(s.getState(), "listening");
});

test("awaiting_command 超时：tick 产 wake_timeout 回 listening", () => {
  const s = createWakeSession({ commandWindowMs: 5000 });
  s.onTranscript("查理", 1000);
  assert.deepEqual(s.tick(5000), [], "窗口内 tick 不超时");
  const ev = s.tick(6001);
  assert.deepEqual(ev.map((e) => e.type), ["wake_timeout"]);
  assert.equal(ev[0]?.seq, 2);
  assert.equal(s.getState(), "listening");
});

test("awaiting_command 超时后 onTranscript：先 wake_timeout 再按 listening 重新处理", () => {
  const s = createWakeSession({ commandWindowMs: 5000 });
  s.onTranscript("查理", 1000);
  const ev = s.onTranscript("查理开灯", 7000);
  assert.deepEqual(ev.map((e) => e.type), ["wake_timeout", "wake", "command"]);
  assert.equal(ev[2]?.text, "开灯");
  assert.equal(s.getState(), "listening");
});

test("speaking 状态普通说话不打断、不切状态", () => {
  const s = createWakeSession();
  s.onTtsStart();
  assert.equal(s.getState(), "speaking");
  assert.deepEqual(s.onTranscript("今天天气不错", 1000), []);
  assert.equal(s.getState(), "speaking");
});

test("speaking 说打断词 → bargein 并进入 awaiting_command", () => {
  const s = createWakeSession();
  s.onTtsStart();
  const ev = s.onTranscript("停一下", 1500);
  assert.deepEqual(ev.map((e) => e.type), ["bargein"]);
  assert.equal(ev[0]?.text, "停一下");
  assert.equal(s.getState(), "awaiting_command");
  // 下一句作为 command
  const ev2 = s.onTranscript("明天有什么安排", 3000);
  assert.deepEqual(ev2.map((e) => e.type), ["command"]);
  assert.equal(ev2[0]?.text, "明天有什么安排");
  assert.equal(s.getState(), "listening");
});

test("speaking 说唤醒词也算 bargein", () => {
  const s = createWakeSession();
  s.onTtsStart();
  const ev = s.onTranscript("你好查理", 1500);
  assert.deepEqual(ev.map((e) => e.type), ["bargein"]);
  assert.equal(s.getState(), "awaiting_command");
});

test("bargeInEnabled=false 时 speaking 中打断词不产 bargein、状态不变", () => {
  const s = createWakeSession({ bargeInEnabled: false });
  s.onTtsStart();
  assert.deepEqual(s.onTranscript("停一下", 1500), []);
  assert.equal(s.getState(), "speaking");
  s.setBargeInEnabled(true);
  const ev = s.onTranscript("别说了", 2000);
  assert.deepEqual(ev.map((e) => e.type), ["bargein"]);
  assert.equal(s.getState(), "awaiting_command");
});

test("speaking 时 onTtsEnd 回 listening；Barge 后迟到的 onTtsEnd 不改变 awaiting_command", () => {
  const s = createWakeSession();
  s.onTtsStart();
  s.onTtsEnd();
  assert.equal(s.getState(), "listening");

  s.onTtsStart();
  s.onTranscript("停止播放", 100);
  assert.equal(s.getState(), "awaiting_command");
  s.onTtsEnd();
  assert.equal(s.getState(), "awaiting_command", "打断后迟到的 TTS 结束不应冲掉等待指令窗口");
});

test("从 awaiting_command 进入 speaking，onTtsEnd 回 awaiting_command（窗口内）", () => {
  const s = createWakeSession({ commandWindowMs: 5000 });
  s.onTranscript("查理", 1000);
  s.onTtsStart();
  assert.equal(s.getState(), "speaking");
  s.onTtsEnd();
  assert.equal(s.getState(), "awaiting_command");
  const ev = s.onTranscript("亮度调高", 1200);
  assert.deepEqual(ev.map((e) => e.type), ["command"]);
});

test("seq 跨状态连续自增不重复", () => {
  const s = createWakeSession({ commandWindowMs: 100 });
  const all = [
    ...s.onTranscript("查理", 0),
    ...s.tick(200),
    ...s.onTranscript("查理开灯", 300),
    ...s.onTranscript("查理", 400),
  ];
  s.onTtsStart();
  all.push(...s.onTranscript("安静", 500));
  // onTtsStart 不产事件
  assert.deepEqual(all.map((e) => e.seq), all.map((_, i) => i + 1));
  assert.deepEqual(all.map((e) => e.type), ["wake", "wake_timeout", "wake", "command", "wake", "bargein"]);
});
