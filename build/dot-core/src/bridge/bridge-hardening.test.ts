/**
 * src/bridge/bridge-hardening.test.ts —— 桥边界补测：
 * - /bridge/* 转发：请求体超 1MB 回 413；上游不回包超时回 504；
 * - /health：没带有效 token 时只回粗状态，路径/错误/admission 明细要鉴权后才给。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBridgeService } from "./server.ts";

const TOKEN = "hardening-test-bridge-token";

function setup(opts: { forwardTimeoutMs?: number; fetchImpl?: typeof fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dot-bridge-hardening-"));
  const dotDir = join(dir, "dot");
  mkdirSync(dotDir, { recursive: true });
  const tokenPath = join(dotDir, "bridge-token");
  const ledgerPath = join(dotDir, "ledger", "dot.db");
  const configPath = join(dotDir, "allbot.json");
  writeFileSync(tokenPath, `${TOKEN}\n`, "utf8");
  const service = createBridgeService({
    port: 0,
    host: "127.0.0.1",
    token: TOKEN,
    gatewayToken: "gw-token",
    pathOptions: { dotDir, tokenPath, ledgerPath, configPath },
    forwardTimeoutMs: opts.forwardTimeoutMs,
    fetchImpl: opts.fetchImpl,
    notifier: { send: async () => ({ ok: true, detail: "test" }) },
  });
  return { dir, dotDir, service, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function authHeaders(): Record<string, string> {
  return { "x-dot-bridge-token": TOKEN };
}

test("/bridge/* 请求体超过 MAX_BODY_BYTES 回 413，不转发给网关", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const fx = setup({ fetchImpl });
  try {
    const { url } = await fx.service.start();
    const res = await fetch(`${url}/bridge/tasks`, {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, "body_too_large");
    assert.equal(called, false, "超大体应在 fetch 之前就被挡住");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("/bridge/* 上游挂起超时回 504（AbortSignal 生效）", async () => {
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = signal.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError";
          reject(err);
        });
      }
    })) as typeof fetch;
  const fx = setup({ fetchImpl, forwardTimeoutMs: 60 });
  try {
    const { url } = await fx.service.start();
    const res = await fetch(`${url}/bridge/tasks`, {
      headers: authHeaders(),
    });
    assert.equal(res.status, 504);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.error, "gateway_timeout");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});

test("/health 没带 token 只回粗状态；带有效 token 才给路径与错误明细", async () => {
  const fx = setup();
  try {
    const { url } = await fx.service.start();
    const anonymous = (await (await fetch(`${url}/health`)).json()) as Record<string, unknown>;
    assert.equal(anonymous.ok, true);
    assert.equal(anonymous.name, "dot-bridge");
    assert.ok(anonymous.version);
    assert.equal(anonymous.uptime_s !== undefined, true);
    for (const key of [
      "token",
      "brain",
      "gateway",
      "ledger",
      "admission",
      "access",
      "voice",
      "config_error",
    ]) {
      assert.equal(key in anonymous, false, `未鉴权不应返回 ${key}`);
    }
    const text = JSON.stringify(anonymous);
    assert.equal(text.includes(fx.dotDir), false, "未鉴权不能泄漏本地路径");

    const authed = (await (
      await fetch(`${url}/health`, { headers: authHeaders() })
    ).json()) as Record<string, unknown>;
    assert.equal(authed.ok, true);
    assert.ok("token" in authed, "带 token 应返回完整状态");
    assert.ok("ledger" in authed);
    assert.ok("admission" in authed);
    assert.ok("config_error" in authed);

    const wrong = (await (
      await fetch(`${url}/health`, { headers: { "x-dot-bridge-token": "wrong" } })
    ).json()) as Record<string, unknown>;
    assert.equal("token" in wrong, false, "错 token 同样只给粗状态");
  } finally {
    await fx.service.stop();
    fx.cleanup();
  }
});
