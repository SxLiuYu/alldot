/**
 * src/bridge/tools.test.ts —— brain_task 前门两道窄口径的验收（2026-12-07）。
 *
 * 用账本真实样本钉住：
 * - workspace 闸只拦「一看就要动 exec/files 手」又认不出工作区的任务；
 *   练习手（固定根）、浏览器手、飞书/微信调用、「在桌面建文件夹」都不被拒；
 * - 纯确认/闲聊（「只回两个字：收到」）拒到 brain_reply；动作任务一律放行；
 * - URL 不算工作区（https:// 里的 s: 不被当盘符，判「往哪儿做」复用 workspaceFromIntent）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { callBrainTool, type BridgeToolContext } from "./tools.ts";
import type { BrainClient } from "./upstream.ts";
import type { AdmissionDecision } from "./keep.ts";
import { workspaceFromIntent } from "../hands/files.ts";

/** 记录 createTask 是否被调、收到什么；其余通道不该被走到。 */
function fakeClient(calls: Array<Record<string, unknown>>): BrainClient {
  return {
    async createTask(body: Record<string, unknown>) {
      calls.push(body);
      return { status: 201, value: { task_id: "task_test", card: "卡" } };
    },
    async status() {
      throw new Error("不该走到 status");
    },
    async decide() {
      throw new Error("不该走到 decide");
    },
    async cancel() {
      throw new Error("不该走到 cancel");
    },
    async reply() {
      throw new Error("不该走到 reply");
    },
  } as unknown as BrainClient;
}

function ctxOf(client: BrainClient): BridgeToolContext {
  const admission: AdmissionDecision = { allowed: true, reason: null };
  return {
    client,
    tokenConfigured: true,
    admission: () => admission,
    now: () => new Date(),
    downSince: () => null,
  };
}

async function runBrainTask(intent: string, declared?: Record<string, unknown>) {
  const calls: Array<Record<string, unknown>> = [];
  const result = await callBrainTool(
    "brain_task",
    { intent, ...(declared === undefined ? {} : { declared }) },
    ctxOf(fakeClient(calls)),
  );
  return { result, calls };
}

test("workspace 闸：要动 exec/files 又认不出工作区 → 创建前拒绝，且没调 createTask", async () => {
  const { result, calls } = await runBrainTask("把 build/tools 里所有 .mjs 重命名成小写", {});
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /workspace/);
  assert.match(result.content[0]?.text ?? "", /补一个具体目录/);
  assert.equal(calls.length, 0, "拒绝时不能建任务");
});

test("workspace 闸：declared.workspace 写了就放行", async () => {
  const { result, calls } = await runBrainTask("把 build/tools 里所有 .mjs 重命名成小写", {
    workspace: "D:/tmp",
  });
  assert.equal(result.isError, undefined);
  assert.equal(calls.length, 1);
});

test("workspace 闸：原话点名桌面且唯一命中 → 放行（上轮误伤的账本样本）", async () => {
  const intent = "在桌面建一个叫 dot-验收文件夹 的文件夹，只建这一个，建完告诉我路径";
  assert.match(workspaceFromIntent(intent)?.root ?? "", /Desktop/i);
  const { result, calls } = await runBrainTask(intent, {});
  assert.equal(result.isError, undefined, `不该拒：${result.content[0]?.text ?? ""}`);
  assert.equal(calls.length, 1);
});

test("workspace 闸：22 条合法无 workspace 形态（练习夹 / 浏览器 / 飞书）都不被拒", async () => {
  const samples = [
    "在练习文件夹里建一个叫 验收C 的文件夹，然后在它里面写一个 完成.txt，内容写 ok",
    "在练习文件夹里建一个叫 验收D 的文件夹",
    "用干净浏览器打开 https://example.com ，读出页面标题，然后截一张图",
    "在练习文件夹里建一个 feedback-check.txt，内容写 ok",
    "看一下微信有几个会话，把前五个名字念出来",
    "看看我飞书日历这周有什么日程",
    "明天上午11点在飞书日历上建一条15分钟的日程，标题 dot 自检（可删）",
    "用技能库查一下怎么写 report，把三条要点写进练习文件夹的 report.md",
    "并行调研验收：只做这一件事。用 delegate 一次派出 4 个后台只读调研，1) 列出 build/tools 下的文件名",
  ];
  for (const intent of samples) {
    const { result, calls } = await runBrainTask(intent, {});
    assert.equal(result.isError, undefined, `不该拒：${intent} → ${result.content[0]?.text ?? ""}`);
    assert.equal(calls.length, 1, intent);
  }
});

