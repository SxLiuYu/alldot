// feishu-reply-triage.test.mjs —— 飞书消息分流与直答回落的验收。
//
// 覆盖（对应 feishu-ws 的三条要求）：
// - 查询词命中且短（≤40 字）→ 直答，不建任务；
// - 动作词优先于查询词 → 建任务（run-dispatcher 参数不动的那条路）；
// - 带日期词的动手指令（安排明天的会 / 明天发周报给老板）判 task，问日程/问安排判 direct；
// - 直答失败/抛错 → 说「直答没成」并回落建任务；
// - 状态问句仍先走 replyStatus；长查询与都不命中走建任务兜底。
// 第三轮（语义兜底闭环）：
// - 「调整/排」漏判例句（下午把日程调整下 / 明天日程排一下）判 task；「安排」里的排不误伤；
// - 直答模型回【要办】开头 → directAnswer 走回落建任务（intent 原话），不回说明文、不发「直答没成」；
// - 直答回复正常文本不受影响。
// 第四轮拍板（数据源词归查询侧）：
// - 直答通道自己挂齐企微/微信/邮箱/飞书群的只读查询工具，「查企微/查邮箱」判 direct 自己查；
// - 动手词仍优先：「帮我发个企微消息」「发邮件给老板」判 task。

import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyFeishuText,
  dispatchFeishuText,
  isTaskHandoff,
  DIRECT_MAX_CHARS,
} from "./feishu-reply-triage.mjs";

function makeHandlers(overrides = {}) {
  const calls = { status: 0, direct: [], fallbackNotice: 0, task: [] };
  const handlers = {
    status: async () => {
      calls.status += 1;
    },
    direct: async (t) => {
      calls.direct.push(t);
      return true;
    },
    fallbackNotice: async () => {
      calls.fallbackNotice += 1;
    },
    task: async (t) => {
      calls.task.push(t);
    },
    ...overrides,
  };
  return { calls, handlers };
}

test("查询词命中且短 → 直答，不建任务", async () => {
  for (const text of ["日程给我", "今天日程", "明天有什么安排", "现在几点", "明天天气"]) {
    assert.equal(classifyFeishuText(text), "direct", text);
  }
  const { calls, handlers } = makeHandlers();
  const r = await dispatchFeishuText("日程给我", handlers);
  assert.deepEqual(r, { route: "direct", fallback: false });
  assert.deepEqual(calls.direct, ["日程给我"]);
  assert.equal(calls.task.length, 0, "直答成功不该建任务");
  assert.equal(calls.status, 0);
});

test("动作词优先于查询词：含查询词的活也建任务", async () => {
  for (const text of ["帮我安排明天的会", "明天发个邮件", "整理一下今天日程", "建个日程表", "提醒我明天带伞"]) {
    assert.equal(classifyFeishuText(text), "task", text);
  }
  const { calls, handlers } = makeHandlers();
  const r = await dispatchFeishuText("帮我安排明天的会", handlers);
  assert.deepEqual(r, { route: "task", fallback: false });
  assert.equal(calls.direct.length, 0, "动手消息不许直答");
  assert.deepEqual(calls.task, ["帮我安排明天的会"]);
});

test("直答失败（false）→ 说「直答没成」并回落建任务", async () => {
  const { calls, handlers } = makeHandlers({ direct: async () => false });
  const r = await dispatchFeishuText("今天日程", handlers);
  assert.deepEqual(r, { route: "task", fallback: true });
  assert.equal(calls.fallbackNotice, 1);
  assert.deepEqual(calls.task, ["今天日程"], "回落就是原话走建任务路径");
});

test("直答抛错也回落建任务，不丢消息", async () => {
  const { calls, handlers } = makeHandlers({
    direct: async () => {
      throw new Error("桥 502");
    },
  });
  const r = await dispatchFeishuText("明天天气", handlers);
  assert.deepEqual(r, { route: "task", fallback: true });
  assert.equal(calls.fallbackNotice, 1);
  assert.deepEqual(calls.task, ["明天天气"]);
});

test("状态问句先走 replyStatus，不进新分流", async () => {
  for (const text of ["日程安排的进度", "在做什么", "还没做完吗"]) {
    assert.equal(classifyFeishuText(text), "status", text);
  }
  const { calls, handlers } = makeHandlers();
  await dispatchFeishuText("日程安排的进度", handlers);
  assert.equal(calls.status, 1);
  assert.equal(calls.direct.length, 0);
  assert.equal(calls.task.length, 0);
});

test("长查询不直答；都不命中走建任务兜底", async () => {
  const long = `今天日程${"啊".repeat(DIRECT_MAX_CHARS)}`;
  assert.ok(long.length > DIRECT_MAX_CHARS);
  assert.equal(classifyFeishuText(long), "task", "长查询交给工人");
  assert.equal(classifyFeishuText("随便聊聊"), "task", "判不准建任务兜底");
  assert.equal(classifyFeishuText(""), "task");
  const { calls, handlers } = makeHandlers();
  await dispatchFeishuText("随便聊聊", handlers);
  assert.deepEqual(calls.task, ["随便聊聊"]);
  assert.equal(calls.direct.length, 0);
});

// 2026-12-11 返工硬验收：带日期词的动手指令不许判查询（直答通道建不了任务，判 direct 活就丢）。
test("硬验收：日期在前动词在后的动手指令全判 task", async () => {
  const tasks = [
    "安排明天的会",
    "安排明天开会",
    "订明天下午的会议室",
    "把明天的会取消",
    "明天把合同发出去",
    "明天发周报给老板",
    "明天会议材料准备一下",
    "明天把周报交了",
  ];
  for (const text of tasks) {
    assert.equal(classifyFeishuText(text), "task", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "task", fallback: false }, text);
    assert.equal(calls.direct.length, 0, `动手消息不许直答：${text}`);
  }
});

