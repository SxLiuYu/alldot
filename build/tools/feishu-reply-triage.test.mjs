// feishu-reply-triage.test.mjs —— 飞书消息分流与直答回落的验收。
//
// 覆盖（对应 feishu-ws 的三条要求）：
// - 查询词命中（不分长短）→ 直答，不建任务；
// - 动作词优先于查询词 → 建任务（run-dispatcher 参数不动的那条路）；
// - 带日期词的动手指令（安排明天的会 / 明天发周报给老板）判 task，问日程/问安排判 direct；
// - 直答失败/抛错 → 明确说查询没成功，不自动建任务；
// - 状态问句仍先走 replyStatus；普通非命令消息默认走直答（模型自己判断）。
// 第三轮（语义兜底闭环）：
// - 「调整/排」漏判例句（下午把日程调整下 / 明天日程排一下）判 task；「安排」里的排不误伤；
// - 直答模型回【要办】开头 → directAnswer 走回落建任务（intent 原话），不回说明文、不发「直答没成」；
// - 直答回复正常文本不受影响。
// 第四轮拍板（数据源词归查询侧）：
// - 直答通道自己挂齐企微/微信/邮箱/飞书群的只读查询工具，「查企微/查邮箱」判 direct 自己查；
// - 动作词仍优先：「发个企微消息」「发邮件给老板」判 task。

import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyFeishuText,
  dispatchFeishuText,
  isTaskHandoff,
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

test("AC1：普通非命令短消息默认走直答，不建任务；明确动作词仍建任务；【要办】转建任务", async () => {
  for (const text of ["你好", "在吗", "你是谁", "今天有点累", "帮我整理一下思路", "工作好多，有点焦虑"]) {
    assert.equal(classifyFeishuText(text), "direct", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "direct", fallback: false }, text);
    assert.deepEqual(calls.direct, [text]);
    assert.equal(calls.task.length, 0, `普通聊天不许建任务：${text}`);
    assert.equal(calls.status, 0);
  }
  // 明确动作词仍走建任务
  for (const text of ["帮我安排明天的会", "明天发周报给老板", "整理一下今天日程"]) {
    assert.equal(classifyFeishuText(text), "task", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "task", fallback: false }, text);
    assert.equal(calls.direct.length, 0, `动作词消息不许直答：${text}`);
  }
  // 直答模型判断是办事 → 回【要办】开头 → dispatch 转建任务（intent 用用户原话）
  const { calls, handlers } = makeHandlers({
    direct: async () => (isTaskHandoff("【要办】帮用户把事情办了") ? { fallback: true } : true),
  });
  const r = await dispatchFeishuText("今天有点累", handlers);
  assert.deepEqual(r, { route: "task", fallback: true });
  assert.deepEqual(calls.task, ["今天有点累"]);
  assert.equal(calls.fallbackNotice, 0, "【要办】是主动打回，不发「直答没成」");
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

test("直答失败/断线：只说没查到，不自动建任务，不浪费 token", async () => {
  for (const direct of [
    async () => false,
    async () => { throw new Error("桥 502"); },
  ]) {
    const { calls, handlers } = makeHandlers({ direct });
    const r = await dispatchFeishuText("今天还有待办吗", handlers);
    assert.deepEqual(r, { route: "direct", fallback: true });
    assert.equal(calls.fallbackNotice, 1, "给用户一句人话说明");
    assert.equal(calls.task.length, 0, "绝不能把查询失败变成大任务");
    assert.equal(calls.status, 0);
  }
});

test("【要办】才是模型主动请求建活；普通查询失败不在 fallback 分流建任务", async () => {
  const { calls, handlers } = makeHandlers({ direct: async () => ({ fallback: true }) });
  const r = await dispatchFeishuText("挪一下日程", handlers);
  assert.deepEqual(r, { route: "task", fallback: true });
  assert.equal(calls.fallbackNotice, 0, "主动办事实不应说不成");
  assert.deepEqual(calls.task, ["挪一下日程"]);
});

