/**
 * exe 界面服务的桥版本验收：起假网关 + 真 server.mjs 子进程，不打真实服务。
 *
 * 跑法：node build/tools/run-tests.mjs --only ui-bridge-api
 * 覆盖：默认打 /dot/bridge/v2；DOT_BRIDGE_API=v1 打 v1；下单请求体字段不变。
 * exe 宿主 CharlieUi.cs 用同一个环境变量、同一段路径拼法，源码断言一并钉住。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = join(ROOT, "build", "ui", "server.mjs");
const CSHARP = join(ROOT, "build", "ui", "CharlieUi.cs");

async function freePort() {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await new Promise((r) => s.once("listening", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function startFakeGateway(calls) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      calls.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        bridgeToken: req.headers["x-dot-bridge-token"],
        body: raw === "" ? null : JSON.parse(raw),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return server;
}

async function startUi(version, gatewayPort, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dot-ui-bridge-"));
  writeFileSync(join(dir, "allbot.json"), JSON.stringify({ gateway: { auth: { token: "fake-gw-token" } } }));
  writeFileSync(join(dir, "bridge-token"), "fake-bridge-token\n");
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      DOT_BRIDGE_API: version,
      CHARLIE_GATEWAY: `http://127.0.0.1:${gatewayPort}`,
      CHARLIE_ALLBOT: join(dir, "allbot.json"),
      CHARLIE_DIR: dir,
      CHARLIE_UI_PORT: String(port),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (b) => { logs += b.toString(); });
  child.stderr.on("data", (b) => { logs += b.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`界面服务提前退出：${logs}`);
    try {
      const ping = await fetch(`${base}/api/ping`);
      if (ping.ok) return { child, base, dir };
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  child.kill();
  throw new Error(`界面服务 10 秒内没起来：${logs}`);
}

async function postJson(base, path, body) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200, `POST ${path} 应该成功`);
  return res.json();
}

for (const version of ["v1", "v2"]) {
  const expected = version;
  test(`exe 界面服务桥版本 ${version} 路径与下单请求体`, async (t) => {
    const calls = [];
    const gateway = await startFakeGateway(calls);
    let ui = null;
    try {
      ui = await startUi(version, gateway.address().port);
      const out = await postJson(ui.base, "/api/tasks", {
        intent: "测试下单",
        profile: "balanced",
        workspace: "C:/tmp/demo",
      });
      assert.equal(out.ok, true);
      await postJson(ui.base, "/api/approvals/apv_demo/decide", { decision: "approved" });
      assert.equal(calls.length, 2);
      assert.equal(calls[0].url, `/dot/bridge/${expected}/tasks`);
      assert.equal(calls[1].url, `/dot/bridge/${expected}/approvals/apv_demo/decide`);
      assert.deepEqual(Object.keys(calls[0].body).sort(), ["declared", "intent", "profile"]);
      assert.equal(calls[0].body.intent, "测试下单");
      assert.equal(calls[0].body.profile, "balanced");
      assert.equal(calls[0].body.declared.workspace, "C:/tmp/demo");
      assert.deepEqual(calls[1].body, { decision: "approved", note: "界面同意" });
      assert.equal(calls[0].authorization, "Bearer fake-gw-token");
      assert.equal(calls[0].bridgeToken, "fake-bridge-token");
    } finally {
      if (ui) {
        ui.child.kill();
        rmSync(ui.dir, { recursive: true, force: true });
      }
      await new Promise((r) => gateway.close(r));
    }
  });
}

test("未设置 DOT_BRIDGE_API 时 exe 界面服务默认 v2", async () => {
  const calls = [];
  const gateway = await startFakeGateway(calls);
  let ui = null;
  try {
    const dir = mkdtempSync(join(tmpdir(), "dot-ui-bridge-default-"));
    writeFileSync(join(dir, "allbot.json"), JSON.stringify({ gateway: { auth: { token: "fake-gw-token" } } }));
    writeFileSync(join(dir, "bridge-token"), "fake-bridge-token\n");
    const port = await freePort();
    const env = { ...process.env, CHARLIE_GATEWAY: `http://127.0.0.1:${gateway.address().port}`, CHARLIE_ALLBOT: join(dir, "allbot.json"), CHARLIE_DIR: dir, CHARLIE_UI_PORT: String(port) };
    delete env.DOT_BRIDGE_API;
    const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env, stdio: "ignore" });
    ui = { child, dir, base: `http://127.0.0.1:${port}` };
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if ((await fetch(`${ui.base}/api/ping`)).ok) break;
      } catch { /* 还没起来 */ }
      await new Promise((r) => setTimeout(r, 60));
    }
    await postJson(ui.base, "/api/tasks", { intent: "默认版本", profile: "balanced" });
    assert.equal(calls[0].url, "/dot/bridge/v2/tasks");
  } finally {
    if (ui) {
      ui.child.kill();
      rmSync(ui.dir, { recursive: true, force: true });
    }
    await new Promise((r) => gateway.close(r));
  }
});

