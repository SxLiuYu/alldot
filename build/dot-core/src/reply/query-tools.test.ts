/**
 * src/reply/query-tools.test.ts —— 只回答通道四路只读查询工具的验收。
 *
 * 覆盖（对应第四轮拍板：企微/微信/邮箱/飞书都接入，直答自己查）：
 * - 挂载：各自判自己的依赖（企微=解密库在、邮箱=email.json 在、微信=开关+服务地址、飞书=凭据），
 *   依赖不满足返回 undefined，不挂；
 * - 只读约束：send/refresh/commit/input/open/create/cancel 这类写动作绝不出现在工具定义里，
 *   模型叫了也只回「…查询失败：…」文本；
 * - run 永不抛：坏 JSON / 缺参数 / 底层失败一律折成「X查询失败：…」；
 * - 聚合：tools 拼接、run 按名字分发、一个都没挂返回 undefined。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { mergeReplyToolRunners, type ReplyToolRunner } from "./index.ts";
import { createWecomQueryToolRunner, WECOM_QUERY_TOOL_NAME } from "./wecom-query.ts";
import { createEmailQueryToolRunner, EMAIL_QUERY_TOOL_NAME, listEmailMessages } from "./email-query.ts";
import { createWechatQueryToolRunner, WECHAT_QUERY_TOOL_NAME, fetchWechatRecentMessages } from "./wechat-query.ts";
import { createFeishuImToolRunner, FEISHU_IM_TOOL_NAME, fetchFeishuImRecentMessages } from "./feishu-im.ts";
import { readRecentMessages } from "../hands/wecom.ts";
import type { McpHttpClient } from "../mcp/client.ts";
import type { WecomPaths } from "../hands/wecom.ts";

interface ToolDef {
  type: string;
  function: { name: string; description?: string; parameters: { properties: Record<string, { enum?: string[] }> } };
}

function defOf(runner: ReplyToolRunner, name: string): ToolDef {
  const def = runner.tools.find((t) => (t as ToolDef).function?.name === name);
  assert.ok(def, `工具定义里要有 ${name}`);
  return def as ToolDef;
}

function toolJson(runner: ReplyToolRunner): string {
  return JSON.stringify(runner.tools);
}

function actionsOf(def: ToolDef): string[] {
  return def.function.parameters.properties["action"]?.enum ?? [];
}

function makeWecomFixture(): { dir: string; paths: WecomPaths } {
  const dir = mkdtempSync(join(tmpdir(), "reply-wecom-"));
  // 时间取「一小时前」：search 默认只搜最近 30 天，写死旧时间戳会被窗口挡掉。
  const recent = Math.floor(Date.now() / 1000) - 3600;
  const base = new DatabaseSync(join(dir, "base.db"));
  base.exec(
    "CREATE TABLE message_table (message_id INTEGER PRIMARY KEY, sender_id TEXT, conversation_id TEXT, content_type INTEGER, send_time INTEGER, content BLOB)",
  );
  base
    .prepare(
      "INSERT INTO message_table (message_id, sender_id, conversation_id, content_type, send_time, content) VALUES (1, 'u1', 'c1', 0, ?, ?)",
    )
    .run(recent, "项目进度今天同步");
  base.close();
  const session = new DatabaseSync(join(dir, "session.db"));
  session.exec("CREATE TABLE conversation_table (id TEXT, name TEXT, last_message_time INTEGER)");
  session.prepare("INSERT INTO conversation_table (id, name, last_message_time) VALUES ('c1', '项目群', ?)").run(recent);
  session.close();
  return {
    dir,
    paths: {
      dbPath: join(dir, "base.db"),
      sessionDbPath: join(dir, "session.db"),
      userDbPath: join(dir, "user.db"),
      sourceDbPath: "",
    },
  };
}

test("企微查询工具：库在才挂、动作只有五个只读、run 永不抛", async () => {
  const fx = makeWecomFixture();
  try {
    const runner = createWecomQueryToolRunner({ paths: fx.paths });
    assert.ok(runner, "解密库在就该挂上");
    const json = toolJson(runner);
    assert.ok(!json.includes("send"), "只读约束：工具定义里不许出现 send");
    assert.ok(!json.includes("refresh"), "只读约束：工具定义里不许出现 refresh");
    assert.deepEqual(actionsOf(defOf(runner, WECOM_QUERY_TOOL_NAME)), ["status", "chats", "read", "history", "search"]);

    // 只读动作真的能查
    const chats = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "chats" }));
    assert.ok(chats.includes("项目群"), chats);
    const read = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "read", name: "项目群" }));
    assert.ok(read.includes("项目进度今天同步"), read);
    const hits = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "search", keyword: "进度" }));
    assert.ok(hits.includes("命中 1 条"), hits);
    const status = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
    assert.ok(status.includes("企业微信解密库"), status);

    // 写动作 / 坏 JSON / 不属于它的工具名：全是文本，绝不抛
    const send = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "send", to: "x", text: "y" }));
    assert.ok(send.startsWith("企微查询失败："), send);
    const refresh = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "refresh" }));
    assert.ok(refresh.startsWith("企微查询失败："), refresh);
    const badJson = await runner.run(WECOM_QUERY_TOOL_NAME, "{oops");
    assert.ok(badJson.startsWith("企微查询失败："), badJson);
    const missingName = await runner.run(WECOM_QUERY_TOOL_NAME, JSON.stringify({ action: "read" }));
    assert.ok(missingName.startsWith("企微查询失败："), missingName);
    const other = await runner.run("query_other", "{}");
    assert.ok(other.startsWith("没有这个工具："), other);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("企微查询工具：库不在或开关关着不挂", () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-wecom-none-"));
  try {
    const missing: WecomPaths = {
      dbPath: join(dir, "base.db"),
      sessionDbPath: join(dir, "session.db"),
      userDbPath: join(dir, "user.db"),
      sourceDbPath: "",
    };
    assert.equal(createWecomQueryToolRunner({ paths: missing }), undefined, "库不在不挂");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const fx = makeWecomFixture();
  try {
    assert.equal(
      createWecomQueryToolRunner({ paths: fx.paths, enabled: false }),
      undefined,
      "开关关着不挂（库在也一样）",
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("邮箱查询工具：凭据在才挂、动作只有三个只读、helper 失败折文本", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-email-"));
  const cfg = join(dir, "email.json");
  writeFileSync(cfg, "{}", "utf8");
  try {
    const calls: string[][] = [];
    const runner = createEmailQueryToolRunner({
      configPath: cfg,
      runHelper: async (args) => {
        calls.push(args);
        return {
          ok: true,
          account: "work",
          account_label: "公司邮箱",
          folder: "INBOX",
          messages: [{ uid: "1057", subject: "周报", from: ["老板"], date: "2026-12-11", seen: false }],
        };
      },
    });
    assert.ok(runner, "凭据在就该挂上");
    assert.ok(!toolJson(runner).includes("send"), "只读约束：工具定义里不许出现 send");
    assert.deepEqual(actionsOf(defOf(runner, EMAIL_QUERY_TOOL_NAME)), ["accounts", "list", "read"]);

    const list = await runner.run(EMAIL_QUERY_TOOL_NAME, JSON.stringify({ action: "list" }));
    assert.ok(list.includes("周报") && list.includes("uid 1057"), list);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.includes("list"), "动作要落到 helper 参数里");

    const send = await runner.run(EMAIL_QUERY_TOOL_NAME, JSON.stringify({ action: "send", to: "a@b.c", subject: "s", body: "b" }));
    assert.ok(send.startsWith("邮箱查询失败："), send);

    const failing = createEmailQueryToolRunner({
      configPath: cfg,
      runHelper: async () => ({ ok: false, error: "imap_fetch_failed", message: "取信失败" }),
    });
    assert.ok(failing);
    const fail = await failing.run(EMAIL_QUERY_TOOL_NAME, JSON.stringify({ action: "list" }));
    assert.ok(fail.startsWith("邮箱查询失败："), fail);
    assert.ok(fail.includes("取信失败"), fail);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("邮箱查询工具：凭据文件不在不挂", () => {
  assert.equal(createEmailQueryToolRunner({ configPath: join(tmpdir(), "no-such-email.json") }), undefined);
});

test("微信查询工具：配了地址才挂、只走本地历史库 chats/history、失败折文本", async () => {
  const seen: { tool: string; args: Record<string, unknown> }[] = [];
  const okClient = {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      seen.push({ tool, args });
      return { ok: true as const, result: { content: [{ type: "text", text: "项目群：明天十点开会" }] }, sessionId: null };
    },
  } as unknown as McpHttpClient;
  const runner = createWechatQueryToolRunner({ enabled: true, mcpUrl: "http://127.0.0.1:8933/mcp", client: okClient });
  assert.ok(runner);
  const json = toolJson(runner);
  for (const banned of ["send", "commit", "input", "open", "read", "list", "messages"]) {
    assert.ok(!json.includes(banned), `只读约束：工具定义里不许出现 ${banned}`);
  }
  assert.deepEqual(actionsOf(defOf(runner, WECHAT_QUERY_TOOL_NAME)), ["chats", "history"]);

  const ok = await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "chats" }));
  assert.ok(ok.includes("项目群"), ok);
  assert.deepEqual(seen.map((x) => x.tool), ["wx_chats"], "发给 wechat-mcp 的是 wx_chats");

  // 历史默认 40 条且不转语音（voice=0），避免默认 200 条 + 语音转写拖慢直答。
  await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "history", name: "项目群" }));
  assert.deepEqual(seen[1], { tool: "wx_history", args: { limit: 40, name: "项目群", voice: 0 } });
  await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "history", name: "项目群", limit: 999, voice: 2 }));
  assert.deepEqual(seen[2], { tool: "wx_history", args: { limit: 200, name: "项目群", voice: 2 } });

  // 界面动作 read/list/messages 现在直接拒，不再走会切桌面的 wx_read_conversation。
  for (const action of ["read", "list", "messages"]) {
    const refused = await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action, name: "x" }));
    assert.ok(refused.startsWith("微信查询失败："), `${action}: ${refused}`);
    assert.ok(refused.includes("chats/history"), refused);
  }

  const failing = createWechatQueryToolRunner({
    enabled: true,
    mcpUrl: "http://127.0.0.1:8933/mcp",
    client: {
      callTool: async () => ({ ok: false as const, code: "timeout", detail: "mcp 40 秒没回" }),
    } as unknown as McpHttpClient,
  });
  assert.ok(failing);
  const fail = await failing.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "history", name: "项目群" }));
  assert.ok(fail.startsWith("微信查询失败："), fail);
  assert.ok(fail.includes("40 秒"), "失败原因要带出来");

  const send = await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "send", to: "x", text: "y" }));
  assert.ok(send.startsWith("微信查询失败："), send);
});

test("微信查询工具：chats 只回最近 N 个会话摘要，不把全量列表塞给模型", async () => {
  const chats = Array.from({ length: 20 }, (_, i) => ({
    name: `会话${i + 1}`,
    wxid: `wxid_${i + 1}`,
    count: 100 - i,
    last_ts: 1_766_000_000 + (20 - i) * 60,
  }));
  const client = {
    callTool: async () => ({
      ok: true as const,
      result: { content: [{ type: "text", text: JSON.stringify({ count: chats.length, chats }) }] },
      sessionId: null,
    }),
  } as unknown as McpHttpClient;
  const runner = createWechatQueryToolRunner({ enabled: true, mcpUrl: "http://127.0.0.1:8933/mcp", client });
  assert.ok(runner);
  const out = await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "chats", limit: 3 }));
  const parsed = JSON.parse(out) as { total: number; shown: number; chats: Array<{ name: string }> };
  assert.equal(parsed.total, 20);
  assert.equal(parsed.shown, 3);
  // last_ts 最大的会话 1 排最前（fixture 里 i=0 的 last_ts 最大）
  assert.deepEqual(parsed.chats.map((c) => c.name), ["会话1", "会话2", "会话3"]);
  assert.equal(out.includes("wxid_"), false, "不需要把 wxid 全塞给模型");
});

test("微信查询工具：开关关着或没配地址不挂", () => {
  assert.equal(createWechatQueryToolRunner({ enabled: false, mcpUrl: "http://127.0.0.1:8933/mcp" }), undefined);
  assert.equal(createWechatQueryToolRunner({ enabled: true, mcpUrl: "" }), undefined);
  assert.equal(createWechatQueryToolRunner({ enabled: true }), undefined);
});

test("飞书群消息工具：有凭据才挂、动作只有 chats/messages、失败折文本", async () => {
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("tenant_access_token")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t" }), { status: 200 });
    }
    if (url.includes("/im/v1/chats")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_1", name: "研发群" }] } }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          items: [
            {
              msg_type: "text",
              create_time: "1765400000000",
              body: { content: JSON.stringify({ text: "明天评审" }) },
              sender: { id: "u1" },
            },
          ],
        },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const runner = createFeishuImToolRunner({
    creds: { appId: "a", appSecret: "s", domain: "feishu" },
    fetchImpl,
    now: () => new Date("2026-12-11T12:00:00+08:00"),
  });
  assert.ok(runner);
  const json = toolJson(runner);
  for (const banned of ["create", "cancel"]) {
    assert.ok(!json.includes(banned), `只读约束：工具定义里不许出现 ${banned}`);
  }
  assert.deepEqual(actionsOf(defOf(runner, FEISHU_IM_TOOL_NAME)), ["chats", "messages"]);

  const chats = await runner.run(FEISHU_IM_TOOL_NAME, JSON.stringify({ action: "chats" }));
  assert.ok(chats.includes("研发群"), chats);
  const msgs = await runner.run(FEISHU_IM_TOOL_NAME, JSON.stringify({ action: "messages", chat_id: "oc_1" }));
  assert.ok(msgs.includes("明天评审"), msgs);

  const noChat = await runner.run(FEISHU_IM_TOOL_NAME, JSON.stringify({ action: "messages" }));
  assert.ok(noChat.startsWith("飞书消息查询失败："), noChat);
  assert.ok(noChat.includes("chat_id"), noChat);

  assert.equal(createFeishuImToolRunner({ creds: null }), undefined, "没凭据不挂");
});

test("聚合：tools 拼接、run 按名字分发、子 runner 抛错折文本、全缺返回 undefined", async () => {
  const a: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_a" } }],
    run: async () => "a 的结果",
  };
  const b: ReplyToolRunner = {
    tools: [{ type: "function", function: { name: "query_b" } }],
    run: async () => {
      throw new Error("b 炸了");
    },
  };
  const merged = mergeReplyToolRunners([a, undefined, null, b]);
  assert.ok(merged);
  assert.equal(merged.tools.length, 2, "tools 要拼接");
  assert.equal(await merged.run("query_a", "{}"), "a 的结果");
  assert.ok((await merged.run("query_b", "{}")).startsWith("工具执行失败：b 炸了"), "子 runner 抛错也要折文本");
  assert.ok((await merged.run("query_c", "{}")).startsWith("没有这个工具："), "不认识的名字如实说");
  assert.equal(mergeReplyToolRunners([undefined, null]), undefined, "一个都没挂就不挂");
});

// ── 四来源结构化取数（D12）：待办收集器用的同一批取数，不拼人看的文本 ──────────

test("邮箱结构化取数：helper 正常 → 行带 uid/发件人/账本标签", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-email-fetch-"));
  const cfg = join(dir, "email.json");
  writeFileSync(cfg, "{}", "utf8");
  try {
    const res = await listEmailMessages({
      configPath: cfg,
      runHelper: async () => ({
        ok: true,
        account: "work",
        account_label: "公司邮箱",
        folder: "INBOX",
        messages: [{ uid: "1057", subject: "麻烦你明天把周报发我", from: ["老板"], date: "2026-12-11", seen: false }],
      }),
    });
    assert.equal(res.ok, true);
    assert.ok(res.ok);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]!.uid, "1057");
    assert.deepEqual(res.items[0]!.from, ["老板"]);
    assert.equal(res.items[0]!.accountLabel, "公司邮箱");
    assert.equal(res.items[0]!.folder, "INBOX");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("邮箱结构化取数：凭据不在 → not_configured；helper 失败 → failed", async () => {
  const missing = await listEmailMessages({ configPath: join(tmpdir(), "no-such-email-fetch.json") });
  assert.ok(!missing.ok);
  assert.equal(missing.ok === false ? missing.status : "", "not_configured");

  const dir = mkdtempSync(join(tmpdir(), "reply-email-fetch-bad-"));
  const cfg = join(dir, "email.json");
  writeFileSync(cfg, "{}", "utf8");
  try {
    const failed = await listEmailMessages({
      configPath: cfg,
      runHelper: async () => ({ ok: false, error: "imap_fetch_failed", message: "取信失败" }),
    });
    assert.ok(!failed.ok);
    assert.equal(failed.ok === false ? failed.status : "", "failed");
    assert.ok(failed.ok === false && failed.detail?.includes("取信失败"), "失败原因要带出来");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("微信结构化取数：先 chats 再 history，消息行解析成结构化", async () => {
  const seen: string[] = [];
  const client = {
    callTool: async (tool: string) => {
      seen.push(tool);
      if (tool === "wx_chats") {
        return { ok: true as const, result: { content: [{ type: "text", text: "项目群｜最近 10:00" }] }, sessionId: null };
      }
      return {
        ok: true as const,
        result: { content: [{ type: "text", text: "[2026-12-11 10:00] 张三: 麻烦你明天把周报发我" }] },
        sessionId: null,
      };
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  assert.equal(res.ok, true);
  assert.ok(res.ok);
  assert.deepEqual(seen, ["wx_chats", "wx_history"], "顺序：先会话列表再读会话");
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]!.conversationName, "项目群");
  assert.equal(res.items[0]!.sender, "张三");
  assert.equal(res.items[0]!.text, "麻烦你明天把周报发我");
  assert.equal(res.items[0]!.occurredAt, new Date("2026-12-11T10:00:00").toISOString());
});

test("微信结构化取数：没配地址 → not_configured；某个会话读失败 → failed", async () => {
  const missing = await fetchWechatRecentMessages({ enabled: true, mcpUrl: "" });
  assert.ok(!missing.ok);
  assert.equal(missing.ok === false ? missing.status : "", "not_configured");

  const client = {
    callTool: async (tool: string) =>
      tool === "wx_chats"
        ? { ok: true as const, result: { content: [{ type: "text", text: "项目群" }] }, sessionId: null }
        : { ok: false as const, code: "timeout", detail: "40 秒没回" },
  } as unknown as McpHttpClient;
  const failed = await fetchWechatRecentMessages({ enabled: true, client });
  assert.ok(!failed.ok);
  assert.equal(failed.ok === false ? failed.status : "", "failed");
  assert.ok(failed.ok === false && failed.detail?.includes("项目群"), "要点名哪个会话没读成");
});

test("企微结构化取数：解密库在 → 按会话读出消息（isSelf 有标记）", () => {
  const fx = makeWecomFixture();
  try {
    const rows = readRecentMessages(fx.paths, { since: Math.floor(Date.now() / 1000) - 7 * 24 * 3600 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.conversationName, "项目群");
    assert.equal(rows[0]!.text, "项目进度今天同步");
    assert.equal(typeof rows[0]!.isSelf, "boolean");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("企微结构化取数：解密库不在 → 空数组（调用方按没接上说）", () => {
  const dir = mkdtempSync(join(tmpdir(), "reply-wecom-fetch-none-"));
  try {
    const rows = readRecentMessages({
      dbPath: join(dir, "base.db"),
      sessionDbPath: join(dir, "session.db"),
      userDbPath: join(dir, "user.db"),
      sourceDbPath: "",
    });
    assert.deepEqual(rows, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("飞书结构化取数：群列表 + 每群最近消息 → 结构化行", async () => {
  const fetchImpl = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("tenant_access_token")) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: "t" }), { status: 200 });
    }
    if (url.includes("/im/v1/chats")) {
      return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: "oc_1", name: "研发群" }] } }), {
        status: 200,
      });
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          items: [
            {
              message_id: "om_1",
              msg_type: "text",
              create_time: "1765400000000",
              body: { content: JSON.stringify({ text: "麻烦你明天评审前把材料发我" }) },
              sender: { id: "u1", name: "李四" },
            },
          ],
        },
      }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const res = await fetchFeishuImRecentMessages({
    creds: { appId: "a", appSecret: "s", domain: "feishu" },
    fetchImpl,
    now: () => new Date("2026-12-11T12:00:00+08:00"),
  });
  assert.equal(res.ok, true);
  assert.ok(res.ok);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]!.chatName, "研发群");
  assert.equal(res.items[0]!.messageId, "om_1");
  assert.equal(res.items[0]!.sender, "李四");
  assert.equal(res.items[0]!.text, "麻烦你明天评审前把材料发我");
});

test("飞书结构化取数：没凭据 → not_configured；接口报错 → failed", async () => {
  const missing = await fetchFeishuImRecentMessages({ creds: null });
  assert.ok(!missing.ok);
  assert.equal(missing.ok === false ? missing.status : "", "not_configured");

  const failed = await fetchFeishuImRecentMessages({
    creds: { appId: "a", appSecret: "s", domain: "feishu" },
    fetchImpl: (async () => new Response(JSON.stringify({ code: 99991663, msg: "token 无效" }), { status: 200 })) as unknown as typeof fetch,
  });
  assert.ok(!failed.ok);
  assert.equal(failed.ok === false ? failed.status : "", "failed");
});

// ── W1/W2/W3：微信结构化解析、单会话隔离、内部预算与人话（全部假数据） ────────

const sec = (y: number, mo: number, d: number, h: number, mi: number, s = 0): number =>
  Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);
const timeText = (y: number, mo: number, d: number, h: number, mi: number, s = 0): string =>
  `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")} ${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
const jsonResult = (value: unknown) => ({
  ok: true as const,
  result: { content: [{ type: "text", text: JSON.stringify(value) }] },
  sessionId: null,
});
const textResult = (value: string) => ({
  ok: true as const,
  result: { content: [{ type: "text", text: value }] },
  sessionId: null,
});
const chatsJson = (chats: Array<Record<string, unknown>>) => jsonResult({ count: chats.length, chats });
const historyJson = (name: string, messages: unknown[]) =>
  jsonResult({ name, count: messages.length, since: "2026-12-07", until: "2026-12-14", messages });
const fakeMsg = (ts: number, text: unknown, senderName = "假联系人乙", isMe = false) => ({
  ts,
  time: timeText(2026, 12, 11, 10, 0, 0),
  sender: "假联系人甲",
  sender_name: senderName,
  text,
  is_me: isMe,
});

/** mock 定时器增量推进：100 毫秒步长 + 每步排水，串行 race 的级联才能往前走。 */
async function drainTimers(t: { mock: { timers: { tick: (ms: number) => void } } }, steps = 400): Promise<void> {
  for (let i = 0; i < steps; i += 1) {
    t.mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("Q1 结构化会话列表：乱序、重名、跨 topN 去重，按 last_ts 新到旧取前 5，按 name 调用", async () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const client = {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      if (tool === "wx_chats") {
        return chatsJson([
          { name: "假群甲", wxid: "wx_a_old", count: 1, last_ts: sec(2026, 12, 10, 10, 0) },
          { name: "假群乙", wxid: "wx_b", count: 1, last_ts: sec(2026, 12, 11, 10, 0) },
          { name: "假群甲", wxid: "wx_a_new", count: 1, last_ts: sec(2026, 12, 12, 10, 0) },
          { name: "假联系人丙", wxid: "wx_c", count: 1, last_ts: sec(2026, 12, 9, 10, 0) },
          { name: "假群丁", wxid: "wx_d", count: 1, last_ts: sec(2026, 12, 8, 10, 0) },
          { name: "假群戊", wxid: "wx_e", count: 1, last_ts: sec(2026, 12, 7, 10, 0) },
        ]);
      }
      return historyJson(String(args["name"]), [fakeMsg(sec(2026, 12, 13, 10, 0), "麻烦你明天把假周报发我")]);
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("应当读成");
  assert.deepEqual(
    calls.filter((c) => c.tool === "wx_history").map((c) => c.args["name"]),
    ["假群甲", "假群乙", "假联系人丙", "假群丁", "假群戊"],
    "按最后消息时间新到旧、重名只读一次、去重后取前 5",
  );
  assert.ok(calls.every((c) => !Object.prototype.hasOwnProperty.call(c.args, "wxid")), "参数里不许出现 wxid");
  assert.equal(res.items.length, 5);
  assert.deepEqual([...new Set(res.items.map((i) => i.conversationName))].length, 5);
});

test("Q2 结构化消息完整映射：ts / time 回退 / sender_name 优先 / 内容 / 会话名 / 行号 / isMe", async () => {
  const ts1 = sec(2026, 12, 11, 10, 0);
  const client = {
    callTool: async (tool: string) => {
      if (tool === "wx_chats") return chatsJson([{ name: "假群乙", last_ts: ts1 }]);
      return jsonResult({
        name: "另一个同名会话",
        count: 4,
        since: "2026-12-07",
        until: "2026-12-14",
        messages: [
          fakeMsg(ts1, "  麻烦你明天把假周报发我  ", "假同事丙", false),
          { ts: "不是数字", time: timeText(2026, 12, 11, 11, 30, 0), sender: "假联系人乙", sender_name: "", text: "假材料今天记得给我", is_me: false },
          { ts: ts1 + 1, time: timeText(2026, 12, 11, 11, 31, 0), sender: "假联系人乙", sender_name: "假同事丙", text: 42, is_me: false },
          fakeMsg(ts1 + 2, "假回执已发", "假同事丙", true),
        ],
      });
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("应当读成");
  assert.equal(res.items.length, 3, "text 不是字符串的条目不产生行");
  assert.deepEqual(res.items.map((i) => i.line), [1, 2, 4], "行号按数组下标，无效条目也占号");
  assert.equal(res.items[0]!.conversationName, "假群乙", "用请求的会话名，不用响应顶层 name");
  assert.equal(res.items[0]!.sender, "假同事丙", "sender_name 优先");
  assert.equal(res.items[0]!.text, "麻烦你明天把假周报发我", "正文 trim");
  assert.equal(res.items[0]!.occurredAt, new Date(ts1 * 1000).toISOString(), "ts 秒转 ISO");
  assert.equal(res.items[1]!.sender, "假联系人乙", "sender_name 空时回退 sender");
  assert.equal(
    res.items[1]!.occurredAt,
    new Date(Date.parse(timeText(2026, 12, 11, 11, 30, 0).replace(" ", "T"))).toISOString(),
    "ts 非数字时用本地 time",
  );
  assert.equal(res.items[2]!.isMe, true, "is_me === true 严格传出自发标记");
});

test("Q3 chats 是空数组：ok 空条目且不发起 wx_history", async () => {
  let historyCalls = 0;
  const client = {
    callTool: async (tool: string) => {
      if (tool === "wx_chats") return chatsJson([]);
      historyCalls += 1;
      return historyJson("假群甲", []);
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("空列表是合法成功");
  assert.deepEqual(res.items, []);
  assert.equal(historyCalls, 0);
});

test("Q4 认不出会话列表：缺 chats / 顶层 JSON 数组 / 纯文本首行恰为 { → unparsed 且不读会话", async () => {
  const texts = [JSON.stringify({ count: 1, data: [] }), JSON.stringify([{ name: "假群甲" }]), "{\n假群甲"];
  for (const text of texts) {
    let historyCalls = 0;
    const client = {
      callTool: async (tool: string) => {
        if (tool === "wx_chats") return textResult(text);
        historyCalls += 1;
        return textResult("[2026-12-11 10:00] 假联系人乙: 假内容");
      },
    } as unknown as McpHttpClient;
    const res = await fetchWechatRecentMessages({ enabled: true, client });
    assert.equal(res.ok, false, text);
    if (res.ok) continue;
    assert.equal(res.status, "unparsed", text);
    assert.equal(historyCalls, 0, "认不出时不发起 wx_history");
  }
});

test("Q4b 纯文本会话名「前端{后端}小组」照常读取（守卫只拦四个单字符）", async () => {
  const name = "前端{后端}小组";
  const seen: string[] = [];
  const client = {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      if (tool === "wx_chats") return textResult(name);
      seen.push(String(args["name"]));
      return textResult("[2026-12-11 10:00] 假联系人乙: 麻烦你明天把假周报发我");
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("带花括号的长名字应照常读");
  assert.deepEqual(seen, [name]);
  assert.equal(res.items.length, 1);
});

function threeChatClient(history: (name: string) => unknown): McpHttpClient {
  return {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      if (tool === "wx_chats") {
        return chatsJson([
          { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
          { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
          { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
        ]);
      }
      return history(String(args["name"])) as Awaited<ReturnType<McpHttpClient["callTool"]>>;
    },
  } as unknown as McpHttpClient;
}

const goodHistory = (name: string, ts = sec(2026, 12, 13, 10, 0)) =>
  historyJson(name, [fakeMsg(ts, "麻烦你明天把假周报发我")]);

test("Q5 单会话消息结构认不出：其余会话行保留，partial 且计数准确", async () => {
  const client = threeChatClient((name) =>
    name === "假群乙" ? jsonResult({ name, count: 1, since: "2026-12-07" }) : goodHistory(name),
  );
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("部分失败算 partial");
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 3 个会话，其中 1 个没读成");
  assert.deepEqual(res.items.map((i) => i.conversationName), ["假群甲", "假联系人丙"]);
});

test("Q6 单会话调用 !ok：三个都尝试，两个成功行保留，detail 逐字准确", async () => {
  const tried: string[] = [];
  const client = threeChatClient((name) => {
    tried.push(name);
    return name === "假群乙"
      ? ({ ok: false, code: "tool_error", detail: "Error executing tool wx_history" } as const)
      : goodHistory(name);
  });
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("部分失败算 partial");
  assert.deepEqual(tried, ["假群甲", "假群乙", "假联系人丙"]);
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 3 个会话，其中 1 个没读成");
  assert.deepEqual(res.items.map((i) => i.conversationName), ["假群甲", "假联系人丙"]);
});

test("Q7 单会话抛异常：其余照读，异常原文不进 detail", async () => {
  const client = {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      if (tool === "wx_chats") {
        return chatsJson([
          { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
          { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
          { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
        ]);
      }
      if (args["name"] === "假群乙") throw new Error("MCP 传输层炸了 secret=xyz");
      return goodHistory(String(args["name"]));
    },
  } as unknown as McpHttpClient;
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("部分失败算 partial");
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 3 个会话，其中 1 个没读成");
  assert.ok(!JSON.stringify(res).includes("secret=xyz"), "内部报错原文不许外泄");
});

test("Q8 全部会话调用失败：整源 failed，点名假会话名，不含内部报错和参数对象", async () => {
  const client = threeChatClient(() => ({
    ok: false,
    code: "tool_error",
    detail: 'Error executing tool wx_history {"name":"假群甲","limit":40,"voice":0}',
  }));
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  assert.equal(res.ok, false);
  if (res.ok) throw new Error("unreachable");
  assert.equal(res.status, "failed");
  assert.ok(res.detail?.includes("假群甲"), "既有用例要求点名会话");
  assert.ok(!res.detail?.includes("Error executing tool"), "工具名不许透传");
  assert.ok(!res.detail?.includes('{"name"'), "参数对象不许透传");
  assert.equal(res.detail, "读了 3 个会话，都没读成：「假群甲」、「假群乙」、「假联系人丙」");
});

test("Q9 单会话空文本→partial；全部空文本→failed（不冒充没有消息）", async () => {
  const one = threeChatClient((name) => (name === "假群乙" ? textResult("   ") : goodHistory(name)));
  const partial = await fetchWechatRecentMessages({ enabled: true, client: one });
  if (!partial.ok) throw new Error("部分空文本算 partial");
  assert.equal(partial.detail, "读了 3 个会话，其中 1 个没读成");
  assert.equal(partial.items.length, 2);

  const all = threeChatClient(() => textResult("   "));
  const failed = await fetchWechatRecentMessages({ enabled: true, client: all });
  assert.equal(failed.ok, false);
  if (failed.ok) throw new Error("unreachable");
  assert.equal(failed.status, "failed");
  assert.equal(failed.detail, "读了 3 个会话，都没读成：「假群甲」、「假群乙」、「假联系人丙」");
});

/** 两个会话：假群甲是受检会话（可带 last_ts），假群乙是对照组，一定读成。 */
function mismatchClient(targetTs: number | undefined, targetHistory: unknown): McpHttpClient {
  return {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      if (tool === "wx_chats") {
        return chatsJson([
          { name: "假群甲", ...(targetTs === undefined ? {} : { last_ts: targetTs }) },
          { name: "假群乙", last_ts: sec(2026, 12, 13, 10, 0) },
        ]);
      }
      return args["name"] === "假群甲"
        ? (targetHistory as Awaited<ReturnType<McpHttpClient["callTool"]>>)
        : goodHistory("假群乙");
    },
  } as unknown as McpHttpClient;
}

test("Q10 起始日内 last_ts 却读回空数组：该会话没读成，对照会话行保留", async () => {
  const res = await fetchWechatRecentMessages({
    enabled: true,
    since: "2026-12-07",
    client: mismatchClient(sec(2026, 12, 13, 10, 0), historyJson("假群甲", [])),
  });
  if (!res.ok) throw new Error("对照会话读成了");
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 2 个会话，其中 1 个没读成");
  assert.deepEqual(res.items.map((i) => i.conversationName), ["假群乙"]);
});

test("Q11 读回最新时间早于 last_ts → 整会话行丢弃；相等或更新→通过", async () => {
  const old = await fetchWechatRecentMessages({
    enabled: true,
    since: "2026-12-07",
    client: mismatchClient(sec(2026, 12, 13, 10, 0), goodHistoryOld()),
  });
  if (!old.ok) throw new Error("对照会话读成了");
  assert.equal(old.partial, true);
  assert.deepEqual(old.items.map((i) => i.conversationName), ["假群乙"]);

  const fresh = await fetchWechatRecentMessages({
    enabled: true,
    since: "2026-12-07",
    client: mismatchClient(sec(2026, 12, 13, 10, 0), goodHistory("假群甲", sec(2026, 12, 14, 10, 0))),
  });
  if (!fresh.ok) throw new Error("更新的消息应通过校验");
  assert.equal(fresh.partial, undefined, "全部读成时不带 partial");
  assert.equal(fresh.items.length, 2);
});

function goodHistoryOld() {
  return historyJson("假群甲", [fakeMsg(sec(2026, 12, 12, 10, 0), "假材料今天记得给我")]);
}

test("Q12 last_ts 早于起始日且读回空数组：合法成功空结果，不误判成重名失败", async () => {
  const res = await fetchWechatRecentMessages({
    enabled: true,
    since: "2026-12-07",
    client: mismatchClient(sec(2026, 12, 1, 10, 0), historyJson("假群甲", [])),
  });
  if (!res.ok) throw new Error("起始日前的空窗口是合法的");
  assert.equal(res.partial, undefined);
  assert.equal(res.items.length, 1, "只有对照会话贡献一行");
});

test("Q13 起始日本地 06:00 的 last_ts + 读回空数组：判没读成（本地构造，非写死时间戳）", async () => {
  const res = await fetchWechatRecentMessages({
    enabled: true,
    since: "2026-12-07",
    client: mismatchClient(sec(2026, 12, 7, 6, 0), historyJson("假群甲", [])),
  });
  if (!res.ok) throw new Error("对照会话读成了");
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 2 个会话，其中 1 个没读成");
});

/** 五会话假客户端：列表立即回；history 按 name 取延迟策略。 */
function timedClient(historyFor: (name: string) => Promise<unknown>): McpHttpClient {
  return {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      if (tool === "wx_chats") {
        return chatsJson([
          { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
          { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
          { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
          { name: "假群丁", last_ts: sec(2026, 12, 10, 10, 0) },
          { name: "假群戊", last_ts: sec(2026, 12, 9, 10, 0) },
        ]);
      }
      return (await historyFor(String(args["name"]))) as Awaited<ReturnType<McpHttpClient["callTool"]>>;
    },
  } as unknown as McpHttpClient;
}

const delayed = (ms: number, value: unknown): Promise<unknown> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));
const never = (): Promise<unknown> => new Promise(() => undefined);

test("Q14 中间会话永不回：前后都读到、行保留，partial 且 2 秒余量内汇总", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = {
      callTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === "wx_chats") {
          return chatsJson([
            { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
            { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
            { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
          ]);
        }
        const name = String(args["name"]);
        return name === "假群乙" ? never() : Promise.resolve(goodHistory(name));
      },
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    if (!res.ok) throw new Error("前后会话读成了");
    assert.equal(res.partial, true);
    assert.equal(res.detail, "读了 3 个会话，其中 1 个没读成");
    assert.deepEqual(res.items.map((i) => i.conversationName), ["假群甲", "假联系人丙"]);
  } finally {
    t.mock.timers.reset();
  }
});

test("Q15 列表立即回、首会话 10 秒：cap=20000，10<20 全部读成且不带 partial", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = timedClient((name) => (name === "假群甲" ? delayed(10_000, goodHistory(name)) : Promise.resolve(goodHistory(name))));
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    if (!res.ok) throw new Error("10 秒小于 20 秒上限");
    assert.equal(res.partial, undefined);
    assert.equal(res.items.length, 5);
  } finally {
    t.mock.timers.reset();
  }
});

test("Q16 列表立即回、首会话 25 秒：cap=20000，25>20 该会话没读成，detail 逐字准确", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = timedClient((name) => (name === "假群甲" ? delayed(25_000, goodHistory(name)) : Promise.resolve(goodHistory(name))));
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    if (!res.ok) throw new Error("其余会话读成了");
    assert.equal(res.partial, true);
    assert.equal(res.detail, "读了 5 个会话，其中 1 个没读成");
    assert.equal(res.items.length, 4);
    assert.ok(!res.items.some((i) => i.conversationName === "假群甲"));
  } finally {
    t.mock.timers.reset();
  }
});

test("Q16b 列表 2.8 秒、首会话 20 秒：cap=17200（生产数字），20>17.2 判没读成", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = {
      callTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === "wx_chats") return delayed(2_800, chatsJson([
          { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
          { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
          { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
          { name: "假群丁", last_ts: sec(2026, 12, 10, 10, 0) },
          { name: "假群戊", last_ts: sec(2026, 12, 9, 10, 0) },
        ]));
        return String(args["name"]) === "假群甲"
          ? delayed(20_000, goodHistory("假群甲"))
          : Promise.resolve(goodHistory(String(args["name"])));
      },
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    if (!res.ok) throw new Error("其余会话读成了");
    assert.equal(res.partial, true);
    assert.equal(res.detail, "读了 5 个会话，其中 1 个没读成");
    assert.equal(res.items.length, 4);
  } finally {
    t.mock.timers.reset();
  }
});

test("Q17 五会话全部永不回：28 秒整源 failed，逐字计数句，无未处理拒绝", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const pending = fetchWechatRecentMessages({ enabled: true, client: timedClient(() => never()) });
    await drainTimers(t);
    const res = await pending;
    assert.equal(res.ok, false);
    if (res.ok) throw new Error("unreachable");
    assert.equal(res.status, "failed");
    assert.equal(res.detail, "读了 5 个会话，都没读成：「假群甲」、「假群乙」、「假联系人丙」等 5 个");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    t.mock.timers.reset();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, [], "迟到拒绝不能变未处理异常");
});

test("Q18 列表 27.9 秒：一个会话都没发起，detail 逐字等于「读取会话列表用了太久，没来得及读会话」", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    let histories = 0;
    const client = {
      callTool: async (tool: string) => {
        if (tool === "wx_chats") return delayed(27_900, chatsJson([{ name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) }]));
        histories += 1;
        return goodHistory("假群甲");
      },
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    assert.equal(histories, 0, "预算不够就不发起会话读取");
    assert.equal(res.ok, false);
    if (res.ok) throw new Error("unreachable");
    assert.equal(res.status, "failed");
    assert.equal(res.detail, "读取会话列表用了太久，没来得及读会话");
  } finally {
    t.mock.timers.reset();
  }
});

test("Q18b 列表永不回：28 秒处整源 failed，detail 逐字等于「读取会话列表超时」", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = {
      callTool: async (tool: string) => (tool === "wx_chats" ? never() : goodHistory("假群甲")),
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    assert.equal(res.ok, false);
    if (res.ok) throw new Error("unreachable");
    assert.equal(res.status, "failed");
    assert.equal(res.detail, "读取会话列表超时");
  } finally {
    t.mock.timers.reset();
  }
});

test("Q19 列表失败 / 列表超时 / 顶层异常：对外只给固定人话，不含哨兵原文与参数对象", async () => {
  const sentinel = "Error executing tool wx_chats {\"name\":\"假群甲\"} MCP 请求失败";
  const cases: Array<{ client: McpHttpClient; want: string }> = [
    {
      client: { callTool: async () => ({ ok: false, code: "tool_error", detail: sentinel }) } as unknown as McpHttpClient,
      want: "读取会话列表失败",
    },
    {
      client: { callTool: async () => ({ ok: false, code: "timeout", detail: sentinel }) } as unknown as McpHttpClient,
      want: "读取会话列表超时",
    },
    {
      client: { callTool: async () => { throw new Error(sentinel); } } as unknown as McpHttpClient,
      want: "读取会话列表失败",
    },
  ];
  for (const c of cases) {
    const res = await fetchWechatRecentMessages({ enabled: true, client: c.client });
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.equal(res.detail, c.want);
    assert.ok(!JSON.stringify(res).includes("Error executing tool"));
    assert.ok(!JSON.stringify(res).includes('{"name"'));
    assert.ok(!JSON.stringify(res).includes("MCP 请求失败"));
  }
});

test("Q20 迟到结果不改结论：两个超时会话一个迟到 resolve、一个迟到 reject，都被内部接住", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  let resolveOld: ((v: unknown) => void) | undefined;
  let rejectOld: ((e: unknown) => void) | undefined;
  try {
    const client = timedClient((name) => {
      if (name === "假群甲") return new Promise((resolve) => { resolveOld = resolve; });
      if (name === "假群乙") return new Promise((_resolve, reject) => { rejectOld = reject; });
      return Promise.resolve(goodHistory(name));
    });
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t, 240); // 24 秒：前两个会话 cap 已超时，其余三个已读成
    const res = await pending;
    if (!res.ok) throw new Error("其余会话读成了");
    const before = res.items.length;
    const beforeDetail = res.detail;
    assert.equal(before, 3, "只有对照的第三个会话读到 1 条");
    assert.equal(beforeDetail, "读了 5 个会话，其中 2 个没读成");
    assert.ok(resolveOld !== undefined && rejectOld !== undefined, "两个超时会话都要留下触发器");
    resolveOld(goodHistory("假群甲"));
    rejectOld(new Error("迟到的拒绝"));
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const after = await pending;
    if (!after.ok) throw new Error("结果不该被迟到调用改写");
    assert.equal(after.items.length, before, "迟到 resolve 不能塞进已汇总的条目");
    assert.equal(after.detail, beforeDetail);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    t.mock.timers.reset();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, [], "迟到的拒绝已被内部 catch 接住");
});

