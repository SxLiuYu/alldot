/**
 * src/bridge/messages-phone.test.ts —— phone 通道进语音通道（VOICE_VIA）的验收。
 *
 * phone 是 Stardive × charlie 的手机入口：和 xiaozhi / opensky 一样走语音回复
 * （口语短提示词、80 字上限、语音出口清洗、建任务回短确认）。走桥路由 handler 的
 * HTTP seam（进程内起 127.0.0.1:0，不连外网），临时账本/配置/状态文件，注入假 reply。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listTasks, migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler, type BridgeRouteDeps } from "./index.ts";
import {
  VOICE_REPLY_HINT,
  VOICE_REPLY_MAX_TOKENS,
  VOICE_VIA,
  createReplyService,
  withVoiceReplyHint,
  type ReplyFn,
  type ReplyInput,
} from "../reply/index.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";

const TOKEN = "messages-phone-test-token-0123456789";

interface Harness {
  db: LedgerDb;
  dir: string;
  url: string;
  replyCalls: ReplyInput[];
  cleanup: () => Promise<void>;
}

async function startHarness(reply: ReplyFn, opts: { now?: () => Date } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-messages-phone-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const keepPath = join(dir, "keep.json");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ approvals: { auto_approve_max_tier: 0 } }), "utf8");

  const replyCalls: ReplyInput[] = [];
  const trackedReply: ReplyFn = async (input) => {
    replyCalls.push(input);
    return reply(input);
  };

  const deps: BridgeRouteDeps = {
    db,
    token: TOKEN,
    keepPath,
    minFreeMb: 0,
    configPath: join(dir, "config.json"),
    triggersPath: join(dir, "triggers.json"),
    sentinelPath: join(dir, "sentinel.json"),
    memoryPath: join(dir, "memory.jsonl"),
    profilePath: join(dir, "profile.json"),
    messagesStatePath: join(dir, "state", "messages.json"),
    conversationPath: join(dir, "state", "conversation.json"),
    reply: trackedReply,
    ...(opts.now === undefined ? {} : { now: opts.now }),
  };
  const handler = createBridgeRouteHandler(deps);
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
    cleanup: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch {
        // 已关就算了
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function sendMessage(
  h: Harness,
  body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${h.url}${BRIDGE_ROUTE_BASE}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ channel: "phone", session_id: "sess_1", user_id: "user_1", ...body }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

test("phone 通道在语音名单里（VOICE_VIA）", () => {
  assert.equal(VOICE_VIA.has("phone"), true, "phone 要是语音通道");
  assert.equal(VOICE_VIA.has("feishu"), false, "飞书不是语音通道");
  assert.ok(withVoiceReplyHint("S", "phone").includes(VOICE_REPLY_HINT), "phone 要追加语音口吻提示");
});

test("直答服务对 via=phone 走语音短版提示词与 512 tokens 上限", async () => {
  const db = openLedger(":memory:");
  migrate(db);
  const seen: Array<{ system: string; maxTokens?: number }> = [];
  const complete: ModelComplete = async (input) => {
    seen.push({
      system: input.messages[0]?.content ?? "",
      ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
    });
    return { text: "好。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  try {
    const reply = createReplyService({ db, complete });
    await reply({ intent: "问一句", maxChars: 500, via: "phone" });
    assert.ok((seen[0]?.system ?? "").includes("语音对话"), "phone 用语音短版提示词");
    assert.equal(seen[0]?.maxTokens, VOICE_REPLY_MAX_TOKENS, "phone 用语音输出上限");
  } finally {
    db.close();
  }
});

test("phone 通道：时间秒回走口语，建任务回语音短确认", async () => {
  const h = await startHarness(async () => ({
    ok: true,
    reply: "不该走直答",
    model: "test-model",
    usage: { input_tokens: 1, output_tokens: 1 },
    spend_id: "spend_test",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  }), { now: () => new Date(2026, 11, 24, 15, 37, 0) });
  try {
    const time = await sendMessage(h, { message_id: "om_phone_time", text: "现在几点了" });
    assert.equal(time.status, 200);
    assert.equal(time.json.kind, "answer");
    assert.equal(time.json.text, "现在是下午三点三十七。", "phone 时间秒回要口语化");

    const feishuTime = await sendMessage(h, {
      message_id: "om_feishu_time",
      text: "现在几点",
      channel: "feishu",
    });
    assert.equal(feishuTime.json.text, "现在是 2026-12-24 15:37（本地时间）。", "非语音保持原格式");

    const task = await sendMessage(h, { message_id: "om_phone_task", text: "帮我发邮件给老板" });
    assert.equal(task.json.kind, "task");
    assert.equal(task.json.text, "收到，办完告诉你", "phone 建任务回语音短确认");
    assert.equal(listTasks(h.db, { limit: 10 }).length, 1);
    assert.equal(h.replyCalls.length, 0, "动作类直接建任务，不调直答");
  } finally {
    await h.cleanup();
  }
});

test("phone 通道直答回包过语音出口清洗：剥「好，我去办：」前缀与 emoji", async () => {
  const h = await startHarness(async () => ({
    ok: true,
    reply: "好，我去办：微信这边有三条新消息。😀",
    model: "test-model",
    usage: { input_tokens: 1, output_tokens: 1 },
    spend_id: "spend_test",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  }));
  try {
    const res = await sendMessage(h, { message_id: "om_phone_clean", text: "微信有什么消息" });
    assert.equal(res.status, 200);
    assert.equal(res.json.kind, "answer");
    assert.equal(res.json.text, "微信这边有三条新消息。", "phone 回包要走语音出口清洗");
    assert.equal(h.replyCalls[0]?.via, "phone", "via 照常传 phone 给直答");
  } finally {
    await h.cleanup();
  }
});
