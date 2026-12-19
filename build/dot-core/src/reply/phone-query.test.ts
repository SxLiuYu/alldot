/**
 * src/reply/phone-query.test.ts —— 直答通道 query_phone 只读工具的验收。
 *
 * 不连真手机：MCP 用假 transport。钉住：五个动作映射到正确的言出工具、
 * 摘要中文可读、缺 token/手机报错折成「手机查询失败：…」且不泄露 token、
 * 未知动作被拒、只读工具没有写动作。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import { createPhoneQueryToolRunner, PHONE_QUERY_TOOL_NAME } from "./phone-query.ts";

const TOKEN = "unit-test-phone-query-token-9";

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, result }),
  };
}

function makeTransport(handler: (name: string, args: Record<string, unknown>) => unknown) {
  const calls: Array<{ name: string; args: Record<string, unknown>; auth: string }> = [];
  const transport: McpTransport = {
    async post(body: string, headers: Record<string, string>): Promise<McpHttpResponse> {
      const msg = JSON.parse(body) as Record<string, unknown>;
      const method = String(msg["method"] ?? "");
      if (method === "initialize") return rpc(msg["id"], { protocolVersion: "2025-06-18" });
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = msg["params"] as { name: string; arguments?: Record<string, unknown> };
        const args = params.arguments ?? {};
        calls.push({ name: params.name, args, auth: headers["authorization"] ?? headers["Authorization"] ?? "" });
        const out = handler(params.name, args);
        if (out !== null && typeof out === "object" && "__error" in (out as Record<string, unknown>)) {
          return rpc(msg["id"], {
            isError: true,
            content: [{ type: "text", text: String((out as { __error: unknown }).__error ?? "") }],
          });
        }
        return rpc(msg["id"], { content: [{ type: "text", text: JSON.stringify(out) }] });
      }
      return { status: 404, headers: {}, body: "" };
    },
  };
  return { transport, calls };
}

const PAYLOADS: Record<string, Record<string, unknown>> = {
  mika_device_state: {
    status: "ready",
    enabled: true,
    credential_configured: true,
    device: { interactive: true, device_locked: false, helper_available: true, user_unlocked: true, ready: true },
  },
  mika_phone_screen: {
    ok: true,
    package: "com.tencent.mm",
    app: "微信",
    text: "张三：明天见",
    used_ocr: false,
    ocr_status: "not_needed",
    protected: false,
    truncated: false,
  },
  mika_phone_apps: {
    ok: true,
    apps: [{ package: "com.tencent.mm", label: "微信" }],
    count: 1,
    total: 12,
  },
  mika_phone_notifications: {
    ok: true,
    notifications: [{ at_ms: 1_700_000_000_000, package: "com.tencent.mm", title: "张三", text: "明天见" }],
    count: 1,
  },
  mika_call_state: {
    enabled: true,
    helper_connected: true,
    credentials_configured: true,
    phase: "idle",
    ai_active: false,
    auto_answer: false,
    sims: [{ id: "0", label: "中国移动", default: true }],
  },
};

test("query_phone：五个只读动作映射到言出 MCP，返回中文摘要且带 Bearer token", async () => {
  const { transport, calls } = makeTransport((name) => PAYLOADS[name] ?? { ok: true });
  const runner = createPhoneQueryToolRunner({
    enabled: true,
    mcpUrl: "http://127.0.0.1:8765/mcp",
    token: TOKEN,
    transport,
  });
  assert.ok(runner);
  assert.equal(runner.tools.length, 1);
  const fn = runner.tools[0] as { function: { name: string; parameters: { properties: Record<string, unknown> } } };
  assert.equal(fn.function.name, PHONE_QUERY_TOOL_NAME);
  assert.deepEqual(
    (fn.function.parameters.properties["action"] as { enum: string[] }).enum,
    ["status", "screen", "apps", "notifications", "calls"],
  );

  const run = (args: Record<string, unknown>) => runner.run(PHONE_QUERY_TOOL_NAME, JSON.stringify(args));
  const status = await run({ action: "status" });
  assert.match(status, /手机状态：ready/);
  assert.match(status, /已解锁/);
  assert.match(status, /可正常读取/);
  const screen = await run({ action: "screen" });
  assert.match(screen, /手机当前屏幕：微信（com.tencent.mm）/);
  assert.match(screen, /张三：明天见/);
  const apps = await run({ action: "apps", query: "微", limit: 5 });
  assert.match(apps, /手机已装应用 12 个/);
  assert.match(apps, /微信（com.tencent.mm）/);
  const notifications = await run({ action: "notifications" });
  assert.match(notifications, /手机最近通知 1 条/);
  assert.match(notifications, /张三 - 明天见/);
  const callsOut = await run({ action: "calls" });
  assert.match(callsOut, /手机通话状态：idle/);
  assert.match(callsOut, /SIM：中国移动/);

  assert.deepEqual(calls.map((c) => c.name), [
    "mika_device_state",
    "mika_phone_screen",
    "mika_phone_apps",
    "mika_phone_notifications",
    "mika_call_state",
  ]);
  assert.deepEqual(calls[1]?.args, { ocr: true, elements: false, max_chars: 8000 });
  assert.deepEqual(calls[2]?.args, { limit: 5, query: "微" });
  assert.ok(calls.every((c) => c.auth === `Bearer ${TOKEN}`));
  for (const text of [status, screen, apps, notifications, callsOut]) {
    assert.equal(text.includes(TOKEN), false, "摘要里不许出现 token");
  }
});

test("query_phone：真机 status 里 enabled/credential_configured 为 false 不误报成「助手未启用、没连上」", async () => {
  const { transport } = makeTransport((name) =>
    name === "mika_device_state"
      ? {
          status: "state",
          enabled: false,
          credential_configured: false,
          attempt_blocked: false,
          device: {
            interactive: false,
            keyguard_showing: true,
            device_locked: true,
            secure: true,
            helper_available: true,
            user_unlocked: true,
            ready: false,
          },
        }
      : { ok: true },
  );
  const runner = createPhoneQueryToolRunner({
    enabled: true,
    mcpUrl: "http://127.0.0.1:8765/mcp",
    token: TOKEN,
    transport,
  });
  assert.ok(runner);
  const out = await runner.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.match(out, /手机状态：已读到（言出 MCP 正常返回）/);
  assert.match(out, /远程唤醒\/解锁许可未开启/);
  assert.match(out, /锁屏凭据未配置/);
  assert.match(out, /无障碍助手可用/);
  assert.match(out, /只影响远程唤醒\/解锁，不影响/);
  assert.equal(out.includes("助手未启用"), false, out);
  assert.equal(out.includes("助手未配置"), false, out);
});

test("query_phone：status 带电量时显示电量与充电状态，旧版 APK 无电量字段保持原样", async () => {
  const mk = (device: Record<string, unknown>) =>
    createPhoneQueryToolRunner({
      enabled: true,
      mcpUrl: "http://127.0.0.1:8765/mcp",
      token: TOKEN,
      transport: makeTransport(() => ({
        status: "state",
        enabled: true,
        credential_configured: true,
        attempt_blocked: false,
        device,
      })).transport,
    });
  const baseDevice = {
    interactive: true,
    keyguard_showing: false,
    device_locked: false,
    secure: true,
    helper_available: true,
    user_unlocked: true,
    ready: true,
  };

  const charging = mk({ ...baseDevice, battery_percent: 85, battery_charging: true });
  assert.ok(charging);
  const chargingOut = await charging.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.match(chargingOut, /电量 85%（充电中）/);
  assert.equal(chargingOut.includes("未充电"), false, chargingOut);

  const discharging = mk({ ...baseDevice, battery_percent: 40, battery_charging: false });
  assert.ok(discharging);
  const dischargingOut = await discharging.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.match(dischargingOut, /电量 40%（未充电）/);
  assert.equal(dischargingOut.includes("充电中"), false, dischargingOut);

  // 缺 battery_charging 字段：只显示电量，不猜充电状态。
  const unknownCharging = mk({ ...baseDevice, battery_percent: 60 });
  assert.ok(unknownCharging);
  const unknownChargingOut = await unknownCharging.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.match(unknownChargingOut, /电量 60%/);
  assert.equal(unknownChargingOut.includes("充电"), false, unknownChargingOut);

  // 旧版 APK 没有 battery_percent：摘要里不提电量，也不报错。
  const legacy = mk(baseDevice);
  assert.ok(legacy);
  const legacyOut = await legacy.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.match(legacyOut, /可正常读取/);
  assert.equal(legacyOut.includes("电量"), false, legacyOut);

  // 越界/非数字电量不渲染。
  const weird = mk({ ...baseDevice, battery_percent: "85" });
  assert.ok(weird);
  const weirdOut = await weird.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
  assert.equal(weirdOut.includes("电量"), false, weirdOut);
});

test("query_phone：缺 token 直接说查不到，不碰 MCP；token 文件存在时读文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-query-"));
  try {
    const tokenFile = join(dir, "phone-mcp-token");
    const { transport, calls } = makeTransport(() => PAYLOADS["mika_device_state"]);
    const missing = createPhoneQueryToolRunner({
      enabled: true,
      mcpUrl: "http://127.0.0.1:8765/mcp",
      tokenFile,
      transport,
    });
    assert.ok(missing);
    const out = await missing.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
    assert.match(out, /^手机查询失败：/);
    assert.ok(out.includes(tokenFile));
    assert.equal(calls.length, 0);

    writeFileSync(tokenFile, `${TOKEN}\n`, "utf8");
    const present = createPhoneQueryToolRunner({
      enabled: true,
      mcpUrl: "http://127.0.0.1:8765/mcp",
      tokenFile,
      transport,
    });
    assert.ok(present);
    const ok = await present.run(PHONE_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
    assert.match(ok, /手机状态：ready/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.auth, `Bearer ${TOKEN}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("query_phone：MCP 报错、JSON ok=false、未知动作都折成中文失败文案", async () => {
  const { transport } = makeTransport((name) =>
    name === "mika_device_state"
      ? { __error: `boom ${TOKEN}` }
      : name === "mika_phone_apps"
        ? { ok: false, error: "app_blocked" }
        : PAYLOADS[name] ?? { ok: true },
  );
  const runner = createPhoneQueryToolRunner({
    enabled: true,
    mcpUrl: "http://127.0.0.1:8765/mcp",
    token: TOKEN,
    transport,
  });
  assert.ok(runner);
  const run = (args: Record<string, unknown>) => runner.run(PHONE_QUERY_TOOL_NAME, JSON.stringify(args));
  const err = await run({ action: "status" });
  assert.match(err, /^手机查询失败：/);
  assert.equal(err.includes(TOKEN), false, "MCP 回显的 token 要被抹掉");
  assert.match(await run({ action: "apps" }), /^手机查询失败：app_blocked/);
  assert.match(await run({ action: "delete" }), /^手机查询失败：query_phone 只读/);
  assert.match(await runner.run(PHONE_QUERY_TOOL_NAME, "not-json"), /^手机查询失败：参数不是合法 JSON/);
  assert.match(await runner.run("query_other", "{}"), /^没有这个工具：query_other/);
});

test("query_phone：enabled=false 或空地址时不挂", () => {
  assert.equal(createPhoneQueryToolRunner({ enabled: false }), undefined);
  assert.equal(createPhoneQueryToolRunner({ enabled: true, mcpUrl: "   " }), undefined);
});
