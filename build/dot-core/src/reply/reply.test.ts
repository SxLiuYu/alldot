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
 * - model_timeout 文案里的秒数由 REPLY_TIMEOUT_MS 派生（当前 75 秒）；
 * - 【要办】协议：提示词含这条规矩，模型回【要办】开头文本原样透传（feishu-ws 靠前缀识别打回建任务）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildReplySystemPrompt,
  buildVoiceReplySystemPrompt,
  createReplyService,
  replyErrorMessage,
  CLAIMS_ALL_CLEAR_RE,
  REPLY_DEADLINE_MS,
  REPLY_FIRST_CALL_TIMEOUT_MS,
  REPLY_QUERY_TOOLS,
  REPLY_DATA_HINT_RE,
  REPLY_RESERVE_MS,
  REPLY_TIMEOUT_MS,
  REPLY_SYSTEM_PROMPT,
  REPLY_TRUNCATE_NOTE,
  REPLY_TRUNCATE_ONLY,
  truncateReplyText,
  toolSourceLabel,
  isToolFailureText,
  VOICE_MEMORY_MAX_CHARS,
  VOICE_MAX_CONTEXT_CHARS,
  VOICE_REPLY_HINT,
  VOICE_REPLY_MAX_CHARS,
  VOICE_REPLY_MAX_TOKENS,
  VOICE_HANDOFF_CONFIRM,
  cleanVoiceReply,
  truncateVoiceReply,
  isTaskHandoffReply,
  type ReplyToolRunner,
} from "./index.ts";
import { ModelPoolError, type ModelComplete, type ModelTurn } from "../dispatch/local-worker.ts";
import { DEFAULT_PROFILE, personaSegments, sanitizeProfile } from "../personalize/index.ts";
import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { MemoryStore, buildMemoryContext } from "../memory/index.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
      // D1：秒数按「最后一次实际发起调用的超时」派生（首调 = min(总预算-余量, 首调上限)）。
      message: `回答不了：模型 ${Math.round(
        Math.min(REPLY_DEADLINE_MS - REPLY_RESERVE_MS, REPLY_FIRST_CALL_TIMEOUT_MS) / 1000,
      )} 秒没答完。`,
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
  assert.ok(out.reply.length <= 40, "截断后不得超过上限");
  assert.equal(out.reply.length, REPLY_TRUNCATE_ONLY.length, "无句末标点时只发完整说明");
  assert.equal(out.reply, REPLY_TRUNCATE_ONLY);

  const system = cap.calls[0]?.messages.find((m) => m.role === "system")?.content ?? "";
  assert.ok(system.includes("也不自己建任务"));
  assert.ok(system.includes("不知道就说不知道"));
  assert.ok(system.includes("只用给你的只读查询工具"));
  assert.ok(system.includes("绝不写任何东西"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("也不自己建任务"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("只用给你的只读查询工具"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("绝不写任何东西"));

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

test("模型一直要工具：轮数用尽后做一次不带工具的收尾，收尾也没正文才 model_empty 且不记账", async () => {
  const db = makeDb();
  let n = 0;
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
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
    toolRunner: { tools: [{ type: "function", function: { name: "query_schedule" } }], run: async () => "x" },
    maxToolRounds: 2,
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_empty");
  assert.equal(n, 4, "上限 2 轮工具 = 3 次模型调用，再加一次不带工具的收尾");
  assert.deepEqual(calls[3]?.tools, [], "收尾那次不许再带工具：没工具可要，只能出正文");
  assert.equal(count(db, "spend_ledger"), 0);
  assert.equal(count(db, "events"), 0);
});

// 2026-12-11 用户实测「今天还有待办吗」：三轮工具跑完模型还在伸手要工具、正文空，
// 通道判 model_empty，飞书通道就回落建任务，用户听到「直答没成，我建任务去办。」。
// 收尾兜底：轮数用尽且正文空时再调一次模型（tools 传空数组），让它把已查到的结果说成人话。
test("轮数用尽后收尾兜底：不带工具再问一次，模型出正文就算答上", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "call_1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "", toolCalls: [{ id: "call_2", name: "query_wecom", arguments: "{}" }], usage: { input_tokens: 2, output_tokens: 2 } },
    { text: "", toolCalls: [{ id: "call_3", name: "query_email", arguments: "{}" }], usage: { input_tokens: 3, output_tokens: 3 } },
    { text: "", toolCalls: [{ id: "call_4", name: "query_wechat", arguments: "{}" }], usage: { input_tokens: 4, output_tokens: 4 } },
    { text: "我目前没接你的个人待办来源，没法确认今天是没有、都完成了，还是还有剩余。", toolCalls: [], usage: { input_tokens: 5, output_tokens: 5 } },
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
      run: async () => "今天没有日程",
    },
    maxToolRounds: 3,
  });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true, "收尾出了正文就算答上，不能回落建任务");
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "我目前没接你的个人待办来源，没法确认今天是没有、都完成了，还是还有剩余。");
  assert.equal(calls.length, 5, "3 轮工具共 4 次调用 + 1 次收尾");
  assert.deepEqual(calls[4]?.tools, [], "收尾那次不带工具");
  const last = (calls[4]?.messages ?? [])[calls[4]!.messages.length - 1];
  assert.equal(last?.role, "user");
  assert.ok((last?.content ?? "").includes("不要再调工具"), "收尾要明确不许再调工具");
  assert.equal(count(db, "spend_ledger"), 1, "收尾答上了照常记一行账");
});

// L2（07-r1 逻辑审查阻断）：轮数用尽时模型若同时返回正文和新的 tool_call，
// 旧实现直接把过渡话术当最终答案。现在只要还剩没执行的 tool_call，不论正文是否为空都强制收尾。
test("L2：轮数用尽且正文非空但同时要工具 → 仍强制收尾，不把过渡话术当答案", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "我还需要再查一次", toolCalls: [{ id: "c2", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "最终答案：今天没有日程。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const calls: Capture["calls"] = [];
  const reply = createReplyService({
    db,
    complete: async (input) => {
      calls.push(input as unknown as Capture["calls"][number]);
      return turns[i++]!;
    },
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => "今天没有日程",
    },
    maxToolRounds: 1,
  });
  const out = await reply({ intent: "明天日程", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true, "收尾出了正文就算答上");
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "最终答案：今天没有日程。", "过渡话术不能当最终答案");
  assert.equal(calls.length, 3, "1 轮工具 + 1 次要工具 + 1 次不带工具的收尾");
  assert.deepEqual(calls[2]?.tools, [], "收尾那次不带工具");
  const last = (calls[2]?.messages ?? [])[calls[2]!.messages.length - 1];
  assert.ok((last?.content ?? "").includes("不要再调工具"));
});

