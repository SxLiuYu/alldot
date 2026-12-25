// feishu-profile-commands.test.mjs —— 飞书自然语言改个性化 / 记住用户信息（2026-12-15）。
//
// 只钉两件事：常见说法能解析成正确的 patch/记忆；判不准的句子（叫我起床、记住买牛奶、
// 问名字、帮我改名字）绝不命中，免得被当成设置吞掉。

import test from "node:test";
import assert from "node:assert/strict";

import { parseProfileCommand } from "./feishu-profile-commands.mjs";

test("称呼自己：以后叫我小明 → 写 profile 记忆，不改 charlie 的名字", () => {
  for (const text of ["以后叫我小明", "你以后叫我小明", "叫我小明就行", "以后喊我小明"]) {
    const cmd = parseProfileCommand(text);
    assert.ok(cmd, text);
    assert.equal(cmd.kind, "memory", text);
    assert.match(cmd.content, /小明/);
    assert.match(cmd.notice, /小明/);
  }
});

test("改 charlie 名字 / 头像 / 风格 / 语气 / 语言 / 自定义指令", () => {
  for (const text of ["你以后叫小刘", "你的名字改成小刘", "以后你就叫小刘"]) {
    const cmd = parseProfileCommand(text);
    assert.ok(cmd, text);
    assert.deepEqual(cmd.patch, { name: "小刘" }, text);
  }
  assert.deepEqual(parseProfileCommand("头像换成🦊")?.patch, { avatar: "🦊" });
  assert.deepEqual(parseProfileCommand("说话简洁点")?.patch, { style: "concise" });
  assert.deepEqual(parseProfileCommand("回复简短一点")?.patch, { style: "concise" });
  assert.deepEqual(parseProfileCommand("风格换成幽默")?.patch, { style: "humorous" });
  assert.deepEqual(parseProfileCommand("用专业一点的语气")?.patch, { style: "professional" });
  assert.deepEqual(parseProfileCommand("亲切点")?.patch, { style: "friendly" });
  assert.deepEqual(parseProfileCommand("技术风格")?.patch, { style: "technical" });
  assert.deepEqual(parseProfileCommand("语气直接点")?.patch, { toneIntensity: 4 });
  assert.deepEqual(parseProfileCommand("温和点")?.patch, { toneIntensity: 2 });
  assert.deepEqual(parseProfileCommand("语气调到 4")?.patch, { toneIntensity: 4 });
  assert.deepEqual(parseProfileCommand("以后用英文回复")?.patch, { language: "en-US" });
  assert.deepEqual(parseProfileCommand("说中文")?.patch, { language: "zh-CN" });
  assert.deepEqual(parseProfileCommand("自定义指令：回复先给结论")?.patch, {
    customInstructions: "回复先给结论",
  });
});

test("记住用户信息：只收档案/长期偏好，记住待办不收", () => {
  for (const text of [
    "记住我叫小明",
    "记住我喜欢喝咖啡",
    "记住我平时用中文交流",
    "记住我的邮箱是 a@b.c",
    "记住我在金科工作",
  ]) {
    const cmd = parseProfileCommand(text);
    assert.ok(cmd, text);
    assert.equal(cmd.kind, "memory", text);
    assert.match(cmd.notice, /记住了/);
  }
  for (const text of ["记住明天买牛奶", "记住提醒我开会", "记住帮我发邮件"]) {
    assert.equal(parseProfileCommand(text), null, `不该当档案：${text}`);
  }
});

test("判不准的句子一律 null：不吞活", () => {
  for (const text of [
    "明天叫我起床",
    "早上叫我起床",
    "叫我起床",
    "你叫什么名字",
    "帮我改一下名字",
    "以后回复邮件都抄送老王",
    "今天天气怎么样",
    "随便聊聊",
    "",
    "把配置文件改成新的路径以后重新部署一下看看效果行不行呀",
  ]) {
    assert.equal(parseProfileCommand(text), null, text);
  }
});

test("交付偏好：截图/文件直接发飞书给我 → 写档案，不当任务；具体给别人的句子不吞", () => {
  for (const text of [
    "我看不到截图，你直接用飞书消息发图片给我",
    "文件也是，可以直接发文件给我",
    "以后截图都发飞书给我",
    "图片直接发飞书给我",
  ]) {
    const cmd = parseProfileCommand(text);
    assert.ok(cmd, text);
    assert.equal(cmd.kind, "memory", text);
    assert.match(cmd.content, /飞书/, text);
    assert.match(cmd.notice, /飞书/, text);
  }
  assert.match(parseProfileCommand("我看不到截图，你直接用飞书消息发图片给我")?.content ?? "", /截图/);
  assert.match(parseProfileCommand("文件也是，可以直接发文件给我")?.content ?? "", /文件/);
  for (const text of [
    "把桌面的文件用飞书直接发给我",
    "把截图发飞书给张三",
    "把 C:/tmp/a.png 用飞书发给我",
    "把文件用飞书发给老板",
    "文件直接发给我",
  ]) {
    assert.equal(parseProfileCommand(text), null, `不该当偏好：${text}`);
  }
});

test("记忆入口：你记得我什么 / 忘掉某条 / 忘掉第 N 条", () => {
  for (const text of ["你记得我什么", "我的记忆", "你了解我什么吗"]) {
    const cmd = parseProfileCommand(text);
    assert.ok(cmd, text);
    assert.equal(cmd.kind, "memory_list", text);
  }
  assert.deepEqual(parseProfileCommand("忘掉 喝咖啡"), { kind: "memory_forget", query: "喝咖啡" });
  assert.deepEqual(parseProfileCommand("别记我喜欢喝咖啡了"), { kind: "memory_forget", query: "我喜欢喝咖啡" });
  assert.deepEqual(parseProfileCommand("忘掉第 2 条"), { kind: "memory_forget", index: 2 });
  assert.equal(parseProfileCommand("忘掉"), null);
  assert.equal(parseProfileCommand("记住我喜欢喝咖啡")?.kind, "memory");
});
