/**
 * src/bridge/messages-routes.test.ts —— 大脑统一消息入口 `POST /dot/bridge/v1/messages` 的验收。
 *
 * 走桥路由 handler 的 HTTP seam（进程内起 127.0.0.1:0，不连外网），
 * 临时账本 + 临时配置文件/触发器/记忆/个性化/状态文件，注入假 reply。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createTask,
  listTasks,
  migrate,
  openLedger,
  type LedgerDb,
} from "../ledger/index.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler, type BridgeRouteDeps } from "./index.ts";
import { VOICE_TASK_ACK_TEXT } from "./message-entry-types.ts";
import { conversationContextForTask, getSharedConversationStore } from "../conversation/index.ts";
import { type ReplyFn, type ReplyInput } from "../reply/index.ts";

const TOKEN = "messages-route-test-token-0123456789";

interface Harness {
  db: LedgerDb;
  dir: string;
  url: string;
  replyCalls: ReplyInput[];
  configPath: string;
  triggersPath: string;
  memoryPath: string;
  conversationPath: string;
  cleanup: () => Promise<void>;
}

type Reply = ReplyFn;

function okReply(text: string): Reply {
  return async () => ({
    ok: true,
    reply: text,
    model: "test-model",
    usage: { input_tokens: 10, output_tokens: 5 },
    spend_id: "spend_test",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  });
}

function failedReply(fields: { failedSources?: string[]; attemptedSources?: string[] } = {}): Reply {
  return async () => ({
    ok: false,
    error: "model_failed",
    message: "回答不了：模型池回了 HTTP 502。",
    status: 502,
    elapsed_ms: 1,
    ...(fields.failedSources === undefined ? {} : { failed_sources: fields.failedSources }),
    ...(fields.attemptedSources === undefined ? {} : { attempted_sources: fields.attemptedSources }),
  });
}

async function startHarness(
  reply: Reply = okReply("好的。"),
  opts: { now?: () => Date; profile?: Record<string, unknown> } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-messages-routes-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);

  const configPath = join(dir, "config.json");
  const triggersPath = join(dir, "triggers.json");
  const sentinelPath = join(dir, "sentinel.json");
  const memoryPath = join(dir, "memory.jsonl");
  const profilePath = join(dir, "profile.json");
  const keepPath = join(dir, "keep.json");
  const messagesStatePath = join(dir, "state", "messages.json");
  const conversationPath = join(dir, "state", "conversation.json");
  if (opts.profile !== undefined) writeFileSync(profilePath, JSON.stringify(opts.profile), "utf8");

  writeFileSync(configPath, JSON.stringify({ approvals: { auto_approve_max_tier: 0 } }), "utf8");
  writeFileSync(
    triggersPath,
    JSON.stringify(
      [
        {
          id: "trg_test_1",
          name: "每日体检",
          type: "schedule",
          enabled: true,
          condition: { everyMinutes: 60 },
          taskTemplate: "检查一遍系统",
          cooldownSec: 3600,
        },
      ],
      null,
      2,
    ),
    "utf8",
  );

  const replyCalls: ReplyInput[] = [];
  const trackedReply: ReplyFn = async (input) => {
    replyCalls.push(input);
    return reply(input);
  };

  const deps: BridgeRouteDeps & { messagesStatePath: string } = {
    db,
    token: TOKEN,
    keepPath,
    minFreeMb: 0,
    configPath,
    triggersPath,
    sentinelPath,
    memoryPath,
    profilePath,
    messagesStatePath,
    conversationPath,
    reply: trackedReply,
    ...(opts.now === undefined ? {} : { now: opts.now }),
  };
  const handler = createBridgeRouteHandler(deps as BridgeRouteDeps);
  const server: Server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not_mine" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");

  return {
    db,
    dir,
    url: `http://127.0.0.1:${addr.port}`,
    replyCalls,
    configPath,
    triggersPath,
    memoryPath,
    conversationPath,
    cleanup: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch {
        // 已关就算了。
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function sendMessage(
  h: Harness,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${h.url}${BRIDGE_ROUTE_BASE}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({
      channel: "feishu",
      session_id: "sess_1",
      user_id: "user_1",
      ...body,
    }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
}

test("统一消息入口：同一 message_id 两次调用只处理一次，返回同一结果", async () => {
  const h = await startHarness(okReply("明天晴。"));
  try {
    const first = await sendMessage(h, { message_id: "om_same_1", text: "明天天气怎么样" });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.kind, "answer");
    assert.equal(first.json.text, "明天晴。");
    assert.equal(h.replyCalls.length, 1);

    const second = await sendMessage(h, { message_id: "om_same_1", text: "明天天气怎么样" });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json, first.json, "重复投递返回同一结果");
    assert.equal(h.replyCalls.length, 1, "同一 message_id 不重复调用直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：设置/状态命令不建任务，解析与文案迁入大脑", async () => {
  const h = await startHarness();
  try {
    const triggers = await sendMessage(h, { message_id: "om_cmd_1", text: "触发器" });
    assert.equal(triggers.status, 200);
    assert.equal(triggers.json.kind, "command");
    assert.match(triggers.json.text, /每日体检/);
    assert.match(triggers.json.text, /每 1 小时/);

    const paused = await sendMessage(h, { message_id: "om_cmd_2", text: "暂停触发器 每日体检" });
    assert.equal(paused.json.kind, "command");
    assert.match(paused.json.text, /每日体检 已暂停/);
    const triggersFile = JSON.parse(readFileSync(h.triggersPath, "utf8")) as Array<{ enabled: boolean }>;
    assert.equal(triggersFile[0]?.enabled, false);

    const autoApprove = await sendMessage(h, { message_id: "om_cmd_3", text: "自动同意调到 2" });
    assert.equal(autoApprove.json.kind, "command");
    assert.match(autoApprove.json.text, /自动同意开到 2 档/);
    const config = JSON.parse(readFileSync(h.configPath, "utf8")) as { approvals?: { auto_approve_max_tier?: number } };
    assert.equal(config.approvals?.auto_approve_max_tier, 2);

    const remember = await sendMessage(h, { message_id: "om_cmd_4", text: "记住我喜欢喝咖啡" });
    assert.equal(remember.json.kind, "command");
    assert.match(remember.json.text, /好，记住了：我喜欢喝咖啡。/);
    assert.match(readFileSync(h.memoryPath, "utf8"), /我喜欢喝咖啡/);

    const callMe = await sendMessage(h, { message_id: "om_cmd_5", text: "以后叫我小明" });
    assert.equal(callMe.json.kind, "command");
    assert.match(callMe.json.text, /以后叫你小明/);
    assert.match(readFileSync(h.memoryPath, "utf8"), /用户希望被称为「小明」/);

    const cost = await sendMessage(h, { message_id: "om_cmd_6", text: "成本" });
    assert.equal(cost.json.kind, "command");
    assert.match(cost.json.text, /最近 7 天共花/);

    const dataClasses = await sendMessage(h, { message_id: "om_cmd_7", text: "数据开关" });
    assert.equal(dataClasses.json.kind, "command");
    assert.match(dataClasses.json.text, /敏感数据开关/);

    assert.equal(h.replyCalls.length, 0, "设置命令不进直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "设置命令不建任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：说「停」叫停所有在跑/在等的任务，不建新任务、不调直答", async () => {
  const h = await startHarness();
  try {
    const running = createTask(h.db, { intent: "整理桌面文件", declared: {}, source: "dsbot", state: "running" });
    const queued = createTask(h.db, { intent: "写周报", declared: {}, source: "dsbot", state: "queued" });
    const paused = createTask(h.db, { intent: "等人补文件", declared: {}, source: "dsbot", state: "paused" });
    const done = createTask(h.db, { intent: "已经做完的事", declared: {}, source: "dsbot", state: "done" });
    const res = await sendMessage(h, { message_id: "om_stop_1", text: "停", channel: "phone" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "command");
    assert.match(res.json.text, /已叫停 3 件任务/);
    const stateOf = (task: { id: string }): string =>
      String((h.db.prepare("SELECT state FROM tasks WHERE id = ?").get(task.id) as { state?: string } | undefined)?.state ?? "");
    assert.equal(stateOf(running), "cancelled");
    assert.equal(stateOf(queued), "cancelled");
    assert.equal(stateOf(paused), "cancelled");
    assert.equal(stateOf(done), "done", "终态任务不动");
    assert.equal(h.replyCalls.length, 0, "叫停不走直答");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：状态类秒回读账本，不建任务、不调直答", async () => {
  const h = await startHarness();
  try {
    const task = createTask(h.db, {
      intent: "把桌面截图按月份归档",
      declared: {},
      source: "dsbot",
      state: "running",
    });
    const res = await sendMessage(h, { message_id: "om_status_1", text: "现在有哪些还没做完" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "answer");
    assert.match(res.json.text, /正在办 1 件/);
    assert.match(res.json.text, /把桌面截图按月份归档/);
    assert.ok(!res.json.text.includes(task.id), "text 不能出现 32 位内部任务 id");
    assert.ok(!/task_[0-9a-f]{32}/.test(res.json.text));
    assert.equal(h.replyCalls.length, 0, "状态秒回不走直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1, "状态秒回不建新任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：直答回【要办】才建任务，受理回执整条删除", async () => {
  const h = await startHarness(okReply("【要办】帮你把桌面截图归档"));
  try {
    const res = await sendMessage(h, { message_id: "om_task_1", text: "帮我把桌面截图按月份归档？" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "task");
    assert.ok(typeof res.json.task_id === "string" && res.json.task_id.startsWith("task_"));
    assert.ok(!res.json.text.includes(res.json.task_id), "回执不含 32 位内部任务 id");
    assert.ok(!/task_[0-9a-f]{32}/.test(res.json.text));
    assert.equal(res.json.text, "", "受理回执整条删除，不再同步回模板话");
    assert.ok(!/[？?。！!，,；;：:]{2,}/.test(res.json.text), `回执不能有重复标点：${res.json.text}`);
    assert.equal(res.json.text.split("\n").length, 1, "只返回一条文本");
    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.intent, "帮我把桌面截图按月份归档？");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：直答失败只返回一条文本，不建任务", async () => {
  const h = await startHarness(failedReply({ failedSources: ["邮箱"], attemptedSources: ["邮箱"] }));
  try {
    const res = await sendMessage(h, { message_id: "om_fail_1", text: "邮箱里有什么重要邮件" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "answer");
    assert.match(res.json.text, /这次查询没成功，所以没有可靠结果；我没有另外建任务/);
    assert.match(res.json.text, /没查成的是：邮箱/);
    assert.ok(!res.json.text.includes("好，我去办"), "不能出现第二条回执");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "直答失败不建任务");
    assert.equal(h.replyCalls.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：直答上下文带共享近期对话，跨轮续得上且跨入口共享", async () => {
  const answers = ["第一答", "第二答", "别人的答"];
  let index = 0;
  const varyingReply: Reply = async () => {
    const reply = answers[index] ?? "兜底答";
    index += 1;
    return {
      ok: true,
      reply,
      model: "test-model",
      usage: { input_tokens: 10, output_tokens: 5 },
      spend_id: "spend_test",
      event_seq: 1,
      elapsed_ms: 1,
      truncated: false,
    };
  };
  const h = await startHarness(varyingReply);
  try {
    const first = await sendMessage(h, { message_id: "om_conv_1", text: "第一句" });
    assert.equal(first.json.text, "第一答");
    assert.equal(h.replyCalls[0]?.context?.includes("最近几轮对话"), false, "第一轮没有历史");

    const second = await sendMessage(h, { message_id: "om_conv_2", text: "第二句" });
    assert.equal(second.json.text, "第二答");
    const ctx = h.replyCalls[1]?.context ?? "";
    assert.ok(ctx.includes("问：第一句"), "直答上下文要看得到上一轮用户原话");
    assert.ok(ctx.includes("答：第一答"), "直答上下文要看得到上一轮回答");

    // 2026-12-24 起所有入口共享同一份近期对话：另一个用户/入口也带着前面的对话。
    const other = await sendMessage(h, {
      message_id: "om_conv_3",
      user_id: "user_2",
      session_id: "sess_2",
      text: "别人问",
    });
    assert.equal(other.json.text, "别人的答");
    const otherCtx = h.replyCalls[2]?.context ?? "";
    assert.ok(otherCtx.includes("第一句"), "不同用户/入口也要看到前面的对话");

    // 共享对话落在大脑状态文件里，按用户聚合。
    const saved = JSON.parse(readFileSync(join(h.dir, "state", "conversation.json"), "utf8")) as {
      users?: Array<{ userId: string; turns: Array<{ user: string; reply: string }> }>;
    };
    const users = saved.users ?? [];
    const shared = users.find((u) => u.userId === "shared");
    assert.ok(shared !== undefined, "共享桶 shared 要落盘");
    assert.equal(shared.turns.length, 3);
    assert.equal(shared.turns[0]?.user, "第一句");
    assert.equal(shared.turns[2]?.user, "别人问");
  } finally {
    await h.cleanup();
  }
});

test("所有入口共享近期对话：channel/endpoint_id/conversation_id 不同也能续上上下文", async () => {
  const h = await startHarness(okReply("答"));
  try {
    await sendMessage(h, {
      message_id: "om_ep_1", channel: "opensky", endpoint_id: "opensky-a", conversation_id: "voice-main",
      user_id: "desktop", session_id: "opensky-a", text: "电脑A第一句",
    });
    await sendMessage(h, {
      message_id: "om_ep_2", channel: "opensky", endpoint_id: "opensky-b", conversation_id: "voice-main",
      user_id: "desktop", session_id: "opensky-b", text: "电脑B第一句",
    });
    assert.ok(h.replyCalls[1]?.context?.includes("电脑A第一句"), "不同端点也共享同一份近期对话");

    await sendMessage(h, {
      message_id: "om_ep_3", channel: "phone", endpoint_id: "ios-stardive-1", conversation_id: "main",
      user_id: "ios", session_id: "phone-1", text: "手机问一句",
    });
    const phoneCtx = h.replyCalls[2]?.context ?? "";
    assert.ok(phoneCtx.includes("问：电脑A第一句"), "手机端看得到电脑端说过的话");
    assert.ok(phoneCtx.includes("问：电脑B第一句"), "手机端看得到另一台电脑说过的话");

    await sendMessage(h, {
      message_id: "om_ep_4", channel: "feishu", user_id: "ou_user_1", session_id: "oc_chat_1", text: "飞书问一句",
    });
    const feishuCtx = h.replyCalls[3]?.context ?? "";
    assert.ok(feishuCtx.includes("问：手机问一句"), "飞书端看得到手机端说过的话");

    const saved = JSON.parse(readFileSync(h.conversationPath, "utf8")) as {
      users?: Array<{ userId: string; turns: Array<{ user: string; reply: string }> }>;
    };
    const shared = saved.users?.find((u) => u.userId === "shared");
    assert.ok(shared !== undefined, "落盘键应为共享键 shared");
    assert.equal(shared.turns.some((t) => t.user === "手机问一句"), true);
    assert.equal(saved.users?.length, 1, "只写共享桶，不再分桶");
  } finally {
    await h.cleanup();
  }
});

test("语音建任务 source_ref 带端点身份，任务侧读共享近期对话", async () => {
  const h = await startHarness(okReply("先前回答"));
  try {
    const first = await sendMessage(h, {
      message_id: "om_ep_task_1", channel: "opensky", endpoint_id: "opensky-a", conversation_id: "voice-main",
      voice_session_id: "vs_1", voice_delivery: "inbox", user_id: "desktop", text: "邮箱里有什么重要邮件",
    });
    assert.equal(first.json.kind, "answer");
    const taskRes = await sendMessage(h, {
      message_id: "om_ep_task_2", channel: "opensky", endpoint_id: "opensky-a", conversation_id: "voice-main",
      voice_session_id: "vs_1", voice_delivery: "inbox", user_id: "desktop", text: "帮我发邮件给老板",
    });
    assert.equal(taskRes.json.kind, "task");
    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 1);
    const sourceRef = JSON.parse(tasks[0]?.source_ref ?? "null") as Record<string, unknown>;
    assert.equal(sourceRef.channel, "opensky");
    assert.equal(sourceRef.endpoint_id, "opensky-a");
    assert.equal(sourceRef.conversation_id, "voice-main");
    assert.equal(sourceRef.voice_session_id, "vs_1");
    assert.equal(sourceRef.voice_delivery, "inbox");
    assert.equal(sourceRef.user_id, "desktop");
    assert.equal(h.replyCalls.length, 1, "动作类直接建任务，不额外调直答");
    const taskContext = conversationContextForTask(tasks[0]?.source_ref ?? null, {
      path: h.conversationPath,
      env: { ...process.env, DOT_CONVERSATION_FILE: h.conversationPath },
    });
    assert.ok(taskContext.includes("问：邮箱里有什么重要邮件"), "任务侧读得到共享近期对话");
    assert.ok(taskContext.includes("答：先前回答"));
  } finally {
    await h.cleanup();
  }
});

test("语音通道（2026-12-20 提速）：直答上下文只带最近 3 轮/600 字，非语音仍带更多", async () => {
  const h = await startHarness(okReply("答"));
  try {
    for (let i = 0; i < 5; i += 1) {
      await sendMessage(h, { message_id: `om_vc_${i}`, user_id: "user_v", session_id: "sess_v", text: `语音问题${i}` });
    }
    await sendMessage(h, { message_id: "om_vc_5", user_id: "user_v", session_id: "sess_v", channel: "xiaozhi", text: "语音问题5" });
    const voiceCtx = h.replyCalls[h.replyCalls.length - 1]?.context ?? "";
    assert.ok(voiceCtx.includes("问：语音问题4"), "语音上文含最近一轮");
    assert.ok(!voiceCtx.includes("问：语音问题0"), "语音上文不带最早的轮次");
    const convPart = voiceCtx.split("最近几轮对话（旧的在前）：\n")[1] ?? "";
    assert.ok(convPart.length <= 600 + 80, `语音近期对话总长受限：${convPart.length}`);
    assert.ok((convPart.match(/问：/g) ?? []).length <= 3, "语音只带最近 3 轮");

    await sendMessage(h, { message_id: "om_vc_6", user_id: "user_v", session_id: "sess_v", channel: "web", text: "文字问题6" });
    const textCtx = h.replyCalls[h.replyCalls.length - 1]?.context ?? "";
    assert.ok(textCtx.includes("问：语音问题0"), "非语音上文仍含更早轮次");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：直答上下文接到近期对话；建任务带用户/会话来源", async () => {
  const h = await startHarness(okReply("【要办】我去办"), {});
  try {
    // 旧飞书历史已迁入、不再读文件；直答上下文来自共享近期对话（直接 append 模拟已有历史）。
    getSharedConversationStore({
      path: h.conversationPath,
      env: { ...process.env, DOT_CONVERSATION_FILE: h.conversationPath },
    }).append("sess_1", "旧问题", "旧回答");
    const taskRes = await sendMessage(h, { message_id: "om_mig_1", text: "帮我把桌面归档？" });
    assert.equal(taskRes.json.kind, "task");
    assert.ok(h.replyCalls[0]?.context?.includes("问：旧问题"), "直答上下文读到近期对话");
    assert.ok(h.replyCalls[0]?.context?.includes("答：旧回答"));

    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 1);
    const sourceRef = JSON.parse(tasks[0]?.source_ref ?? "null") as Record<string, unknown>;
    assert.equal(sourceRef.user_id, "user_1", "建任务带用户键，任务侧可读同一份近期对话");
    assert.equal(sourceRef.session_id, "sess_1");
    // 近期对话在 chatId/session_id 键下：任务侧按 user_id → session_id 回落，能续上。
    const taskContext = conversationContextForTask(tasks[0]?.source_ref ?? null, {
      path: h.conversationPath,
      env: { ...process.env, DOT_CONVERSATION_FILE: h.conversationPath },
    });
    assert.ok(taskContext.includes("问：旧问题"), "任务侧回落读得到近期对话");
    assert.ok(taskContext.includes("答：旧回答"));
  } finally {
    await h.cleanup();
  }
});


test("统一消息入口：动作类请求建任务，不先走直答", async () => {
  const h = await startHarness(okReply("动作类不该走直答"));
  try {
    const res = await sendMessage(h, { message_id: "om_action_1", text: "帮我发邮件给老板" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "task");
    assert.equal(res.json.text, "", "受理回执整条删除");
    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 1, "动作类要建任务");
    assert.equal(tasks[0]?.intent, "帮我发邮件给老板");
    assert.equal(h.replyCalls.length, 0, "动作类不先浪费一次直答");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：查询类请求走直答，不建任务", async () => {
  const h = await startHarness(okReply("邮箱里有 2 封重要邮件。"));
  try {
    const res = await sendMessage(h, { message_id: "om_query_1", text: "邮箱里有什么重要邮件" });
    assert.equal(res.status, 200);
    assert.equal(res.json.kind, "answer");
    assert.equal(res.json.text, "邮箱里有 2 封重要邮件。");
    assert.equal(h.replyCalls.length, 1, "查询类走直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "查询类不建任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：动作类在直答失败或未接入时仍建任务，不只回没查成", async () => {
  const failed = await startHarness(failedReply());
  try {
    const res = await sendMessage(failed, { message_id: "om_action_fail_1", text: "帮我发邮件给老板" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.kind, "task", "直答失败也仍由大脑决定建任务");
    assert.equal(res.json.text, "", "受理回执整条删除");
    assert.equal(res.json.text.includes("没查成"), false, "不能只回没查成");
    assert.equal(listTasks(failed.db, { limit: 10 }).length, 1, "动作类仍建任务");
  } finally {
    await failed.cleanup();
  }
});

test("统一消息入口：直答未接入时动作类仍建任务，查询类回没查成", async () => {
  const h = await startHarness(okReply("不该用"));
  try {
    // 直接构造无 reply 的处理器，走 HTTP 路由入口。
    const noReplyDeps = {
      db: h.db,
      token: TOKEN,
      keepPath: join(h.dir, "keep.json"),
      minFreeMb: 0,
      configPath: join(h.dir, "config.json"),
      triggersPath: join(h.dir, "triggers.json"),
      sentinelPath: join(h.dir, "sentinel.json"),
      memoryPath: join(h.dir, "memory.jsonl"),
      profilePath: join(h.dir, "profile.json"),
      messagesStatePath: join(h.dir, "state", "messages2.json"),
      conversationPath: join(h.dir, "state", "conversation2.json"),
    };
    const handler = createBridgeRouteHandler(noReplyDeps as BridgeRouteDeps);
    const server: Server = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "not_mine" }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr !== null && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const post = async (body: Record<string, unknown>) => {
        const res = await fetch(`${url}${BRIDGE_ROUTE_BASE}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ channel: "feishu", session_id: "sess_1", user_id: "user_1", ...body }),
        });
        return { status: res.status, json: (await res.json()) as Record<string, any> };
      };
      const action = await post({ message_id: "om_noreply_action", text: "帮我发邮件给老板" });
      assert.equal(action.json.kind, "task", "直答未接入时动作类仍建任务");
      assert.equal(action.json.text, "", "受理回执整条删除");
      const query = await post({ message_id: "om_noreply_query", text: "邮箱里有什么重要邮件" });
      assert.equal(query.json.kind, "answer");
      assert.match(query.json.text, /没查成|查询|直答|回答不了/);
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    }
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：入站附件 image_key/file_key 进入直答上下文与任务 source_ref", async () => {
  const h = await startHarness(okReply("看到了这张图。"));
  try {
    const answer = await sendMessage(h, {
      message_id: "om_att_1",
      text: "[图片]",
      attachments: [{ type: "image", image_key: "img_key_1" }],
    });
    assert.equal(answer.json.kind, "answer");
    const ctx = h.replyCalls[0]?.context ?? "";
    assert.match(ctx, /img_key_1/, "直答上下文要拿到 image_key");
  } finally {
    await h.cleanup();
  }

  const taskHarness = await startHarness(okReply("【要办】我去看看文件"));
  try {
    const res = await sendMessage(taskHarness, {
      message_id: "om_att_2",
      text: "[文件] 周报.pdf",
      attachments: [{ type: "file", file_key: "file_key_1", file_name: "周报.pdf" }],
    });
    assert.equal(res.json.kind, "task");
    const tasks = listTasks(taskHarness.db, { limit: 10 });
    assert.equal(tasks.length, 1);
    const sourceRef = JSON.parse(tasks[0]?.source_ref ?? "null") as Record<string, unknown>;
    assert.deepEqual(sourceRef.attachments, [
      { type: "file", file_key: "file_key_1", file_name: "周报.pdf" },
    ]);
  } finally {
    await taskHarness.cleanup();
  }
});

test("统一消息入口（肢体数据闸门）：设备状态不被秒回成任务进度，只读查询不建任务，真动作仍建任务", async () => {
  const h = await startHarness(okReply("本机一切正常。"));
  try {
    // 「本机电脑状态」含「状态」但说的是设备，不能走 statusText 任务进度秒回。
    const computerStatus = await sendMessage(h, { message_id: "om_limb_1", text: "本机电脑状态" });
    assert.equal(computerStatus.json.kind, "answer");
    assert.equal(computerStatus.json.text, "本机一切正常。");
    assert.equal(h.replyCalls.length, 1, "设备状态要交给直答和只读工具");

    // 多肢体同问一句：也不被「状态」秒回、也不被动作词建任务。
    const allLimbs = await sendMessage(h, {
      message_id: "om_limb_2",
      text: "查一下：本机电脑状态、家里电脑的蓝牙和局域网设备、手机状态、ESP32 小智连上没有。",
    });
    assert.equal(allLimbs.json.kind, "answer");
    assert.equal(h.replyCalls.length, 2, "多肢体查询走直答");

    // 「把…蓝牙列表发我」带「发」「发我」，但这是拿数据的只读查询，不建任务。
    const btList = await sendMessage(h, { message_id: "om_limb_3", text: "把家里电脑蓝牙列表发我" });
    assert.equal(btList.json.kind, "answer");
    assert.equal(h.replyCalls.length, 3, "发我设备列表走直答");

    // 「查一下手机最近通知发了什么」里的「发」不是发消息动作。
    const notifications = await sendMessage(h, { message_id: "om_limb_4", text: "查一下手机最近通知发了什么" });
    assert.equal(notifications.json.kind, "answer");
    assert.equal(h.replyCalls.length, 4, "手机通知查询走直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "只读查询都不建任务");

    // 原有写动作不能被放跑：发消息/发邮件仍走建任务。
    const sendWechat = await sendMessage(h, { message_id: "om_limb_5", text: "给张三发微信说晚上好" });
    assert.equal(sendWechat.json.kind, "task", "给张三发微信说晚上好仍建任务");
    const sendMail = await sendMessage(h, { message_id: "om_limb_6", text: "帮我发邮件给老板" });
    assert.equal(sendMail.json.kind, "task", "发邮件仍建任务");
    // 设备写操作（没有查询口吻）也仍建任务：删电脑文件不是只读查询。
    const deleteFile = await sendMessage(h, { message_id: "om_limb_7", text: "帮我删掉电脑上的文件" });
    assert.equal(deleteFile.json.kind, "task", "设备写操作仍建任务");

    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 3, "三条写动作各建一个任务");
    assert.deepEqual(
      tasks.map((t) => t.intent).sort(),
      ["帮我删掉电脑上的文件", "帮我发邮件给老板", "给张三发微信说晚上好"].sort(),
    );
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口（肢体数据闸门）：任务进度秒回不受影响", async () => {
  const h = await startHarness(okReply("不该走直答"));
  try {
    const res = await sendMessage(h, { message_id: "om_limb_status", text: "现在任务进度怎么样" });
    assert.equal(res.json.kind, "answer");
    assert.match(res.json.text, /正在办|最近|没在办|还没有/);
    assert.equal(h.replyCalls.length, 0, "任务进度仍秒回");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：确定性时间/日期/星期问句短路直答，不调模型、不建任务", async () => {
  const fixedNow = new Date(2026, 11, 19, 15, 37, 0);
  const h = await startHarness(okReply("不该走直答"), { now: () => fixedNow });
  try {
    const cases: Array<[string, string]> = [
      ["请问现在几点了", "现在是 2026-12-19 15:37（本地时间）。"],
      ["请问，现在几点", "现在是 2026-12-19 15:37（本地时间）。"],
      ["喂，几点了", "现在是 2026-12-19 15:37（本地时间）。"],
      ["告诉我，今天几号", "今天是 2026-12-19，星期六。"],
      ["现在几点了呢？", "现在是 2026-12-19 15:37（本地时间）。"],
      ["现在几点？", "现在是 2026-12-19 15:37（本地时间）。"],
      ["今天几点", "现在是 2026-12-19 15:37（本地时间）。"],
      ["今天几号", "今天是 2026-12-19，星期六。"],
      ["今天日期", "今天是 2026-12-19，星期六。"],
      ["今天星期几", "今天是星期六。"],
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const [text, expected] = cases[i]!;
      const res = await sendMessage(h, { message_id: `om_fast_time_${i}`, text, channel: "feishu" });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.kind, "answer");
      assert.equal(res.json.text, expected, `${text} 应直接答`);
    }
    assert.equal(h.replyCalls.length, 0, "确定性问句不走模型");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "确定性问句不建任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音通道时间秒回出口语（不读日期括号），覆盖凌晨/早上/中午/下午/晚上", async () => {
  let current = new Date(2026, 11, 19, 15, 37, 0);
  const h = await startHarness(okReply("不该走直答"), { now: () => current });
  try {
    const cases: Array<[Date, string, string]> = [
      [new Date(2026, 11, 19, 15, 37, 0), "xiaozhi", "现在是下午三点三十七。"],
      [new Date(2026, 11, 19, 0, 5, 0), "xiaozhi", "现在是凌晨十二点零五。"],
      [new Date(2026, 11, 19, 6, 30, 0), "opensky", "现在是早上六点三十。"],
      [new Date(2026, 11, 18, 9, 5, 0), "xiaozhi", "现在是上午九点零五。"],
      [new Date(2026, 11, 18, 12, 0, 0), "xiaozhi", "现在是中午十二点。"],
      [new Date(2026, 11, 18, 23, 7, 0), "opensky", "现在是晚上十一点零七。"],
    ];
    for (const [i, [when, channel, expected]] of cases.entries()) {
      current = when;
      const res = await sendMessage(h, { message_id: `om_voice_time_${i}`, text: "现在几点了", channel });
      assert.equal(res.json.kind, "answer");
      assert.equal(res.json.text, expected, `${channel} ${when.toString()} 应口语化`);
      assert.ok(!res.json.text.includes("（"), "语音不出现括号");
      assert.ok(!res.json.text.includes("-"), "语音不读日期");
    }
    // 同一时刻非语音仍保留原日期时间格式。
    current = new Date(2026, 11, 19, 15, 37, 0);
    const text = await sendMessage(h, { message_id: "om_voice_time_text", text: "现在几点", channel: "feishu" });
    assert.equal(text.json.text, "现在是 2026-12-19 15:37（本地时间）。");
    assert.equal(h.replyCalls.length, 0);
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：身份问句短路直答并带 persona 称呼（明确 Charlie 同源），不调模型", async () => {
  const h = await startHarness(okReply("不该走直答"), { profile: { name: "小刘", avatar: "🦊" } });
  try {
    for (const [i, text] of ["你是谁", "你是什么", "你叫什么名字"].entries()) {
      const res = await sendMessage(h, { message_id: `om_fast_who_${i}`, text });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.kind, "answer");
      assert.equal(
        res.json.text,
        "我是 Charlie，平时也叫 小刘，飞书、语音、手机都是同一个大脑、同一本账。",
        `${text} 应直接答`,
      );
      assert.ok(res.json.text.includes("Charlie"), "身份秒回要明确 Charlie 同源");
    }
    assert.equal(h.replyCalls.length, 0, "身份问句不走模型");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "身份问句不建任务");
  } finally {
    await h.cleanup();
  }

  const defaultPersona = await startHarness(okReply("不该走直答"));
  try {
    const res = await sendMessage(defaultPersona, { message_id: "om_fast_who_default", text: "你是谁" });
    assert.equal(res.json.text, "我是 Charlie，飞书、语音、手机都是同一个大脑、同一本账。");
    assert.equal(defaultPersona.replyCalls.length, 0);
  } finally {
    await defaultPersona.cleanup();
  }
});

test("统一消息入口：否定/撤销提醒不建任务，正常提醒与既取消又新建仍建任务", async () => {
  const h = await startHarness(okReply("不该走直答"));
  try {
    const negated: Array<[string, string]> = [
      ["不用提醒了", "好，这次不提醒了。"],
      ["别提醒我", "好，这次不提醒了。"],
      ["先别提醒了", "好，这次不提醒了。"],
      ["取消提醒", "好，这次不提醒了。"],
      ["不要再提醒我了", "好，这次不提醒了。"],
      ["不用管了", "好，这次不管了。"],
    ];
    for (const [i, [text, expected]] of negated.entries()) {
      const res = await sendMessage(h, { message_id: `om_neg_${i}`, text });
      assert.equal(res.json.kind, "answer", `${text} 不能建任务`);
      assert.equal(res.json.text, expected, `${text} 应短答`);
      assert.equal(listTasks(h.db, { limit: 10 }).length, 0, `${text} 不建任务`);
    }
    assert.equal(h.replyCalls.length, 0, "否定句不走模型");

    // 正常提醒仍是动作：建任务。
    const remind = await sendMessage(h, { message_id: "om_neg_remind", text: "提醒我吃药" });
    assert.equal(remind.json.kind, "task", "正常提醒仍建任务");

    // 既取消又新建：不能误判成否定提醒。
    const compound = await sendMessage(h, { message_id: "om_neg_compound", text: "取消明天的会议并提醒我" });
    assert.equal(compound.json.kind, "task", "取消会议并提醒仍建任务");
    const compound2 = await sendMessage(h, { message_id: "om_neg_compound2", text: "别提醒我，取消明天的会议" });
    assert.equal(compound2.json.kind, "task", "否定提醒夹带取消会议仍建任务");

    const tasks = listTasks(h.db, { limit: 10 });
    assert.equal(tasks.length, 3, "只有三条动作句建任务");
    assert.deepEqual(
      tasks.map((t) => t.intent).sort(),
      ["提醒我吃药", "取消明天的会议并提醒我", "别提醒我，取消明天的会议"].sort(),
    );
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：复合句/带实质查询不短路，照常走直答且渠道 via 不破坏", async () => {
  const fixedNow = new Date(2026, 11, 19, 15, 37, 0);
  const h = await startHarness(okReply("模型答。"), { now: () => fixedNow });
  try {
    const texts = ["现在几点，顺便看下日程", "今天几号，查一下手机状态", "你是谁？帮我查下邮箱"];
    for (let i = 0; i < texts.length; i += 1) {
      const res = await sendMessage(h, { message_id: `om_fast_compound_${i}`, text: texts[i]! });
      assert.equal(res.json.kind, "answer");
      assert.equal(res.json.text, "模型答。", `${texts[i]} 应继续走模型`);
      assert.equal(h.replyCalls.length, i + 1);
    }
    const voice = await sendMessage(h, {
      message_id: "om_fast_compound_voice",
      text: "现在几点，顺便看下日程",
      channel: "xiaozhi",
    });
    assert.equal(voice.json.text, "模型答。");
    assert.equal(h.replyCalls[3]?.via, "xiaozhi", "复合句渠道 via 照常传给直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 0, "查询不建任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：【要办】不在最开头：前置短说明兜底识别，跨句/否定引用不误判", async () => {
  let replyText = "好的，【要办】帮你把桌面归档";
  const h = await startHarness(async () => ({
    ok: true,
    reply: replyText,
    model: "test-model",
    usage: { input_tokens: 10, output_tokens: 5 },
    spend_id: "spend_test",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  }));
  try {
    const first = await sendMessage(h, { message_id: "om_handoff_1", text: "帮我把桌面截图按月份归档？" });
    assert.equal(first.json.kind, "task", "好的，【要办】… 应识别成要办");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1);

    replyText = "  嗯，【要办】把桌面整理一下";
    const second = await sendMessage(h, { message_id: "om_handoff_2", text: "帮我把桌面截图按月份归档？" });
    assert.equal(second.json.kind, "task", "trim 后前 10 字内的【要办】也识别");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 2);

    // 否定/引用/跨句解释里出现【要办】不能误建任务。
    for (const [i, text] of [
      "这段不用【要办】，我直接答。",
      "规则里说最开头是【要办】，现在只是解释。",
      "我先说结论。好，【要办】是协议词。",
      "比如【要办】后面要写清楚。",
    ].entries()) {
      replyText = text;
      const res = await sendMessage(h, { message_id: `om_handoff_quote_${i}`, text: "解释一下这个" });
      assert.equal(res.json.kind, "answer", `${text} 不能建任务`);
      assert.equal(res.json.text, text.trim(), "回复原文照常返回");
    }
    assert.equal(h.replyCalls.length, 6);
    assert.equal(listTasks(h.db, { limit: 10 }).length, 2, "引用/否定不新建任务");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音通道建任务回一句短确认；飞书仍然一个字都不发", async () => {
  const h = await startHarness(okReply("【要办】帮你把桌面截图归档"));
  try {
    const voice = await sendMessage(h, {
      message_id: "om_voice_task_1",
      text: "帮我把桌面截图按月份归档",
      channel: "xiaozhi",
    });
    assert.equal(voice.json.kind, "task");
    assert.equal(voice.json.text, "收到，办完告诉你", "语音入口建任务回一句短确认");
    assert.equal(voice.json.silent, undefined, "语音回执不能静默，否则什么也听不到");
    assert.equal(voice.json.text.includes("【要办】"), false, "不能念【要办】标记");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1, "语音也照常建任务");

    const opensky = await sendMessage(h, {
      message_id: "om_voice_task_2",
      text: "帮我发邮件给老板",
      channel: "opensky",
    });
    assert.equal(opensky.json.kind, "task");
    assert.equal(opensky.json.text, "收到，办完告诉你", "动作类语音也回同一句确认");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 2, "动作类仍建任务");

    const feishu = await sendMessage(h, {
      message_id: "om_voice_task_3",
      text: "帮我把桌面截图按月份归档",
      channel: "feishu",
    });
    assert.equal(feishu.json.kind, "task");
    assert.equal(feishu.json.text, "", "飞书入口仍然没有受理回执");
    assert.equal(feishu.json.silent, true, "飞书适配器靠 silent 不说话");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音直答带「好，我去办：」前缀时剥掉前缀、保留内容", async () => {
  const h = await startHarness(okReply("好，我去办：微信这边有三条新消息。"));
  try {
    const voice = await sendMessage(h, {
      message_id: "om_voice_prefix_1",
      text: "微信有什么消息",
      channel: "xiaozhi",
    });
    assert.equal(voice.json.kind, "answer");
    assert.ok(!voice.json.text.includes("我去办："), `不能念半截前缀：${voice.json.text}`);
    assert.ok(voice.json.text.includes("微信这边有三条新消息"), "保留实质内容");

    const feishu = await sendMessage(h, {
      message_id: "om_voice_prefix_2",
      text: "微信有什么消息",
      channel: "feishu",
    });
    assert.equal(feishu.json.text, "好，我去办：微信这边有三条新消息。", "非语音通道原样保留");
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音说「打开电视」按动作词直接建任务，只回一句短确认（不先浪费直答）", async () => {
  const h = await startHarness(okReply("【要办】打开电视"));
  try {
    const voice = await sendMessage(h, {
      message_id: "om_voice_action_1",
      text: "打开电视",
      channel: "xiaozhi",
    });
    assert.equal(voice.json.kind, "task");
    assert.equal(voice.json.text, "收到，办完告诉你");
    assert.equal(voice.json.silent, undefined);
    assert.equal(h.replyCalls.length, 0, "动作词直接建任务，不先调直答");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音直答回【要办】也建任务，只回一句短确认", async () => {
  const h = await startHarness(okReply("【要办】打开电视"));
  try {
    const voice = await sendMessage(h, {
      message_id: "om_voice_handoff_1",
      text: "客厅那台电视开着有点吵",
      channel: "xiaozhi",
    });
    assert.equal(voice.json.kind, "task");
    assert.equal(voice.json.text, "收到，办完告诉你");
    assert.equal(voice.json.silent, undefined);
    assert.equal(h.replyCalls.length, 1, "没命中动作词的句子走直答，直答回【要办】再建任务");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1);
  } finally {
    await h.cleanup();
  }
});

test("建任务返回形状按入口通道区分：飞书空文本带 silent，语音一句确认不带 silent", async () => {
  const h = await startHarness(okReply("【要办】帮你把桌面截图归档"));
  try {
    const feishu = await sendMessage(h, {
      message_id: "om_shape_feishu",
      text: "帮我把桌面截图按月份归档",
      channel: "feishu",
    });
    const voice = await sendMessage(h, {
      message_id: "om_shape_voice",
      text: "帮我把桌面截图按月份归档",
      channel: "xiaozhi",
    });
    assert.equal(feishu.status, 200);
    assert.equal(voice.status, 200);
    for (const res of [feishu, voice]) {
      assert.ok(typeof res.json.task_id === "string" && res.json.task_id.length > 0, "返回带任务号");
    }
    const feishuBody: Record<string, unknown> = { ...feishu.json };
    const voiceBody: Record<string, unknown> = { ...voice.json };
    delete feishuBody.task_id;
    delete voiceBody.task_id;
    assert.deepEqual(feishuBody, { ok: true, kind: "task", text: "", silent: true }, "飞书形状钉死");
    assert.deepEqual(voiceBody, { ok: true, kind: "task", text: "收到，办完告诉你" }, "语音形状钉死");
  } finally {
    await h.cleanup();
  }
});

test("建任务受理回执按入口通道取值：语音等于 VOICE_TASK_ACK_TEXT 且不带 silent，飞书空文本带 silent", async () => {
  const h = await startHarness(okReply("【要办】帮你把桌面截图归档"));
  try {
    for (const [i, channel] of ["xiaozhi", "opensky"].entries()) {
      const res = await sendMessage(h, {
        message_id: `om_ack_const_voice_${i}`,
        text: "帮我把桌面截图按月份归档",
        channel,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.kind, "task");
      assert.equal(res.json.text, VOICE_TASK_ACK_TEXT, `${channel} 受理回执等于共享常量`);
      assert.equal(res.json.silent, undefined, `${channel} 不能静默`);
    }
    const feishu = await sendMessage(h, {
      message_id: "om_ack_const_feishu",
      text: "帮我把桌面截图按月份归档",
      channel: "feishu",
    });
    assert.equal(feishu.json.kind, "task");
    assert.equal(feishu.json.text, "");
    assert.equal(feishu.json.silent, true);
  } finally {
    await h.cleanup();
  }
});

test("统一消息入口：语音出口清理括号报错原文并截断超长；非语音保持原样", async () => {
  let replyText = "";
  const h = await startHarness(async () => ({
    ok: true,
    reply: replyText,
    model: "test-model",
    usage: { input_tokens: 10, output_tokens: 5 },
    spend_id: "spend_test",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  }));
  try {
    replyText = "我来看一下（查询失败：读取会话列表失败）。😀";
    const voiceFail = await sendMessage(h, { message_id: "om_voice_fail", text: "微信有什么消息", channel: "xiaozhi" });
    assert.equal(voiceFail.json.kind, "answer");
    assert.ok(!voiceFail.json.text.includes("查询失败"), "不能念括号报错原文");
    assert.ok(!voiceFail.json.text.includes("（"), "括号报错原文要清理");
    assert.match(voiceFail.json.text, /没查到/);
    assert.ok(!/😀/.test(voiceFail.json.text), "表情符号仍要去掉");

    replyText = "微信这边没查成（查询失败：读取会话列表失败）。";
    const voiceDup = await sendMessage(h, { message_id: "om_voice_dup", text: "微信有什么消息", channel: "opensky" });
    assert.equal(voiceDup.json.text, "微信这边没查成。", "旁边已说没查成就不重复加没查到");

    replyText = "第一句话说完了。".repeat(30);
    const voiceLong = await sendMessage(h, { message_id: "om_voice_long", text: "微信有什么消息", channel: "xiaozhi" });
    assert.ok(voiceLong.json.text.length <= 80, `语音截断后不超 80 字：${voiceLong.json.text.length}`);
    assert.ok(voiceLong.json.text.endsWith("先说到这。"), `补一句收尾：${voiceLong.json.text.slice(-20)}`);
    assert.ok(voiceLong.json.text.startsWith("第一句话说完了。"), "从句子边界截断");
    assert.ok(!/[^。]{1}先说到这。$/.test(voiceLong.json.text), "不能切在词中");

    replyText = "我来看一下（查询失败：读取会话列表失败）。😀";
    const feishu = await sendMessage(h, { message_id: "om_voice_feishu", text: "微信有什么消息", channel: "feishu" });
    assert.equal(feishu.json.text, replyText, "非语音通道原样保留");
  } finally {
    await h.cleanup();
  }
});