// CODE-01/L6 / TEST-R2-05（07-r2 功能/逻辑审查阻断）：并发用例必须用生产形态的**单个共享
// reply service**，让两个请求拿到不同的 request token；同时存在两份 collection 视图，
// 分别断言正文护栏与失败响应的 todo_sources 不串。
test("TEST-R2-05：单个共享 reply service 并发两请求 → 两个 request token 的视图同时存在，护栏/失败响应不串", async () => {
  const db = makeDb();
  const views = new Map<string, Exclude<TodoView, null>>();
  const tokens: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let runCount = 0;
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(_name: string, _args: string, token?: string): Promise<string> {
      runCount += 1;
      const mine = runCount;
      if (token !== undefined) tokens.push(token);
      if (mine === 1) await gate; // A 等 B 先完成
      const view: Exclude<TodoView, null> =
        mine === 1
          ? {
              sources: [{ source: "邮箱", status: "timeout", detail: "30 秒没回" }],
              state: "unknown",
              answer: "查到的来源里没有还没做的事，但邮箱（超时）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
            }
          : {
              sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
              state: "unknown",
              answer: "查到的来源里没有还没做的事，但微信（超时）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
            };
      if (token !== undefined) views.set(token, view);
      return view.answer ?? "";
    },
    collectionFor: (token: string): TodoView => views.get(token) ?? null,
  };
  let aCalls = 0;
  let bCalls = 0;
  const complete: ModelComplete = async (input) => {
    const isA = input.messages.some((m) => m.role === "user" && m.content.startsWith("用户问：A"));
    const toolCall: ModelTurn = {
      text: "",
      toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (isA) {
      aCalls += 1;
      if (aCalls === 1) return toolCall;
      // A 在拿到 collection 后失败：失败响应必须带 A 自己的 todo_sources。
      throw new ModelPoolError("timeout", "aborted");
    }
    bCalls += 1;
    if (bCalls === 1) return toolCall;
    return { text: "没有待办", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  // 生产形态：一个 service 处理两个请求，requestSeq 自增 → token 是 req1:t1 / req2:t1。
  const reply = createReplyService({ db, complete, toolRunner: runner });
  const pA = reply({ intent: "A 今天还有待办吗", maxChars: 500, via: "mcp" });
  await new Promise((r) => setImmediate(r)); // 让 A 先发起工具并卡在 gate
  const outB = await reply({ intent: "B 今天还有待办吗", maxChars: 500, via: "mcp" });
  release();
  const outA = await pA;

  assert.equal(tokens.length, 2, "两个请求各发起一次工具调用");
  assert.equal(new Set(tokens).size, 2, `两个 request token 必须不同：${JSON.stringify(tokens)}`);
  assert.equal(views.size, 2, "两份 collection 视图同时存在");

  assert.equal(outA.ok, false);
  if (outA.ok) throw new Error("unreachable");
  assert.equal(outA.error, "model_timeout");
  assert.deepEqual(outA.todo_sources, [{ source: "邮箱", status: "timeout", detail: "30 秒没回" }], "A 的失败响应不能串进 B 的来源");
  assert.ok(!(outA.todo_sources ?? []).some((s) => s.source === "微信"), "A 不得带 B 的微信来源");

  assert.equal(outB.ok, true);
  if (!outB.ok) throw new Error("unreachable");
  assert.ok(outB.reply.includes("微信"), `B 的正文护栏要点名自己的来源：${outB.reply}`);
  assert.ok(!outB.reply.includes("邮箱"), `B 不能被 A 的来源串进来：${outB.reply}`);
  assert.ok(!outB.reply.includes("没有待办"), `模型原话不能留在正文：${outB.reply}`);
  assert.ok(outB.reply.includes("没查成"), `要直说没查成：${outB.reply}`);
  assert.ok(outB.reply.includes("剩下的事项可能不全"), `要说清剩下的事项可能不全：${outB.reply}`);
});

// CODE-04（07-r1 代码审查阻断）：坏 profile / provider 抛错不能击穿「永不抛」。
test("CODE-04：坏 profile 逐字段回落默认，persona 生成不抛", () => {
  const p = sanitizeProfile({
    name: "小明",
    avatar: 7,
    style: "weird",
    language: "xx",
    customInstructions: null,
    toneIntensity: "x",
  });
  assert.equal(p.name, "小明");
  assert.equal(p.style, DEFAULT_PROFILE.style);
  assert.equal(p.language, DEFAULT_PROFILE.language);
  assert.equal(p.customInstructions, "");
  assert.equal(p.toneIntensity, DEFAULT_PROFILE.toneIntensity);
  const seg = personaSegments(p); // 不抛
  assert.ok(buildReplySystemPrompt([], seg).includes("小明"));
});

test("CODE-04：persona/memory provider 抛错或返回坏形状 → 直答仍成功（降级为无 persona/无记忆）", async () => {
  const db = makeDb();
  const badPersona = { name: "x", avatar: "y", identity: "", rest: "not-array" } as unknown as ReturnType<typeof personaSegments>;
  const reply = createReplyService({
    db,
    complete: async () => ({ text: "好的。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } }),
    personaProvider: () => {
      throw new Error("坏 profile");
    },
    memoryProvider: () => {
      throw new Error("坏记忆");
    },
  });
  const out = await reply({ intent: "在吗", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true, "provider 抛错不能把直答变成 reject");
  const reply2 = createReplyService({
    db,
    complete: async () => ({ text: "好的。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } }),
    personaProvider: () => badPersona,
  });
  const out2 = await reply2({ intent: "在吗", maxChars: 500, via: "mcp" });
  assert.equal(out2.ok, true, "坏 persona 形状也要降级而不是抛");
});

// 2026-12-11 第三轮返工：词表漏判的活（「下午把日程调整下」被判直答）靠模型语义兜底——
// 提示词第 5 条要求模型识别出「要办的事」回【要办】开头；本通道只透传，feishu-ws 靠前缀打回建任务。
test("【要办】协议：提示词含这条规矩；模型回【要办】开头文本原样透传", async () => {
  assert.ok(REPLY_SYSTEM_PROMPT.includes("最开头就是【要办】"), "提示词要写清【要办】必须最开头");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("要动手办的事"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不要硬答也不要道歉"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("同一个大脑、同一本账去办"), "要说明是同一个大脑去办，不是第三方系统");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("最开头就是【要办】"), "要明确整条回复最开头就是【要办】");
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("等系统建任务去办"), "不能再把执行侧推给第三方系统");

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
  // D12：全挂（含待办工具）时规则 6 是新文案，规则 4 末尾补了「点名哪一家没查成」。
  assert.ok(REPLY_SYSTEM_PROMPT.includes("要点名是哪一家没查成"), "工具失败要点名来源");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("个人待办只认 query_personal_todo 给的结论"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("工具说某些来源没查成，就点名说哪些没查成"));
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("当前没有接入可靠的个人待办来源"), "挂了待办工具就不用旧文案");
  // 没挂待办工具时仍是旧文案：三种待办状态都不能乱猜。
  const withoutTodo = buildReplySystemPrompt(["query_schedule"]);
  assert.ok(withoutTodo.includes("当前没有接入可靠的个人待办来源"), "待办来源没接时必须明说");
  assert.ok(withoutTodo.includes("不能根据日历为空"), "日历空不能推成没有待办");
  assert.ok(withoutTodo.includes("没法确认今天是没有、都完成了，还是还有剩余"), "三种待办状态都不能乱猜");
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

// ────────────────────────────────────────────────────────────────────────────
// D1 直答超时链（AC3）：模型调用与工具共用 deadlineMs 一个预算，每次模型调用都传 per-call 超时，
// 剩余预算不够最小段就不发起；时钟走 deps.now（测试用假时钟推进，不真等）。
// F3 处置（正确性 r4）：慢工具拆两条——(a)「不发起」只推假时钟；(b)「掐断」用 node:test 的 mock.timers。
// ────────────────────────────────────────────────────────────────────────────

interface TimeoutCapture {
  calls: Array<{ timeoutMs?: number }>;
  complete: ModelComplete;
}

/** 每次调用记下 timeoutMs，并可在返回前把假时钟往前推（模拟一次调用真花掉的时间）。 */
function timeoutCapture(
  impl: (n: number) => ModelTurn,
  onCall?: (n: number) => void,
): TimeoutCapture {
  const calls: TimeoutCapture["calls"] = [];
  let n = 0;
  const complete: ModelComplete = async (input) => {
    calls.push({ ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }) });
    n += 1;
    onCall?.(n);
    return impl(n);
  };
  return { calls, complete };
}

const BASE_CLOCK = Date.parse("2026-12-12T10:00:00Z");

test("D1：首调传 55s；工具轮回喂按剩余预算传 min(剩余-余量, 75s)，并在 deadline 前返回", async () => {
  const db = makeDb();
  let clock = BASE_CLOCK;
  const cap = timeoutCapture(
    (n) =>
      n === 1
        ? { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { text: "今天两个会。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    (n) => {
      // 首调花掉 100s：第二次调用只剩 150-5-100 = 45s。
      if (n === 1) clock += 100_000;
    },
  );
  const reply = createReplyService({
    db,
    complete: cap.complete,
    now: () => new Date(clock),
    toolRunner: { tools: [{ type: "function", function: { name: "query_schedule" } }], run: async () => "日程取到了" },
  });
  const out = await reply({ intent: "今天日程", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(cap.calls[0]?.timeoutMs, 55_000, "首调是 min(剩余-余量, 55s)");
  assert.equal(cap.calls[1]?.timeoutMs, 45_000, "回喂调用用剩余预算：150-5-100=45s");
  assert.equal(out.elapsed_ms, 100_000, "elapsed_ms 跟着注入的假时钟走（死参数已接线）");
});

test("D1：收尾调用用剩余预算（3 轮工具 + 1 次不带工具的收尾）", async () => {
  const db = makeDb();
  let clock = BASE_CLOCK;
  const cap = timeoutCapture(
    (n) =>
      n <= 4
        ? { text: "", toolCalls: [{ id: `c${n}`, name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { text: "查到的就这些。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    () => {
      clock += 30_000; // 每次调用 30s：4 次之后剩 150-5-120 = 25s
    },
  );
  const reply = createReplyService({
    db,
    complete: cap.complete,
    now: () => new Date(clock),
    maxToolRounds: 3,
    toolRunner: { tools: [{ type: "function", function: { name: "query_schedule" } }], run: async () => "x" },
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(cap.calls.length, 5, "3 轮工具 4 次调用 + 1 次收尾");
  assert.equal(cap.calls[4]?.timeoutMs, 25_000, "收尾用剩余预算");
});

test("D14 消费者：reply.deadline_ms=30000 → 首调 timeoutMs = min(30000-5000, 55000) = 25000", async () => {
  const db = makeDb();
  const cap = timeoutCapture(() => ({ text: "好", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  const reply = createReplyService({ db, complete: cap.complete, deadlineMs: 30_000, now: () => new Date(BASE_CLOCK) });
  const out = await reply({ intent: "问一句", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  assert.equal(cap.calls[0]?.timeoutMs, 25_000);
});

test("D14 消费者：reply.first_call_timeout_ms=5000 → 首调 timeoutMs === 5000", async () => {
  const db = makeDb();
  const cap = timeoutCapture(() => ({ text: "好", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  const reply = createReplyService({ db, complete: cap.complete, firstCallTimeoutMs: 5_000, now: () => new Date(BASE_CLOCK) });
  const out = await reply({ intent: "问一句", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  assert.equal(cap.calls[0]?.timeoutMs, 5_000);
});

test("D1/F3(a)：预算尾段压根不发起工具（只推假时钟），正文空 → model_timeout、不记账", async () => {
  const db = makeDb();
  let clock = BASE_CLOCK;
  let runCount = 0;
  const cap = timeoutCapture(
    () => ({ text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }),
    () => {
      clock += 16_000; // 首调之后只剩 20000-5000-16000 < 最小工具段
    },
  );
  const reply = createReplyService({
    db,
    complete: cap.complete,
    now: () => new Date(clock),
    deadlineMs: 20_000,
    minCallMs: 15_000,
    minToolMs: 3_000,
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => {
        runCount += 1;
        return "不该跑到这里";
      },
    },
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(runCount, 0, "预算不够就不发起工具");
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_timeout");
  assert.ok(out.message.includes("总预算"), out.message);
  assert.deepEqual(out.failed_sources, ["日程"], "没查成的工具要点名");
  assert.equal(count(db, "spend_ledger"), 0);
  assert.equal(count(db, "events"), 0);
});

test("D1/F3(b)：工具已发起后被预算掐断（mock.timers 推真定时器，不真等）", async (t) => {
  const db = makeDb();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let n = 0;
    const seen: Array<Array<{ role: string; content: string }>> = [];
    const complete: ModelComplete = async (input) => {
      n += 1;
      seen.push(input.messages.map((m) => ({ role: m.role, content: m.content })));
      if (n === 1) {
        return { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } };
      }
      return { text: "日程没查到，别的事没有。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    };
    const reply = createReplyService({
      db,
      complete,
      now: () => new Date(BASE_CLOCK),
      deadlineMs: 20_000,
      minCallMs: 15_000,
      minToolMs: 3_000,
      toolRunner: {
        tools: [{ type: "function", function: { name: "query_schedule" } }],
        run: () => new Promise<string>(() => {}), // 永不回：只能被预算掐断
      },
    });
    const pending = reply({ intent: "查", maxChars: 500, via: "mcp" });
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(15_000);
    const out = await pending;
    assert.equal(out.ok, true, "掐断后还有一次模型调用，正文非空就算答上");
    if (!out.ok) throw new Error("unreachable");
    const toolMsg = seen[1]?.find((m) => m.role === "tool");
    assert.ok((toolMsg?.content ?? "").includes("时间预算用尽"), `回喂文本要写清预算用尽：${toolMsg?.content}`);
    assert.ok((toolMsg?.content ?? "").includes("query_schedule"), "回喂要点名是哪个工具没查成");
  } finally {
    t.mock.timers.reset();
  }
});

test("R2-L2：预算用尽且正文非空但同时有未执行 tool_call → model_timeout，不把过渡正文当答案", async () => {
  const db = makeDb();
  let clock = BASE_CLOCK;
  const cap = timeoutCapture(
    () => ({ text: "只查到了一半。", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 2, output_tokens: 3 } }),
    () => {
      clock += 16_000;
    },
  );
  const reply = createReplyService({
    db,
    complete: cap.complete,
    now: () => new Date(clock),
    deadlineMs: 20_000,
    minCallMs: 15_000,
    minToolMs: 3_000,
    toolRunner: { tools: [{ type: "function", function: { name: "query_schedule" } }], run: async () => "x" },
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, false, "收尾发不出去时，过渡正文不能成功返回");
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_timeout");
  assert.deepEqual(out.failed_sources, ["日程"], "没查成的工具仍要带出来");
  assert.equal(cap.calls.length, 1, "收尾预算不够就不再发起模型调用");
  assert.equal(count(db, "spend_ledger"), 0);
  assert.equal(count(db, "events"), 0);
});

test("R2-L2：非空正文 + 新 tool_call + tailBudget=null → ok=false/model_timeout，不再发起模型调用", async () => {
  const db = makeDb();
  let clock = BASE_CLOCK;
  const calls: Array<{ tools: unknown[] }> = [];
  let n = 0;
  const complete: ModelComplete = async (input) => {
    calls.push({ tools: input.tools });
    n += 1;
    if (n === 1) {
      clock += 20_000;
      return { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } };
    }
    clock += 20_000;
    return { text: "我还需要再查一次", toolCalls: [{ id: "c2", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const reply = createReplyService({
    db,
    complete,
    now: () => new Date(clock),
    deadlineMs: 40_000,
    minCallMs: 15_000,
    minToolMs: 3_000,
    maxToolRounds: 1,
    toolRunner: { tools: [{ type: "function", function: { name: "query_schedule" } }], run: async () => "今天没有日程" },
  });
  const out = await reply({ intent: "查", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_timeout");
  assert.equal(calls.length, 2, "首调 + 工具后一次调用；收尾预算不够不再发起第三次");
  assert.equal(n, 2);
  assert.equal(count(db, "spend_ledger"), 0);
});

// ────────────────────────────────────────────────────────────────────────────
// D12：失败点名链路（failed_sources / attempted_sources / todo_sources）、
// 待办护栏（todoCaveat 按本次请求的 collection 派生，F4）、规则 6 双文案。
// ────────────────────────────────────────────────────────────────────────────

type TodoView = {
  sources: Array<{ source: string; status: string; detail?: string }>;
  answer?: string;
  state?: "remaining" | "all_done" | "none" | "unknown";
} | null;

function todoRunnerStub(answer = "这四个来源里最近 7 天没有你的待办。"): ReplyToolRunner & {
  calls: number;
  lastCollection(): TodoView;
} {
  const view: Exclude<TodoView, null> = {
    sources: [{ source: "微信", status: "timeout" }],
    answer: "查到的来源里没有还没做的事，但微信（超时）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。",
    state: "unknown",
  };
  const runner = {
    calls: 0,
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(name: string): Promise<string> {
      if (name !== "query_personal_todo") return `没有这个工具：${name}`;
      runner.calls += 1;
      return answer;
    },
    // CODE-01/L6：reply 按 token 取本次结果；stub 不分 token，恒返回同一视图。
    collectionFor: (): TodoView => view,
    lastCollection: (): TodoView => view,
  };
  return runner;
}

test("D12：挂待办工具时规则 6 是新文案；没挂时是旧文案（两套各断言三句）", () => {
  const withTodo = buildReplySystemPrompt(["query_schedule", "query_personal_todo"]);
  assert.ok(withTodo.includes("个人待办只认 query_personal_todo 给的结论"));
  assert.ok(withTodo.includes("用户问待办时必须调它"));
  assert.ok(withTodo.includes("工具说某些来源没查成，就点名说哪些没查成"));
  const withoutTodo = buildReplySystemPrompt(["query_schedule"]);
  assert.ok(withoutTodo.includes("当前没有接入可靠的个人待办来源"));
  assert.ok(withoutTodo.includes("不能根据日历为空"));
  assert.ok(withoutTodo.includes("没法确认今天是没有、都完成了，还是还有剩余"));
});

test("D12 护栏（F2）：本次调过待办工具、有来源没查成、模型说「全部完成」→ 最终文本不得含全清断言", async () => {
  const db = makeDb();
  const runner = todoRunnerStub();
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "查到的都完成了，全部完成。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({
    db,
    complete: async () => turns[i++]!,
    todoCaveat: () => "注意：微信（超时）这次没查成，所以上面不是完整结论。",
    toolRunner: runner,
  });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(!out.reply.includes("全部完成"), `模型原话不能留在正文：${out.reply}`);
  assert.ok(!out.reply.includes("查到的都完成了"), `模型原话不能留在正文：${out.reply}`);
  assert.ok(out.reply.includes("微信"), `要点名没查成的来源：${out.reply}`);
  assert.ok(out.reply.includes("没查成"), `要直说没查成：${out.reply}`);
  assert.equal(CLAIMS_ALL_CLEAR_RE.test("全部完成"), true);
});

test("D12 护栏（F1）：四来源全 ok 但企微快照滞后 → 模型漏说也由系统补「结论可能不全」", async () => {
  const db = makeDb();
  const lag = "快照滞后约 12 分钟，这之后的消息可能没看到";
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(): Promise<string> {
      return "查到的 1 条都已经做完了：\n1. 周报";
    },
    collectionFor: () => ({
      sources: [
        { source: "邮箱", status: "ok" },
        { source: "微信", status: "ok" },
        { source: "企业微信", status: "ok", detail: lag },
        { source: "飞书", status: "ok" },
      ],
      answer: "查到的 1 条都已经做完了：\n1. 周报\n四个来源都查过了（最近 7 天）。\n注意：企业微信：快照滞后约 12 分钟，这之后的消息可能没看到，结论可能不全。",
      state: "all_done",
    }),
  };
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都完成了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("快照滞后约 12 分钟"), `必须带滞后说明：${out.reply}`);
  assert.ok(out.reply.includes("结论可能不全"), `必须带「结论可能不全」：${out.reply}`);
});

test("R2-F1：模型只写泛泛「结论可能不全」、没写来源和 detail → 系统仍补具体滞后明细", async () => {
  const db = makeDb();
  const lag = "快照滞后约 12 分钟，这之后的消息可能没看到";
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(): Promise<string> {
      return "查到的 1 条都已经做完了：\n1. 周报";
    },
    collectionFor: () => ({
      sources: [
        { source: "邮箱", status: "ok" },
        { source: "微信", status: "ok" },
        { source: "企业微信", status: "ok", detail: lag },
        { source: "飞书", status: "ok" },
      ],
      answer: "查到的 1 条都已经做完了：\n1. 周报",
      state: "all_done",
    }),
  };
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都完成了，但结论可能不全。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("企业微信"), `泛泛 caveat 不能省掉来源名：${out.reply}`);
  assert.ok(out.reply.includes("快照滞后约 12 分钟"), `泛泛 caveat 不能省掉具体滞后原因：${out.reply}`);
  assert.ok(out.reply.includes("这之后的消息可能没看到"), `滞后明细要完整转述：${out.reply}`);
  assert.ok(out.reply.includes("结论可能不全"));
});

test("R2-F2：收集器常用等价全清句也要命中（没有你的待办/暂无待办/所有待办均已完成/没有剩余待办）", async () => {
  const phrases = [
    "这四个来源里最近 7 天没有你的待办。",
    "暂无待办。",
    "所有待办均已完成。",
    "没有剩余待办。",
  ];
  for (const phrase of phrases) {
    const db = makeDb();
    const runner = todoRunnerStub(); // 微信 timeout → 非 ok
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: phrase, toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
    const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
    assert.equal(out.ok, true);
    if (!out.ok) throw new Error("unreachable");
    assert.ok(!out.reply.includes(phrase), `「${phrase}」模型原话不能留在正文：${out.reply}`);
    assert.ok(out.reply.includes("微信"), `要点名没查成的来源：${out.reply}`);
    assert.ok(out.reply.includes("没查成"), `要直说没查成：${out.reply}`);
  }
});

test("05-r4 §4.1：词表外的同义全清句（都处理完了/没什么要做的了/都办完了/都搞定了）→ 不看措辞整段替换", async () => {
  const phrases = [
    "都处理完了。",
    "今天没什么要做的了。",
    "都办完了，放心。",
    "所有事项都搞定了。",
  ];
  for (const phrase of phrases) {
    const db = makeDb();
    const runner = todoRunnerStub(); // 微信 timeout → 非 ok
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: phrase, toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
    const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
    assert.equal(out.ok, true);
    if (!out.ok) throw new Error("unreachable");
    assert.equal(CLAIMS_ALL_CLEAR_RE.test(phrase), false, `反例前提：这句不该被词表命中：${phrase}`);
    assert.ok(!out.reply.includes(phrase), `词表外的同义全清句不能留在最终文本：${out.reply}`);
    assert.ok(out.reply.includes("微信"), `要点名没查成的来源：${out.reply}`);
    assert.ok(out.reply.includes("没查成"), `给不出完整结论要直说：${out.reply}`);
    assert.ok(out.reply.includes("剩下的事项可能不全"), `要说清剩下的事项可能不全：${out.reply}`);
  }
});

test("R2-F2 remaining：非 ok + 收集器还剩事项 + 模型声称全清 → 保留真实剩余事项且全清正则不命中", async () => {
  const db = makeDb();
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12 10:00] 麻烦你明天把周报发我（判定：指向我「你」+ 动作「发」+ 时限/交付物「明天」；出处 email:a）";
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(): Promise<string> {
      return answer;
    },
    collectionFor: () => ({
      sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
      state: "remaining",
      answer,
    }),
  };
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都完成了，全部完成。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("还剩 1 条"), `必须保留真实剩余事项：${out.reply}`);
  assert.ok(out.reply.includes("周报"), `剩余事项内容不能丢：${out.reply}`);
  assert.equal(CLAIMS_ALL_CLEAR_RE.test(out.reply), false, `最终文本不得含全清断言：${out.reply}`);
});

test("10-复核 2-2：待办没查成但日程查成了 → 整段替换后日程事实以附录保留（工具直出，不引用模型原话）", async () => {
  const db = makeDb();
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12 10:00] 麻烦你明天把周报发我";
  const scheduleResult = "2026-12-14（明天）有 2 个日程：\n10:00-11:00 评审会\n15:00-16:00 周会";
  const runner: ReplyToolRunner = {
    tools: [
      { type: "function", function: { name: "query_schedule" } },
      { type: "function", function: { name: "query_personal_todo" } },
    ],
    async run(name: string): Promise<string> {
      if (name === "query_schedule") return scheduleResult;
      return answer;
    },
    collectionFor: () => ({
      sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
      state: "remaining",
      answer,
    }),
  };
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "c1", name: "query_schedule", arguments: "{}" },
        { id: "c2", name: "query_personal_todo", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "明天 10 点有评审会，15 点周会。待办都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "明天有什么安排和待办", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  // 待办结论：收集器的（还剩 1 条），不是模型的全清说法。
  assert.ok(out.reply.includes("还剩 1 条"), `待办结论以收集器为准：${out.reply}`);
  assert.ok(!out.reply.includes("待办都处理完了"), `模型的全清原话不能留：${out.reply}`);
  assert.equal(CLAIMS_ALL_CLEAR_RE.test(out.reply), false, `不得含全清断言：${out.reply}`);
  // 日程事实：工具直出的结果要在（评审会/周会/时间），模型的转述措辞不要求原样。
  assert.ok(out.reply.includes("日程"), `要带日程附录：${out.reply}`);
  assert.ok(out.reply.includes("评审会") && out.reply.includes("周会"), `日程内容不能丢：${out.reply}`);
  assert.ok(out.reply.includes("待办以上面的结论为准"), `附录要说明口径：${out.reply}`);
});

// ────────────────────────────────────────────────────────────────────────────
// K1/K2/K8-1（设计包 §3）：护栏按结构化 state 决策。
// ────────────────────────────────────────────────────────────────────────────

const ALL_OK_SOURCES = [
  { source: "邮箱", status: "ok" },
  { source: "微信", status: "ok" },
  { source: "企业微信", status: "ok" },
  { source: "飞书", status: "ok" },
];

/** 只挂待办工具、collectionFor 恒返回给定视图的 runner（正文由护栏决定，run 返回值只当工具回喂）。 */
function todoViewRunner(view: Exclude<TodoView, null>): ReplyToolRunner {
  return {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(): Promise<string> {
      return view.answer ?? "";
    },
    collectionFor: () => view,
  };
}

test("K1：四来源全 ok + 收集器还有剩余 + 模型说全清 → 用收集器清单（不回答全部完成）", async () => {
  const db = makeDb();
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12 10:00] 麻烦你明天把周报发我";
  const runner = todoViewRunner({ sources: ALL_OK_SOURCES, state: "remaining", answer });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("还剩 1 条"), `必须用收集器清单：${out.reply}`);
  assert.ok(out.reply.includes("周报"), `清单内容不能丢：${out.reply}`);
  assert.ok(!out.reply.includes("都处理完了"), `模型的全清原话不能留：${out.reply}`);
});

test("K8-1：清单原文含「都完成了」也不被全清正则换成兜底句（全 ok / 带非 ok 两种形状）", async () => {
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12 10:00] 确认报告是否都完成了";
  const shapes: Array<Exclude<TodoView, null>["sources"]> = [
    ALL_OK_SOURCES,
    [
      { source: "邮箱", status: "ok" },
      { source: "微信", status: "ok" },
      { source: "企业微信", status: "ok" },
      { source: "飞书", status: "not_configured" },
    ],
  ];
  for (const sources of shapes) {
    const db = makeDb();
    const runner = todoViewRunner({ sources, state: "remaining", answer });
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
    const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
    assert.equal(out.ok, true);
    if (!out.ok) throw new Error("unreachable");
    assert.ok(out.reply.includes("确认报告是否都完成了"), `清单原文要原样保留：${out.reply}`);
    assert.ok(!out.reply.includes("这次待办没查全"), `不得被全清正则换成通用兜底句：${out.reply}`);
  }
});

test("K2：unknown + 有来源没查成 → 收集器答案的「已确认完成 N 条」要到达用户", async () => {
  const db = makeDb();
  const answer =
    "查到的来源里没有还没做的事，已确认完成 2 条；但飞书（没接上）没查成，剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。";
  const runner = todoViewRunner({
    sources: [
      { source: "邮箱", status: "ok" },
      { source: "微信", status: "ok" },
      { source: "企业微信", status: "ok" },
      { source: "飞书", status: "not_configured" },
    ],
    state: "unknown",
    answer,
  });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("已确认完成 2 条"), `完成数不能被盖掉：${out.reply}`);
  assert.ok(out.reply.includes("飞书（没接上）没查成"), `要点名没查成的来源：${out.reply}`);
  assert.ok(out.reply.includes("剩下的事项可能不全"), `要说清剩下的事项可能不全：${out.reply}`);
  assert.ok(!out.reply.includes("都处理完了"), `模型的全清原话不能留：${out.reply}`);
});

test("规则 3（坏视图）：四来源全 ok + remaining 但没有清单 → 说「还有剩余但没清单」，不编「没查成」", async () => {
  const db = makeDb();
  const runner = todoViewRunner({ sources: ALL_OK_SOURCES, state: "remaining" });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("收集器确认还有剩余事项"), `要说清还有剩余但没清单：${out.reply}`);
  assert.ok(!out.reply.includes("没查成"), `没有来源失败时不能编「没查成」：${out.reply}`);
  assert.ok(!out.reply.includes("都处理完了"), `模型的全清原话不能留：${out.reply}`);
});

test("规则 6（坏视图）：四来源全 ok + unknown → 说「没拿到可信结论」，不点名来源", async () => {
  const db = makeDb();
  const runner = todoViewRunner({ sources: ALL_OK_SOURCES, state: "unknown", answer: "某段不可信的答案" });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("这次待办没拿到可信结论"), `坏视图要说没拿到可信结论：${out.reply}`);
  for (const name of ["邮箱", "微信", "企业微信", "飞书"]) {
    assert.ok(!out.reply.includes(name), `坏视图不点名来源（${name}）：${out.reply}`);
  }
  assert.ok(!out.reply.includes("都处理完了"), `模型的全清原话不能留：${out.reply}`);
});

test("规则 8（矛盾视图）：有来源没查成 + 收集器 all_done → 不信收集器的全清", async () => {
  const db = makeDb();
  const answer = "查到的 1 条都已经做完了：\n1. 周报";
  const runner = todoViewRunner({
    sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
    state: "all_done",
    answer,
  });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都做完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("这次待办没查全"), `矛盾视图不信全清：${out.reply}`);
  assert.ok(!out.reply.includes("都做完了"), `模型的全清原话不能留：${out.reply}`);
});

test("规则 5（unknown + 非 ok + 无清单）：用安全的「没查全」句，不编完成数", async () => {
  const db = makeDb();
  const runner = todoViewRunner({
    sources: [{ source: "微信", status: "timeout" }],
    state: "unknown",
  });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("这次待办没查全"), `没有清单时给安全兜底句：${out.reply}`);
  assert.ok(out.reply.includes("微信"), `要点名没查成的来源：${out.reply}`);
  assert.ok(out.reply.includes("没查成"), `要直说没查成：${out.reply}`);
  assert.ok(!out.reply.includes("已确认完成"), `没有清单就不能编完成数：${out.reply}`);
  assert.ok(!out.reply.includes("都处理完了"), `模型的全清原话不能留：${out.reply}`);
});

test("规则 9（state 缺失/非法）：有非 ok 走安全句，全 ok 走坏视图句", async () => {
  const shapes: Array<{ label: string; view: Exclude<TodoView, null>; nonOk: boolean }> = [
    {
      label: "state 缺失 + 有非 ok",
      view: { sources: [{ source: "微信", status: "timeout" }] },
      nonOk: true,
    },
    {
      label: "state 非法 + 全 ok",
      view: {
        sources: ALL_OK_SOURCES,
        state: "bogus" as unknown as Exclude<TodoView, null>["state"],
      },
      nonOk: false,
    },
  ];
  for (const shape of shapes) {
    const db = makeDb();
    const runner = todoViewRunner(shape.view);
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
    const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
    assert.equal(out.ok, true, shape.label);
    if (!out.ok) throw new Error("unreachable");
    if (shape.nonOk) {
      assert.ok(out.reply.includes("这次待办没查全"), `${shape.label}：走安全兜底句 ${out.reply}`);
    } else {
      assert.ok(out.reply.includes("这次待办没拿到可信结论"), `${shape.label}：走坏视图句 ${out.reply}`);
    }
    assert.ok(!out.reply.includes("都处理完了"), `${shape.label}：模型原话不能留 ${out.reply}`);
  }
});

test("K1 附录：全 ok + remaining 整段替换后，日程事实以工具直出附录保留", async () => {
  const db = makeDb();
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12 10:00] 麻烦你明天把周报发我";
  const scheduleResult = "2026-12-14（明天）有 2 个日程：\n10:00-11:00 评审会\n15:00-16:00 周会";
  const runner: ReplyToolRunner = {
    tools: [
      { type: "function", function: { name: "query_schedule" } },
      { type: "function", function: { name: "query_personal_todo" } },
    ],
    async run(name: string): Promise<string> {
      if (name === "query_schedule") return scheduleResult;
      return answer;
    },
    collectionFor: () => ({ sources: ALL_OK_SOURCES, state: "remaining", answer }),
  };
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "c1", name: "query_schedule", arguments: "{}" },
        { id: "c2", name: "query_personal_todo", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "明天 10 点有评审会，15 点周会。都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "明天有什么安排和待办", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("还剩 1 条"), `待办结论以收集器为准：${out.reply}`);
  assert.ok(out.reply.includes("另外查到的（待办以上面的结论为准）"), `全 ok 形状也要带附录：${out.reply}`);
  assert.ok(out.reply.includes("评审会") && out.reply.includes("周会"), `日程内容不能丢：${out.reply}`);
});

test("FUNC-R2-04：日程工具真实失败但模型回肯定答案 → 成功回复确定性点名「日程没查成」，且不误建任务", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "明天没有日程。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({
    db,
    complete: async () => turns[i++]!,
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => "日程取不到：网关 502",
    },
  });
  const out = await reply({ intent: "明天日程", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true, "正文照出，但必须点名失败");
  if (!out.ok) throw new Error("unreachable");
  assert.ok(out.reply.includes("明天没有日程。"));
  assert.ok(out.reply.includes("日程没查成"), `成功路径也要确定性点名：${out.reply}`);
  const tasks = db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n?: number };
  assert.equal(Number(tasks.n ?? 0), 0, "查询直答失败不自动建任务");
});

test("FUNC-R2-04：工具预算超时后模型回肯定答案 → 成功回复仍点名「日程没查成」，且不误建任务", async (t) => {
  const db = makeDb();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "c1", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: "明天没有日程。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({
      db,
      complete: async () => turns[i++]!,
      now: () => new Date(BASE_CLOCK),
      deadlineMs: 20_000,
      minCallMs: 15_000,
      minToolMs: 3_000,
      toolRunner: {
        tools: [{ type: "function", function: { name: "query_schedule" } }],
        run: () => new Promise<string>(() => {}), // 永不回：只能被工具预算掐断
      },
    });
    const pending = reply({ intent: "明天日程", maxChars: 500, via: "feishu-ws" });
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(15_000); // 工具预算 15s：掐断 → 回喂「工具没查成」
    const out = await pending;
    assert.equal(out.ok, true, "掐断后模型仍给正文，走成功路径");
    if (!out.ok) throw new Error("unreachable");
    assert.ok(out.reply.includes("明天没有日程。"));
    assert.ok(out.reply.includes("日程没查成"), `工具超时也要点名：${out.reply}`);
    const tasks = db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n?: number };
    assert.equal(Number(tasks.n ?? 0), 0, "查询直答失败不自动建任务");
  } finally {
    t.mock.timers.reset();
  }
});

test("D12 护栏（F4）：下一次请求没调待办工具 → 不拿上次的 collection 串进正文", async () => {
  const db = makeDb();
  const caveat = "注意：微信（超时）这次没查成，所以上面不是完整结论。";
  // lastCollection 恒返回「微信超时」，但第二个请求根本没调待办工具。
  const runner = todoRunnerStub();
  let n = 0;
  const reply = createReplyService({
    db,
    complete: async () => {
      n += 1;
      return n === 1
        ? { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } }
        : { text: "都完成了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
    todoCaveat: () => caveat,
    toolRunner: runner,
  });
  const first = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "mcp" });
  assert.equal(first.ok, true);
  const second = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "mcp" });
  assert.equal(second.ok, true);
  if (!second.ok) throw new Error("unreachable");
  assert.ok(!second.reply.includes(caveat), "本次没调待办工具就不能用上次的点名句");
});

