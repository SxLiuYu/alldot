/**
 * src/reply/reply.test.ts —— 只回答通道（brain_reply 的大脑一侧）的验收。
 *
 * 覆盖：
 * - 成功：返回原文；spend_ledger 一行（task_id NULL、worker_id='bridge-reply'）；
 *   events 有 spend_recorded(task_id NULL) 与 reply_answered，且没有第二个事件名；
 * - 五类 ModelPoolError 的码/状态/文案逐字；
 * - 空正文与「只有 tool_calls」→ model_empty，且不记账；
 * - 超 max_chars → truncated 且不超上限；没挂工具时调模型 tools=[]；提示词含两句规矩；
 * - 挂只读工具：tools 原样传、tool_calls 回灌、结果按 role=tool 回喂、usage 逐轮累加只记一行账；
 * - 工具执行抛错折成文本回喂、回答照出；模型一直要工具到轮数上限收尾；
 * - model_timeout 文案里的秒数由 REPLY_TIMEOUT_MS 派生（55 秒）；
 * - 【要办】协议：提示词含这条规矩，模型回【要办】开头文本原样透传（feishu-ws 靠前缀识别打回建任务）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildReplySystemPrompt,
  createReplyService,
  replyErrorMessage,
  REPLY_TIMEOUT_MS,
  REPLY_SYSTEM_PROMPT,
} from "./index.ts";
import { ModelPoolError, type ModelComplete, type ModelTurn } from "../dispatch/local-worker.ts";
import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";

function makeDb(): LedgerDb {
  const db = openLedger(":memory:");
  migrate(db);
  return db;
}

function count(db: LedgerDb, table: "spend_ledger" | "events"): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: number };
  return Number(row.n ?? 0);
}

interface Capture {
  calls: Array<{
    messages: Array<{
      role: string;
      content: string;
      tool_call_id?: string;
      tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>;
    }>;
    tools: unknown[];
  }>;
  complete: ModelComplete;
}

function fakeComplete(impl: () => Promise<ModelTurn>): Capture {
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
    return impl();
  };
  return { calls, complete };
}

test("成功（没挂工具）：回原文、只会话一次、tools 为空；spend_ledger 一行 task_id NULL；events 两条", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: " 这是回答正文。 ",
    toolCalls: [],
    usage: { input_tokens: 12, output_tokens: 34 },
  }));
  const reply = createReplyService({ db, complete: cap.complete });
  const out = await reply({ intent: "今天几号", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "这是回答正文。");
  assert.equal(out.model, "deepseek-v4.1-flash");
  assert.deepEqual(out.usage, { input_tokens: 12, output_tokens: 34 });
  assert.equal(out.truncated, false);
  assert.equal(typeof out.spend_id, "string");
  assert.equal(typeof out.event_seq, "number");
  assert.equal(cap.calls.length, 1);
  assert.deepEqual(cap.calls[0]?.tools, [], "没挂 toolRunner 时 tools 必须是空数组");

  const spend = db.prepare("SELECT * FROM spend_ledger").all() as Array<Record<string, unknown>>;
  assert.equal(spend.length, 1);
  assert.equal(spend[0]?.task_id, null, "只回答通道的 spend 不挂任务");
  assert.equal(spend[0]?.worker_id, "bridge-reply");
  assert.equal(spend[0]?.model, "deepseek-v4.1-flash");
  assert.equal(spend[0]?.input_tokens, 12);
  assert.equal(spend[0]?.output_tokens, 34);

  const events = db.prepare("SELECT type, task_id, payload_json FROM events ORDER BY seq ASC").all() as Array<{
    type: string;
    task_id: string | null;
    payload_json: string;
  }>;
  assert.deepEqual(
    events.map((e) => e.type),
    ["spend_recorded", "reply_answered"],
    "只应有这两个事件名，不多写",
  );
  for (const e of events) assert.equal(e.task_id, null);
  const answered = JSON.parse(events[1]!.payload_json) as Record<string, unknown>;
  assert.equal(answered.via, "mcp");
  assert.equal(answered.chars, "这是回答正文。".length);
  assert.equal(answered.truncated, false);
  assert.equal(typeof answered.intent_sha256, "string");
  assert.equal((answered.intent_sha256 as string).length, 64, "只存 intent 的 sha256，不落原话");
  assert.equal(answered.usage_missing, false);
});

test("五类 ModelPoolError 的码/状态/文案逐字（失败不记账）", async () => {
  const cases: Array<{
    kind: "config" | "unreachable" | "http" | "invalid" | "timeout";
    err: ModelPoolError;
    code: string;
    status: number;
    message: string;
  }> = [
    {
      kind: "config",
      err: new ModelPoolError("config", "配置坏了"),
      code: "model_unavailable",
      status: 503,
      message: "回答不了：模型池现在连不上（配置坏了）。这次没记账，等它起来再问。",
    },
    {
      kind: "unreachable",
      err: new ModelPoolError("unreachable", "connection refused"),
      code: "model_unavailable",
      status: 503,
      message: "回答不了：模型池现在连不上（connection refused）。这次没记账，等它起来再问。",
    },
    {
      kind: "http",
      err: new ModelPoolError("http", "模型池回了 429：rate limited", 429),
      code: "model_failed",
      status: 502,
      message: "回答不了：模型池回了 HTTP 429（rate limited）。",
    },
    {
      kind: "invalid",
      err: new ModelPoolError("invalid", "Unexpected token"),
      code: "model_invalid",
      status: 502,
      message: "回答不了：模型池回的内容读不懂，再试一次。",
    },
    {
      kind: "timeout",
      err: new ModelPoolError("timeout", "aborted"),
      code: "model_timeout",
      status: 504,
      message: `回答不了：模型 ${Math.round(REPLY_TIMEOUT_MS / 1000)} 秒没答完。`,
    },
  ];

  for (const c of cases) {
    const db = makeDb();
    const cap = fakeComplete(async () => {
      throw c.err;
    });
    const reply = createReplyService({ db, complete: cap.complete });
    const out = await reply({ intent: "随便问问", maxChars: 500, via: "dot-bridge" });
    assert.equal(out.ok, false, `${c.kind} 应当是失败`);
    if (out.ok) throw new Error("unreachable");
    assert.equal(out.error, c.code, `${c.kind} 的码`);
    assert.equal(out.status, c.status, `${c.kind} 的状态`);
    assert.equal(out.message, c.message, `${c.kind} 的文案要逐字`);
    assert.equal(count(db, "spend_ledger"), 0, `${c.kind} 失败不写 spend`);
    assert.equal(count(db, "events"), 0, `${c.kind} 失败不写事件`);
  }
});

test("空正文与「只有 tool_calls」→ model_empty，且不记账", async () => {
  const empties: ModelTurn[] = [
    { text: "", toolCalls: [], usage: { input_tokens: 5, output_tokens: 0 } },
    {
      text: "   ",
      toolCalls: [{ id: "call_1", name: "whatever", arguments: "{}" }],
      usage: { input_tokens: 5, output_tokens: 3 },
    },
  ];
  for (const turn of empties) {
    const db = makeDb();
    const cap = fakeComplete(async () => turn);
    const reply = createReplyService({ db, complete: cap.complete });
    const out = await reply({ intent: "问一句", maxChars: 500, via: "mcp" });
    assert.equal(out.ok, false);
    if (out.ok) throw new Error("unreachable");
    assert.equal(out.error, "model_empty");
    assert.equal(out.status, 502);
    assert.equal(out.message, "回答不了：模型只思考没出正文，换个问法或稍后再试。");
    assert.equal(count(db, "spend_ledger"), 0);
    assert.equal(count(db, "events"), 0);
  }
});

test("超 max_chars → truncated=true 且不超上限；提示词含两句规矩", async () => {
  const db = makeDb();
  const long = "字".repeat(100);
  const cap = fakeComplete(async () => ({ text: long, toolCalls: [], usage: { input_tokens: 1, output_tokens: 100 } }));
  const reply = createReplyService({ db, complete: cap.complete });
  const out = await reply({ intent: "讲长点", maxChars: 40, via: "mcp" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.truncated, true);
  assert.equal(out.reply.length, 40, "截断后不得超过上限");
  assert.equal(out.reply, "字".repeat(40));

  const system = cap.calls[0]?.messages.find((m) => m.role === "system")?.content ?? "";
  assert.ok(system.includes("不要建任务"));
  assert.ok(system.includes("不知道就说不知道"));
  assert.ok(system.includes("只用给你的只读查询工具，绝不写任何东西"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不要建任务"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("只用给你的只读查询工具，绝不写任何东西"));

  const events = db.prepare("SELECT payload_json FROM events WHERE type = 'reply_answered'").all() as Array<{
    payload_json: string;
  }>;
  assert.equal((JSON.parse(events[0]!.payload_json) as { truncated: boolean }).truncated, true);
});

test("账本写入失败（删 events 表 / prepare 抛错）仍返回 outcome 不抛", async () => {
  const cases: Array<{
    name: string;
    break: (db: LedgerDb) => void;
    /** 注入故障后 spend_ledger 里期望的行数。 */
    spendRows: number;
  }> = [
    {
      name: "删 events 表：recordSpend 内 appendEvent 抛错，事务回滚",
      break: (db) => db.exec("DROP TABLE events"),
      spendRows: 0,
    },
    {
      name: "prepare 抛错：recordSpend 起手就抛",
      break: (db) => {
        const original = db.prepare.bind(db);
        let thrown = false;
        db.prepare = ((...args: Parameters<typeof db.prepare>) => {
          if (!thrown) {
            thrown = true;
            throw new Error("db closed");
          }
          return original(...args);
        }) as typeof db.prepare;
      },
      spendRows: 0,
    },
  ];

  for (const c of cases) {
    const db = makeDb();
    c.break(db);
    const cap = fakeComplete(async () => ({
      text: "这是回答正文。",
      toolCalls: [],
      usage: { input_tokens: 12, output_tokens: 34 },
    }));
    const logs: string[] = [];
    const reply = createReplyService({
      db,
      complete: cap.complete,
      logger: (level, msg) => logs.push(`${level}: ${msg}`),
    });
    const out = await reply({ intent: "今天几号", maxChars: 500, via: "mcp" });
    assert.equal(out.ok, true, `${c.name}：仍应成功返回`);
    if (!out.ok) throw new Error("unreachable");
    assert.equal(out.reply, "这是回答正文。", `${c.name}：回答不受账本失败影响`);
    assert.deepEqual(out.usage, { input_tokens: 12, output_tokens: 34 });
    assert.equal(typeof out.spend_id, "string");
    assert.equal(out.event_seq, null, `${c.name}：事件写不进去，seq 应为 null`);
    assert.ok(logs.some((l) => l.startsWith("error:")), `${c.name}：应留 error 日志`);
    assert.equal(count(db, "spend_ledger"), c.spendRows, `${c.name}：spend 事务应回滚`);
  }
});

