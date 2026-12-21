/**
 * src/bridge/message-intent.test.ts —— 统一消息入口意图词表回归。
 *
 * 钉住：口语动作词（打开/关闭/播放/调大…）判动作建任务；
 * 纯问句（电视怎么打开/打开了吗/音量多少）不误判成动作。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { ACTION_RE, QUERY_RE, isPureNegatedAction, isReadOnlyDataQuestion } from "./message-intent.ts";

test("ACTION_RE：口语动作词命中", () => {
  for (const text of [
    "打开电视",
    "帮我打开电视",
    "播放周杰伦的歌",
    "调大音量",
    "关掉电视",
    "暂停播放",
    "换台",
    "重启电脑",
    "启动服务",
    "发消息给老板",
    "定闹钟明天七点",
    "帮我关掉电脑蓝牙",
  ]) {
    assert.equal(ACTION_RE.test(text), true, `应判动作：${text}`);
  }
});

test("ACTION_RE：纯问句不误判成动作", () => {
  for (const text of ["电视怎么打开", "怎么关掉电视", "电脑怎么重启", "电视打开了吗", "电视打开没", "音量多少"]) {
    assert.equal(ACTION_RE.test(text), false, `问句不该判动作：${text}`);
  }
});

test("既有判定不回退：否定提醒、设备只读查询、天气问句", () => {
  assert.equal(isPureNegatedAction("不用提醒了"), true);
  assert.equal(isReadOnlyDataQuestion("查一下电脑蓝牙状态"), true);
  assert.equal(QUERY_RE.test("天气怎么样"), true);
  assert.equal(ACTION_RE.test("帮我整理一下思路"), true, "整理思路仍靠 isDirectThinkingRequest 单独排除");
});

test("天气问句不触发建任务：多少度/下雨/冷不冷都不是动作词", () => {
  for (const text of [
    "北京外边多少度",
    "明天会下雨吗",
    "今天天气怎么样",
    "北京今天冷不冷",
    "上海明天热不热",
    "明天要下雨吗",
    "今天会下雪吗",
  ]) {
    assert.equal(ACTION_RE.test(text), false, `天气问句不该判动作建任务：${text}`);
  }
});