test("D12：工具失败进 failed_sources；待办来源进 todo_sources（失败分支原样带出）", async () => {
  const db = makeDb();
  const runner: ReplyToolRunner & { lastCollection(): { sources: Array<{ source: string; status: string; detail?: string }> } } = {
    tools: [
      { type: "function", function: { name: "query_schedule" } },
      { type: "function", function: { name: "query_personal_todo" } },
    ],
    async run(name: string): Promise<string> {
      // F3：用生产里真实的日程失败前缀（feishu-schedule.ts 写「日程取不到：…」）。
      if (name === "query_schedule") return "日程取不到：网关 502";
      return "查到的来源里没有待办，但微信（超时）没查成。";
    },
    collectionFor: () => ({ sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }] }),
    lastCollection: () => ({ sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }] }),
  };
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "c1", name: "query_schedule", arguments: "{}" },
        { id: "c2", name: "query_personal_todo", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "", toolCalls: [{ id: "c3", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "", toolCalls: [{ id: "c4", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "", toolCalls: [{ id: "c5", name: "query_schedule", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({
    db,
    complete: async () => {
      const t = turns[i];
      i += 1;
      if (t === undefined) throw new ModelPoolError("timeout", "aborted");
      return t;
    },
    maxToolRounds: 3,
    toolRunner: runner,
  });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_timeout");
  assert.deepEqual(out.failed_sources, ["日程"]);
  assert.deepEqual(out.attempted_sources, ["日程", "待办"]);
  assert.deepEqual(out.todo_sources, [{ source: "微信", status: "timeout", detail: "30 秒没回" }]);
});

test("D12/N10：工具名映射到中文来源名，未知名字回落原名；失败文本判定只认固定前缀", () => {
  assert.equal(toolSourceLabel("query_schedule"), "日程");
  assert.equal(toolSourceLabel("query_wecom"), "企业微信");
  assert.equal(toolSourceLabel("query_email"), "邮箱");
  assert.equal(toolSourceLabel("query_wechat"), "微信");
  assert.equal(toolSourceLabel("query_feishu_im"), "飞书");
  assert.equal(toolSourceLabel("query_personal_todo"), "待办");
  assert.equal(toolSourceLabel("query_unknown"), "query_unknown", "未知名字回落原名，不丢来源");
  assert.equal(isToolFailureText("邮箱查询失败：取信失败"), true);
  assert.equal(isToolFailureText("工具执行失败：炸了"), true);
  assert.equal(isToolFailureText("没有这个工具：x"), true);
  assert.equal(isToolFailureText("工具没查成：query_wechat（时间预算用尽）"), true);
  // F3：日程的真实失败前缀是「日程取不到：…」，必须被识别。
  assert.equal(isToolFailureText("日程取不到：参数不是合法 JSON。"), true);
  assert.equal(isToolFailureText("日程取不到：网关 502"), true);
  assert.equal(isToolFailureText("日程取到了：两个会"), false);
  assert.equal(isToolFailureText("失败这个词出现在正文里"), false, "正文含「失败」二字不算失败前缀");
});

// ────────────────────────────────────────────────────────────────────────────
// D8 个性化（AC6）：persona 每请求现取，身份句合并、rest 段拼在规矩之前，
// 规矩 1–6 一字不动；persona 缺省时输出与改造前逐字一致。
// ────────────────────────────────────────────────────────────────────────────

const SAMPLE_PERSONA = personaSegments({
  ...DEFAULT_PROFILE,
  name: "小明",
  avatar: "🦊",
  style: "concise",
  customInstructions: "不要用表情符号",
  toneIntensity: 2,
});

test("D8：persona 段拼在规矩之前，身份句带名字，末尾有「规矩优先」", () => {
  const system = buildReplySystemPrompt([], SAMPLE_PERSONA);
  const lines = system.split("\n");
  assert.equal(lines[0], "你是 小明（🦊），也就是 Charlie；飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。");
  const ruleIndex = lines.indexOf("规矩：");
  const priorityIndex = lines.indexOf("下面这些规矩优先于上面的风格要求，冲突时按规矩来。");
  assert.ok(ruleIndex > 0, "要有「规矩：」");
  assert.ok(priorityIndex > 0 && priorityIndex < ruleIndex, "「规矩优先」要排在规矩之前");
  for (const line of SAMPLE_PERSONA.rest) {
    const i = lines.indexOf(line);
    assert.ok(i > 0 && i < ruleIndex, `persona 行要排在规矩之前：${line}`);
  }
  assert.ok(system.includes("不要因为风格要求改掉数字、路径、编号和已定的口径"));
});

test("D8：规矩 1–6 与没 persona 时逐字一致（风格不改规矩）", () => {
  const plain = buildReplySystemPrompt(["query_schedule"]);
  const withPersona = buildReplySystemPrompt(["query_schedule"], SAMPLE_PERSONA);
  const rulesOf = (s: string): string[] => s.split("\n").filter((line) => /^\d\) /.test(line));
  assert.equal(rulesOf(plain).length, 6, "六条规矩都在");
  assert.deepEqual(rulesOf(withPersona), rulesOf(plain), "加了 persona 也不改规矩字");
  assert.ok(withPersona.includes("没挂的工具（按实际缺失："));
  assert.ok(withPersona.includes("最开头就是【要办】"));
});

test("D8：persona 缺省（不传 / null）时输出与改造前逐字一致", () => {
  const names = ["query_schedule", "query_wecom", "query_email", "query_wechat", "query_feishu_im"];
  assert.equal(buildReplySystemPrompt(names), buildReplySystemPrompt(names, null));
  assert.equal(
    buildReplySystemPrompt(REPLY_QUERY_TOOLS.map((t) => t.name)),
    REPLY_SYSTEM_PROMPT,
    "全挂时与既有常量一致",
  );
  const plain = buildReplySystemPrompt(names);
  assert.ok(!plain.includes("下面这些规矩优先"));
  assert.equal(plain.split("\n")[0], "你是 Charlie，飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。");
  assert.ok(plain.includes("口吻：先说结论"));
});

test("D8：默认 profile 的提示词只有一句「你是」", () => {
  const system = buildReplySystemPrompt([], personaSegments(DEFAULT_PROFILE));
  assert.equal(system.split("你是").length - 1, 1, "不能出现两句「你是」");
  assert.ok(system.includes("你是 Charlie（🤖），飞书、语音、手机只是入口"));
});

test("2026-12-19 身份/禁词回归：承认 Charlie，禁推责话术，动手事最开头【要办】", () => {
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("在飞书里陪用户聊天"), "身份句不能再绑死飞书聊天助理");
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("回复里不出现 Charlie"), "Charlie 不能留在禁词里");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("平时不主动讲内部架构"));
  for (const banned of ["我只是 Charlie", "看不到 Charlie 大脑", "不是我在管", "我只是聊天助手"]) {
    assert.ok(REPLY_SYSTEM_PROMPT.includes(banned), `提示词要点名禁止推责话术：${banned}`);
  }
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不要先解释「我这边看不到」"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("得由系统另外建任务"));
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("等系统建任务去办"));
});