test("个人待办问句走直答，不拿 charlie 内部任务状态冒充", async () => {
  for (const text of ["今天待办", "今天待办都完成了吗", "今天待办还没完成吗", "今天还有什么待办"]) {
    assert.equal(classifyFeishuText(text), "direct", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "direct", fallback: false }, text);
    assert.equal(calls.status, 0, "个人待办不能读 charlie 任务状态");
    assert.equal(calls.task.length, 0, "个人待办查询不能自动建任务");
  }
  assert.equal(classifyFeishuText("提醒我今天的待办"), "task", "待办相关动作仍建任务");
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

test("查询词不分长短都走直答（Muse 口径：模型自己判断）；普通非命令消息默认走直答", async () => {
  const long = `今天日程${"啊".repeat(60)}`;
  assert.ok(long.length > 40);
  assert.equal(classifyFeishuText(long), "direct", "长查询也交给直答模型判断");
  const { calls: longCalls, handlers: longHandlers } = makeHandlers();
  const longR = await dispatchFeishuText(long, longHandlers);
  assert.deepEqual(longR, { route: "direct", fallback: false });
  assert.deepEqual(longCalls.direct, [long]);
  assert.equal(longCalls.task.length, 0, "长查询不默认建任务");
  assert.equal(classifyFeishuText("随便聊聊"), "direct", "普通聊天默认直答，由模型判断聊/答/办事");
  assert.equal(classifyFeishuText(""), "task");
  const { calls, handlers } = makeHandlers();
  const r = await dispatchFeishuText("随便聊聊", handlers);
  assert.deepEqual(r, { route: "direct", fallback: false });
  assert.deepEqual(calls.direct, ["随便聊聊"]);
  assert.equal(calls.task.length, 0, "普通聊天不默认建任务");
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
  // 「今天日程给我看看」direct 或 task 都可接受，但必须有路可走（direct 失败会明确告知，不丢消息）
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
// 数据源词判 direct：「企微有什么新消息」「查下邮箱」走直答；动作词仍先于查询词（同一句话里带「发」判 task）。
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

// 2026-12-15 真机：带「帮我」的只读请求被误判成任务（7 分半、6.3 万 token 才回结果）。
// 「帮我」是泛词不是动作；移出动作词表后由直答模型判断，仍靠真实动词或【要办】兜底。
test("「帮我看看」这类只读请求走直答，不再被「帮我」盲建任务", async () => {
  const text = "帮我看看我邮箱里最近有什么重要的未读邮件";
  assert.equal(classifyFeishuText(text), "direct");
  const { calls, handlers } = makeHandlers();
  const r = await dispatchFeishuText(text, handlers);
  assert.deepEqual(r, { route: "direct", fallback: false });
  assert.deepEqual(calls.direct, [text]);
  assert.equal(calls.task.length, 0, "只读请求不许建任务");
  // 真动作仍靠后面的动词建任务
  for (const t of ["帮我删掉邮箱里的邮件", "帮我发个企微消息", "帮我订明天下午的会议室"]) {
    assert.equal(classifyFeishuText(t), "task", t);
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

// ── D2 纠正语短路（U2 2026-12-15 拍板后默认开）────────────────────────────────

test("D2：默认就开：纠正语不建任务不直答（不用传 opts）", async () => {
  let correctionCalls = 0;
  const { calls, handlers } = makeHandlers({
    correction: async () => {
      correctionCalls += 1;
    },
  });
  for (const text of ["不是我的活", "不用你办", "跟你无关", "没事了"]) {
    assert.equal(classifyFeishuText(text), "correction", text);
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "correction", fallback: false }, text);
  }
  assert.equal(correctionCalls, 4);
  assert.equal(calls.direct.length, 0, "纠正语不直答");
  assert.equal(calls.task.length, 0, "纠正语不建任务");
});

test("D2：短应答只有整条消息就这几个字才算纠正（2026-12-14 22:16「不用」被建任务）", async () => {
  const { calls, handlers } = makeHandlers({
    correction: async () => {},
  });
  for (const text of ["不用", "不用了", "算了", "先这样", "别管了", "知道了", "好的", "OK", " 不用 "]) {
    assert.equal(classifyFeishuText(text), "correction", text);
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "correction", fallback: false }, text);
  }
  assert.equal(calls.task.length, 0, "短应答不再被兜底建成任务");
  // 长句里的「不用」不算：动词短语是活，不能因为带否定词就吞掉。
  for (const text of ["不用发邮件了", "算了还是发吧", "帮我把报告不用了"]) {
    assert.notEqual(classifyFeishuText(text), "correction", text);
  }
});

test("D2：显式传 false 可以关掉（应急口子）", async () => {
  const { calls, handlers } = makeHandlers();
  const r = await dispatchFeishuText("不是我的活", handlers, { enableCorrectionShortCircuit: false });
  assert.deepEqual(r, { route: "direct", fallback: false }, "显式关：纠正语按普通消息走直答");
  assert.deepEqual(calls.direct, ["不是我的活"]);
  assert.deepEqual(calls.task, []);
  assert.equal(calls.correction, undefined, "关着不许碰纠正 handler");
});

test("D2：开关打开且命中纠正语 → 只回一句，不直答不建任务", async () => {
  let correctionCalls = 0;
  const { calls, handlers } = makeHandlers({
    correction: async () => {
      correctionCalls += 1;
    },
  });
  const opts = { enableCorrectionShortCircuit: true };
  for (const text of ["不用你办", "跟你无关", "没事了"]) {
    assert.equal(classifyFeishuText(text, opts), "correction", text);
    const r = await dispatchFeishuText(text, handlers, opts);
    assert.deepEqual(r, { route: "correction", fallback: false }, text);
  }
  assert.equal(correctionCalls, 3);
  assert.equal(calls.direct.length, 0, "纠正语不直答");
  assert.equal(calls.task.length, 0, "纠正语不建任务");
});

test("D2：纠正 handler 没挂时不抛，route 仍是 correction", async () => {
  const { calls, handlers } = makeHandlers();
  delete handlers.correction;
  const r = await dispatchFeishuText("没事了", handlers, { enableCorrectionShortCircuit: true });
  assert.deepEqual(r, { route: "correction", fallback: false });
  assert.equal(calls.task.length, 0);
});

test("D2：带动作/查询词的句子不短路（活不能丢），默认开也如此", async () => {
  assert.equal(classifyFeishuText("帮我发邮件，不是我的活"), "task", "有动作词仍判 task");
  assert.equal(classifyFeishuText("日程不是我的活"), "direct", "有查询词仍判 direct");
  const { calls, handlers } = makeHandlers({ correction: async () => assert.fail("不许短路") });
  await dispatchFeishuText("帮我发邮件，不是我的活", handlers);
  assert.equal(calls.task.length, 1);
});

// ── D12 失败点名：桥给的来源清单原样交给失败说明 ──────────────────────────────

test("D12：直答回 failed + 来源清单 → fallbackNotice 收到清单，仍不建任务", async () => {
  const got = [];
  const { calls, handlers } = makeHandlers({
    direct: async () => ({
      failed: true,
      failedSources: ["日程"],
      attemptedSources: ["日程", "待办"],
      todoSources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
    }),
    fallbackNotice: async (payload) => {
      got.push(payload);
    },
  });
  const r = await dispatchFeishuText("今天有什么日程", handlers);
  assert.deepEqual(r, { route: "direct", fallback: true });
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].failedSources, ["日程"]);
  assert.deepEqual(got[0].attemptedSources, ["日程", "待办"]);
  assert.deepEqual(got[0].todoSources, [{ source: "微信", status: "timeout", detail: "30 秒没回" }]);
  assert.equal(calls.task.length, 0, "查询失败绝不自动建任务");
});