test("硬验收：问日程/问安排仍判 direct", async () => {
  assert.equal(classifyFeishuText("日程给我"), "direct");
  assert.equal(classifyFeishuText("明天有什么安排"), "direct");
  // 「今天日程给我看看」direct 或 task 都可接受，但必须有路可走（direct 失败会回落，不丢消息）
  const k = classifyFeishuText("今天日程给我看看");
  assert.ok(k === "direct" || k === "task", `意外判定：${k}`);
});

// 2026-12-11 第三轮返工硬验收：「调整」「排」上一轮不在动作词表，「下午把日程调整下」「明天日程排一下」
// 被「日程」查询词短路判了 direct，直答通道建不了任务、活就丢。词表补上后必须判 task。
test("硬验收：调整/排 的动手指令判 task", async () => {
  const tasks = [
    "下午把日程调整下",
    "把日程调整一下",
    "明天日程排一下",
  ];
  for (const text of tasks) {
    assert.equal(classifyFeishuText(text), "task", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "task", fallback: false }, text);
    assert.equal(calls.direct.length, 0, `动手消息不许直答：${text}`);
    assert.deepEqual(calls.task, [text]);
  }
  // 「排」的护栏：「有什么安排」里的排（前一个字是安）不许把问安排打成活
  assert.equal(classifyFeishuText("明天有什么安排"), "direct");
  assert.equal(classifyFeishuText("后天有什么安排"), "direct");
});

// 【要办】协议闭环：词表列举不完中文动词，漏判（「日程挪到下午」判了 direct）靠直答模型语义兜底。
// mock 模型回【要办】开头文本 → directAnswer 的处置（照抄 feishu-ws：isTaskHandoff → { fallback: true }）
// → dispatchFeishuText 改走建任务，intent 用用户原话。
test("硬验收：模型回【要办】开头 → directAnswer 走回落建任务，不回说明文不发「直答没成」", async () => {
  const modelReplyFor = {
    日程挪到下午: "【要办】把今天的日程挪到下午",
    把日程改到周五: "【要办】把日程改到周五",
  };
  const sent = []; // 直答通道转给用户的文本，一个都不许有
  for (const [text, modelReply] of Object.entries(modelReplyFor)) {
    assert.equal(classifyFeishuText(text), "direct", `${text} 是词表漏判场景，应先进直答`);
    const { calls, handlers } = makeHandlers({
      direct: async (t) => {
        assert.equal(t, text);
        // 与 feishu-ws.directAnswer 同一处置
        if (isTaskHandoff(modelReply)) return { fallback: true };
        sent.push(modelReply);
        return true;
      },
    });
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "task", fallback: true }, text);
    assert.deepEqual(calls.task, [text], "回落建任务用用户原话");
    assert.equal(calls.fallbackNotice, 0, "【要办】是主动打回不是失败，不发「直答没成」");
  }
  assert.deepEqual(sent, [], "模型的【要办】说明文不许转给用户");
});

test("硬验收：直答回复正常文本不受影响", async () => {
  const sent = [];
  const { calls, handlers } = makeHandlers({
    direct: async () => {
      const modelReply = "明天天气晴，25 度。";
      if (isTaskHandoff(modelReply)) return { fallback: true };
      sent.push(modelReply);
      return true;
    },
  });
  const r = await dispatchFeishuText("明天天气", handlers);
  assert.deepEqual(r, { route: "direct", fallback: false });
  assert.deepEqual(sent, ["明天天气晴，25 度。"]);
  assert.equal(calls.task.length, 0);
  assert.equal(calls.fallbackNotice, 0);
});

// 2026-12-11 第四轮拍板硬验收：企微/微信/邮箱/飞书由直答通道自己查（一个大脑一套工具，不靠回落建任务）。
// 数据源词判 direct：「企微有什么新消息」「查下邮箱」走直答；动手词仍先于查询词（同一句话里带「发/帮我」判 task）。
test("硬验收：查企微/邮箱/微信判 direct，动手指令仍先判 task", async () => {
  const directs = [
    "企微有什么新消息",
    "查下邮箱",
    "微信消息给我看看",
  ];
  for (const text of directs) {
    assert.equal(classifyFeishuText(text), "direct", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "direct", fallback: false }, text);
    assert.deepEqual(calls.direct, [text]);
    assert.equal(calls.task.length, 0, `数据源查询不许先建任务：${text}`);
  }
  // 动手词优先：带数据源词的活仍判 task，不许被查询词截走
  const tasks = [
    "帮我发个企微消息",
    "发邮件给老板",
    "整理微信聊天记录",
    "删掉邮箱里的邮件",
  ];
  for (const text of tasks) {
    assert.equal(classifyFeishuText(text), "task", text);
    const { calls, handlers } = makeHandlers();
    await dispatchFeishuText(text, handlers);
    assert.equal(calls.direct.length, 0, `动手指令不许直答：${text}`);
  }
});

test("isTaskHandoff 只认【要办】前缀", () => {
  assert.equal(isTaskHandoff("【要办】把日程调整下"), true);
  assert.equal(isTaskHandoff("  【要办】排一下日程  "), true, "前后空白先 trim 再判");
  assert.equal(isTaskHandoff("明天天气晴"), false);
  assert.equal(isTaskHandoff("要办的事我建议建任务"), false, "正文里提要办不算标记");
  assert.equal(isTaskHandoff(""), false);
  assert.equal(isTaskHandoff(null), false);
});