// ────────────────────────────────────────────────────────────────────────────
// D0 已上线行为回退守卫：五路只读查询工具的名字与 can 描述一字不动。
// D12 只能在**后面追加**第六项（query_personal_todo），所以这里钉前五项。
// ────────────────────────────────────────────────────────────────────────────

test("D0 守卫：五路只读查询工具的名字与 can 描述一字不动", () => {
  assert.deepEqual(REPLY_QUERY_TOOLS.slice(0, 5), [
    { name: "query_schedule", can: "飞书主日历今天/明天的日程" },
    { name: "query_wecom", can: "企业微信的会话和消息（本地解密快照，可能滞后）" },
    { name: "query_email", can: "邮箱的账号、收件列表和正文" },
    { name: "query_wechat", can: "微信的会话和消息（本地历史库，只读；先 chats 再 history）" },
    { name: "query_feishu_im", can: "飞书群的列表和群消息" },
  ]);
  assert.ok(REPLY_QUERY_TOOLS.length >= 5, "不许把五项删成更少");
  // D12 只在后面追加第六项：名字与 can 描述固定。
  assert.deepEqual(REPLY_QUERY_TOOLS[5], {
    name: "query_personal_todo",
    can: "邮箱、微信、企业微信、飞书四个来源里的个人待办（三态口径）",
  });
  // 身份句与规矩 6：D12 已改写规则 6——全挂时是新文案；没挂待办工具时旧文案仍在（没接就如实说）。
  assert.ok(REPLY_SYSTEM_PROMPT.includes("个人待办只认 query_personal_todo 给的结论"));
  assert.ok(buildReplySystemPrompt(["query_schedule"]).includes("当前没有接入可靠的个人待办来源"));
});