test("界面服务代理：权限总览、长期目标、语音唤醒转发（query/body/令牌原样）", async () => {
  const gatewayCalls = [];
  const voiceCalls = [];
  const gateway = await startFakeGateway(gatewayCalls);
  const voice = await startFakeGateway(voiceCalls);
  let ui = null;
  try {
    ui = await startUi("v2", gateway.address().port, {
      CHARLIE_VOICE_BRIDGE: `http://127.0.0.1:${voice.address().port}`,
    });
    const getJson = async (path) => {
      const res = await fetch(`${ui.base}${path}`);
      assert.equal(res.status, 200, `GET ${path} 应该成功`);
      return res.json();
    };
    await getJson("/api/permissions");
    await getJson("/api/goals?status=active");
    await postJson(ui.base, "/api/goals", { title: "目标", milestones: ["一", "二"] });
    await postJson(ui.base, "/api/goals/update", { id: "g1", progress: 40 });
    await getJson("/api/goals/report?id=g1");
    await getJson("/api/voice/wake/status");
    await postJson(ui.base, "/api/voice/wake/config", { enabled: true });
    await getJson("/api/voice/wake/events?since=5");

    assert.deepEqual(gatewayCalls.map((c) => `${c.method} ${c.url}`), [
      "GET /dot/bridge/v2/permissions",
      "GET /dot/bridge/v2/goals?status=active",
      "POST /dot/bridge/v2/goals",
      "POST /dot/bridge/v2/goals/update",
      "GET /dot/bridge/v2/goals/report?id=g1",
    ]);
    assert.deepEqual(gatewayCalls[2].body, { title: "目标", milestones: ["一", "二"] });
    assert.deepEqual(gatewayCalls[3].body, { id: "g1", progress: 40 });
    assert.equal(gatewayCalls[0].bridgeToken, "fake-bridge-token");
    assert.deepEqual(voiceCalls.map((c) => `${c.method} ${c.url}`), [
      "GET /api/voice/wake/status",
      "POST /api/voice/wake/config",
      "GET /api/voice/wake/events?since=5",
    ]);
    assert.deepEqual(voiceCalls[1].body, { enabled: true });
    assert.equal(voiceCalls[0].bridgeToken, "fake-bridge-token");
    assert.equal(voiceCalls[0].authorization, "Bearer fake-gw-token");
  } finally {
    if (ui) {
      ui.child.kill();
      rmSync(ui.dir, { recursive: true, force: true });
    }
    await new Promise((r) => gateway.close(r));
    await new Promise((r) => voice.close(r));
  }
});

test("exe 宿主 CharlieUi.cs 用同一个开关且源码里没有 v1 字面量", () => {
  const src = readFileSync(CSHARP, "utf8");
  assert.match(src, /GetEnvironmentVariable\("DOT_BRIDGE_API"\)/);
  assert.match(src, /Paths\.Gateway \+ "\/dot\/bridge\/" \+ Paths\.BridgeApi \+ path/);
  assert.doesNotMatch(src, /\/dot\/bridge\/v1/);
});
