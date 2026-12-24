// 50 条离线对话/分流回归（2026-12-16 方案验收线）。
// 不连真模型、不读真数据、不写账本：只用纯函数检查分流、情绪无工具、身份提示词、
// 内部字段清洗和设置命令解析。真机模型输出仍在 pre-launch 报告里单列边界。

import test from "node:test";
import assert from "node:assert/strict";

import { classifyFeishuText } from "./feishu-reply-triage.mjs";
import { parseFeishuCommand } from "./feishu-task-commands.mjs";
import { parseProfileCommand } from "./feishu-profile-commands.mjs";
import {
  buildReplySystemPrompt,
  isSmallTalkNoTools,
  sanitizeReplyForUser,
} from "../dot-core/src/reply/index.ts";
import { DEFAULT_PROFILE, personaSegments } from "../dot-core/src/personalize/index.ts";

const CASES = [
  // A. 纯情绪/闲聊（10）：direct + 不挂工具
  ["今天有点累", "direct", true],
  ["工作好多，有点焦虑", "direct", true],
  ["好烦啊", "direct", true],
  ["心情不太好", "direct", true],
  ["最近压力好大", "direct", true],
  ["晚上睡不着", "direct", true],
  ["好无聊啊", "direct", true],
  ["谢谢你", "direct", true],
  ["早安", "direct", true],
  ["陪我聊聊天", "direct", true],
  // B. 数据查询（10）：direct + 允许工具
  ["今天还有待办吗", "direct", false],
  ["明天有什么安排", "direct", false],
  ["企微有什么新消息", "direct", false],
  ["查下邮箱", "direct", false],
  ["微信最近有人找我吗", "direct", false],
  ["飞书群有什么新消息", "direct", false],
  ["我今天几点开会", "direct", false],
  ["明天天气", "direct", false],
  ["今天日程", "direct", false],
  ["今天待办都完成了吗", "direct", false],
  // C. 明确动作（10）：task
  ["帮我安排明天的会", "task", null],
  ["明天发周报给老板", "task", null],
  ["把日程调整一下", "task", null],
  ["明天日程排一下", "task", null],
  ["提醒我明天带伞", "task", null],
  ["发邮件给老板", "task", null],
  ["订明天下午的会议室", "task", null],
  ["把合同发出去", "task", null],
  ["写份周报", "task", null],
  ["整理一下桌面文件", "task", null],
  // D. 梳理/身份/闲聊默认 direct（10）
  ["帮我整理一下思路", "direct", false],
  ["帮我整理一下想法", "direct", false],
  ["你是谁", "direct", true],
  ["你叫什么名字", "direct", true],
  ["随便聊聊", "direct", true],
  ["以后叫我小明", "profile", null],
  ["说话简洁点", "profile", null],
  ["你以后叫小刘", "profile", null],
  ["记住我喜欢喝咖啡", "profile", null],
  ["你记得我什么", "profile", null],
  // E. 飞书私聊设置命令（10）
  ["触发器", "triggers", null],
  ["权限", "permissions", null],
  ["成本", "cost", null],
  ["帮助", "help", null],
  ["数据开关", "data_classes", null],
  ["自动同意调到 2", "auto_approve_set", null],
  ["禁止微信写权限", "sentinel_set", null],
  ["暂停触发器 1", "trigger_pause", null],
  ["把触发器 每日体检 改成每 60 分钟", "trigger_update", null],
  ["新建触发器 每日巡检 | 每60分钟 | 任务：检查一下有没有新工单", "trigger_create", null],
];

test("对话回归 50 条：分流/情绪无工具/设置命令 全部命中", () => {
  assert.equal(CASES.length, 50, "回归表固定 50 条");
  const failures = [];
  CASES.forEach(([text, expected, noTools], i) => {
    const got = classifyFeishuText(text, { enableSettingsCommands: true });
    if (got !== expected) failures.push(`#${i + 1} ${text}: 期望 ${expected}，实际 ${got}`);
    if (expected === "direct" && noTools !== null && isSmallTalkNoTools(text) !== noTools) {
      failures.push(`#${i + 1} ${text}: 情绪无工具期望 ${noTools}，实际 ${isSmallTalkNoTools(text)}`);
    }
    if (expected === "profile" && parseProfileCommand(text) === null) {
      failures.push(`#${i + 1} ${text}: 个性化命令没解析出来`);
    }
    if (expected !== "direct" && expected !== "task" && expected !== "profile") {
      const cmd = parseFeishuCommand(text);
      if (cmd === null || cmd.kind !== expected) failures.push(`#${i + 1} ${text}: 命令期望 ${expected}，实际 ${cmd?.kind ?? "null"}`);
    }
  });
  assert.deepEqual(failures, []);
});

test("对话回归附加：数据开关/触发器删除/成本天数解析", () => {
  assert.deepEqual(parseFeishuCommand("把聊天记录设为拒绝"), { kind: "data_class_set", cls: "chat_db", mode: "off" });
  assert.deepEqual(parseFeishuCommand("允许交易账户"), { kind: "data_class_set", cls: "trading_account", mode: "allow" });
  assert.deepEqual(parseFeishuCommand("删掉触发器 每日巡检"), { kind: "trigger_delete", target: "每日巡检" });
  assert.deepEqual(parseFeishuCommand("最近 30 天成本"), { kind: "cost", days: 30 });
});

test("对话回归：身份句不别扭、不出现「用户的全能助理」、只有一句「你是」", () => {
  const seg = personaSegments({ ...DEFAULT_PROFILE, name: "小刘", avatar: "🦊" });
  const prompt = buildReplySystemPrompt(["query_schedule"], seg);
  assert.ok(
    prompt.startsWith(
      "你是 小刘（🦊），也就是 Charlie；飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。",
    ),
    `身份句要承认 Charlie 且不绑死飞书聊天助理：${prompt.split("\n")[0]}`,
  );
  assert.ok(!prompt.includes("在飞书里陪用户聊天"), "不能再只绑飞书聊天助理");
  assert.ok(!prompt.includes("用户的全能助理"));
  assert.equal(prompt.split("你是").length - 1, 1, "身份句只能有一句「你是」");
  assert.ok(prompt.includes("别用客服式问句结尾"));
});

test("对话回归：内部判定/出处字段一律不出现在用户可见文本里", () => {
  const samples = [
    "还剩 1 条个人待办：\n1. [邮箱 12-12 10:00] 麻烦你明天把周报发我（判定：指向我「你」+ 动作「发」+ 时限/交付物「明天」；出处 email:a）",
    "查到了（判定：规则主题命中（总是提醒）；出处 wecom:c1/1）",
    "这件事在 wecom:abc/123 里有记录，出处 wecom:abc/123",
    "安排如上；出处 email:acct/INBOX/uid:9",
  ];
  for (const s of samples) {
    const out = sanitizeReplyForUser(s);
    assert.ok(!/判定[：:]/.test(out), `不能带判定：${out}`);
    assert.ok(!/出处\s/.test(out), `不能带出处：${out}`);
    assert.ok(!/(?:wecom|email|wechat|feishu):[A-Za-z0-9_#/.-]+/i.test(out), `不能带内部编号：${out}`);
    assert.ok(out.trim() !== "", `正常内容要保留：${out}`);
  }
  assert.equal(sanitizeReplyForUser("今天先歇会儿吧，别硬撑。"), "今天先歇会儿吧，别硬撑。");
});
