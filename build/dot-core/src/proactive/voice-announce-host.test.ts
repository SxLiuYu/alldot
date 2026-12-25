import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTask, migrate, openLedger } from "../ledger/index.ts";
import { buildVoiceSummaryFromLedger, createVoiceAnnounceHost } from "./voice-announce-host.ts";

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await new Promise((r) => setTimeout(r, 20));
  }
}

test("buildVoiceSummaryFromLedger：只读账本统计数字且库可正常关闭", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-vah-sum-"));
  const dbPath = join(dir, "dot.db");
  try {
    const db = openLedger(dbPath);
    migrate(db);
    createTask(db, { intent: "进行中的任务", declared: {}, source: "test" });
    db.close();
    const summary = buildVoiceSummaryFromLedger(dbPath);
    assert.match(summary, /Charlie 简报/);
    assert.match(summary, /当前有 1 个任务在进行/);
    assert.equal(buildVoiceSummaryFromLedger(join(dir, "missing.db")), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createVoiceAnnounceHost：start 幂等、结果播报按 taskId 去重、stop 清理定时器", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-vah-"));
  const spoken: string[] = [];
  const host = createVoiceAnnounceHost({
    dotDir: dir,
    ledgerPath: join(dir, "unused.db"),
    config: { enabled: true, speak_proactive: true, quiet_start: "03:00", quiet_end: "04:00", schedule_times: [] },
    speak: async (text) => {
      spoken.push(text);
      return { ok: true };
    },
    summaryProvider: () => "测试摘要",
    intervalMs: 60_000,
  });
  try {
    host.start();
    host.start();
    host.announceResult({ taskId: "task_voice_1", text: "报表整理完了" });
    await waitFor(() => spoken.length === 1);
    host.announceResult({ taskId: "task_voice_1", text: "报表整理完了（第二段）" });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spoken.length, 1, "同一 taskId 结果只播一次");
    assert.ok(String(spoken[0]).includes("报表整理完了"));
    await host.tick();
    assert.equal(spoken.length, 1, "schedule_times 为空时 tick 不播");
  } finally {
    host.stop();
    host.announceResult({ taskId: "task_voice_after_stop", text: "停止后不应再播" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(spoken.length, 1);
    rmSync(dir, { recursive: true, force: true });
  }
});