// ────────────────────────────────────────────────────────────────────────────
// D9 记忆注入与提炼（AC7）
// ────────────────────────────────────────────────────────────────────────────

test("D9：memoryProvider 注入只含 profile+user 两段，并带「不要编」一句", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
  const memory = "\n\n## 用户档案（稳定信息）\n- 我叫张三\n\n## 用户偏好（记住这些）\n- 我平时用中文";
  const reply = createReplyService({ db, complete: cap.complete, memoryProvider: () => memory });
  const out = await reply({ intent: "我是谁", maxChars: 500, via: "api" });
  assert.equal(out.ok, true);
  const system = cap.calls[0]?.messages[0]?.content ?? "";
  assert.ok(system.includes("## 用户档案（稳定信息）"));
  assert.ok(system.includes("## 用户偏好（记住这些）"));
  assert.ok(!system.includes("## 相关经验"), "直答不注入任务经验段");
  assert.ok(system.includes("这些是你自己记下的用户信息；不确定就说不确定，不要编。"));
});

test("D9：注入与 context 共用 4000 字预算，注入优先、context 截断", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
  const memory = "m".repeat(1000);
  const reply = createReplyService({ db, complete: cap.complete, memoryProvider: () => memory });
  await reply({ intent: "问一句", context: "上".repeat(5000), maxChars: 500, via: "api" });
  const user = cap.calls[0]?.messages[1]?.content ?? "";
  const after = user.split("上文：\n")[1] ?? "";
  assert.equal(after.length, 4000 - 1000, "context 要截到剩余预算");
});

test("D9：同进程写一条记忆后，下一次直答就注入到（每请求现取）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-mem-test-"));
  try {
    const store = new MemoryStore(join(dir, "memory.jsonl"));
    const db = makeDb();
    const cap = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
    const reply = createReplyService({
      db,
      complete: cap.complete,
      memoryProvider: (intent) => {
        store.reloadIfStale();
        return buildMemoryContext(store, intent, { sections: ["profile", "user"] });
      },
    });
    await reply({ intent: "问一句", maxChars: 500, via: "api" });
    assert.ok(!(cap.calls[0]?.messages[0]?.content ?? "").includes("我叫张三"));
    store.add("profile", "我叫张三，做开发", { confidence: 0.9 });
    await reply({ intent: "问一句", maxChars: 500, via: "api" });
    assert.ok((cap.calls[1]?.messages[0]?.content ?? "").includes("我叫张三"), "第二次请求要注入新写的记忆");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 删不掉就算了 */ }
  }
});

test("D9：不注入 extract 时不多调模型；注入后成功返回才提炼", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
  const seen: Array<{ userText: string; replyText: string; via: string; messageId?: string }> = [];
  const without = createReplyService({ db, complete: cap.complete });
  await without({ intent: "问一句", maxChars: 500, via: "api" });
  assert.equal(cap.calls.length, 1, "没注入 extract 就只有直答那一次调用");

  const withExtract = createReplyService({
    db,
    complete: cap.complete,
    extract: (input) => {
      seen.push(input);
    },
  });
  const out = await withExtract({ intent: "问一句", maxChars: 500, via: "api", messageId: "om_123" });
  assert.equal(out.ok, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.via, "api");
  assert.equal(seen[0]?.replyText, "好。");
  assert.equal(seen[0]?.messageId, "om_123", "消息编号要透传给记忆提炼（2026-12-16 评估）");
});


// ────────────────────────────────────────────────────────────────────────────
// M4：超长按句子边界截断，保不住就只发完整说明。
// ────────────────────────────────────────────────────────────────────────────

test("M4 句界截断：中文多句取上限内最后一个完整句＋说明，不超上限、不切半句", () => {
  const text = "第一句话。第二句话。第三句话还没说完".repeat(8);
  const out = truncateReplyText(text, 60);
  assert.equal(out.truncated, true);
  assert.ok(out.text.length <= 60, `长度合规：${out.text.length}`);
  assert.ok(out.text.endsWith(REPLY_TRUNCATE_NOTE), "以完整说明结尾");
  const head = out.text.slice(0, -REPLY_TRUNCATE_NOTE.length);
  assert.ok("第一句话。第二句话。".includes(head.slice(-6)) || /[。！？]$/.test(head), `不得切在半句：${head}`);
  assert.equal(out.text.includes("…"), false);
});

test("M4 句界截断：英文句界可截；小数与列表序号不算句末", () => {
  const decimal = truncateReplyText("比率是 3.5 左右，另外一句。后面还有很多内容没有完".repeat(6), 50);
  assert.ok(decimal.text.length <= 50);
  assert.ok(decimal.text.endsWith(REPLY_TRUNCATE_NOTE));
  const list = truncateReplyText("1. 第一项，2. 第二项，后面还有很多内容没有完".repeat(6), 50);
  assert.ok(list.text.length <= 50);
  assert.ok(list.text.endsWith(REPLY_TRUNCATE_NOTE) || list.text === REPLY_TRUNCATE_ONLY);
  const english = truncateReplyText("First sentence. Second sentence. Still more text here.".repeat(5), 40);
  assert.ok(english.text.length <= 40);
  assert.ok(/First sentence\. Second sentence\.|Second sentence\.$/.test(english.text.slice(0, -REPLY_TRUNCATE_NOTE.length)) || english.text.endsWith(REPLY_TRUNCATE_NOTE));
});

