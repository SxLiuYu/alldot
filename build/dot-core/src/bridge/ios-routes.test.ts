/**
 * src/bridge/ios-routes.test.ts —— Stardive × charlie 手机屏幕动作规划接口验收：
 * `POST /dot/bridge/v2/ios/action`（非流式 JSON）。
 *
 * 走桥路由 handler 的 HTTP seam（进程内起 127.0.0.1:0，不连外网），临时账本 +
 * 临时 allbot.json，注入 mock fetch 当视觉模型。不真的联网、不读本机密钥。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appendEvent, createTask, migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { createBridgeRouteHandler, type BridgeRouteDeps } from "./index.ts";
import { BRIDGE_V2_BASE, BRIDGE_V2_ENDPOINTS } from "./routes.ts";
import { bridgeUpstreamPath } from "./server.ts";

const TOKEN = "ios-routes-test-token-0123456789";
const VISION_KEY = "sk-vision-secret-key-0123456789abcdef";
const POOL_KEY = "pool-secret-key-0123456789abcdef";
const SCREENSHOT_B64 = Buffer.from("fake-jpeg-bytes-for-test").toString("base64");

const ALLBOT_WITH_VISION = {
  models: {
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:3065/v1",
        api: "openai-completions",
        apiKey: POOL_KEY,
        models: [{ id: "text-only", input: ["text"] }],
      },
      bailian: {
        baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
        api: "openai-completions",
        apiKey: VISION_KEY,
        models: [
          { id: "kimi-k2.5", input: ["text", "image"] },
          { id: "qwen3.5-plus", input: ["text", "image"] },
        ],
      },
      other: {
        baseUrl: "https://example.invalid/v1",
        api: "anthropic-messages",
        apiKey: "other-secret-key-0123456789abcdef",
        models: [{ id: "vision-other", input: ["text", "image"] }],
      },
    },
  },
};

interface Harness {
  db: LedgerDb;
  url: string;
  cleanup: () => Promise<void>;
}

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function mockVisionFetch(
  content = 'tap 5\ndone "计算完成"',
  opts: { status?: number; rawBody?: string; rejectWith?: Error } = {},
): { calls: CapturedCall[]; fetchImpl: typeof fetch } {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    if (opts.rejectWith !== undefined) throw opts.rejectWith;
    if (opts.rawBody !== undefined) {
      return new Response(opts.rawBody, { status: opts.status ?? 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: opts.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function startHarness(
  opts: { allbot?: unknown; fetchImpl?: typeof fetch; model?: string } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-ios-routes-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const allbotConfigPath = join(dir, "allbot.json");
  writeFileSync(allbotConfigPath, JSON.stringify(opts.allbot ?? ALLBOT_WITH_VISION), "utf8");
  const deps: BridgeRouteDeps = {
    db,
    token: TOKEN,
    allbotConfigPath,
    ...(opts.fetchImpl === undefined ? {} : { iosActionFetch: opts.fetchImpl }),
    ...(opts.model === undefined ? {} : { iosActionModel: opts.model }),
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
    url: `http://127.0.0.1:${addr.port}`,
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

function authHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };
}

function actionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    endpoint_id: "ios-stardive-1",
    conversation_id: "main",
    voice_session_id: "vs_1",
    instruction: "帮我按 5",
    sentence_unfinished: false,
    history: [
      { action: "tap 3", target: "Calculator", outcome: "ok" },
      "junk-entry",
      { action: 123 },
      null,
    ],
    screen: {
      width: 390,
      height: 844,
      app_bundle_id: "com.apple.calculator",
      keyboard_visible: false,
      elements: [
        { index: 1, kind: "Button", label: "5", x: 100, y: 200 },
        { index: 2, kind: "Button", label: "+", x: 180, y: 200 },
      ],
    },
    screenshot_base64: SCREENSHOT_B64,
    ...overrides,
  };
}

async function postAction(
  h: Harness,
  body: unknown,
  headers: Record<string, string> = authHeaders(),
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const res = await fetch(`${h.url}${BRIDGE_V2_ENDPOINTS.iosAction}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

test("ios/action 登记在 v2 端点表，8799 的 /bridge/v2/ios/action 转发到 /dot/bridge/v2/ios/action", () => {
  assert.equal(BRIDGE_V2_ENDPOINTS.iosAction, `${BRIDGE_V2_BASE}/ios/action`);
  assert.equal(bridgeUpstreamPath("/v2/ios/action"), "/dot/bridge/v2/ios/action");
});

test("ios/action 沿用桥 token 鉴权；非 POST 回 405", async () => {
  const fx = await startHarness({ fetchImpl: mockVisionFetch().fetchImpl });
  try {
    const anon = await fetch(`${fx.url}/dot/bridge/v2/ios/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(actionBody()),
    });
    assert.equal(anon.status, 401);
    const wrong = await postAction(fx, actionBody(), {
      "Content-Type": "application/json",
      "x-dot-bridge-token": "wrong-token",
    });
    assert.equal(wrong.status, 401);
    const get = await fetch(`${fx.url}/dot/bridge/v2/ios/action`, { headers: authHeaders() });
    assert.equal(get.status, 405);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action 200：调 openai-completions 视觉模型（优先 qwen3.5-plus），回动作行纯文本", async () => {
  const mock = mockVisionFetch('tap 5\ndone "计算完成"');
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.text, 'tap 5\ndone "计算完成"');
    assert.equal(res.json.model, "qwen3.5-plus", "优先用 qwen3.5-plus，不是清单里排前面的 kimi");
    const raw = JSON.stringify(res.json);
    assert.equal(raw.includes(VISION_KEY), false, "返回体不能带 key");
    assert.equal(raw.includes(SCREENSHOT_B64), false, "返回体不能带截图");

    assert.equal(mock.calls.length, 1);
    const call = mock.calls[0]!;
    assert.equal(call.url, "https://coding.dashscope.aliyuncs.com/v1/chat/completions");
    assert.equal(call.method, "POST");
    assert.equal(call.headers.authorization, `Bearer ${VISION_KEY}`);
    assert.equal(call.body.model, "qwen3.5-plus");
    assert.equal(call.body.max_tokens, 1024);
    assert.equal(call.body.temperature, 0);
    assert.equal(call.body.stream, false);

    const messages = call.body.messages as Array<{ role: string; content: unknown }>;
    assert.equal(messages[0]?.role, "system");
    const system = String(messages[0]?.content ?? "");
    for (const line of ["tap <n>", "tap_xy <x> <y>", 'type "<text>"', "enter", "swipe", "home", 'open "<app name>"', "wait", 'confirm "<what>"', 'say "<text>"', 'done "<few words>"']) {
      assert.ok(system.includes(line), `系统提示词缺动作行：${line}`);
    }
    assert.equal(messages[1]?.role, "user");
    const parts = messages[1]?.content as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(parts), "带截图时 user content 用 OpenAI 视觉数组格式");
    const textPart = parts.find((p) => p.type === "text");
    const userText = String(textPart?.text ?? "");
    assert.ok(userText.includes("Instruction: 帮我按 5"));
    assert.ok(userText.includes("tap 3 (Calculator) -> ok"), "历史步骤进 user 文本");
    assert.equal(userText.includes("junk-entry"), false, "坏历史条目被容错跳过");
    assert.ok(userText.includes("390x844"), "屏幕尺寸进 user 文本");
    assert.ok(userText.includes("com.apple.calculator"), "app bundle id 进 user 文本");
    assert.ok(userText.includes('1 Button "5" at 100,200'), "元素行格式 <n> <Kind> \"<label>\" at x,y");
    const imagePart = parts.find((p) => p.type === "image_url");
    assert.deepEqual(imagePart?.image_url, { url: `data:image/jpeg;base64,${SCREENSHOT_B64}` });

    const event = fx.db
      .prepare("SELECT payload_json FROM events WHERE type = 'ios_action_planned'")
      .get() as { payload_json?: string } | undefined;
    assert.ok(event !== undefined, "可选的账本事件记一条");
    const eventText = String(event.payload_json ?? "");
    assert.equal(eventText.includes(VISION_KEY), false, "事件不记 key");
    assert.equal(eventText.includes(SCREENSHOT_B64), false, "事件不记截图");
  } finally {
    await fx.cleanup();
  }
});

test("ios/action 没截图时 user content 是纯文本；DOT_IOS_ACTION_MODEL / 注入可改模型；未说完要标记", async () => {
  const mock = mockVisionFetch("wait");
  const fx = await startHarness({ fetchImpl: mock.fetchImpl, model: "kimi-k2.5" });
  try {
    const res = await postAction(
      fx,
      actionBody({ screenshot_base64: undefined, sentence_unfinished: true, history: [] }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.json.model, "kimi-k2.5");
    const messages = mock.calls[0]?.body.messages as Array<{ role: string; content: unknown }>;
    const user = messages[1]?.content;
    assert.equal(typeof user, "string", "没截图时 user content 是字符串");
    assert.ok(String(user).includes("unfinished"), "未说完的指令要标 unfinished");
    assert.ok(String(user).includes("Steps already taken: none"));
  } finally {
    await fx.cleanup();
  }

  const prev = process.env.DOT_IOS_ACTION_MODEL;
  process.env.DOT_IOS_ACTION_MODEL = "kimi-k2.5";
  try {
    const mockEnv = mockVisionFetch("wait");
    const fxEnv = await startHarness({ fetchImpl: mockEnv.fetchImpl });
    try {
      const res = await postAction(fxEnv, actionBody({ screenshot_base64: undefined }));
      assert.equal(res.status, 200);
      assert.equal(res.json.model, "kimi-k2.5", "环境变量 DOT_IOS_ACTION_MODEL 覆盖默认模型");
    } finally {
      await fxEnv.cleanup();
    }
  } finally {
    if (prev === undefined) delete process.env.DOT_IOS_ACTION_MODEL;
    else process.env.DOT_IOS_ACTION_MODEL = prev;
  }
});

test("ios/action：instruction 缺/空/非字符串/超 2000 字 → 400 bad_instruction，不调模型", async () => {
  const mock = mockVisionFetch();
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const cases: Array<Record<string, unknown>> = [
      actionBody({ instruction: undefined }),
      actionBody({ instruction: "   " }),
      actionBody({ instruction: 123 }),
      actionBody({ instruction: "动".repeat(2001) }),
    ];
    for (const body of cases) {
      const res = await postAction(fx, body);
      assert.equal(res.status, 400);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error, "bad_instruction");
      assert.equal(typeof res.json.message, "string");
    }
    assert.equal(mock.calls.length, 0, "参数不合法不调模型");
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：screen 缺/非法 → 400 bad_screen，不调模型", async () => {
  const mock = mockVisionFetch();
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const goodScreen = actionBody().screen as Record<string, unknown>;
    const goodEl = { index: 1, kind: "Button", label: "5", x: 100, y: 200 };
    const cases: Array<Record<string, unknown>> = [
      actionBody({ screen: undefined }),
      actionBody({ screen: null }),
      actionBody({ screen: { ...goodScreen, width: 0 } }),
      actionBody({ screen: { ...goodScreen, elements: "not-array" } }),
      actionBody({ screen: { ...goodScreen, elements: [{ ...goodEl, index: 0 }] } }),
      actionBody({ screen: { ...goodScreen, elements: [{ ...goodEl, index: 1.5 }] } }),
      actionBody({ screen: { ...goodScreen, elements: [{ ...goodEl, x: "100" }] } }),
      actionBody({ screen: { ...goodScreen, elements: [{ ...goodEl, label: 123 }] } }),
      actionBody({ screen: { ...goodScreen, elements: [{ ...goodEl, kind: null }] } }),
    ];
    for (const body of cases) {
      const res = await postAction(fx, body);
      assert.equal(res.status, 400, JSON.stringify(body.screen));
      assert.equal(res.json.ok, false);
      assert.equal(res.json.error, "bad_screen");
      assert.equal(typeof res.json.message, "string");
    }
    assert.equal(mock.calls.length, 0, "参数不合法不调模型");
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：没有可用视觉模型 → 503 model_unavailable，不调模型", async () => {
  const mock = mockVisionFetch();
  const noVision = {
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:3065/v1",
          api: "openai-completions",
          apiKey: POOL_KEY,
          models: [{ id: "text-only", input: ["text"] }],
        },
        other: {
          baseUrl: "https://example.invalid/v1",
          api: "anthropic-messages",
          apiKey: "other-secret-key-0123456789abcdef",
          models: [{ id: "vision-other", input: ["text", "image"] }],
        },
      },
    },
  };
  const fx = await startHarness({ allbot: noVision, fetchImpl: mock.fetchImpl });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 503);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, "model_unavailable");
    assert.equal(typeof res.json.message, "string");
    assert.equal(mock.calls.length, 0);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：模型非 2xx → 502 model_failed，错误 ≤200 字且不带 key/截图/上游正文", async () => {
  const mock = mockVisionFetch("", {
    status: 500,
    rawBody: JSON.stringify({ error: `echo ${VISION_KEY} data:image/jpeg;base64,${SCREENSHOT_B64}` }),
  });
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 502);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, "model_failed");
    const message = String(res.json.message ?? "");
    assert.ok(message.length > 0 && message.length <= 200, `错误要 ≤200 字：${message.length}`);
    assert.equal(message.includes(VISION_KEY), false, "错误不能带 key");
    assert.equal(message.includes(SCREENSHOT_B64), false, "错误不能带截图");
    assert.equal(JSON.stringify(res.json).includes("echo"), false, "不回显上游错误正文");
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：模型连不上或空正文 → 502 model_failed，错误不带 key", async () => {
  const rejecting = mockVisionFetch("", { rejectWith: new Error(`connect ECONNREFUSED Bearer ${VISION_KEY}`) });
  const fx = await startHarness({ fetchImpl: rejecting.fetchImpl });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 502);
    assert.equal(res.json.error, "model_failed");
    const message = String(res.json.message ?? "");
    assert.ok(message.length <= 200);
    assert.equal(message.includes(VISION_KEY), false, "网络错误也不能带 key");
  } finally {
    await fx.cleanup();
  }

  const empty = mockVisionFetch("");
  const fxEmpty = await startHarness({ fetchImpl: empty.fetchImpl });
  try {
    const res = await postAction(fxEmpty, actionBody());
    assert.equal(res.status, 502);
    assert.equal(res.json.error, "model_failed");
  } finally {
    await fxEmpty.cleanup();
  }
});

test("ios/action：显式指定模型可直选未标 image 的本机池模型；默认仍回落到标 image 的模型", async () => {
  const localOnly = {
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:3065/v1",
          api: "openai-completions",
          apiKey: POOL_KEY,
          models: [{ id: "agnes-2.5-flash", input: ["text"] }],
        },
      },
    },
  };
  const mock = mockVisionFetch('done "本机池"');
  const fx = await startHarness({ allbot: localOnly, fetchImpl: mock.fetchImpl, model: "agnes-2.5-flash" });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.model, "agnes-2.5-flash");
    assert.equal(mock.calls[0]?.url, "http://127.0.0.1:3065/v1/chat/completions");
  } finally {
    await fx.cleanup();
  }

  // 没有显式指定时，未标 image 的模型不算视觉模型 → 503
  const mockDefault = mockVisionFetch();
  const fxDefault = await startHarness({ allbot: localOnly, fetchImpl: mockDefault.fetchImpl });
  try {
    const res = await postAction(fxDefault, actionBody());
    assert.equal(res.status, 503);
    assert.equal(mockDefault.calls.length, 0);
  } finally {
    await fxDefault.cleanup();
  }
});

test("ios/action：identifier、label 回落、角落按钮方位提示与最新系统规则", async () => {
  const mock = mockVisionFetch("tap 1");
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const body = actionBody({
      screenshot_base64: undefined,
      screen: {
        width: 390,
        height: 844,
        app_bundle_id: "com.apple.MobileSMS",
        keyboard_visible: false,
        elements: [
          { index: 1, kind: "Button", label: "发送", identifier: "compose.sendButton", x: 350, y: 100 },
          { index: 2, kind: "Button", label: "", identifier: "sendButton", x: 10, y: 820 },
          { index: 3, kind: "TextField", label: "消息", identifier: "messageInput", x: 195, y: 400 },
          { index: 4, kind: "Key", label: "unlabelled key", identifier: "", x: 195, y: 700 },
        ],
      },
    });
    const res = await postAction(fx, body);
    assert.equal(res.status, 200);
    const messages = mock.calls[0]?.body.messages as Array<{ role: string; content: unknown }>;
    const system = String(messages[0]?.content ?? "");
    for (const rule of [
      "Compose post",
      "unlabelled key",
      "one pixel per point",
      "Copy its y from a listed element in the same row",
      "the name in brackets is what was tapped",
    ]) {
      assert.ok(system.includes(rule), `系统提示词应包含最新规则：${rule}`);
    }
    const userText = String(messages[1]?.content ?? "");
    assert.ok(
      userText.includes('1 Button "发送" at 350,100 [top right] id:compose.sendButton'),
      `角落按钮应带方位和 id 提示：\n${userText}`,
    );
    assert.ok(
      userText.includes('2 Button "sendButton" at 10,820'),
      `label 为空时应显示 identifier，且无 label 时不加按钮提示：\n${userText}`,
    );
    assert.ok(userText.includes('3 TextField "消息" at 195,400'), userText);
    assert.ok(userText.includes('4 Key "unlabelled key" at 195,700'), userText);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：元素超过 200 时优先保留可交互元素（保持原 index 与顺序）", async () => {
  const mock = mockVisionFetch("tap 201");
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const elements: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 200; i += 1) {
      elements.push({ index: i, kind: "StaticText", label: `文字${i}`, x: 10, y: i });
    }
    elements.push({ index: 201, kind: "Button", label: "目标按钮", x: 195, y: 800 });
    const res = await postAction(
      fx,
      actionBody({ screenshot_base64: undefined, screen: { width: 390, height: 844, elements } }),
    );
    assert.equal(res.status, 200);
    const messages = mock.calls[0]?.body.messages as Array<{ role: string; content: unknown }>;
    const userText = String(messages[1]?.content ?? "");
    const lines = userText.split("\n");
    const start = lines.indexOf("Elements:");
    const elementLines = lines.slice(start + 1);
    assert.equal(elementLines.length, 200, "仍只发 200 条元素");
    assert.ok(userText.includes("201 Button \"目标按钮\""), "可交互按钮优先保留，index 不重排");
    assert.equal(userText.includes("200 StaticText"), false, "最末一条静态文本被挤出");
    assert.equal(elementLines[0], '1 StaticText "文字1" at 10,1', "原顺序保持");
  } finally {
    await fx.cleanup();
  }
});

test("phone/results：按 endpoint_id 拉取终态结果并确认，鉴权与 405 正确", async () => {
  const fx = await startHarness({ fetchImpl: mockVisionFetch().fetchImpl });
  try {
    const created = createTask(fx.db, {
      id: "task_phone_1",
      state: "done",
      intent: "查一下快递",
      declared: {},
      source: "phone",
      source_ref: { channel: "phone", endpoint_id: "ios-stardive-1" },
    });
    const taskId = created.id;
    appendEvent(fx.db, { type: "worker_conclusion", task_id: taskId, payload: { text: "快递明天到" } });

    const anon = await fetch(`${fx.url}${BRIDGE_V2_ENDPOINTS.phoneResults}?endpoint_id=ios-stardive-1`);
    assert.equal(anon.status, 401);

    const get = await fetch(`${fx.url}${BRIDGE_V2_ENDPOINTS.phoneResults}?endpoint_id=ios-stardive-1`, {
      headers: authHeaders(),
    });
    assert.equal(get.status, 200);
    const list = (await get.json()) as { ok: boolean; events: Array<Record<string, unknown>> };
    assert.equal(list.ok, true);
    assert.equal(list.events.length, 1);
    assert.equal(list.events[0]?.task_id, taskId);
    assert.equal(list.events[0]?.text, "快递明天到");

    const wrongMethod = await fetch(`${fx.url}${BRIDGE_V2_ENDPOINTS.phoneResults}?endpoint_id=ios-stardive-1`, {
      method: "POST",
      headers: authHeaders(),
    });
    assert.equal(wrongMethod.status, 405);

    const ack = await fetch(`${fx.url}${BRIDGE_V2_ENDPOINTS.phoneResultsAck}`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ endpoint_id: "ios-stardive-1", ids: [`result:${taskId}`] }),
    });
    assert.equal(ack.status, 200);
    assert.deepEqual(await ack.json(), { ok: true, acked: 1 });

    const after = await fetch(`${fx.url}${BRIDGE_V2_ENDPOINTS.phoneResults}?endpoint_id=ios-stardive-1`, {
      headers: authHeaders(),
    });
    assert.deepEqual(((await after.json()) as { events: unknown[] }).events, []);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：首选模型 429 冷却时自动换同池模型；全部失败才回 502", async () => {
  const allbot = {
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:3065/v1",
          api: "openai-completions",
          apiKey: POOL_KEY,
          models: [
            { id: "deepseek-v4.1-flash", input: ["text"] },
            { id: "agnes-2.5-flash", input: ["text"] },
          ],
        },
      },
    },
  };
  const calls: string[] = [];
  const failoverFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const model = String(body.model ?? "");
    calls.push(model);
    if (model === "agnes-2.5-flash") {
      return new Response(JSON.stringify({ error: { code: "routing_cooldown" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "tap 1" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const fx = await startHarness({ allbot, fetchImpl: failoverFetch, model: "agnes-2.5-flash" });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.text, "tap 1");
    assert.equal(res.json.model, "deepseek-v4.1-flash");
    assert.deepEqual(calls, ["agnes-2.5-flash", "deepseek-v4.1-flash"]);
  } finally {
    await fx.cleanup();
  }

  const allFailCalls: string[] = [];
  const allFailFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    allFailCalls.push(String(body.model ?? ""));
    return new Response(JSON.stringify({ error: { code: "routing_cooldown" } }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const fxFail = await startHarness({ allbot, fetchImpl: allFailFetch, model: "agnes-2.5-flash" });
  try {
    const res = await postAction(fxFail, actionBody());
    assert.equal(res.status, 502);
    assert.equal(res.json.error, "model_failed");
    assert.ok(String(res.json.message).includes("429"));
    assert.equal(allFailCalls.length, 2, "同池所有候选都试过");
  } finally {
    await fxFail.cleanup();
  }
});

test("ios/action：同名模型同时配在云和本机池时优先本机池", async () => {
  const allbot = {
    models: {
      providers: {
        bond: {
          baseUrl: "https://bond.invalid/v1",
          api: "openai-completions",
          apiKey: POOL_KEY,
          models: [{ id: "deepseek-v4.1-flash", input: ["text"] }],
        },
        local: {
          baseUrl: "http://127.0.0.1:3065/v1",
          api: "openai-completions",
          apiKey: POOL_KEY,
          models: [{ id: "deepseek-v4.1-flash", input: ["text"] }],
        },
      },
    },
  };
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ choices: [{ message: { content: 'done "ok"' } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const fx = await startHarness({ allbot, fetchImpl, model: "deepseek-v4.1-flash" });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.model, "deepseek-v4.1-flash");
    assert.deepEqual(urls, ["http://127.0.0.1:3065/v1/chat/completions"]);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：新增字段类型错误照样 400 bad_screen", async () => {
  const mock = mockVisionFetch();
  const fx = await startHarness({ fetchImpl: mock.fetchImpl });
  try {
    const res = await postAction(
      fx,
      actionBody({
        screen: {
          width: 390,
          height: 844,
          elements: [{ index: 1, kind: "Button", label: "x", identifier: 123, x: 1, y: 2 }],
        },
      }),
    );
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "bad_screen");
    assert.equal(mock.calls.length, 0);
  } finally {
    await fx.cleanup();
  }
});

test("ios/action：未注入 fetchImpl 时走直连（绕开系统代理），本地假模型可返回 200", async () => {
  const calls: Array<{ url?: string; method?: string; auth?: string }> = [];
  const upstream: Server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      raw += chunk;
    });
    req.on("end", () => {
      calls.push({ url: req.url, method: req.method, auth: req.headers.authorization });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: 'done "本地直连"' } }] }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const addr = upstream.address();
  assert.ok(addr !== null && typeof addr === "object");
  const allbot = {
    models: {
      providers: {
        localvision: {
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          api: "openai-completions",
          apiKey: VISION_KEY,
          models: [{ id: "qwen3.5-plus", input: ["text", "image"] }],
        },
      },
    },
  };
  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1"; // 坏代理：直连实现不应受它影响
  const fx = await startHarness({ allbot });
  try {
    const res = await postAction(fx, actionBody());
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.text, 'done "本地直连"');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "/v1/chat/completions");
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.auth, `Bearer ${VISION_KEY}`);
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
    await fx.cleanup();
    await new Promise<void>((resolve) => {
      upstream.closeAllConnections();
      upstream.close(() => resolve());
    });
  }
});