test("workspace 闸：兼类词无文件宾语一律放行（复核 B1：会议/笔记/开销三句回归）", async () => {
  // 三句改动前（brain_task / delegate / run-dispatcher 三入口）都能建任务；
  // 复核时因「移到/复制/统计」裸词全被误拒。判不清一律放行。
  const samples = [
    "把明天的会议移到后天",
    "把这个想法复制到笔记里",
    "帮我统计一下这周的开销",
    "整理一下桌面（这句点名桌面，走 workspaceFromIntent 放行）",
  ];
  for (const intent of samples) {
    const { result, calls } = await runBrainTask(intent, {});
    assert.equal(result.isError, undefined, `不该拒：${intent} → ${result.content[0]?.text ?? ""}`);
    assert.equal(calls.length, 1, intent);
  }
  // 兼类词真要动文件时仍要拦（文件/路径宾语齐全）。
  const fileWork = "把 build/tools 里的 .mjs 文件复制一份到备份目录";
  const blocked = await runBrainTask(fileWork, {});
  assert.equal(blocked.result.isError, true, `文件活仍要拦：${fileWork}`);
  assert.equal(blocked.calls.length, 0);
});

test("workspace 闸：中文斜杠短语不是文件宾语，一律放行（复核 B5）", async () => {
  // A/B 测试、男/女 比例、和/或、输入/输出 都是日常说法，不是路径。
  // 第 2 轮的路径段正则把它们全误拒；判不清一律放行。
  const samples = [
    "整理 A/B 测试的结果",
    "统计 男/女 比例",
    "把和/或的关系整理一下",
    "帮我把 输入/输出 流程统计一下",
    "把这段内容复制到 https://example.com",
    "把会议时间移到 2026/12/09",
  ];
  for (const intent of samples) {
    const { result, calls } = await runBrainTask(intent, {});
    assert.equal(result.isError, undefined, `不该拒：${intent} → ${result.content[0]?.text ?? ""}`);
    assert.equal(calls.length, 1, intent);
  }
});

test("workspace 闸：真文件路径仍要拦（扩展名/盘符证据）", async () => {
  // 原话点名现成绝对路径时 workspaceFromIntent 直接放行（既有行为），所以这里用
  // 「文件/目录」名词 + 扩展名的相对写法验证仍拦。
  const samples = [
    "把 notes/a.md 移到 archive/",
    "整理那个目录里的文件",
    "复制 report.md",
  ];
  for (const intent of samples) {
    const { result, calls } = await runBrainTask(intent, {});
    assert.equal(result.isError, true, `文件活仍要拦：${intent}`);
    assert.equal(calls.length, 0);
  }
});

test("workspace 闸：URL 不算工作区（https:// 的 s: 不是盘符）", async () => {
  // 写文件类任务、原话里只有 URL：s:// 不会被 isDir 认成盘符目录，照样要补工作区。
  const intent = "读取 https://example.com 的页面内容整理成 report.md";
  assert.equal(workspaceFromIntent(intent), null);
  const { result, calls } = await runBrainTask(intent, {});
  assert.equal(result.isError, true);
  assert.equal(calls.length, 0);
});

test("闲聊收窄：「只回两个字：收到」拒绝并引导 brain_reply；动作任务一律放行", async () => {
  const chat = await runBrainTask("只回两个字：收到");
  assert.equal(chat.result.isError, true);
  assert.match(chat.result.content[0]?.text ?? "", /brain_reply/);
  assert.equal(chat.calls.length, 0);

  // 11 条 no_steps 里其余 10 条是动作任务，不许被闲聊判定误杀。
  const actions = [
    "用干净浏览器打开 example.com 读标题截图",
    "只读盘点：统计这个目录下有几个子目录、几个 .md 文件，把两个数字和最多的 5 个文件名说出来。不要改动、不要新建、不要删除任何文件。",
    "在桌面建一个叫 dot-验收文件夹 的文件夹，只建这一个，建完告诉我路径",
  ];
  for (const intent of actions) {
    const { result } = await runBrainTask(intent, {});
    assert.notEqual(result.isError, true, `动作任务不该按闲聊拒：${intent}`);
  }
});

test("闲聊判定：只读问句「这个文件有多少行？」放行，不按纯问句误杀", async () => {
  for (const intent of ["这个文件有多少行？", "今天天气怎么样？"]) {
    const { result, calls } = await runBrainTask(intent, {});
    assert.equal(result.isError, undefined, `判不清一律放行：${intent}`);
    assert.equal(calls.length, 1, `问句应照常建任务：${intent}`);
  }
});
