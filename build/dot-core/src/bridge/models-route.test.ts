/**
 * models-route.test.ts —— /models 路由：读三档、写档位、坏 id 不落盘、回滚。
 * 起真 http 服务，只碰临时目录里的 allbot.json / models.json。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler } from "./routes.ts";
import { clearTierCache, DEFAULT_MODEL } from "../dispatch/profile-models.ts";

const TOKEN = "models-route-token-0123456789";

interface Harness {
  db: LedgerDb;
  dir: string;
  url: string;
  tiersPath: string;
  configPath: string;
  cleanup: () => Promise<void>;
}

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-models-route-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const allbotPath = join(dir, "allbot.json");
  writeFileSync(
    allbotPath,
    JSON.stringify({
      models: {
        mode: "merge",
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:3065/v1",
            api: "openai-completions",
            apiKey: "sk-secret-should-not-leak",
            models: [{ id: "deepseek-v4.1-flash" }, { id: "glm-5.3-flash" }],
          },
          other: {
            baseUrl: "https://x.example/v1",
            api: "openai-completions",
            apiKey: "sk-other",
            models: [{ id: "qwen3-coder-plus" }],
          },
        },
      },
    }),
    "utf8",
  );
  const tiersPath = join(dir, "models.json");
  writeFileSync(
    tiersPath,
    JSON.stringify({ cheap: "deepseek-v4.1-flash", balanced: "deepseek-v4.1-flash", strong: "glm-5.3-flash" }),
    "utf8",
  );
  const configPath = join(dir, "config.json");
  const handler = createBridgeRouteHandler({
    db,
    token: TOKEN,
    keepPath: join(dir, "keep.json"),
    minFreeMb: 0,
    allbotConfigPath: allbotPath,
    modelTiersPath: tiersPath,
    configPath,
  });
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
    dir,
    url: `http://127.0.0.1:${addr.port}${BRIDGE_ROUTE_BASE}`,
    tiersPath,
    configPath,
    cleanup: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch {
        /* 已关就算了 */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  h: Harness,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${h.url}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
}

test("/models GET 返回三档与可选模型，且不泄露 key", async () => {
  clearTierCache();
  const h = await start();
  try {
    const r = await call(h, "GET", "/models");
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.deepEqual(
      (r.json.available_models as { id: string }[]).map((m) => m.id).sort(),
      ["deepseek-v4.1-flash", "glm-5.3-flash", "qwen3-coder-plus"],
    );
    assert.equal(JSON.stringify(r.json).includes("sk-secret-should-not-leak"), false);
    assert.equal(r.json.tiers.strong, "glm-5.3-flash");
  } finally {
    await h.cleanup();
  }
});

test("/models POST 写档位并留备份；坏 id 被拒且不落盘；可回滚", async () => {
  clearTierCache();
  const h = await start();
  try {
    const ok = await call(h, "POST", "/models", { tiers: { strong: "qwen3-coder-plus" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.tiers.strong, "qwen3-coder-plus");
    assert.equal((JSON.parse(readFileSync(h.tiersPath, "utf8")) as Record<string, string>).strong, "qwen3-coder-plus");

    const bad = await call(h, "POST", "/models", { tiers: { strong: "nope" } });
    assert.equal(bad.status, 400);
    assert.equal(
      (JSON.parse(readFileSync(h.tiersPath, "utf8")) as Record<string, string>).strong,
      "qwen3-coder-plus",
      "坏 id 不能落盘",
    );

    const rb = await call(h, "POST", "/models/rollback");
    assert.equal(rb.status, 200);
    assert.equal((JSON.parse(readFileSync(h.tiersPath, "utf8")) as Record<string, string>).strong, "glm-5.3-flash");
  } finally {
    await h.cleanup();
  }
});

test("/models POST：换掉工人模型时同步审批员与余额探针的旧模型引用", async () => {
  clearTierCache();
  const h = await start();
  try {
    writeFileSync(
      h.configPath,
      JSON.stringify({
        approvals: { model_judge_enabled: true, model_judge_model: "glm-5.3-flash" },
        keepalive: {
          balance_probe: {
            enabled: true,
            models: { cheap: "glm-5.3-flash", balanced: "glm-5.3-flash", strong: "glm-5.3-flash" },
          },
        },
      }),
      "utf8",
    );
    const r = await call(h, "POST", "/models", { tiers: { strong: "qwen3-coder-plus" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.tiers.strong, "qwen3-coder-plus");
    assert.ok(Array.isArray(r.json.references_changed));
    const saved = JSON.parse(readFileSync(h.configPath, "utf8")) as Record<string, any>;
    assert.equal(saved.approvals.model_judge_model, "qwen3-coder-plus");
    assert.deepEqual(saved.keepalive.balance_probe.models, {
      cheap: "qwen3-coder-plus",
      balanced: "qwen3-coder-plus",
      strong: "qwen3-coder-plus",
    });
    assert.equal(saved.keepalive.balance_probe.enabled, true, "别处字段保持原样");
  } finally {
    await h.cleanup();
  }
});

test("/models POST：替换值不在可用清单里 → 显式报错且不改配置", async () => {
  clearTierCache();
  const h = await start();
  try {
    const cfg = {
      approvals: { model_judge_model: "glm-5.3-flash" },
      keepalive: { balance_probe: { models: ["glm-5.3-flash"] } },
    };
    writeFileSync(h.configPath, JSON.stringify(cfg), "utf8");
    const r = await call(h, "POST", "/models", {
      tiers: { strong: "qwen3-coder-plus" },
      from: "glm-5.3-flash",
      to: "closed-model",
    });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "model_references_stale");
    assert.match(String(r.json.message), /closed-model/);
    assert.deepEqual(JSON.parse(readFileSync(h.configPath, "utf8")), cfg, "配置不能被改一半");
  } finally {
    await h.cleanup();
  }
});

test("/models 没有桥 token 时 401", async () => {
  clearTierCache();
  const h = await start();
  try {
    const res = await fetch(`${h.url}/models`, { method: "GET" });
    assert.equal(res.status, 401);
  } finally {
    await h.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D11 / N5：GET 也按清单校验（否则 invalid_tiers 恒空）+ cheap_equals_balanced 可见。
// ────────────────────────────────────────────────────────────────────────────

test("/models GET 带 cheap_equals_balanced 与清单校验结果", async () => {
  clearTierCache();
  const h = await start();
  try {
    const r = await call(h, "GET", "/models");
    assert.equal(r.status, 200);
    assert.equal(r.json.cheap_equals_balanced, true, "harness 里 cheap 与 balanced 相同");
    assert.equal(String(r.json.cheap_equals_balanced_note).includes("cheap 与 balanced 相同"), true);
    assert.deepEqual(r.json.invalid_tiers, [], "清单齐全时没有坏档位");
  } finally {
    await h.cleanup();
  }
});

test("/models GET：models.json 里写了清单外的 id → invalid_tiers 点名且档位已回退", async () => {
  clearTierCache();
  const h = await start();
  try {
    writeFileSync(
      h.tiersPath,
      JSON.stringify({ cheap: "deepseek-v4.1-flash", balanced: "deepseek-v4.1-flash", strong: "typo-model" }),
      "utf8",
    );
    clearTierCache();
    const r = await call(h, "GET", "/models");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.invalid_tiers, ["strong"]);
    assert.equal(r.json.tiers.strong, DEFAULT_MODEL, "坏 id 在读侧就回退，不原样吐给界面");
    assert.equal(r.json.tiers.cheap, "deepseek-v4.1-flash");
  } finally {
    await h.cleanup();
  }
});
