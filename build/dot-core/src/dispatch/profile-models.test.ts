/**
 * profile-models.test.ts —— 三档模型映射的读取、校验、写入/备份/回滚。
 * 只碰临时目录，不读也不写真实的 ~/.allbot。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  availableModelsFromConfig,
  clearTierCache,
  DEFAULT_PROFILE_MODELS,
  readTierMap,
  resolveProfileModel,
  resolveProfileModelDetailed,
  rollbackTierMap,
  validateTierInput,
  writeTierMap,
} from "./profile-models.ts";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "dot-profile-models-"));
}

test("availableModelsFromConfig 抽模型且不带 key", () => {
  const raw = {
    models: {
      mode: "merge",
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:3065/v1",
          api: "openai-completions",
          apiKey: "secret-key-value",
          models: [{ id: "a", contextWindow: 100, maxTokens: 10 }, { id: "b" }],
        },
        mini: { baseUrl: "https://x", api: "anthropic-messages", apiKey: "k2", models: [{ id: "c" }] },
      },
    },
  };
  const got = availableModelsFromConfig(raw);
  assert.deepEqual(got.models.map((m) => m.id).sort(), ["a", "b", "c"]);
  assert.equal(JSON.stringify(got).includes("secret-key-value"), false, "不能把 key 带出来");
  assert.equal(got.providers.length, 2);
  assert.equal(got.models.find((m) => m.id === "a")?.contextWindow, 100);
});

test("resolveProfileModel 读文件、缺失回退默认、非三档回退 fallback", () => {
  const dir = tmpDir();
  try {
    const path = join(dir, "models.json");
    clearTierCache();
    // 文件不存在 → 出厂默认
    assert.equal(resolveProfileModel("strong", { path }), DEFAULT_PROFILE_MODELS.strong);
    writeFileSync(path, JSON.stringify({ cheap: "m-cheap", balanced: "m-bal", strong: "m-strong" }), "utf8");
    assert.equal(resolveProfileModel("cheap", { path }), "m-cheap");
    assert.equal(resolveProfileModel(null, { path }), "m-bal");
    assert.equal(resolveProfileModel("weird", { path, fallback: "fb" }), "fb");
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readTierMap 坏文件回退默认，不抛", () => {
  const dir = tmpDir();
  try {
    const path = join(dir, "models.json");
    clearTierCache();
    writeFileSync(path, "{ not json", "utf8");
    const r = readTierMap({ path });
    assert.equal(r.source, "default");
    assert.deepEqual(r.tiers, DEFAULT_PROFILE_MODELS);
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateTierInput 拒未知档位、拼错模型、空更新", () => {
  const ids = new Set(["a", "b"]);
  const base = { cheap: "a", balanced: "a", strong: "b" };
  assert.equal(validateTierInput({ strong: "b" }, ids, base).ok, true);
  const unknown = validateTierInput({ super: "a" }, ids, base);
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join(" "), /未知档位/);
  const badId = validateTierInput({ strong: "nope" }, ids, base);
  assert.equal(badId.ok, false);
  assert.match(badId.errors.join(" "), /不在 allbot\.json/);
  assert.equal(validateTierInput({}, ids, base).ok, false);
  // 部分更新：其它两档保持 current
  const partial = validateTierInput({ strong: "a" }, ids, base);
  assert.deepEqual(partial.tiers, { cheap: "a", balanced: "a", strong: "a" });
});

test("writeTierMap 备份+原子写，rollback 还原上一版", () => {
  const dir = tmpDir();
  try {
    const path = join(dir, "models.json");
    clearTierCache();
    const w1 = writeTierMap({ cheap: "x1", balanced: "x1", strong: "x2" }, {
      path,
      now: new Date("2026-12-08T10:00:00Z"),
    });
    assert.equal(w1.ok, true);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).cheap, "x1");

    const w2 = writeTierMap({ cheap: "y1" }, { path, now: new Date("2026-12-08T10:01:00Z") });
    assert.equal(w2.ok, true);
    assert.ok(w2.backupPath !== undefined && existsSync(w2.backupPath), "第二次写要留备份");
    const after = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    assert.equal(after.cheap, "y1");
    assert.equal(after.strong, "x2", "没动的档位保持");

    const r = rollbackTierMap({ path });
    assert.equal(r.ok, true);
    const restored = JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    assert.equal(restored.cheap, "x1");
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollbackTierMap 没备份时报错不臆造", () => {
  const dir = tmpDir();
  try {
    const path = join(dir, "models.json");
    clearTierCache();
    const r = rollbackTierMap({ path });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /没有可回滚/);
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D11 读侧清单校验（AC10）：坏 id 回退 + invalid 可见；清单为空不校验；
// 缓存键带清单指纹（路由与工人不串）；"auto" 模式从 allbotPath 读清单。
// ────────────────────────────────────────────────────────────────────────────

function writeAllbot(path: string, ids: string[]): void {
  writeFileSync(
    path,
    JSON.stringify({
      models: { providers: { local: { baseUrl: "http://127.0.0.1:3065/v1", api: "openai-completions", models: ids.map((id) => ({ id })) } } },
    }),
    "utf8",
  );
}

test("D11：清单里没有的 id → 该档回退到清单内明确可用的值，档位名进 invalid", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    const allbotPath = join(dir, "allbot.json");
    writeFileSync(path, JSON.stringify({ cheap: "ok-model", balanced: "ok-model", strong: "typo-model" }), "utf8");
    writeAllbot(allbotPath, ["ok-model"]);

    const r = readTierMap({ path, availableIds: "auto", allbotPath });
    assert.deepEqual(r.invalid, ["strong"]);
    assert.equal(r.tiers.strong, "ok-model", "坏档位回退到清单内可用的值（不能回退到清单外的出厂值）");
    assert.equal(r.tiers.cheap, "ok-model", "好的档位原样保留");

    const d = resolveProfileModelDetailed("strong", { path, availableIds: "auto", allbotPath });
    assert.equal(d.model, "ok-model");
    assert.equal(d.tier, "strong");
    assert.deepEqual(d.invalid, ["strong"]);
    assert.equal(d.invalidValues.strong, "typo-model", "坏值要带出来（事件 payload 用）");
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D11：清单为空（读不到 allbot.json）时不校验，三档原样", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ strong: "typo-model" }), "utf8");
    const r = readTierMap({ path, availableIds: "auto", allbotPath: join(dir, "no-such-allbot.json") });
    assert.deepEqual(r.invalid, [], "清单为空不能把三档全判成错");
    assert.equal(r.tiers.strong, "typo-model");
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D11：缓存键带清单指纹——同一路径先后用两份清单，invalid 各自正确", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ cheap: "ok-model", balanced: "ok-model", strong: "typo-model" }), "utf8");
    const now = 1_000_000;
    const a = readTierMap({ path, availableIds: ["ok-model"], now });
    const b = readTierMap({ path, availableIds: ["ok-model", "typo-model"], now });
    assert.deepEqual(a.invalid, ["strong"]);
    assert.equal(a.tiers.strong, "ok-model", "回退值必须在清单里");
    assert.deepEqual(b.invalid, [], "换一份清单不能命中上一份的缓存");
    assert.equal(b.tiers.strong, "typo-model");
    // 再按第一份清单读：仍然各自正确（两条缓存并存）
    assert.deepEqual(readTierMap({ path, availableIds: ["ok-model"], now }).invalid, ["strong"]);
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D11：availableIds=\"auto\" 从 allbotPath 读清单（换一份清单结果跟着变）", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    writeFileSync(
      path,
      JSON.stringify({ cheap: "ok-model", balanced: "ok-model", strong: "typo-model" }),
      "utf8",
    );
    const without = join(dir, "allbot-a.json");
    const withIt = join(dir, "allbot-b.json");
    writeAllbot(without, ["ok-model"]);
    writeAllbot(withIt, ["ok-model", "typo-model"]);

    assert.deepEqual(readTierMap({ path, availableIds: "auto", allbotPath: without }).invalid, ["strong"]);
    assert.deepEqual(readTierMap({ path, availableIds: "auto", allbotPath: withIt }).invalid, []);
    // 不传 availableIds = 不校验（原行为）
    assert.deepEqual(readTierMap({ path }).invalid, []);
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── CODE-03 / L1：缺失、坏 JSON、fallback 自身都要过可用清单校验 ─────────────

test("CODE-03/L1：models.json 缺失 + 显式清单 → 出厂三档也要过清单校验，不返回清单外模型", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "no-such-models.json");
    const ids = ["only-valid"];
    const r = readTierMap({ path, availableIds: ids });
    assert.deepEqual(r.tiers, { cheap: "only-valid", balanced: "only-valid", strong: "only-valid" });
    assert.ok(r.invalid.includes("strong"), "strong 的出厂值不在清单里，要记 invalid");
    const d = resolveProfileModelDetailed("strong", { path, availableIds: ids, fallback: "deepseek-v4.1-flash" });
    assert.equal(d.model, "only-valid", "fallback 自己不在清单时也不能原样返回");
    assert.ok(ids.includes(d.model));
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CODE-03/L1：models.json 是坏 JSON + 显式清单 → 同样过清单校验", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    writeFileSync(path, "{ not json", "utf8");
    const r = readTierMap({ path, availableIds: ["only-valid"] });
    assert.deepEqual(r.tiers, { cheap: "only-valid", balanced: "only-valid", strong: "only-valid" });
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1：三档都写成坏 id、清单只有 only-valid → 三档都回退到清单内的值", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    const allbotPath = join(dir, "allbot.json");
    writeFileSync(path, JSON.stringify({ cheap: "typo", balanced: "typo", strong: "typo" }), "utf8");
    writeAllbot(allbotPath, ["only-valid"]);
    const r = readTierMap({ path, availableIds: "auto", allbotPath });
    assert.deepEqual(r.tiers, { cheap: "only-valid", balanced: "only-valid", strong: "only-valid" });
    assert.equal(Object.values(r.tiers).every((id) => id === "only-valid"), true);
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1：非法 profile 名回退时，fallback 也要在清单内", () => {
  const dir = tmpDir();
  try {
    clearTierCache();
    const path = join(dir, "models.json");
    writeFileSync(path, JSON.stringify({ cheap: "only-valid", balanced: "only-valid", strong: "only-valid" }), "utf8");
    const d = resolveProfileModelDetailed("weird", { path, availableIds: ["only-valid"], fallback: "deepseek-v4.1-flash" });
    assert.equal(d.tier, null);
    assert.equal(d.model, "only-valid");
  } finally {
    clearTierCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
