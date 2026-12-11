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
import { createEmailQueryToolRunner, EMAIL_QUERY_TOOL_NAME } from "./email-query.ts";
import { createWechatQueryToolRunner, WECHAT_QUERY_TOOL_NAME } from "./wechat-query.ts";
import { createFeishuImToolRunner, FEISHU_IM_TOOL_NAME } from "./feishu-im.ts";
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

test("微信查询工具：配了地址才挂、动作只有五个只读、失败折文本", async () => {
  const seen: string[] = [];
  const okClient = {
    callTool: async (tool: string) => {
      seen.push(tool);
      return { ok: true as const, result: { content: [{ type: "text", text: "项目群：明天十点开会" }] }, sessionId: null };
    },
  } as unknown as McpHttpClient;
  const runner = createWechatQueryToolRunner({ enabled: true, mcpUrl: "http://127.0.0.1:8933/mcp", client: okClient });
  assert.ok(runner);
  const json = toolJson(runner);
  for (const banned of ["send", "commit", "input", "open"]) {
    assert.ok(!json.includes(banned), `只读约束：工具定义里不许出现 ${banned}`);
  }
  assert.deepEqual(actionsOf(defOf(runner, WECHAT_QUERY_TOOL_NAME)), ["chats", "list", "messages", "read", "history"]);

  const ok = await runner.run(WECHAT_QUERY_TOOL_NAME, JSON.stringify({ action: "chats" }));
  assert.ok(ok.includes("项目群"), ok);
  assert.deepEqual(seen, ["wx_chats"], "发给 wechat-mcp 的是 wx_chats");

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