test("Q21 部分失败且有会话没来得及读：detail 逐字带「另有 N 个会话没来得及读取」，已读行保留", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = {
      callTool: async (tool: string, args: Record<string, unknown>) => {
        if (tool === "wx_chats") {
          return delayed(26_500, chatsJson([
            { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
            { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
            { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
          ]));
        }
        return String(args["name"]) === "假群乙" ? never() : Promise.resolve(goodHistory(String(args["name"])));
      },
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    if (!res.ok) throw new Error("已有会话读成，算 partial");
    assert.equal(res.partial, true);
    assert.equal(res.detail, "读了 2 个会话，其中 1 个没读成，另有 1 个会话没来得及读取");
    assert.deepEqual(res.items.map((i) => i.conversationName), ["假群甲"]);
  } finally {
    t.mock.timers.reset();
  }
});

test("Q22 所有会话消息结构都认不出：整源 unparsed，逐字点名会话，不冒充没有消息", async () => {
  const client = threeChatClient((name) => jsonResult({ name, count: 1, since: "2026-12-07" }));
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  assert.equal(res.ok, false);
  if (res.ok) throw new Error("unreachable");
  assert.equal(res.status, "unparsed");
  assert.equal(res.detail, "读了 3 个会话，消息结构都认不出：「假群甲」、「假群乙」、「假联系人丙」");
});

test("Q23 全部失败且有会话没来得及读：整源 failed，detail 逐字带「另有 1 个会话没来得及读取」", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-14T00:00:00Z") });
  try {
    const client = {
      callTool: async (tool: string) => {
        if (tool === "wx_chats") {
          return delayed(26_000, chatsJson([
            { name: "假群甲", last_ts: sec(2026, 12, 13, 10, 0) },
            { name: "假群乙", last_ts: sec(2026, 12, 12, 10, 0) },
            { name: "假联系人丙", last_ts: sec(2026, 12, 11, 10, 0) },
          ]));
        }
        return never();
      },
    } as unknown as McpHttpClient;
    const pending = fetchWechatRecentMessages({ enabled: true, client });
    await drainTimers(t);
    const res = await pending;
    assert.equal(res.ok, false);
    if (res.ok) throw new Error("unreachable");
    assert.equal(res.status, "failed");
    assert.equal(res.detail, "读了 2 个会话，都没读成：「假群甲」、「假群乙」，另有 1 个会话没来得及读取");
  } finally {
    t.mock.timers.reset();
  }
});

test("Q24 单个会话 ts 超出 Date 范围：该会话算没读成，另两个会话行保留，异常原文不外泄", async () => {
  const client = threeChatClient((name) =>
    name === "假群乙" ? historyJson(name, [fakeMsg(1e20, "麻烦你明天把假材料发我")]) : goodHistory(name),
  );
  const res = await fetchWechatRecentMessages({ enabled: true, client });
  if (!res.ok) throw new Error("另两个会话读成了");
  assert.equal(res.partial, true);
  assert.equal(res.detail, "读了 3 个会话，其中 1 个没读成");
  assert.deepEqual(res.items.map((i) => i.conversationName), ["假群甲", "假联系人丙"]);
  assert.ok(!JSON.stringify(res).includes("RangeError"), "内部异常原文不许外泄");
});