test("M4 句界截断：只有逗号/分号不拿分句当完整句；全无标点只发完整说明", () => {
  const comma = truncateReplyText("这里只是一串逗号，分隔的片段；还有更多内容没有说完".repeat(10), 40);
  assert.equal(comma.text, REPLY_TRUNCATE_ONLY, "逗号/分号不是完整句末");
  const plain = truncateReplyText("字".repeat(100), 40);
  assert.equal(plain.text, REPLY_TRUNCATE_ONLY);
  assert.equal(plain.truncated, true);
});

test("M4 句界截断：换行列表保留整行，短开场句＋列表取最后一个可接受换行", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `第${i + 1}条事项需要跟进`).join("\n");
  const out = truncateReplyText(lines, 200);
  assert.notEqual(out.text, REPLY_TRUNCATE_ONLY, "列表不能退化成说明");
  assert.ok(out.text.length <= 200);
  assert.ok(out.text.endsWith(REPLY_TRUNCATE_NOTE));
  const shortOpening = "开场说明。" + "\n" + lines;
  const out2 = truncateReplyText(shortOpening, 200);
  assert.notEqual(out2.text, REPLY_TRUNCATE_ONLY);
  assert.ok(out2.text.includes("条事项需要跟进"));
  const halfLine = "前半句，\n" + lines;
  const out3 = truncateReplyText(halfLine, 200);
  assert.notEqual(out3.text, REPLY_TRUNCATE_ONLY);
  assert.ok(out3.text.endsWith(REPLY_TRUNCATE_NOTE));
});

test("M4 句界截断：行尾逗号/冒号/开括号不算弱边界，句末闭合符号被吞且不越界", () => {
  const bad = "说明：\n" + "细节。".repeat(50);
  const out = truncateReplyText(bad, 30);
  assert.ok(out.text.length <= 30);
  assert.ok(out.text.endsWith(REPLY_TRUNCATE_NOTE));
  const quoted = truncateReplyText('他说"可以了"。'.repeat(20), 30);
  assert.ok(quoted.text.length <= 30);
  assert.ok(quoted.text.includes("。”") || quoted.text.endsWith(REPLY_TRUNCATE_NOTE));
});

test("M4 句界截断：切点落在 emoji 代理对前会前移，结果没有孤立代理项", () => {
  const text = ("一段说明😀。后面继续。".repeat(12));
  for (const max of [25, 40, 77]) {
    const out = truncateReplyText(text, max);
    assert.ok(out.text.length <= max, `${max} 长度合规`);
    for (let i = 0; i < out.text.length; i += 1) {
      const code = out.text.charCodeAt(i);
      assert.equal(code >= 0xdc00 && code <= 0xdfff && !(i > 0 && out.text.charCodeAt(i - 1) >= 0xd800), false, `无孤立低代理：${max}`);
    }
  }
});

test("M4 句界截断：刚好等于上限不截断；小上限回空串或完整说明；【要办】保留前缀", () => {
  const exact = "字".repeat(40);
  assert.deepEqual(truncateReplyText(exact, 40), { text: exact, truncated: false });
  assert.deepEqual(truncateReplyText("字".repeat(100), 10), { text: "", truncated: true });
  assert.deepEqual(truncateReplyText("字".repeat(100), 16), { text: "", truncated: true });
  assert.deepEqual(truncateReplyText("字".repeat(100), 20), { text: REPLY_TRUNCATE_ONLY, truncated: true });
  const task = truncateReplyText("【要办】请你处理这个文件，内容还有很长".repeat(5), 40);
  assert.ok(task.text.startsWith("【要办】"), `保留协议前缀：${task.text}`);
  assert.ok(task.text.length <= 40);
  assert.ok(task.text.includes("请让我分段回答") || task.text.endsWith(REPLY_TRUNCATE_NOTE));
});

test("M4 附录裁定：超过 300 字的工具结果按句界截断，带说明、无 …；无句末标点时只留说明", async () => {
  const answer = "还剩 1 条个人待办（最近 7 天）：\n1. [邮箱 12-12] 明天把周报发我";
  const build = async (scheduleResult: string) => {
    const db = makeDb();
    const runner: ReplyToolRunner = {
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_personal_todo" } },
      ],
      async run(name: string): Promise<string> {
        return name === "query_schedule" ? scheduleResult : answer;
      },
      collectionFor: () => ({ sources: ALL_OK_SOURCES, state: "remaining", answer }),
    };
    const turns: ModelTurn[] = [
      { text: "", toolCalls: [{ id: "a", name: "query_schedule", arguments: "{}" }, { id: "b", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
      { text: "都处理完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    let i = 0;
    const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
    const out = await reply({ intent: "明天有什么安排和待办", maxChars: 500, via: "feishu-ws" });
    assert.equal(out.ok, true);
    if (!out.ok) throw new Error("unreachable");
    return { db, out };
  };

  const withEnd = await build("评审会在 10 点开始。" + "字".repeat(400));
  assert.ok(withEnd.out.reply.includes("评审会在 10 点开始。"), `保留完整句：${withEnd.out.reply}`);
  assert.ok(withEnd.out.reply.includes(REPLY_TRUNCATE_NOTE), "附录带截断说明");
  assert.equal(withEnd.out.reply.includes("…"), false, "不再硬切加省略号");
  assert.equal(withEnd.out.truncated, false, "附录截断不改模型正文 truncated");
  const events = withEnd.db.prepare("SELECT payload_json FROM events WHERE type = 'reply_answered'").all() as Array<{ payload_json: string }>;
  assert.equal((JSON.parse(events[0]!.payload_json) as { truncated: boolean }).truncated, false);

  const noEnd = await build("字".repeat(400));
  assert.ok(noEnd.out.reply.includes(REPLY_TRUNCATE_NOTE), `无句末标点只留说明：${noEnd.out.reply}`);
  assert.equal(noEnd.out.reply.includes("字".repeat(300)), false);
  assert.ok(noEnd.out.reply.includes("另外查到的（待办以上面的结论为准）"));
});

// ── W2/W3：partial 在 reply 护栏与失败响应里的对外形状（假视图） ────────────────

const PARTIAL_DETAIL = "读了 5 个会话，其中 1 个没读成";
const PARTIAL_ANSWER =
  `查到的来源里没有还没做的事，但微信只读到一部分（${PARTIAL_DETAIL}），剩下的事项可能不全，所以我不能说『本来没有』或『都完成了』。\n（日程和执行任务不算待办。）`;
const PARTIAL_SOURCES_VIEW = [
  { source: "邮箱", status: "ok" },
  { source: "微信", status: "partial", detail: PARTIAL_DETAIL },
  { source: "企业微信", status: "ok" },
  { source: "飞书", status: "ok" },
];

test("R-A partial + unknown + 收集器权威回答：模型说全清仍用收集器答案", async () => {
  const db = makeDb();
  const runner = todoViewRunner({ sources: PARTIAL_SOURCES_VIEW, state: "unknown", answer: PARTIAL_ANSWER });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都做完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, PARTIAL_ANSWER, "收集器权威回答原样到达用户");
  assert.ok(out.reply.includes(PARTIAL_DETAIL));
  assert.ok(!out.reply.includes("都做完了"), "模型的全清原话不能留");
});

test("R-B 矛盾视图 partial + all_done：安全兜底句逐字相等，不含「没查成」残句", async () => {
  const db = makeDb();
  const runner = todoViewRunner({
    sources: [{ source: "微信", status: "partial", detail: PARTIAL_DETAIL }],
    state: "all_done",
    answer: "查到的 1 条都已经做完了：\n1. 假周报",
  });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都做完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(
    out.reply,
    "这次待办没查全：微信只读到一部分，所以我给不了完整结论。你稍后再问一次。",
  );
  assert.ok(!out.reply.includes("都做完了"), "模型的全清原话不能留");
  assert.ok(!out.reply.includes("、没查成"), "partial 不冒充没查成");
});

test("R-C model_empty + partial：失败响应的 todo_sources 原样带出 partial", async () => {
  const db = makeDb();
  const runner = todoViewRunner({ sources: PARTIAL_SOURCES_VIEW, state: "unknown", answer: PARTIAL_ANSWER });
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, false);
  if (out.ok) throw new Error("unreachable");
  assert.equal(out.error, "model_empty");
  assert.deepEqual(out.todo_sources, PARTIAL_SOURCES_VIEW, "失败响应带出 partial，供飞书渲染");
});

test("R-D collection === null：安全句逐字等于「待办没查成」，不丢伪来源名", async () => {
  const db = makeDb();
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }],
    async run(): Promise<string> {
      return "待办查询失败：内部原因";
    },
  };
  const turns: ModelTurn[] = [
    { text: "", toolCalls: [{ id: "t1", name: "query_personal_todo", arguments: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } },
    { text: "都做完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({ db, complete: async () => turns[i++]!, toolRunner: runner });
  const out = await reply({ intent: "今天还有待办吗", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(
    out.reply,
    "这次待办没查全：待办没查成，所以我给不了完整结论。你稍后再问一次。",
    "collection 为 null 时空集合分支不能把「待办」弄丢",
  );
});


// ── 2026-12-16：情绪/闲聊不挂工具、出口清洗内部字段 ─────────────────────────
test("情绪/闲聊句：即使挂了工具也不传给模型，且提示词说明不要查数据", async () => {
  const db = makeDb();
  let sawTools: unknown[] | null = null;
  let sawSystem = "";
  const complete: ModelComplete = async ({ messages, tools }) => {
    sawTools = tools;
    sawSystem = String(messages[0]?.content ?? "");
    return { text: "听着就累，先歇会儿，别硬撑。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_personal_todo" } }, { type: "function", function: { name: "query_schedule" } }],
    async run() { return "不该被调用"; },
  };
  const reply = createReplyService({ db, complete, toolRunner: runner });
  const out = await reply({ intent: "工作好多，有点焦虑", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  assert.deepEqual(sawTools, [], "情绪句首调不能挂工具");
  assert.ok(sawSystem.includes("情绪或闲聊"), "提示词要说明这是情绪/闲聊");
});

test("情绪句：今天有点累不会被识别成需要查日程", async () => {
  const db = makeDb();
  let sawTools: unknown[] = [];
  const reply = createReplyService({
    db,
    complete: async ({ tools }) => {
      sawTools = tools;
      return { text: "嗯，今天先缓一缓。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_personal_todo" } }],
      async run() { return "不该被调用"; },
    },
  });
  const out = await reply({ intent: "今天有点累", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  assert.deepEqual(sawTools, []);
});

test("出口清洗：内部判定/出处字段从直答最终文本里消失", async () => {
  const db = makeDb();
  const reply = createReplyService({
    db,
    complete: async () => ({
      text: "今天还有一件事要办（判定：指向我「你」+ 动作「发」+ 时限/交付物「今天」；出处 wecom:c1/1）：把周报发我。",
      toolCalls: [],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  });
  const out = await reply({ intent: "今天还有什么事", maxChars: 500, via: "feishu-ws" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.ok(!out.reply.includes("判定："), out.reply);
  assert.ok(!out.reply.includes("出处"), out.reply);
  assert.ok(!out.reply.includes("wecom:"), out.reply);
  assert.ok(out.reply.includes("把周报发我"), out.reply);
});

// ── 同轮多工具并发 + 可观测字段（tool_rounds / tool_ms） ─────────────────────

test("同轮多工具并发：两个各 200ms 的只读工具总耗时明显小于串行，且回喂顺序不变", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "a", name: "query_schedule", arguments: '{"k":"a"}' },
        { id: "b", name: "query_email", arguments: '{"k":"b"}' },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "两个都查到了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
    return turns[i++]!;
  };
  const starts: Record<string, number> = {};
  const reply = createReplyService({
    db,
    complete,
    toolRunner: {
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_email" } },
      ],
      async run(name) {
        starts[name] = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return name === "query_schedule" ? "日程结果" : "邮箱结果";
      },
    },
  });
  const t0 = Date.now();
  const out = await reply({ intent: "查日程和邮箱", maxChars: 500, via: "mcp" });
  const wall = Date.now() - t0;
  assert.equal(out.ok, true);
  assert.ok(wall < 550, `同轮工具应并发（串行约 400ms + 两轮模型调用，实际 ${wall}ms）`);
  assert.ok(
    Math.abs((starts.query_schedule ?? 0) - (starts.query_email ?? 0)) < 150,
    "两个工具应几乎同时发起",
  );
  const msgs = calls[1]?.messages ?? [];
  const assistantIdx = msgs.findIndex((m) => m.role === "assistant");
  assert.ok(assistantIdx >= 0, "assistant 的 tool_calls 先回灌");
  const toolMsgs = msgs.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["a", "b"], "回喂顺序必须与 toolCalls 原顺序一致");
  assert.equal(toolMsgs[0]?.content, "日程结果");
  assert.equal(toolMsgs[1]?.content, "邮箱结果");
  assert.deepEqual(
    msgs.slice(assistantIdx + 1).map((m) => m.role),
    ["tool", "tool"],
    "assistant 之后紧跟两条 tool 消息，顺序不变",
  );
});

test("同轮一个工具抛错只影响自身：另一个结果照常回喂，回答照出", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "bad", name: "query_schedule", arguments: "{}" },
        { id: "good", name: "query_email", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "邮箱查到了，日程没查成。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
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
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_email" } },
      ],
      async run(name) {
        if (name === "query_schedule") throw new Error("boom");
        return "邮箱结果";
      },
    },
  });
  const out = await reply({ intent: "查日程和邮箱", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true, "单个工具抛错不能弄丢回答");
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "邮箱查到了，日程没查成。");
  const toolMsgs = (calls[1]?.messages ?? []).filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["bad", "good"], "顺序不变");
  assert.ok((toolMsgs[0]?.content ?? "").startsWith("工具执行失败：boom"), toolMsgs[0]?.content);
  assert.equal(toolMsgs[1]?.content, "邮箱结果");
});

