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
