/**
 * throttle.test.ts —— 自我优化提案降频/暂停。
 *
 * 连续「没给出可用的 diff / 检查没过」到阈值后写暂停事件；暂停期间提案被跳过并写明原因；
 * 冷却到期后自动恢复；其它类型的失败不累计；成功一轮清零。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { appendEvent, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { proposeImprovementsWithReason } from "./index.ts";
import { generatePatchForProposal } from "./pipeline.ts";
import type { Proposal } from "./types.ts";
import {
  activePause,
  classifyPatchFailure,
  consecutivePatchFailures,
  EVENT_PAUSED,
  EVENT_PATCH_FAILED,
  FAILURE_PAUSE_THRESHOLD,
  PAUSE_COOLDOWN_MS,
  recordPatchFailure,
} from "./throttle.ts";

function eventsOf(db: ReturnType<typeof makeTempDb>["db"], type: string) {
  return db.prepare("SELECT * FROM events WHERE type = ? ORDER BY seq ASC").all(type) as Array<{
    payload_json: string;
    ts: string;
  }>;
}

test("classifyPatchFailure 认「没给出可用的 diff」「检查没过」，别的算 other", () => {
  assert.equal(classifyPatchFailure("模型没给出可用的 diff"), "no_diff");
  assert.equal(classifyPatchFailure("检查没过，补丁已删除"), "checks_failed");
  assert.equal(classifyPatchFailure("目标文件读不到：x.ts"), "other");
});

test("连续 3 次 no_diff / checks_failed → 写 self_improve_paused 事件并带暂停到点", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const base = new Date("2026-12-18T10:00:00Z");
    const first = recordPatchFailure(t.db, {
      proposal_id: "prop_1",
      target: "build/dot-core/src/a.ts",
      reason: "模型没给出可用的 diff",
      at: base,
    });
    const second = recordPatchFailure(t.db, {
      proposal_id: "prop_2",
      target: "build/dot-core/src/a.ts",
      reason: "检查没过，补丁已删除",
      at: new Date(base.getTime() + 1000),
    });
    assert.equal(first.paused, false);
    assert.equal(second.paused, false);
    assert.equal(second.consecutive, 2);
    assert.equal(eventsOf(t.db, EVENT_PAUSED).length, 0);

    const third = recordPatchFailure(t.db, {
      proposal_id: "prop_3",
      target: "build/dot-core/src/a.ts",
      reason: "模型没给出可用的 diff",
      at: new Date(base.getTime() + 2000),
    });
    assert.equal(FAILURE_PAUSE_THRESHOLD, 3);
    assert.equal(third.paused, true);
    assert.equal(third.pauseUntil, new Date(base.getTime() + 2000 + PAUSE_COOLDOWN_MS).toISOString());
    const paused = eventsOf(t.db, EVENT_PAUSED);
    assert.equal(paused.length, 1);
    const payload = JSON.parse(paused[0]?.payload_json ?? "{}") as Record<string, unknown>;
    assert.equal(payload["consecutive"], 3);
    assert.equal(payload["until"], third.pauseUntil);
    assert.match(String(payload["reason"]), /暂停/);
    assert.deepEqual(payload["failure_kinds"], ["no_diff", "checks_failed", "no_diff"]);
    assert.equal(eventsOf(t.db, EVENT_PATCH_FAILED).length, 3);
  } finally {
    t.cleanup();
  }
});

test("其它类型失败不累计；成功一轮清零连续计数", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const at = new Date("2026-12-18T10:00:00Z");
    recordPatchFailure(t.db, { proposal_id: "p1", target: "t", reason: "模型没给出可用的 diff", at });
    recordPatchFailure(t.db, { proposal_id: "p2", target: "t", reason: "目标文件读不到：x", at });
    recordPatchFailure(t.db, { proposal_id: "p3", target: "t", reason: "检查没过", at });
    assert.equal(consecutivePatchFailures(t.db).count, 2, "other 类失败不打断也不累计");
    assert.equal(activePause(t.db, at), null);

    appendEvent(t.db, { type: "self_patch_ready", ts: at.toISOString(), payload: { proposal_id: "p4" } });
    assert.equal(consecutivePatchFailures(t.db).count, 0);
  } finally {
    t.cleanup();
  }
});

test("暂停期间 proposeImprovementsWithReason 不调模型、跳过原因带暂停到点；到期后恢复", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const base = new Date("2026-12-18T10:00:00Z");
    for (let i = 0; i < 3; i += 1) {
      recordPatchFailure(t.db, {
        proposal_id: `p${i}`,
        target: "t",
        reason: "模型没给出可用的 diff",
        at: new Date(base.getTime() + i * 1000),
      });
    }
    let called = 0;
    const opts = {
      db: t.db,
      metrics: { tasksDone: 1 },
      samples: [],
      config: { self_improve: { enabled: true, max_proposals_per_day: 2 } },
      complete: async () => {
        called += 1;
        return JSON.stringify({ proposals: [] });
      },
    };
    const during = await proposeImprovementsWithReason({ ...opts, now: new Date(base.getTime() + 10_000) });
    assert.equal(during.skipped, true);
    assert.equal(called, 0, "暂停期间连模型都不问");
    assert.match(String(during.reason), /暂停/);
    assert.match(String(during.reason), /连续 3 次/);

    const after = await proposeImprovementsWithReason({
      ...opts,
      now: new Date(base.getTime() + PAUSE_COOLDOWN_MS + 60_000),
    });
    assert.equal(called, 1, "冷却到期后恢复调用");
    assert.equal(String(after.reason).includes("暂停"), false, after.reason ?? "");
    const resumed = eventsOf(t.db, "self_improve_resumed");
    assert.equal(resumed.length, 1, "到期恢复要落一条 self_improve_resumed");
  } finally {
    t.cleanup();
  }
});

test("补丁流水线：连续 3 次没给出 diff 后写暂停，第 4 次不再调模型", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-throttle-pipe-"));
  const t = makeTempDb();
  try {
    migrate(t.db);
    const target = "build/dot-core/src/demo/throttle.ts";
    const abs = join(dir, ...target.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "export const x = 1;\n", "utf8");
    const proposal: Proposal = {
      id: "prop_pipe",
      kind: "code",
      target,
      why: "测试",
      evidence: "测试",
      proposedChange: "改成 2",
      risk: "无",
      expectedGain: "无",
    };
    const config = { self_improve: { enabled: true, max_proposals_per_day: 2 } };
    const base = new Date("2026-12-18T12:00:00Z");
    let calls = 0;
    const opts = {
      db: t.db,
      root: dir,
      config,
      complete: async () => {
        calls += 1;
        return "这个文件没法改，没有 diff";
      },
      runChecks: () => ({ ok: true, detail: "不该被调用" }),
    };
    for (let i = 0; i < 3; i += 1) {
      const out = await generatePatchForProposal({ ...opts, now: () => new Date(base.getTime() + i * 1000) }, proposal);
      assert.equal(out.ok, false);
      assert.match(out.reason, /diff/);
    }
    assert.equal(calls, 3);
    assert.equal(eventsOf(t.db, EVENT_PAUSED).length, 1);
    const failed = eventsOf(t.db, EVENT_PATCH_FAILED);
    assert.equal(failed.length, 3);
    assert.equal((JSON.parse(failed[0]?.payload_json ?? "{}") as Record<string, unknown>)["failure_kind"], "no_diff");

    const blocked = await generatePatchForProposal(
      { ...opts, now: () => new Date(base.getTime() + 10_000) },
      proposal,
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.reason, /暂停/);
    assert.equal(calls, 3, "暂停期间不再调模型");
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("补丁流水线：检查没过的失败也计入暂停（checks_failed）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-throttle-check-"));
  const t = makeTempDb();
  try {
    migrate(t.db);
    const target = "build/dot-core/src/demo/throttle.ts";
    const abs = join(dir, ...target.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, "export function hello(): string {\n  return \"hi\";\n}\n", "utf8");
    const proposal: Proposal = {
      id: "prop_check",
      kind: "code",
      target,
      why: "测试",
      evidence: "测试",
      proposedChange: "改返回值",
      risk: "无",
      expectedGain: "无",
    };
    const config = { self_improve: { enabled: true, max_proposals_per_day: 2 } };
    const base = new Date("2026-12-18T12:00:00Z");
    const diff = [
      `--- a/${target}`,
      `+++ b/${target}`,
      "@@ -1,3 +1,3 @@",
      " export function hello(): string {",
      '-  return "hi";',
      '+  return "hello";',
      " }",
      "",
    ].join("\n");
    const opts = {
      db: t.db,
      root: dir,
      config,
      complete: async (prompt: string) =>
        prompt.includes("独立审查")
          ? '```json\n{"verdict":"pass","summary":"ok","findings":[]}\n```'
          : `这是补丁：\n\`\`\`diff\n${diff}\`\`\``,
      runChecks: () => ({ ok: false, detail: "测试失败" }),
    };
    for (let i = 0; i < 3; i += 1) {
      const out = await generatePatchForProposal({ ...opts, now: () => new Date(base.getTime() + i * 1000) }, proposal);
      assert.equal(out.ok, false);
      assert.match(out.reason, /检查没过/);
    }
    const failed = eventsOf(t.db, EVENT_PATCH_FAILED);
    assert.ok(failed.length >= 3);
    assert.equal(
      failed.slice(0, 3).every((e) => (JSON.parse(e.payload_json) as Record<string, unknown>)["failure_kind"] === "checks_failed"),
      true,
    );
    assert.equal(eventsOf(t.db, EVENT_PAUSED).length, 1);
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