test("同轮一个工具超时只影响自身：回喂「时间预算用尽」且不等待它自然结束", async () => {
  const db = makeDb();
  let n = 0;
  const calls: Capture["calls"] = [];
  const complete: ModelComplete = async (input) => {
    calls.push(input as unknown as Capture["calls"][number]);
    n += 1;
    if (n === 1) {
      return {
        text: "",
        toolCalls: [
          { id: "slow", name: "query_schedule", arguments: "{}" },
          { id: "fast", name: "query_email", arguments: "{}" },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    }
    return { text: "查到邮箱，日程没查成。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const reply = createReplyService({
    db,
    complete,
    // 假时钟不走：超时计时器用真 setTimeout 掐断挂死的工具，但总预算不被消耗，下一轮模型调用照发。
    now: () => new Date(BASE_CLOCK),
    deadlineMs: 250,
    reserveMs: 1,
    minToolMs: 1,
    minCallMs: 1,
    firstCallTimeoutMs: 250,
    toolRunner: {
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_email" } },
      ],
      run: (name) => (name === "query_schedule" ? new Promise<string>(() => {}) : Promise.resolve("邮箱结果")),
    },
  });
  const t0 = Date.now();
  const out = await reply({ intent: "查日程和邮箱", maxChars: 500, via: "mcp" });
  const wall = Date.now() - t0;
  assert.ok(wall < 900, `不能等挂死的工具自然结束（实际 ${wall}ms）`);
  assert.equal(out.ok, true, "超时只影响该工具，回答照出");
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.reply, "查到邮箱，日程没查成。");
  const toolMsgs = (calls[1]?.messages ?? []).filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["slow", "fast"], "顺序不变");
  assert.ok((toolMsgs[0]?.content ?? "").includes("query_schedule"), toolMsgs[0]?.content);
  assert.ok((toolMsgs[0]?.content ?? "").includes("时间预算用尽"), toolMsgs[0]?.content);
  assert.equal(toolMsgs[1]?.content, "邮箱结果", "另一个工具的结果照常回喂");
});

test("同轮多工具并发后：超长结果仍截断到 3000 字，短结果原样回喂", async () => {
  const db = makeDb();
  const suffix = "…（工具结果过长，已截断）";
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "long", name: "query_schedule", arguments: "{}" },
        { id: "short", name: "query_email", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "都查到了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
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
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_email" } },
      ],
      async run(name) {
        return name === "query_schedule" ? "A".repeat(5000) : "短结果";
      },
    },
  });
  const out = await reply({ intent: "查日程和邮箱", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  const toolMsgs = (calls[1]?.messages ?? []).filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.tool_call_id), ["long", "short"]);
  assert.equal(toolMsgs[0]?.content.length, 3000 + suffix.length);
  assert.ok((toolMsgs[0]?.content ?? "").startsWith("A".repeat(3000)));
  assert.ok((toolMsgs[0]?.content ?? "").endsWith(suffix));
  assert.equal(toolMsgs[1]?.content, "短结果");
});