test("D12：老路径回 false → 失败说明收到空对象（老文案不变）", async () => {
  const got = [];
  const { handlers } = makeHandlers({
    direct: async () => false,
    fallbackNotice: async (payload) => {
      got.push(payload);
    },
  });
  const r = await dispatchFeishuText("今天有什么日程", handlers);
  assert.deepEqual(r, { route: "direct", fallback: true });
  assert.deepEqual(got, [{}]);
});

test("新命令先于旧分流：取消/查进度/待批命中，普通句子照旧", () => {
  assert.equal(classifyFeishuText("取消 #a1b2c3d4"), "cancel");
  assert.equal(classifyFeishuText("停止当前任务"), "cancel_ambiguous");
  assert.equal(classifyFeishuText("#a1b2c3d4 到哪了"), "task_status");
  assert.equal(classifyFeishuText("有什么要批的"), "approvals");
  assert.equal(classifyFeishuText("取消明天的会议"), "task", "带内容的取消仍是活");
  assert.equal(classifyFeishuText("12345678"), "direct", "裸数字不是命令，按普通消息走直答");
});

test("形似取消不建任务，带号取消只走对应 handler", async () => {
  const seen = [];
  const { calls, handlers } = makeHandlers({
    cancel: async (text, cmd) => seen.push({ text, cmd }),
    cancel_ambiguous: async (text, cmd) => seen.push({ text, cmd }),
  });
  const r = await dispatchFeishuText("取消 #a1b2c3d4 现在", handlers);
  assert.equal(r.route, "cancel_ambiguous");
  assert.equal(r.unhandled, undefined);
  assert.deepEqual(calls.task, []);
  assert.equal(seen[0]?.cmd.mode, "usage");

  const ok = await dispatchFeishuText("取消 #a1b2c3d4", handlers);
  assert.deepEqual(ok, { route: "cancel", fallback: false });
  assert.deepEqual(seen[1]?.cmd, { kind: "cancel", shortId: "a1b2c3d4" });
  assert.equal(calls.task.length, 0);
});

