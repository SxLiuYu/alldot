/**
 * src/personalize/personalize.test.ts —— Agent 个性化的测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PersonalizeStore,
  buildPersonalizePrompt,
  DEFAULT_PROFILE,
  PERSONA_GUARD_LINE,
  personaSegments,
  type AgentProfile,
} from "./index.ts";

function fixture(): { store: PersonalizeStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "personalize-test-"));
  const store = new PersonalizeStore(join(dir, "profile.json"));
  return {
    store,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

test("personalize：默认 profile", () => {
  const f = fixture();
  try {
    const p = f.store.get();
    assert.equal(p.name, "Charlie");
    assert.equal(p.style, "friendly");
    assert.equal(p.language, "zh-CN");
  } finally {
    f.cleanup();
  }
});

test("personalize：更新 name 和 avatar", () => {
  const f = fixture();
  try {
    const p = f.store.update({ name: "小助手", avatar: "🦊" });
    assert.equal(p.name, "小助手");
    assert.equal(p.avatar, "🦊");
  } finally {
    f.cleanup();
  }
});

test("personalize：更新风格", () => {
  const f = fixture();
  try {
    f.store.update({ style: "technical" });
    assert.equal(f.store.get().style, "technical");
  } finally {
    f.cleanup();
  }
});

test("personalize：持久化", () => {
  const f = fixture();
  try {
    f.store.update({ name: "持久化名字" });
    const path = (f.store as any).path as string;
    const s2 = new PersonalizeStore(path);
    assert.equal(s2.get().name, "持久化名字");
  } finally {
    f.cleanup();
  }
});

test("personalize：reset 恢复默认", () => {
  const f = fixture();
  try {
    f.store.update({ name: "改了", style: "humorous" });
    const p = f.store.reset();
    assert.equal(p.name, DEFAULT_PROFILE.name);
    assert.equal(p.style, DEFAULT_PROFILE.style);
  } finally {
    f.cleanup();
  }
});

test("personalize：buildPersonalizePrompt 包含名字", () => {
  const f = fixture();
  try {
    const p = f.store.update({ name: "小明" });
    const prompt = buildPersonalizePrompt(p);
    assert.ok(prompt.includes("小明"));
    assert.ok(prompt.includes("🤖"));
    assert.ok(prompt.includes("中文"));
  } finally {
    f.cleanup();
  }
});

test("personalize：自定义指令注入 prompt", () => {
  const f = fixture();
  try {
    const p = f.store.update({ customInstructions: "不要用表情符号" });
    const prompt = buildPersonalizePrompt(p);
    assert.ok(prompt.includes("不要用表情符号"));
  } finally {
    f.cleanup();
  }
});

test("personalize：语气强度影响 prompt", () => {
  const f = fixture();
  try {
    const gentle = buildPersonalizePrompt(f.store.update({ toneIntensity: 1 }));
    assert.ok(gentle.includes("温和"));

    const direct = buildPersonalizePrompt(f.store.update({ toneIntensity: 5 }));
    assert.ok(direct.includes("直接"));
  } finally {
    f.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D8（r6-2）：buildPersonalizePrompt 只多一句「不要因为风格要求改掉数字、路径、编号和已定的口径」。
// golden 是改造前对同一份样例 profile 的真实输出（先抄进测试再动代码）。
// ────────────────────────────────────────────────────────────────────────────

const SAMPLE_PROFILE: AgentProfile = {
  name: "小明",
  avatar: "🦊",
  style: "technical",
  language: "zh-CN",
  customInstructions: "不要用表情符号",
  toneIntensity: 4,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-02T00:00:00.000Z",
};

const GOLDEN_BEFORE_D8 =
  "你是 小明（🦊）。\n说话风格：用技术风格回复，可以使用专业术语，注重细节和代码。\n用中文回复。\n语气直接，有问题直说，不绕弯子。\n额外要求：不要用表情符号";

test("personalize：新增那句恰好出现一次；去掉它以后与改造前输出逐字相同（D8/r6-2）", () => {
  const out = buildPersonalizePrompt(SAMPLE_PROFILE);
  assert.equal(out.split(PERSONA_GUARD_LINE).length - 1, 1, "新增那句只出现一次");
  const withoutGuard = out
    .split("\n")
    .filter((line) => line !== PERSONA_GUARD_LINE)
    .join("\n");
  assert.equal(withoutGuard, GOLDEN_BEFORE_D8, "其余各行与改造前逐字相同");
  assert.equal(out.endsWith(`\n${PERSONA_GUARD_LINE}`), true, "新增那句单独占最后一行");
});

test("personalize：personaSegments 的 rest 是「其余各行」的字符串数组（r5-2 防按字符展开）", () => {
  const seg = personaSegments(SAMPLE_PROFILE);
  assert.equal(seg.name, "小明");
  assert.equal(seg.avatar, "🦊");
  assert.equal(seg.identity, "你是 小明（🦊）。");
  assert.deepEqual(seg.rest, [
    "说话风格：用技术风格回复，可以使用专业术语，注重细节和代码。",
    "用中文回复。",
    "语气直接，有问题直说，不绕弯子。",
    "额外要求：不要用表情符号",
    PERSONA_GUARD_LINE,
  ]);
  assert.equal([seg.identity, ...seg.rest].join("\n"), buildPersonalizePrompt(SAMPLE_PROFILE));
});
