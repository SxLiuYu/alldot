/**
 * src/bridge/shortcut-routes.test.ts —— iOS 快捷指令薄封装的端到端与错误用例。
 * 复用统一消息入口（/bridge/v2/messages）与 brain_status，不新增鉴权入口或任务状态。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBridgeService } from "./server.ts";
import { formatShortcutStatus, mapShortcutAskResponse, parseShortcutAsk, SHORTCUT_TASK_ACK_TEXT } from "./shortcut-routes.ts";

const TOKEN = "shortcut-test-token";

type GatewayHandler = (url: string, init: RequestInit) => Response;

function setup(handler: GatewayHandler) {
  const dir = mkdtempSync(join(tmpdir(), "dot-shortcut-test-"));
  const dotDir = join(dir, "dot");
  mkdirSync(dotDir, { recursive: true });
  writeFileSync(join(dotDir, "bridge-token"), `${TOKEN}\n`, "utf8");
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ url, body });
    return handler(url, init ?? {});
  }) as typeof fetch;
  const service = createBridgeService({
    port: 0,
    host: "127.0.0.1",
    gatewayToken: "gw-token",
    fetchImpl,
    pathOptions: {
      dotDir,
      tokenPath: join(dotDir, "bridge-token"),
      ledgerPath: join(dotDir, "ledger", "dot.db"),
      configPath: join(dotDir, "allbot.json"),
    },
    logger: () => {},
  });
  return { service, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const auth = { "x-dot-bridge-token": TOKEN, "content-type": "application/json" };

test("parseShortcutAsk：空文本/超长文本/非法 message_id 拒绝", () => {
  assert.equal(parseShortcutAsk({}).ok, false);
  assert.equal(parseShortcutAsk({ text: "   " }).ok, false);
  assert.equal(parseShortcutAsk({ text: "字".repeat(2001) }).ok, false);
  assert.equal(parseShortcutAsk({ text: "你好", message_id: "x".repeat(513) }).ok, false);
  const ok = parseShortcutAsk({ text: " 你好 ", conversation_id: "ios-siri" });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.text, "你好");
    assert.match(ok.value.message_id, /^ios-/);
    assert.equal(ok.value.conversation_id, "ios-siri");
  }
  const stable = parseShortcutAsk({ text: "你好", message_id: "fixed-id" });
  assert.equal(stable.ok, true);
  if (stable.ok) assert.equal(stable.value.message_id, "fixed-id");
});

test("mapShortcutAskResponse：silent 任务补准确受理语，错误保留稳定字段", () => {
  const task = mapShortcutAskResponse(200, { ok: true, kind: "task", silent: true, task_id: "t-1", text: "" });
  assert.equal(task.status, 200);
  assert.equal(task.body.text, SHORTCUT_TASK_ACK_TEXT);
  assert.equal(task.body.spoken, SHORTCUT_TASK_ACK_TEXT);
  assert.ok(!task.body.spoken.includes("办完告诉你"), "快捷指令不主动推回结果");
  assert.equal(task.body.task_id, "t-1");
  const misleading = mapShortcutAskResponse(200, {
    ok: true, kind: "task", text: "收到，办完告诉你", task_id: "t-2",
  });
  assert.equal(misleading.body.text, SHORTCUT_TASK_ACK_TEXT);
  assert.equal(misleading.body.spoken, SHORTCUT_TASK_ACK_TEXT);
  const err = mapShortcutAskResponse(502, { ok: false, error: "model_failed", message: "模型挂了" });
  assert.equal(err.body.ok, false);
  assert.equal(err.body.error, "model_failed");
  assert.equal(err.body.spoken, "模型挂了");
  assert.equal(err.body.task_id, null);
});

test("formatShortcutStatus：卡片/清单压成一行人话", () => {
  assert.equal(formatShortcutStatus("【任务 t-1】\n状态：运行中\n步骤：1/3"), "【任务 t-1】 状态：运行中 步骤：1/3");
  const json = JSON.stringify({
    tasks: [{ intent: "整理桌面", state: "running" }],
    approvals: [{ title: "删除旧文件" }],
  });
  assert.equal(formatShortcutStatus(json), "1 个任务在跑；最近一个：整理桌面；1 个待批；先批：删除旧文件");
  assert.equal(formatShortcutStatus("{}"), "现在没有在跑的任务，也没有待批的事。");
  assert.equal(formatShortcutStatus(""), "现在没有在跑的任务，也没有待批的事。");
});

test("formatShortcutStatus：对齐 /bridge/v1/status 真实结构（无 card / 无任务 / 待批）", () => {
  const realStatus = {
    ok: true,
    now: "2026-12-24T00:00:00.000Z",
    tasks: [{ id: "task_1", intent: "整理桌面", state: "running", stateLabel: "执行中", updatedAt: "2026-12-24T00:00:00.000Z", card: "【任务 task_1】整理桌面\n状态：执行中" }],
    cards: ["【任务 task_1】整理桌面\n状态：执行中"],
    approvals: [{ id: "apv_1", task_id: "task_1", title: "删除旧文件", status: "pending", tier: 2 }],
    recovery: null,
  };
  assert.equal(formatShortcutStatus(JSON.stringify(realStatus)), "【任务 task_1】整理桌面 状态：执行中");
  const realTaskCard = { ...realStatus, task: realStatus.tasks[0], task_id: "task_1", card: "【任务 task_1】整理桌面\n步骤：1/3" };
  assert.equal(formatShortcutStatus(JSON.stringify(realTaskCard), "task_1"), "【任务 task_1】整理桌面 步骤：1/3");
  // 真实 status 在无进度卡时没有 card/cards，只有 tasks/approvals 清单。
  const noCard = {
    ok: true, now: realStatus.now,
    tasks: [{ id: "task_1", intent: "整理桌面", state: "running", stateLabel: "执行中", updatedAt: "2026-12-24T00:00:00.000Z" }],
    cards: [], approvals: realStatus.approvals, recovery: null,
  };
  assert.equal(
    formatShortcutStatus(JSON.stringify(noCard)),
    "1 个任务在跑；最近一个：整理桌面；1 个待批；先批：删除旧文件",
  );
  const noTasks = { ok: true, now: realStatus.now, tasks: [], cards: [], approvals: realStatus.approvals, recovery: null };
  assert.equal(formatShortcutStatus(JSON.stringify(noTasks)), "1 个待批；先批：删除旧文件");
  assert.equal(formatShortcutStatus(JSON.stringify({ ...noTasks, approvals: [] })), "现在没有在跑的任务，也没有待批的事。");
  assert.equal(
    formatShortcutStatus(JSON.stringify({ ok: false, error: "task_not_found", message: "没有任务 nope" }), "nope"),
    "没有任务 nope",
  );
});

test("POST /api/shortcut/ask：成功回答返回稳定字段，走现有统一消息入口", async () => {
  const fx = setup(() => Response.json({
    ok: true, kind: "answer", text: "今晚十点关机。",
  }));
  const { url } = await fx.service.start();
  try {
    const res = await fetch(`${url}/api/shortcut/ask`, {
      method: "POST", headers: auth, body: JSON.stringify({ text: "今晚几点关机" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.kind, "answer");
    assert.equal(body.text, "今晚十点关机。");
    assert.equal(body.spoken, "今晚十点关机。");
    assert.equal(body.task_id, null);
    assert.equal(fx.calls.length, 1);
    assert.match(fx.calls[0]?.url ?? "", /\/dot\/bridge\/v2\/messages$/);
    assert.equal(fx.calls[0]?.body.channel, "shortcut");
    assert.equal(fx.calls[0]?.body.user_id, "ios-shortcut");
    assert.equal(fx.calls[0]?.body.text, "今晚几点关机");
    assert.match(String(fx.calls[0]?.body.message_id ?? ""), /^ios-/);

    const noAuth = await fetch(`${url}/api/shortcut/ask`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(noAuth.status, 401);
    const bearer = await fetch(`${url}/api/shortcut/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(bearer.status, 200);
    assert.equal(await fetch(`${url}/api/shortcut/ask`, { headers: auth }).then(r => r.status), 405);
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("POST /api/shortcut/ask：任务受理与 message_id 转发一致性", async () => {
  const fx = setup(() => Response.json({
    ok: true, kind: "task", silent: true, task_id: "task-42", text: "",
  }));
  const { url } = await fx.service.start();
  try {
    const body = JSON.stringify({ text: "整理下载文件夹", message_id: "shortcut-fixed-1" });
    const first = await fetch(`${url}/api/shortcut/ask`, { method: "POST", headers: auth, body });
    assert.equal(first.status, 200);
    const data = await first.json() as Record<string, unknown>;
    assert.equal(data.kind, "task");
    assert.equal(data.task_id, "task-42");
    assert.equal(data.spoken, SHORTCUT_TASK_ACK_TEXT);
    assert.equal(data.text, SHORTCUT_TASK_ACK_TEXT);
    const second = await fetch(`${url}/api/shortcut/ask`, { method: "POST", headers: auth, body });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), data);
    assert.equal(fx.calls[0]?.body.message_id, "shortcut-fixed-1");
    assert.equal(fx.calls[1]?.body.message_id, "shortcut-fixed-1", "相同 message_id 原样转发给网关，不验证服务端去重");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("POST /api/shortcut/ask：空文本 400、网关超时 504、网关错误透出稳定字段", async () => {
  const empty = setup(() => Response.json({ ok: true }));
  const { url: url1 } = await empty.service.start();
  try {
    const res = await fetch(`${url1}/api/shortcut/ask`, {
      method: "POST", headers: auth, body: JSON.stringify({ text: "" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(body.error, "bad_text");
    assert.equal(typeof body.spoken, "string");
  } finally {
    await empty.service.stop();
    empty.cleanup();
  }

  const aborted = setup(() => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  });
  const { url: url2 } = await aborted.service.start();
  try {
    const res = await fetch(`${url2}/api/shortcut/ask`, {
      method: "POST", headers: auth, body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(res.status, 504);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(body.error, "gateway_timeout");
  } finally {
    await aborted.service.stop();
    aborted.cleanup();
  }

  const failed = setup(() => Response.json(
    { ok: false, error: "model_failed", message: "模型暂时不可用" },
    { status: 502 },
  ));
  const { url: url3 } = await failed.service.start();
  try {
    const res = await fetch(`${url3}/api/shortcut/ask`, {
      method: "POST", headers: auth, body: JSON.stringify({ text: "你好" }),
    });
    assert.equal(res.status, 502);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.error, "model_failed");
    assert.equal(body.spoken, "模型暂时不可用");
  } finally {
    await failed.service.stop();
    failed.cleanup();
  }
});

test("GET /api/shortcut/status：纯文本一行；未知 task_id 与缺 token 有稳定错误", async () => {
  const fx = setup((url, init) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    if (url.includes("/dot/bridge/v1/status")) {
      if (body.task_id === "nope") {
        return Response.json({ ok: false, error: "task_not_found", message: "没有任务 nope" }, { status: 404 });
      }
      return Response.json({
        ok: true,
        tasks: [{ intent: "整理桌面", state: "running" }],
        approvals: [{ title: "删除旧文件" }],
        cards: ["【任务 t-1】整理桌面\n状态：运行中"],
      });
    }
    return Response.json({ ok: false, error: "task_not_found", message: "没有任务 nope" }, { status: 404 });
  });
  const { url } = await fx.service.start();
  try {
    const noAuth = await fetch(`${url}/api/shortcut/status`);
    assert.equal(noAuth.status, 401);

    const res = await fetch(`${url}/api/shortcut/status`, { headers: auth });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/plain/);
    const text = await res.text();
    assert.equal(text, "【任务 t-1】整理桌面 状态：运行中");
    assert.ok(!text.includes("\n"));

    const unknown = await fetch(`${url}/api/shortcut/status?task_id=nope`, { headers: auth });
    assert.equal(unknown.status, 502);
    const body = await unknown.json() as Record<string, unknown>;
    assert.equal(body.ok, false);
    assert.equal(body.error, "brain_status_failed");
    assert.match(String(body.spoken), /没有任务 nope/);

    const tooLong = await fetch(`${url}/api/shortcut/status?task_id=${"x".repeat(200)}`, { headers: auth });
    assert.equal(tooLong.status, 400);
    assert.equal(await fetch(`${url}/api/shortcut/status`, { headers: auth, method: "POST" }).then(r => r.status), 405);
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});
