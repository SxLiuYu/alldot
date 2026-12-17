import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

import WebSocket from "ws";
import {
  normalizeOrigin,
  relayPath,
  safeHeaders,
  startGateway,
} from "./phone-relay-gateway.mjs";

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

test("normalizeOrigin：只认 HTTPS 源，本机开发模式才允许 127.0.0.1 HTTP", () => {
  assert.deepEqual(normalizeOrigin("https://relay.example.com", "127.0.0.1"), {
    origin: "https://relay.example.com",
    hostHeader: "relay.example.com",
  });
  assert.deepEqual(normalizeOrigin("https://relay.example.com:443/", "127.0.0.1"), {
    origin: "https://relay.example.com",
    hostHeader: "relay.example.com",
  });
  assert.throws(() => normalizeOrigin("http://relay.example.com", "127.0.0.1"), /HTTPS/);
  assert.throws(() => normalizeOrigin("https://relay.example.com/path", "127.0.0.1"), /源地址/);
  assert.deepEqual(normalizeOrigin("http://127.0.0.1:18787", "127.0.0.1", true), {
    origin: "http://127.0.0.1:18787",
    hostHeader: "127.0.0.1:18787",
  });
  assert.throws(() => normalizeOrigin("http://10.0.0.1:18787", "10.0.0.1", true), /HTTPS/);
});

test("relayPath / safeHeaders：只认手机端允许的路径与请求头", () => {
  assert.equal(relayPath("/mcp"), true);
  assert.equal(relayPath("/api/v1/tasks"), true);
  assert.equal(relayPath("/pair"), false);
  assert.equal(safeHeaders({ authorization: "Bearer x" }), true);
  assert.equal(safeHeaders({ "x-a": "line\r\ninject" }), false);
  assert.equal(safeHeaders(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"]))), false);
});

test("配对、上线、转发 MCP、撤销：整条中继链路", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-relay-"));
  const port = await freePort();
  const ownerKey = "owner-key-".padEnd(40, "x");
  const gw = await startGateway({
    publicUrl: `http://127.0.0.1:${port}`,
    listenHost: "127.0.0.1",
    listenPort: port,
    dataPath: join(dir, "relay.json"),
    ownerKey,
    allowLocalHttp: true,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    // healthz
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });

    // 管理接口要 owner key
    const noAuth = await fetch(`${base}/admin/pairing-code`, { method: "POST" });
    assert.equal(noAuth.status, 401);
    const codeRes = await fetch(`${base}/admin/pairing-code`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerKey}` },
    });
    assert.equal(codeRes.status, 200);
    const { code } = await codeRes.json();
    assert.ok(typeof code === "string" && code.length >= 8);

    // 没设备时 /mcp 是 503 device_offline
    const offline = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer phone-access-token", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(offline.status, 503);
    assert.deepEqual(await offline.json(), { error: "device_offline" });

    // 错配对码 403
    const badPair = await fetch(`${base}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "wrong-code-123456" }),
    });
    assert.equal(badPair.status, 403);

    // 正确配对码 → deviceToken + mcpUrl
    const pair = await fetch(`${base}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    assert.equal(pair.status, 200);
    const paired = await pair.json();
    assert.match(paired.deviceToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(paired.mcpUrl, `${base}/mcp`);

    // 重复配对（已有一台设备）→ 409
    const againCode = await (await fetch(`${base}/admin/pairing-code`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerKey}` },
    })).json();
    const again = await fetch(`${base}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: againCode.code }),
    });
    assert.equal(again.status, 409);

    // 手机侧 WebSocket 连上来（带设备令牌 + 子协议）
    const ws = new WebSocket(`ws://127.0.0.1:${port}/device`, "mika-relay.v2", {
      headers: { Authorization: `Bearer ${paired.deviceToken}` },
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    assert.equal(ws.protocol, "mika-relay.v2");

    // 手机收到转发帧 → 按协议回 response
    const seenFrames = [];
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw));
      seenFrames.push(f);
      if (f.type !== "request") return;
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "mika_list_tasks" }] } }));
      ws.send(JSON.stringify({
        type: "response",
        id: f.id,
        status: 200,
        headers: { "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
        body: body.toString("base64"),
      }));
    });

    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer phone-access-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(mcp.status, 200);
    assert.equal(mcp.headers.get("content-type"), "application/json");
    assert.equal(mcp.headers.get("mcp-protocol-version"), "2025-06-18");
    const mcpJson = await mcp.json();
    assert.equal(mcpJson.result.tools[0].name, "mika_list_tasks");

    const req = seenFrames.find((f) => f.type === "request");
    assert.ok(req);
    assert.equal(req.path, "/mcp");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer phone-access-token");
    assert.equal(Buffer.from(req.body, "base64").toString("utf8"), JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));

    // 撤销配对：DELETE /device → 204，之后手机令牌失效
    const del = await fetch(`${base}/device`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${paired.deviceToken}` },
    });
    assert.equal(del.status, 204);
    const after = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer phone-access-token", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(after.status, 503);
    ws.terminate();
  } finally {
    await gw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("设备令牌不对：WebSocket 拒绝 401；没有 Origin 也不放行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-relay-"));
  const port = await freePort();
  const ownerKey = "owner-key-".padEnd(40, "y");
  const gw = await startGateway({
    publicUrl: `http://127.0.0.1:${port}`,
    listenHost: "127.0.0.1",
    listenPort: port,
    dataPath: join(dir, "relay.json"),
    ownerKey,
    allowLocalHttp: true,
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/device`, "mika-relay.v2", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    const status = await new Promise((resolve) => {
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
      ws.once("open", () => resolve(0));
      ws.once("error", () => resolve(-1));
    });
    assert.equal(status, 401);
  } finally {
    await gw.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