test("replyErrorMessage 的 route 校验码逐字（C 表）", () => {
  assert.equal(replyErrorMessage("bad_intent"), "回答不了：intent 必填，且要是 ≤2000 字的非空字符串。");
  assert.equal(replyErrorMessage("bad_context"), "回答不了：context 要是 ≤4000 字的字符串。");
  assert.equal(replyErrorMessage("bad_max_chars"), "回答不了：max_chars 要是 40..2000 的整数。");
  assert.equal(replyErrorMessage("bad_via"), "回答不了：via 只能是 1..32 位小写字母/数字/下划线/连字符。");
  assert.equal(replyErrorMessage("reply_not_wired"), "回答不了：dot-core 没接模型，这条通道用不了。");
});

test("挂只读工具：tools 原样传、tool_calls 回灌、结果按 role=tool 回喂；usage 逐轮累加只记一行账", async () => {
  const db = makeDb();
  const tools = [{ type: "function", function: { name: "query_schedule", parameters: { type: "object" } } }];
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [{ id: "call_1", name: "query_schedule", arguments: '{"day":"today"}' }],
      usage: { input_tokens: 10, output_tokens: 5 },
    },
    { text: " 今天两个会。 ", toolCalls: [], usage: { input_tokens: 20, output_tokens: 15 } },
  ];
  let i = 0;
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
    return turns[i++]!;
  };
  const runCalls: Array<{ name: string; args: string }> = [];
  const reply = createReplyService({
    db,
    complete,
    toolRunner: {
      tools,
      run: async (name, args) => {
        runCalls.push({ name, args });
        return "日程取到了";
      },
    },
  });
  const out = await reply({ intent: "今天日程", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "今天两个会。");
  assert.deepEqual(out.usage, { input_tokens: 30, output_tokens: 20 }, "usage 要逐轮累加");
  assert.equal(calls.length, 2, "一轮工具回喂 + 一轮收尾，共两次模型调用");
  assert.deepEqual(calls[0]?.tools, tools, "工具定义要原样传给模型");
  assert.deepEqual(calls[1]?.tools, tools, "收尾那轮也带着工具");
  assert.deepEqual(runCalls, [{ name: "query_schedule", args: '{"day":"today"}' }]);

  const second = calls[1]?.messages ?? [];
  const assistant = second.find((m) => m.role === "assistant");
  assert.equal(assistant?.tool_calls?.[0]?.id, "call_1", "assistant 要把 tool_calls 原样回灌");
  assert.equal(assistant?.tool_calls?.[0]?.function.name, "query_schedule");
  assert.equal(assistant?.tool_calls?.[0]?.function.arguments, '{"day":"today"}');
  const toolMsg = second.find((m) => m.role === "tool");
  assert.equal(toolMsg?.tool_call_id, "call_1");
  assert.equal(toolMsg?.content, "日程取到了");

  const spend = db.prepare("SELECT * FROM spend_ledger").all() as Array<Record<string, unknown>>;
  assert.equal(spend.length, 1, "多轮也只记一行账");
  assert.equal(spend[0]?.task_id, null);
  assert.equal(spend[0]?.worker_id, "bridge-reply");
  assert.equal(spend[0]?.input_tokens, 30);
  assert.equal(spend[0]?.output_tokens, 20);
});

