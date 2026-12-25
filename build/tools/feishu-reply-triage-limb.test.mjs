// 2026-12-19 肢体数据闸门（飞书旧分流词表同源）：设备状态不秒回、设备只读查询不建任务。

import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyFeishuText,
  isDataSourceStatusQuestion,
  isReadOnlyDataQuestion,
} from "./feishu-reply-triage.mjs";

test("设备状态问句不算 charlie 任务状态（不秒回），只读设备数据走 direct", () => {
  assert.equal(isDataSourceStatusQuestion("本机电脑状态"), true);
  assert.equal(isDataSourceStatusQuestion("ESP32 小智连上没有"), true);
  assert.equal(isDataSourceStatusQuestion("现在有哪些还没做完"), false);
  assert.equal(isDataSourceStatusQuestion("今天任务状态"), false, "带内部任务词仍按任务进度处理");

  for (const text of [
    "本机电脑状态",
    "查一下：本机电脑状态、家里电脑的蓝牙和局域网设备、手机状态、ESP32 小智连上没有。",
    "把家里电脑蓝牙列表发我",
    "查一下手机最近通知发了什么",
    "我累了，家里电脑蓝牙有啥设备",
  ]) {
    assert.equal(isReadOnlyDataQuestion(text), true, text);
    assert.equal(classifyFeishuText(text), "direct", text);
  }
});

test("真写动作/发消息仍走 task，不被只读查询闸门放跑", () => {
  assert.equal(isReadOnlyDataQuestion("给张三发微信说晚上好"), false);
  assert.equal(isReadOnlyDataQuestion("帮我发邮件给老板"), false);
  assert.equal(isReadOnlyDataQuestion("帮我删掉电脑上的文件"), false);
  assert.equal(isReadOnlyDataQuestion("关掉家里电脑蓝牙"), false);
  for (const text of ["给张三发微信说晚上好", "帮我发邮件给老板", "帮我删掉电脑上的文件", "整理一下今天日程"]) {
    assert.equal(classifyFeishuText(text), "task", text);
  }
});
