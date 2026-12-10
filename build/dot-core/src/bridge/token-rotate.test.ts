/**
 * src/bridge/token-rotate.test.ts —— POST /api/token/rotate：
 * - 旧 token 立即失效（下一次带旧 token 就是 401），新 token 能用；
 * - 落盘是新的 64 位十六进制，旧值有备份，响应给新值并种 Cookie；
 * - 不带/带错 token 不能换；GET 405；注入固定 token 的桥拒绝轮换。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBridgeService } from "./server.ts";

const OLD = "rotate-test-bridge-token-old";

function setup(opts: { injectToken?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dot-bridge-rotate-"));
  const dotDir = join(dir, "dot");
  mkdirSync(dotDir, { recursive: true });
  const tokenPath = join(dotDir, "bridge-token");
  writeFileSync(tokenPath, `${OLD}\n`, "utf8");
  const service = createBridgeService({
    port: 0,
    host: "127.0.0.1",
    ...(opts.injectToken === undefined ? {} : { token: opts.injectToken }),
    gatewayToken: "gw-token",
    pathOptions: {
      dotDir,
      tokenPath,
      ledgerPath: join(dotDir, "ledger", "dot.db"),
      configPath: join(dotDir, "allbot.json"),
    },
    notifier: { send: async () => ({ ok: true, detail: "test" }) },
  });
  return { dir, dotDir, tokenPath, service, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("换 token：旧的立刻失效、新的生效，落盘 64 位十六进制并留备份", async () => {
  const fx = setup();
  try {
    const { url } = await fx.service.start();
    const res = await fetch(`${url}/api/token/rotate`, {
      method: "POST",
      headers: { "x-dot-bridge-token": OLD, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    const next = String(body.token ?? "");
    assert.match(next, /^[0-9a-f]{64}$/);
    assert.notEqual(next, OLD);
    assert.match(String(res.headers.get("set-cookie") ?? ""), /dot_bridge_token=/);
    assert.equal(readFileSync(fx.tokenPath, "utf8").trim(), next);
    assert.ok(
      readdirSync(fx.dotDir).some((name) => name.startsWith("bridge-token.bak-")),
      "旧 token 应有备份",
    );

    const oldUse = await fetch(`${url}/api/token`, { headers: { "x-dot-bridge-token": OLD } });
    assert.equal(oldUse.status, 401);
    const newUse = await fetch(`${url}/api/token`, { headers: { "x-dot-bridge-token": next } });
    assert.equal(newUse.status, 200);
    const tokenBody = (await newUse.json()) as Record<string, unknown>;
    assert.equal(tokenBody.token, next);
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("换 token 必须带对 token，方法只能是 POST", async () => {
  const fx = setup();
  try {
    const { url } = await fx.service.start();
    const plain = await fetch(`${url}/api/token/rotate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(plain.status, 401);
    const wrong = await fetch(`${url}/api/token/rotate`, {
      method: "POST",
      headers: { "x-dot-bridge-token": "nope", "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(wrong.status, 401);
    const get = await fetch(`${url}/api/token/rotate`, { headers: { "x-dot-bridge-token": OLD } });
    assert.equal(get.status, 405);
    assert.equal(readFileSync(fx.tokenPath, "utf8").trim(), OLD, "被拒的请求不能改 token");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("注入固定 token 的桥拒绝轮换（400 fixed_token）", async () => {
  const fx = setup({ injectToken: OLD });
  try {
    const { url } = await fx.service.start();
    const res = await fetch(`${url}/api/token/rotate`, {
      method: "POST",
      headers: { "x-dot-bridge-token": OLD, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, "fixed_token");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});