test("reply_answered 记 tool_rounds 与 tool_ms，旧字段仍在", async () => {
  const db = makeDb();
  const turns: ModelTurn[] = [
    {
      text: "",
      toolCalls: [
        { id: "a", name: "query_schedule", arguments: "{}" },
        { id: "b", name: "query_email", arguments: "{}" },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    {
      text: "",
      toolCalls: [{ id: "c", name: "query_schedule", arguments: "{}" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    { text: "查完了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let i = 0;
  const reply = createReplyService({
    db,
    complete: async () => turns[i++]!,
    toolRunner: {
      tools: [
        { type: "function", function: { name: "query_schedule" } },
        { type: "function", function: { name: "query_email" } },
      ],
      run: async () => "ok",
    },
  });
  const out = await reply({ intent: "查一下", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  const events = db
    .prepare("SELECT payload_json FROM events WHERE type = 'reply_answered' ORDER BY seq DESC LIMIT 1")
    .all() as Array<{ payload_json: string }>;
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
  assert.equal(payload.tool_rounds, 2, "两轮工具往返");
  assert.equal(payload.tool_calls, 3, "三次工具调用的总数");
  assert.ok(Array.isArray(payload.tool_ms), "tool_ms 是数组");
  const toolMs = payload.tool_ms as unknown[];
  assert.equal(toolMs.length, 3, "每轮每次工具一次耗时（按调用顺序）");
  for (const v of toolMs) {
    assert.equal(typeof v, "number");
    assert.ok(Number.isFinite(v) && (v as number) >= 0);
  }
  assert.equal(payload.via, "mcp", "旧字段不变");
  assert.equal(typeof payload.usage_missing, "boolean");
  assert.equal(typeof payload.chars, "number");
  assert.equal(typeof payload.elapsed_ms, "number");
});

test("reply_answered：没调工具时 tool_rounds=0、tool_ms=[]", async () => {
  const db = makeDb();
  const reply = createReplyService({
    db,
    complete: async () => ({ text: "好。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } }),
  });
  const out = await reply({ intent: "问一句", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  const events = db
    .prepare("SELECT payload_json FROM events WHERE type = 'reply_answered' ORDER BY seq DESC LIMIT 1")
    .all() as Array<{ payload_json: string }>;
  const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
  assert.equal(payload.tool_rounds, 0);
  assert.equal(payload.tool_calls, 0);
  assert.deepEqual(payload.tool_ms, []);
});

test("reply_answered：20 个并发工具调用只留 16 个 tool_ms，tool_calls 记总数 20", async () => {
  const db = makeDb();
  const toolCalls = Array.from({ length: 20 }, (_, i) => ({
    id: `c${i}`,
    name: "query_schedule",
    arguments: "{}",
  }));
  let calls = 0;
  const reply = createReplyService({
    db,
    complete: async () => {
      calls += 1;
      return calls === 1
        ? { text: "", toolCalls, usage: { input_tokens: 1, output_tokens: 1 } }
        : { text: "都查了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => "ok",
    },
  });
  const out = await reply({ intent: "查一下", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  const events = db
    .prepare("SELECT payload_json FROM events WHERE type = 'reply_answered' ORDER BY seq DESC LIMIT 1")
    .all() as Array<{ payload_json: string }>;
  const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
  assert.equal(payload.tool_rounds, 1);
  assert.equal(payload.tool_calls, 20, "总调用数要如实记录，不能因 tool_ms 截断而丢失");
  assert.equal((payload.tool_ms as unknown[]).length, 16, "tool_ms 轻量上限 16 项");
});

test("reply_answered：预算用尽没执行工具的轮不算 tool_rounds，tool_calls 照实记", async () => {
  const db = makeDb();
  let now = Date.parse("2026-12-19T00:00:00Z");
  let calls = 0;
  let ran = 0;
  const reply = createReplyService({
    db,
    now: () => new Date(now),
    deadlineMs: 1000,
    reserveMs: 0,
    minCallMs: 100,
    minToolMs: 900,
    complete: async () => {
      calls += 1;
      if (calls === 1) {
        now += 850; // 首调耗时后只剩 150ms，不够工具最小段 900ms
        return {
          text: "",
          toolCalls: [{ id: "a", name: "query_schedule", arguments: "{}" }],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      }
      return { text: "预算不够，没查成。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
    },
    toolRunner: {
      tools: [{ type: "function", function: { name: "query_schedule" } }],
      run: async () => {
        ran += 1;
        return "ok";
      },
    },
  });
  const out = await reply({ intent: "查一下日程", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true, out.ok ? "" : out.message);
  assert.equal(ran, 0, "预算尾段不发起工具");
  const events = db
    .prepare("SELECT payload_json FROM events WHERE type = 'reply_answered' ORDER BY seq DESC LIMIT 1")
    .all() as Array<{ payload_json: string }>;
  const payload = JSON.parse(events[0]!.payload_json) as Record<string, unknown>;
  assert.equal(payload.tool_rounds, 0, "空轮（工具没实际执行）不计 tool_rounds");
  assert.equal(payload.tool_calls, 1, "模型请求的工具调用数照实记");
});

test("天气路由：挂了 query_weather 时提示词第 4.1 条教模型调它而不是 query_web/建任务；没挂不出现", () => {
  const withWeather = buildReplySystemPrompt(["query_weather", "query_web"]);
  const line = withWeather.split("\n").find((l) => l.startsWith("4.1) "));
  assert.ok(line !== undefined, "挂上 query_weather 时提示词要有 4.1 天气路由");
  assert.ok(line!.includes("query_weather"), line!);
  assert.ok(line!.includes("不要调 query_web"), line!);
  assert.ok(line!.includes("不要当成要办的事建任务"), line!);
  assert.ok(withWeather.includes("query_weather（"), "第 4 条也要列天气工具的能力");
  const without = buildReplySystemPrompt(["query_schedule"]);
  assert.ok(!without.includes("4.1)"), "没挂天气工具时不多出 4.1 条");
  // 天气句不算闲聊：仍交给模型调工具。
  assert.ok(withWeather.includes("规矩："));
  assert.ok(REPLY_DATA_HINT_RE.test("北京外边多少度"), "多少度要算数据查询，不能当闲聊");
  assert.ok(REPLY_DATA_HINT_RE.test("明天会下雨吗"), "下雨要算数据查询");
});

test("语音提示词收紧：最多两句/80 字、工具失败直说、不复述规则或报错原文", () => {
  assert.ok(VOICE_REPLY_HINT.includes("最多两句"));
  assert.ok(VOICE_REPLY_HINT.includes("80 字"));
  assert.ok(VOICE_REPLY_HINT.includes("没查成") || VOICE_REPLY_HINT.includes("没查到"));
  assert.ok(VOICE_REPLY_HINT.includes("报错原文"));
  assert.ok(VOICE_REPLY_HINT.includes("不复述"));
});

test("语音通道短提示词（2026-12-20 提速）：比文字版明显更短，核心规则仍在；非语音不受影响", () => {
  const names = REPLY_QUERY_TOOLS.map((t) => t.name);
  const voice = buildVoiceReplySystemPrompt(names);
  const text = buildReplySystemPrompt(names);
  assert.ok(voice.length < text.length * 0.6, `语音提示词应明显更短：语音 ${voice.length}，文字 ${text.length}`);
  assert.ok(voice.length <= 800, `语音提示词应压到 800 字以内，实际 ${voice.length}`);
  assert.ok(voice.includes("【要办】"), "保留【要办】打回规则");
  assert.ok(voice.includes("query_weather"), "保留天气走 query_weather 规则");
  assert.ok(voice.includes("query_web"), "保留资料走 query_web 规则");
  assert.ok(voice.includes("80 字"), "保留长度限制");
  // 没挂天气/网页工具时不多出对应规则。
  const noWeather = buildVoiceReplySystemPrompt(["query_schedule"]);
  assert.ok(!noWeather.includes("query_weather"));
  assert.ok(!noWeather.includes("query_web"));
  // 非语音通道（buildReplySystemPrompt）逐字不变：仍有长版规矩。
  assert.ok(text.includes("规矩："));
  assert.ok(text.includes("4.1) "));
  assert.ok(!text.includes(VOICE_REPLY_HINT), "文字通道不追加语音提示");
});

test("语音通道参数：80 字 / 512 tokens；非语音不传 maxTokens", () => {
  assert.equal(VOICE_REPLY_MAX_CHARS, 80);
  assert.equal(VOICE_REPLY_MAX_TOKENS, 512);
});

test("语音通道：系统提示词走短版；记忆截到 VOICE_MEMORY_MAX_CHARS；上文预算缩小；非语音不变", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
  const memory = "\n\n## 用户档案（稳定信息）\n" + Array.from({ length: 20 }, (_, i) => `- 偏好${i}：${"很长的记忆内容".repeat(3)}`).join("\n");
  const reply = createReplyService({ db, complete: cap.complete, memoryProvider: () => memory });
  await reply({ intent: "问一句", context: "上".repeat(3000), maxChars: 500, via: "opensky" });
  const sys = cap.calls[0]?.messages[0]?.content ?? "";
  assert.ok(sys.includes("语音对话"), "语音通道用短版提示词");
  assert.ok(!sys.includes("规矩："), "语音通道不再带长版规矩段");
  assert.ok(sys.length <= 800 + VOICE_MEMORY_MAX_CHARS + 120, `语音系统提示词过长：${sys.length}`);
  const memPart = sys.split("\n\n")[1] ?? "";
  assert.ok(memPart.length <= VOICE_MEMORY_MAX_CHARS + 30, `语音记忆注入应截到 ${VOICE_MEMORY_MAX_CHARS} 字以内：${memPart.length}`);
  const user = cap.calls[0]?.messages[1]?.content ?? "";
  const after = user.split("上文：\n")[1] ?? "";
  assert.ok(after.length <= VOICE_MAX_CONTEXT_CHARS, `语音上文不超 ${VOICE_MAX_CONTEXT_CHARS} 字：${after.length}`);

  // 非语音（web）：长版提示词 + 记忆不截 + 4000 字上文预算。
  const capText = fakeComplete(async () => ({ text: "好。", toolCalls: [] }));
  const replyText = createReplyService({ db, complete: capText.complete, memoryProvider: () => memory });
  await replyText({ intent: "问一句", context: "上".repeat(5000), maxChars: 500, via: "web" });
  const sysText = capText.calls[0]?.messages[0]?.content ?? "";
  assert.ok(sysText.includes("规矩："), "非语音通道仍用长版提示词");
  assert.ok(!sysText.includes(VOICE_REPLY_HINT), "非语音不追加语音提示");
  assert.ok(sysText.length > 800 + memory.length, "非语音记忆不截");
  const userText = capText.calls[0]?.messages[1]?.content ?? "";
  assert.equal((userText.split("上文：\n")[1] ?? "").length, 4000 - memory.trim().length, "非语音上文预算仍是 4000 - 记忆");
});

test("语音通道：闲聊不挂工具（你好 → tools 空），查询句（北京外边多少度）仍挂工具", async () => {
  const db = makeDb();
  const runner: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_weather" } }, { type: "function", function: { name: "query_web" } }],
    async run() { return "晴 5 度"; },
  };
  const seen: unknown[][] = [];
  const complete: ModelComplete = async ({ tools }) => {
    seen.push(tools);
    return { text: "在的。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const reply = createReplyService({ db, complete, toolRunner: runner });
  await reply({ intent: "你好", maxChars: 500, via: "xiaozhi" });
  assert.deepEqual(seen[0], [], "语音闲聊不挂工具");
  await reply({ intent: "北京外边多少度", maxChars: 500, via: "xiaozhi" });
  assert.equal((seen[1] ?? []).length, 2, "天气查询仍挂工具");
});

test("语音提示词允许【要办】打回：不禁止【要办】，只禁止念「好，我去办：」回执前缀；建任务判定与清洗仍生效", () => {
  assert.ok(VOICE_REPLY_HINT.includes("【要办】"), "语音提示词要教模型用【要办】表达动手意图");
  assert.ok(VOICE_REPLY_HINT.includes("最开头"), "要说明【要办】放在最开头");
  assert.ok(!/不要念[^；。]*【要办】/.test(VOICE_REPLY_HINT), "不能再禁止【要办】标记");
  assert.ok(VOICE_REPLY_HINT.includes("好，我去办："), "仍禁止念回执前缀");
  assert.equal(isTaskHandoffReply("【要办】打开电视"), true);
  assert.equal(cleanVoiceReply("【要办】打开电视。"), "打开电视。");
  assert.equal(cleanVoiceReply("好的，我去办：打开电视。"), "打开电视。");
  assert.equal(cleanVoiceReply("【要办】"), VOICE_HANDOFF_CONFIRM);
});

test("语音出口清洗：括号失败串换没查到/去重、去 emoji、超长句界截断", () => {
  const cleaned = cleanVoiceReply("我来看一下（查询失败：读取会话列表失败）。😀");
  assert.ok(!cleaned.includes("查询失败"));
  assert.ok(cleaned.includes("没查到"));
  assert.ok(!cleaned.includes("😀"));
  assert.equal(cleanVoiceReply("微信这边没查成（查询失败：读取会话列表失败）。"), "微信这边没查成。");
  assert.equal(cleanVoiceReply("好的😀"), "好的");
  const long = "第一句话说完了。".repeat(30);
  const truncated = truncateVoiceReply(long, 180);
  assert.ok(truncated.length <= 180, `长度 ${truncated.length}`);
  assert.ok(truncated.endsWith("先说到这。"));
  assert.ok(truncated.startsWith("第一句话说完了。"));
  assert.ok(!truncated.slice(0, -"先说到这。".length).match(/[^。]$/), "在句号处截断");
});

test("语音出口清洗：交接前缀去掉、保留内容；纯交接句给短确认；不误伤正常句子", () => {
  // 有实质内容：剥掉交接前缀和【要办】标记，保留内容。
  assert.equal(cleanVoiceReply("好，我去办：打开电视。"), "打开电视。");
  assert.equal(cleanVoiceReply("【要办】好，我去办：把桌面整理一下。"), "把桌面整理一下。");
  assert.equal(cleanVoiceReply("好的，我去办：查一下日程。"), "查一下日程。");
  assert.equal(cleanVoiceReply("我这就去办：发邮件给老板。"), "发邮件给老板。");
  // 纯交接句（去掉前缀没内容）：给一句自然短确认，不念半截前缀。
  assert.equal(cleanVoiceReply("好的，我去办："), VOICE_HANDOFF_CONFIRM);
  assert.equal(cleanVoiceReply("我去办："), VOICE_HANDOFF_CONFIRM);
  assert.equal(cleanVoiceReply("我这就去办："), VOICE_HANDOFF_CONFIRM);
  assert.equal(cleanVoiceReply("交给我办："), VOICE_HANDOFF_CONFIRM);
  assert.equal(cleanVoiceReply("【要办】"), VOICE_HANDOFF_CONFIRM);
  assert.equal(cleanVoiceReply("好的，我去安排。"), VOICE_HANDOFF_CONFIRM);
  // 正常句子不动。
  assert.equal(cleanVoiceReply("我去看看屏幕。"), "我去看看屏幕。");
  assert.equal(cleanVoiceReply("邮箱里有 2 封重要邮件。"), "邮箱里有 2 封重要邮件。");
});

test("【要办】兜底：最开头/前 10 字短说明识别，否定引用跨句不误判", () => {
  assert.equal(isTaskHandoffReply("【要办】去做"), true);
  assert.equal(isTaskHandoffReply("  好的，【要办】去做"), true);
  assert.equal(isTaskHandoffReply("嗯，【要办】整理桌面"), true);
  assert.equal(isTaskHandoffReply("好的！【要办】整理桌面"), true);
  assert.equal(isTaskHandoffReply("这段不用【要办】，我直接答。"), false);
  assert.equal(isTaskHandoffReply("规则里说最开头是【要办】。"), false);
  assert.equal(isTaskHandoffReply("我先说结论。好，【要办】是协议词。"), false);
  assert.equal(isTaskHandoffReply("比如【要办】后面要写清楚。"), false);
});


test("语音通道单次调用传 VOICE_REPLY_MAX_TOKENS；文字通道不传 maxTokens", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: "好。",
    toolCalls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const reply = createReplyService({ db, complete: cap.complete });
  await reply({ intent: "你好", maxChars: 180, via: "opensky" });
  assert.equal(
    (cap.calls[0] as unknown as { maxTokens?: number })?.maxTokens,
    VOICE_REPLY_MAX_TOKENS,
    "语音通道要走短输出上限",
  );
  const capText = fakeComplete(async () => ({
    text: "好。",
    toolCalls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const replyText = createReplyService({ db, complete: capText.complete });
  await replyText({ intent: "你好", maxChars: 500, via: "mcp" });
  assert.equal((capText.calls[0] as unknown as { maxTokens?: number })?.maxTokens, undefined);
});

test("voiceMaxTokens 可覆盖默认值", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: "好。",
    toolCalls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const reply = createReplyService({ db, complete: cap.complete, voiceMaxTokens: 256 });
  await reply({ intent: "你好", maxChars: 180, via: "xiaozhi" });
  assert.equal((cap.calls[0] as unknown as { maxTokens?: number })?.maxTokens, 256);
});

test("deps.model 会写进 outcome 与 spend_ledger", async () => {
  const db = makeDb();
  const cap = fakeComplete(async () => ({
    text: "好。",
    toolCalls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  const reply = createReplyService({ db, complete: cap.complete, model: "agnes-2.5-flash" });
  const out = await reply({ intent: "你好", maxChars: 500, via: "mcp" });
  assert.equal(out.ok, true);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(out.model, "agnes-2.5-flash");
  const spend = db.prepare("SELECT model FROM spend_ledger").all() as Array<{ model: string }>;
  assert.equal(spend[0]?.model, "agnes-2.5-flash");
});