test("新命令没接 handler 时明说没接，不退回建任务", async () => {
  const logs = [];
  const notices = [];
  const { calls, handlers } = makeHandlers({
    log: (...a) => logs.push(a),
    commandNotReady: async (kind) => notices.push(kind),
  });
  const r = await dispatchFeishuText("待批", handlers);
  assert.equal(r.route, "approvals");
  assert.equal(r.unhandled, true);
  assert.deepEqual(calls.task, []);
  assert.deepEqual(notices, ["approvals"]);
  assert.ok(logs.some((a) => a[0] === "这个入口还没接命令"));
});

// ── 陈述句短路（2026-12-15 08:12 真机：「模型我改了」被建任务，工人翻了 21 步）────────

test("陈述句：纯告知的短句 → 只回「收到」，不建任务不直答", async () => {
  const got = [];
  const { calls, handlers } = makeHandlers({
    statement: async (t) => {
      got.push(t);
    },
  });
  for (const text of ["模型我改了", "我到公司了", "网已经修好了", "文件搞定了", "电脑重启了", "我已经下班了"]) {
    assert.equal(classifyFeishuText(text), "statement", text);
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "statement", fallback: false }, text);
  }
  assert.deepEqual(got, ["模型我改了", "我到公司了", "网已经修好了", "文件搞定了", "电脑重启了", "我已经下班了"]);
  assert.equal(calls.task.length, 0, "陈述句不建任务");
  assert.equal(calls.direct.length, 0, "陈述句不直答");
});

