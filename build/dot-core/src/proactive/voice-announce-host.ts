/**
 * src/proactive/voice-announce-host.ts —— 语音播报宿主（ZHU-6），放在 proactive/ 内。
 *
 * 遵守边界规则：proactive 不直连 bridge，所以这里不 import bridge/voice-play.ts；
 * speak 由外部入口（build/dot-bridge/index.mjs）把 speakOnPc 注入进来。
 * 宿主本身只依赖 ../ledger（只读汇总）与同目录 voice-announce.ts。
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openLedger } from "../ledger/index.ts";
import type { VoiceAnnounceConfig } from "./voice-announce.ts";
import { createVoiceAnnouncer } from "./voice-announce.ts";

export interface VoiceAnnounceHostDeps {
  dotDir: string;
  ledgerPath: string;
  config: Partial<VoiceAnnounceConfig>;
  /** 外部注入的出声实现（生产传 speakOnPc，测试传假 speak）。 */
  speak: (text: string) => Promise<unknown>;
  intervalMs?: number;
  summaryProvider?: () => string | Promise<string>;
  log?: (line: string) => void;
}

export interface VoiceAnnounceHost {
  announcer: ReturnType<typeof createVoiceAnnouncer>;
  start(): void;
  tick(): Promise<void>;
  announceResult(info: { taskId: string; text: string }): void;
  stop(): void;
}

/** 只读账本拼一句简短中文摘要（不调用任何会发推送/建任务的函数）。 */
export function buildVoiceSummaryFromLedger(ledgerPath: string): string {
  let db: ReturnType<typeof openLedger> | null = null;
  try {
    db = openLedger(ledgerPath, { readOnly: true, createDir: false });
    const openRow = db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL AND state IN ('queued','running','awaiting_approval','paused')")
      .get() as { n?: number } | undefined;
    const pendingRow = db
      .prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'")
      .get() as { n?: number } | undefined;
    const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
    const doneRow = db
      .prepare("SELECT COUNT(*) AS n FROM tasks WHERE parent_id IS NULL AND state = 'done' AND updated_at >= ?")
      .get(since) as { n?: number } | undefined;
    const open = Number(openRow?.n ?? 0);
    const pending = Number(pendingRow?.n ?? 0);
    const done = Number(doneRow?.n ?? 0);
    return `Charlie 简报：当前有 ${open} 个任务在进行，${pending} 张审批卡等你点头；过去 24 小时做完了 ${done} 个任务。`;
  } catch {
    return "";
  } finally {
    try {
      db?.close();
    } catch {
      /* 关不上不影响 */
    }
  }
}

export function createVoiceAnnounceHost(deps: VoiceAnnounceHostDeps): VoiceAnnounceHost {
  mkdirSync(join(deps.dotDir, "state"), { recursive: true });
  const summaryProvider = deps.summaryProvider ?? (() => buildVoiceSummaryFromLedger(deps.ledgerPath));
  const announcer = createVoiceAnnouncer({
    dotDir: deps.dotDir,
    config: deps.config,
    speak: deps.speak,
    summaryProvider,
  });
  let inFlight = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await announcer.tick();
    } catch (err) {
      deps.log?.(`语音播报 tick 异常：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inFlight = false;
    }
  };
  return {
    announcer,
    start() {
      if (timer !== null || stopped) return;
      timer = setInterval(() => {
        void tick();
      }, deps.intervalMs ?? 60_000);
      timer.unref();
    },
    tick,
    announceResult(info) {
      if (stopped) return;
      void announcer.announceTaskResult({ taskId: info.taskId, text: info.text, source: "push" }).catch((err: unknown) => {
        deps.log?.(`语音结果播报异常：${err instanceof Error ? err.message : String(err)}`);
      });
    },
    stop() {
      stopped = true;
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
}
