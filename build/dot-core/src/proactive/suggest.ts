/**
 * src/proactive/suggest.ts —— 「猜你想要」（D10，AC8 的第三块）。
 *
 * 小豆的「猜你想要」是根据用户正在做的事主动提一句。这里的版本**只读本地、不调模型**：
 * 信号只有三样——最近完成的任务（账本 listTasks）、记忆里的档案/偏好（memory.jsonl）、
 * 以及（留接口的）agenda 提案。不产生任何模型调用，因此没有 token 成本、没有模型超时；
 * `ProactiveMonitor.tick()` 那边另加 5 秒硬超时兜底。
 *
 * 产出：每次最多 1 条建议，带「为什么建议」一行，投递方式是建一张 `kind='intent'`、
 * `task_id=NULL` 的审批单，走**既有审批卡**（按钮只有「同意/拒绝」）。默认关
 * （`proactive.suggest_enabled=false`），冷却 `proactive.suggest_cooldown_sec`（默认 6h），
 * 冷却状态存账本 events 的 `suggest_emitted`，跨重启有效。
 *
 * 工作区（r5-3）：批准后要建的是普通任务，exec/files 手要求任务自带工作区。
 * 建卡时就按触发器同款规则定：来源任务的 `declared.workspace` → `dispatch.default_workspace`；
 * 两者都没有就不写这个字段（批准后由 `sweepApprovedIntents` 判失败并落事件，用户无提示）。
 *
 * 不做的事：不发任何外部请求、不读真邮箱/真微信、不自动建任务（只建卡，等用户点同意）。
 */

import {
  appendEvent,
  createApproval,
  listTasks,
  scanEventsDesc,
  type LedgerDb,
} from "../ledger/index.ts";
import type { MemoryStore } from "../memory/index.ts";

/** 建议只看最近这么多天完成的任务。 */
const SUGGEST_WINDOW_DAYS = 7;
/** 最多看几条已完成任务。 */
const SUGGEST_MAX_TASKS = 20;
/** 建议文案里任务摘要的字数上限。 */
const SUGGEST_BRIEF_CHARS = 40;

export interface SuggestDeps {
  db: LedgerDb;
  store: MemoryStore;
  /** `config.proactive.suggest_enabled`。默认关：关着直接返回，不读账本、不写事件。 */
  enabled: boolean;
  /** `config.proactive.suggest_cooldown_sec`（秒）。 */
  cooldownSec: number;
  /** `config.dispatch.default_workspace`（出厂 null）。 */
  defaultWorkspace?: string | null;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export type SuggestSkipReason = "disabled" | "cooldown" | "no_signal";

export interface SuggestResult {
  emitted: boolean;
  skipped: SuggestSkipReason | null;
  /** 建出（或复用）的审批单 id。 */
  approvalId?: string;
  /** true = 同一 dedupeKey 已有活动单，本轮复用没新建。 */
  reused?: boolean;
}

function brief(text: string, max = SUGGEST_BRIEF_CHARS): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** 最近一条 `suggest_emitted` 事件的时刻（毫秒）；没有或读不了回 null。 */
function lastSuggestAtMs(db: LedgerDb): number | null {
  try {
    return scanEventsDesc<number>(db, {
      type: "suggest_emitted",
      match: (event) => {
        const at = Date.parse(event.ts);
        return Number.isFinite(at) ? at : null;
      },
    });
  } catch {
    // 扫满上限仍未命中：按「没有建议过」处理（方向是多发一条，不是漏）。
    return null;
  }
}

/** 从来源任务的 declared_json 里取工作区（触发器同款规则的前半：任务自己带的优先）。 */
function taskWorkspace(task: { declared_json: string }): string | null {
  try {
    const parsed: unknown = JSON.parse(task.declared_json);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const ws = (parsed as Record<string, unknown>)["workspace"];
    return typeof ws === "string" && ws.trim() !== "" ? ws.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 跑一轮「猜你想要」。只读本地 + 可能建一张审批卡；不调模型、不发外部请求。
 * 失败（账本读写异常）只记日志并返回 no_signal，不把主动监控拖住。
 */
export async function runSuggestTick(deps: SuggestDeps): Promise<SuggestResult> {
  const log = deps.log ?? (() => {});
  if (!deps.enabled) return { emitted: false, skipped: "disabled" };
  const now = deps.now ?? (() => new Date());
  try {
    const nowMs = now().getTime();
    const lastAt = lastSuggestAtMs(deps.db);
    if (lastAt !== null && deps.cooldownSec > 0 && nowMs - lastAt < deps.cooldownSec * 1000) {
      return { emitted: false, skipped: "cooldown" };
    }

    // 信号 1：最近完成的任务（只读账本；delegate 子任务与取消的不算）。
    const tasks = listTasks(deps.db, {
      state: "done",
      orderBy: "updated_at",
      newestFirst: true,
      updatedAfter: new Date(nowMs - SUGGEST_WINDOW_DAYS * 86400_000).toISOString(),
      limit: SUGGEST_MAX_TASKS,
      excludeSources: ["delegate"],
    });
    const task = tasks.find((t) => t.parent_id === null && t.intent.trim() !== "");
    if (task === undefined) return { emitted: false, skipped: "no_signal" };

    // 信号 2：档案与长期偏好（本地 JSONL，不调模型）。没有就说明「档案里还没东西」，不提建议。
    const profiles = deps.store.profileEntries().slice(0, 3);
    const prefs = deps.store.userPreferences({ excludeOneOff: true }).slice(0, 3);
    if (profiles.length === 0 && prefs.length === 0) return { emitted: false, skipped: "no_signal" };

    const fact = profiles[0] ?? prefs[0];
    const whyParts = [`你最近做过「${brief(task.intent)}」`];
    if (fact !== undefined) whyParts.push(`档案里记着「${brief(fact.content)}」`);
    const why = whyParts.join("；") + "。要不要顺着这条再跟进一下？";

    const intent = `接着上次的「${brief(task.intent)}」再跟进一次：看看有没有新变化，有变化就说清楚。`;
    const workspace = taskWorkspace(task) ?? (deps.defaultWorkspace ?? null);
    const dedupeKey = task.id;

    const { approval, reused } = createApproval(deps.db, {
      kind: "intent",
      tier: 1,
      title: `再跟进一下「${brief(task.intent)}」`,
      subject_key: `suggest:${dedupeKey}`,
      detail: {
        intent,
        why,
        signals: {
          source_task_id: task.id,
          memory_ids: [...profiles, ...prefs].map((e) => e.id),
        },
        ...(workspace === null || workspace.trim() === "" ? {} : { workspace }),
      },
      now: now(),
    });
    if (reused) {
      // 同一来源任务已经有活动单：不重复建、也不刷新冷却（用户还没处理）。
      return { emitted: false, skipped: "cooldown", approvalId: approval.id, reused: true };
    }
    appendEvent(deps.db, {
      type: "suggest_emitted",
      task_id: null,
      payload: {
        approval_id: approval.id,
        source_task_id: task.id,
        dedupe_key: dedupeKey,
        has_workspace: workspace !== null && workspace.trim() !== "",
      },
    });
    log("info", `猜你想要：建了一张建议卡 ${approval.id}（来源任务 ${task.id}）`);
    return { emitted: true, skipped: null, approvalId: approval.id, reused: false };
  } catch (err) {
    log("warn", `猜你想要失败（不影响触发器）：${err instanceof Error ? err.message : String(err)}`);
    return { emitted: false, skipped: "no_signal" };
  }
}