test("陈述句：判不准的仍建任务兜底；带指派/后续要求/问句的也不拦（活不能丢）", async () => {
  const { calls, handlers } = makeHandlers({ statement: async () => assert.fail("不许短路") });
  for (const text of [
    "随便聊聊",                 // 普通聊天：默认直答，但不是陈述句短路
    "配置已经更新了",           // 带动作词（更新）：宁可当活
    "邮件发过去了",             // 带动作词/查询词（发、邮件）：宁可当活
    "下午开会",                 // 不是告知句式
    "模型我改了，你重跑一次",   // 告知 + 指派
    "模型我改了然后重启",       // 告知 + 后续要求
    "模型我改了吗",
    "把报告改成日报",
    "帮我看下 D:/项目/A",
    "配置文件我已经按新文档里的要求全部改完了并且重启过服务与网关和桥",  // 超长
  ]) {
    assert.notEqual(classifyFeishuText(text), "statement", text);
  }
  await dispatchFeishuText("把报告改成日报", handlers);
  assert.deepEqual(calls.task, ["把报告改成日报"]);
});

// 2026-12-15：下午那批权限/触发器/记忆白话命令「保留但不部署」：
// 默认不接线，按普通消息处理；显式打开 enableSettingsCommands 才分流。
test("个性化/记住：默认不接线；显式打开后走 profile 分流，判不准的仍直答", async () => {
  for (const text of ["以后叫我小明", "你以后叫小刘", "说话简洁点", "语气直接点", "记住我叫小明"]) {
    assert.notEqual(classifyFeishuText(text), "profile", `${text} 默认不接线`);
    assert.equal(classifyFeishuText(text, { enableSettingsCommands: true }), "profile", text);
  }
  assert.equal(classifyFeishuText("说话简洁点"), "direct", "不接线时按普通消息走直答");
  const got = [];
  const { calls, handlers } = makeHandlers({
    profile: async (t, cmd) => {
      got.push({ t, cmd });
    },
  });
  const r = await dispatchFeishuText("说话简洁点", handlers, { enableSettingsCommands: true });
  assert.deepEqual(r, { route: "profile", fallback: false });
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].cmd.patch, { style: "concise" });
  assert.equal(calls.task.length, 0);
  assert.equal(calls.direct.length, 0);
  // 判不准的不是设置：明天叫我起床、记住买牛奶走普通直答（模型识别要办会回【要办】打回建任务）
  assert.notEqual(classifyFeishuText("明天叫我起床"), "profile");
  assert.notEqual(classifyFeishuText("记住明天买牛奶"), "profile");
  assert.equal(classifyFeishuText("明天叫我起床"), "direct");
  assert.equal(classifyFeishuText("记住明天买牛奶"), "direct");
});

test("触发器/权限命令默认不接线；显式打开才认", () => {
  const cases = [
    ["触发器", "triggers"],
    ["暂停触发器 1", "trigger_pause"],
    ["权限", "permissions"],
    ["自动同意调到 4", "auto_approve_set"],
    ["禁止微信写权限", "sentinel_set"],
  ];
  for (const [text, kind] of cases) {
    assert.notEqual(classifyFeishuText(text), kind, `${text} 默认不接线`);
    assert.equal(classifyFeishuText(text, { enableSettingsCommands: true }), kind, text);
  }
});

// 2026-12-15 09:00 真机：「企业微信解密还没做完吗」被「还没」截成查 charlie 状态，答非所问。
test("数据源问句带「还没/进度」不抢去查自己状态：照常走直答或动作分流", async () => {
  for (const text of ["企业微信解密还没做完吗", "企微进度怎么样了", "微信消息还没查吗", "邮箱还没处理完吗"]) {
    assert.equal(classifyFeishuText(text), "direct", text);
    const { calls, handlers } = makeHandlers();
    const r = await dispatchFeishuText(text, handlers);
    assert.deepEqual(r, { route: "direct", fallback: false }, text);
    assert.equal(calls.status, 0, `数据源问句不能读 charlie 任务状态：${text}`);
  }
  // 明确提「任务/charlie」的仍查状态；不带数据源词的旧状态问句不变
  for (const text of ["企微任务进度", "charlie 企微进度", "日程安排的进度", "在做什么", "还没做完吗"]) {
    assert.equal(classifyFeishuText(text), "status", text);
  }
  // 带数据源的动手指令仍建任务
  assert.equal(classifyFeishuText("帮我发个企微消息"), "task");
});
