/**
 * src/bridge/feishu-transport.test.ts —— 飞书发送原语的验收（不连真 API）。
 * 用假 fetch 钉住路径 / 请求体 / 鉴权头 / token 缓存 / webhook 载荷，
 * 以及没有凭据时抛清晰错误（错误里不能出现凭据本身）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { patchCard, sendText, sendWebhook } from "./feishu-transport.ts";

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(reply: (url: string, init: RequestInit) => unknown): { impl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const options = init ?? {};
    calls.push({ url, init: options });
    return new Response(JSON.stringify(reply(url, options)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/** 每个用例隔离 HOME：凭据只从 ~/.allbot/allbot.json 的私有 loader 读。 */
function isolatedHome(config: unknown | null): { restore: () => void } {
  const prevHome = process.env.HOME;
  const prevUser = process.env.USERPROFILE;
  const dir = mkdtempSync(join(tmpdir(), "feishu-transport-"));
  if (config !== null) {
    mkdirSync(join(dir, ".allbot"), { recursive: true });
    writeFileSync(join(dir, ".allbot", "allbot.json"), JSON.stringify(config), "utf8");
  }
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return {
    restore: () => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUser === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUser;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function withApp(appId: string): { restore: () => void } {
  return isolatedHome({ channels: { feishu: { appId, appSecret: "unit_test_secret" } } });
}

function tokenReply(url: string): unknown {
  return url.includes("tenant_access_token")
    ? { code: 0, tenant_access_token: "tok_unit" }
    : { code: 0, data: { message_id: "om_unit" } };
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>;
}

test("sendText：直连 OpenAPI 的路径、请求体、鉴权头都对", async () => {
  const home = withApp("cli_send_text");
  try {
    const { impl, calls } = fakeFetch(tokenReply);
    await sendText("oc_chat", "你好", { fetchImpl: impl });

    assert.equal(calls.length, 2, "先换 token，再发消息");
    assert.equal(
      calls[0]?.url,
      "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
    );
    assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
      app_id: "cli_send_text",
      app_secret: "unit_test_secret",
    });

    const msg = calls[1]!;
    assert.equal(msg.url, "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    assert.equal(msg.init.method, "POST");
    assert.equal(headersOf(msg.init).authorization, "Bearer tok_unit");
    assert.deepEqual(JSON.parse(String(msg.init.body)), {
      receive_id: "oc_chat",
      msg_type: "text",
      content: JSON.stringify({ text: "你好" }),
    });
  } finally {
    home.restore();
  }
});

test("token 缓存：同一 fetch 实例连发两条只换一次 token", async () => {
  const home = withApp("cli_token_cache");
  try {
    const { impl, calls } = fakeFetch(tokenReply);
    await sendText("oc_chat", "第一条", { fetchImpl: impl });
    await sendText("oc_chat", "第二条", { fetchImpl: impl });

    assert.equal(
      calls.filter((c) => c.url.includes("tenant_access_token")).length,
      1,
      "token 必须复用，不能每条消息都换",
    );
    assert.equal(calls.filter((c) => c.url.includes("/im/v1/messages?")).length, 2);
    assert.equal(headersOf(calls[2]!.init).authorization, "Bearer tok_unit");
  } finally {
    home.restore();
  }
});

test("patchCard：原地更新走 PATCH /im/v1/messages/:message_id", async () => {
  const home = withApp("cli_patch_card");
  try {
    const { impl, calls } = fakeFetch(tokenReply);
    const card = { config: { wide_screen_mode: true }, elements: [] };
    await patchCard("om_abc", card, { fetchImpl: impl });

    const patch = calls[1]!;
    assert.equal(patch.url, "https://open.feishu.cn/open-apis/im/v1/messages/om_abc");
    assert.equal(patch.init.method, "PATCH");
    assert.equal(headersOf(patch.init).authorization, "Bearer tok_unit");
    assert.deepEqual(JSON.parse(String(patch.init.body)), { content: JSON.stringify(card) });
  } finally {
    home.restore();
  }
});

test("sendWebhook：载荷原样 POST，code=0 才算成功", async () => {
  const { impl, calls } = fakeFetch(() => ({ code: 0, msg: "success" }));
  const payload = { msg_type: "text", content: { text: "日报" } };
  await sendWebhook("https://example.invalid/hook", payload, impl);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, "https://example.invalid/hook");
  assert.equal(calls[0]?.init.method, "POST");
  assert.equal(headersOf(calls[0]!.init)["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), payload);
});

test("sendWebhook：非 0 code / HTTP 失败抛带 detail 的错误", async () => {
  const bad = (async () => new Response('{"code":19021,"msg":"sign match fail"}', { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => sendWebhook("https://example.invalid/hook", { msg_type: "text" }, bad),
    /19021/,
  );

  const down = (async () => new Response('{"code":500}', { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(
    () => sendWebhook("https://example.invalid/hook", { msg_type: "text" }, down),
    /HTTP 500/,
  );
});

test("无凭据：sendText 抛清晰错误，且不发任何网络请求", async () => {
  const home = isolatedHome(null);
  try {
    const { impl, calls } = fakeFetch(tokenReply);
    await assert.rejects(
      () => sendText("oc_chat", "x", { fetchImpl: impl }),
      /allbot\.json|凭据/,
    );
    assert.equal(calls.length, 0, "没凭据时不能拿空 appId 去换 token");
  } finally {
    home.restore();
  }
});