test("工具执行抛错兜底：折成失败文本回喂，回答照出、不抛", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [{ id: "call_1", name: "query_schedule", arguments: '{"day":"tomorrow"}' }],
      usage: { input_tokens: 8, output_tokens: 4 },
    },
    { text: "日程取不到，明天的安排我答不了。", toolCalls: [], usage: { input_tokens: 9, output_tokens: 6 } },
  ];
  let i = 0;
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
    return turns[i++]!;
  };
  const reply = createReplyService({
    db,
    complete,
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => {
        throw new Error("网关 502");
      },
    },
  });
  const out = await reply({ intent: "明天日程", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true, "工具失败不能把回答弄丢");
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "日程取不到，明天的安排我答不了。");
  const toolMsg = (calls[1]?.messages ?? []).find((m) => m.role === "tool");
  assert.equal(toolMsg?.tool_call_id, "call_1");
  assert.ok((toolMsg?.content ?? "").startsWith("工具执行失败：网关 502"), "工具抛错要折成文本回喂");
  assert.equal(count(db, "spend_ledger"), 1);
});

test("模型一直要工具：到轮数上限收尾，正文空则 model_empty 且不记账", async () => {
  const db = makeDb();
  let n = 0;
  const complete: ModelComplete = async () => {
    n += 1;
    return {
      text: "",
      toolCalls: [{ id: `call_${n}`, name: "query_schedule", arguments: "{}" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
  };
  const reply = createReplyService({
    db,
    complete,
    toolRunner: { tools: [], run: async () => "x" },
    maxToolRounds: 2,
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_empty");
  assert.equal(n, 3, "上限 2 轮工具 = 最多 3 次模型调用");
  assert.equal(count(db, "spend_ledger"), 0);
  assert.equal(count(db, "events"), 0);
});

// 2026-12-11 第三轮返工：词表漏判的活（「下午把日程调整下」被判直答）靠模型语义兜底——
// 提示词第 5 条要求模型识别出「要办的事」回【要办】开头；本通道只透传，feishu-ws 靠前缀打回建任务。
test("【要办】协议：提示词含这条规矩；模型回【要办】开头文本原样透传", async () => {
  assert.ok(REPLY_SYSTEM_PROMPT.includes("【要办】开头"), "提示词要写清【要办】开头");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("要动手办的事"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不要硬答也不要道歉"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("等系统建任务去办"));

  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: "【要办】把今天的日程调整到下午",
    toolCalls: [],
    usage: { input_tokens: 11, output_tokens: 9 },
  }));
  const reply = createReplyService({ db, complete: cap.complete });
  const out = await reply({ intent: "下午把日程调整下", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "【要办】把今天的日程调整到下午", "标记必须原样透传，feishu-ws 靠前缀识别打回");
  assert.equal(count(db, "spend_ledger"), 1, "透传照常记账（模型确实答了这一句）");
});

// 2026-12-11 第四轮拍板：企微/微信/邮箱/飞书群都由直答通道自己挂只读查询工具（一个大脑一套工具，
// 不靠回落建任务）。提示词第 4 条按实际挂上的工具生成；第 5 条收窄回「要动手办的事」；
// 没挂的工具按实际缺失如实说查不了，不说成权限或故障、不教用户查后台。
test("提示词：第 4 条列挂上的查询工具，缺的如实说查不了；第 5 条只管动手办的事", () => {
  for (const name of ["query_schedule", "query_wecom", "query_email", "query_wechat", "query_feishu_im"]) {
    assert.ok(REPLY_SYSTEM_PROMPT.includes(name), `全挂时第 4 条要列 ${name}`);
  }
  assert.ok(REPLY_SYSTEM_PROMPT.includes("没挂的工具（按实际缺失：无）"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("如实说查不了"), "缺的要如实说查不了");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不说成权限或故障"), "不许说成权限或故障");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("也不教用户去查后台配置"), "不许教用户查后台");
  // 上一版错方向的扩展句这轮拿掉：没工具的数据不再打回【要办】
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("你没有对应工具"));

  // 只挂一路：第 4 条只列它，其余进「没挂的工具」那句
  const only = buildReplySystemPrompt(["query_wecom"]);
  const rule4Of = (prompt: string): string => prompt.split("\n").find((l) => l.startsWith("4) ")) ?? "";
  assert.ok(rule4Of(only).includes("query_wecom"));
  assert.ok(!rule4Of(only).includes("query_schedule"), "没挂的工具不许列进第 4 条");
  assert.ok(only.includes("按实际缺失：query_schedule"));
  // 一路都没挂：明说没有查询工具
  const none = buildReplySystemPrompt([]);
  assert.ok(none.includes("没有任何查询工具"));
  assert.ok(none.includes("按实际缺失：query_schedule"));
});

test("挂工具时系统提示词按实际挂载生成（没挂的不列进第 4 条）", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: "好的",
    toolCalls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const reply = createReplyService({
    db,
    complete: cap.complete,
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => "x",
    },
  });
  await reply({ intent: "今天日程", maxChars: 500, via: "mcp" });
  const system = cap.calls[0]?.messages.find((m) => m.role === "system")?.content ?? "";
  const rule4 = system.split("\n").find((l) => l.startsWith("4) ")) ?? "";
  assert.ok(rule4.includes("query_schedule"));
  assert.ok(!rule4.includes("query_wecom"), "没挂的工具不许列进第 4 条");
  assert.ok(system.includes("按实际缺失：query_wecom"));
});
