/**
 * src/dispatch/settle.ts —— 会话结束后给任务下结论（方案 A.9 第 3 步的出口）。
 *
 * 三条规则，按优先级：
 * 1. 会话超时 → paused + blocked_on（说明卡在超时），交给恢复协议下次判断；
 * 2. 会话报 [needs-input]（缺工作区）→ paused + blocked_on(needs_workspace)，等人补充；
 * 3. 有致命失败步 → failed + state_reason（写清失败了几步、第一步的错是什么）；
 *    致命 = 写类失败（side_effect != safe）或 interrupted/rolled_back。
 *    只读探测失败（side_effect=safe，如 files/list 列了工作区外的目录）不算致命，
 *    但写进 state_reason 留痕（2026-11-26：产物写出来了却因探测失败被判 failed）。
 * 4. 所有写类步骤都 succeeded/skipped 且至少一步 → done；
 * 5. 一步都没做 → 按意图和契约分流：明说要产出文件，或契约在当前里程碑范围内
 *    声明了交付物（file/check 等），仍 failed（`no_steps`）；两者都没要求的回复型任务
 *    （如「这几条口径记下了」）工人直接给结论算 done。
 *    零步骤当成功是错的，这句话只对当前段有交付要求的活成立。
 * 6. 有任务契约时，交付物没交齐或硬约束没满足 → paused（2026-11-27 加）。
 *    前四条只看步骤，不看「答应的东西有没有交」；真机实测读到 20 步就收工、文件一个字没写，
 *    照样判 done。判定交给 src/plan/contract.ts 的 checkContract，这里只负责拦下。
 *
 * 只从 running 改。任务在会话期间被闸门推到 awaiting_approval、或被人取消，
 * 这里原样返回 left —— 派发器不替审批流程下结论。
 */

import {
  STEP_STATUSES,
  getTask,
  listSteps,
  setTaskState,
  type LedgerDb,
  type StepStatus,
  type TaskState,
} from "../ledger/index.ts";
import { checkContract, parseContract } from "../plan/contract.ts";
// local-worker 从本文件 re-export REPEAT_LIMIT，这里反过来复用它的意图判定；
// 两边引用的都是函数声明，ESM 环里调用时已初始化。
import { intentExpectsDeliverable } from "./local-worker.ts";

export type SettleOutcome = "done" | "failed" | "paused" | "left";

/** 「会话超时」的统一措辞：派发器据此认领自己造成的 paused（做有界重排，见 scheduler）。 */
export const TIMEOUT_REASON = "工人会话超时";

/**
 * 工人需要人补充信息时给会话报错加的统一前缀（方案 B 契约 4）。
 * 与 local-worker 里工人侧的前缀同值；这里只认 prefixed 的 errorReason，
 * 其它报错仍按 failed 收口，别把「模型 500」误判成「需要补充信息」。
 */
export const NEEDS_INPUT_PREFIX = "[needs-input]";

/**
 * 人进程崩溃/被硬杀/非正常退出的统一前缀（2026-12-10 组 3·审查 1）。
 * 度器见到它转 paused（不判 failed），检查点由 zcode-worker 标成 timeout 可续跑——
 * kill -9 后 `/tasks/<id>/resume` 才接得住。判 failed 会让 resume 拒绝（409 not_paused）。
 */
export const WORKER_CRASH_PREFIX = "[worker-crash]";

/**
 * 同一个调用重复到第几次就判「原地打转」。
 * 原在 local-worker 的 runLoop 里（在环判据）；新工人不进 runLoop，判据上移到
 * 桥的钩子事件统计（拒第 N 次重复）+ 本文件的账本兜底（三道守门的第三道，
 * 决策包步骤 8）。local-worker 从这里 re-export，防两处阈值漂移。
 *
 * 职责归属（2026-12-10 组 3·补审）：阈值唯一出处是本文件。桥（agents/zcode/bridge.ts）
 * 管调用侧拦截（拒掉第 N 次同调用），settle 的 findSpinRepeat 管任务终态判定，
 * local-worker 只 re-export、不自设判据；两边口径一致（只数真实动作步）。
 */
export const REPEAT_LIMIT = 4;

/** needs-input 的 blocked_on.reason 前缀（契约 4/7：恢复协议据此认领）。 */
export const NEEDS_WORKSPACE_PREFIX = "needs_workspace:";

/**
 * 需求补充信息的用户可见统一措辞（外显与 state_reason 共用）。
 * 措辞中性（B17/C1 定夺）：needs-input 的 detail 可能是缺工作区、缺认证、缺权限
 * 或「没在推进」，按码写死「补充文件夹」会问错方向。具体提示由 local-worker
 * 拼进 detail（它知道硬失败码）。函数名与 NEEDS_WORKSPACE_PREFIX 保持不变：
 * 前缀是恢复协议的认领键（scheduler.ts:618），拆前缀要同步改三处文件，不值得。
 */
export function needsWorkspaceReason(detail: string): string {
  return `需要你补充信息：${detail}`;
}

export interface SettleOptions {
  /** 会话超时的说明（超时那条路径必传）。给了就按「超时 → paused」处理。 */
  timeoutReason?: string;
  /** 会话报错的说明（错误那条路径必传）。给了就直接 failed。 */
  errorReason?: string;
}

export interface SettleReport {
  taskId: string;
  outcome: SettleOutcome;
  state: TaskState | null;
  /** tasks.state_reason 的最终值（left 时是原来的值）。 */
  reason: string | null;
  counts: Record<StepStatus, number>;
  stepCount: number;
}

function countSteps(db: LedgerDb, taskId: string): Record<StepStatus, number> {
  const counts = Object.fromEntries(STEP_STATUSES.map((s) => [s, 0])) as Record<StepStatus, number>;
  for (const step of listSteps(db, taskId)) {
    counts[step.status] += 1;
  }
  return counts;
}

/**
 * 「崩溃恢复跳过重做」的步数。这些步是 skipped，但活**确实干过**（上一轮干成的），
 * 算「什么都没做」会把恢复中的任务误判成失败。
 */
function countReplaySkips(db: LedgerDb, taskId: string): number {
  return listSteps(db, taskId).filter(
    (s) => s.status === "skipped" && (s.error ?? "").startsWith("崩溃恢复"),
  ).length;
}

/**
 * 同调用重复的账本口径（三道守门的第三道，决策包步骤 8）。
 * 按 (run_epoch, subject_key) 数真实动手次数：「崩溃恢复/重新排队」的跳过不算新尝试；
 * 任一组 ≥ REPEAT_LIMIT 判原地打转。桥的钩子计数（拒第 N 次重复）是第一线，
 * 这里兜住钩子没看见的重复（MCP 直调、钩子旁路），不让打转的 run 充 done。
 */
function findSpinRepeat(db: LedgerDb, taskId: string): { count: number; tool: string | null } | null {
  const counts = new Map<string, { count: number; tool: string | null }>();
  for (const step of listSteps(db, taskId)) {
    const err = (step.error ?? "").trim();
    if (step.status === "skipped" && (err.startsWith("崩溃恢复") || err.startsWith("重新排队"))) continue;
    // zcode-skill: 前缀是委派时「选了哪个技能」的记录步（delegation.recordSkills，
    // 一次委派一条），不是同一个动作的重复尝试：同一任务里 4 次委派同一技能是
    // 正常业务，不计打转（2026-12-10 组 3·补审 blocking 1）。
    if (step.subject_key.startsWith("zcode-skill:")) continue;
    const key = `${step.run_epoch}:${step.subject_key}`;
    const cur = counts.get(key) ?? { count: 0, tool: step.tool };
    cur.count += 1;
    counts.set(key, cur);
  }
  let worst: { count: number; tool: string | null } | null = null;
  for (const entry of counts.values()) {
    if (worst === null || entry.count > worst.count) worst = entry;
  }
  return worst !== null && worst.count >= REPEAT_LIMIT ? worst : null;
}

/**
 * 只读探测失败（side_effect=safe，典型是 files/list 列了工作区父目录被路径围栏拒）
 * 不算致命：它没有改任何东西，也不影响后面真正的写步骤。
 * 2026-11-26：实测任务 task_c40c… 的 ok.txt 已经写出来，却因为工人顺手 list 了
 * 工作区外的 D:/tmp 被拒一步，整个任务判 failed——产物和状态对不上。
 * 口径：safe 失败不算数，但写类失败（replayable/unknown）仍一票否决；
 * 零步骤按第 5 条分流：意图或契约有交付要求的 failed（no_steps），回复型照常收口 done。
 *
 * 2026-11-27 再补一类：**事前拒绝**。写类动作在真正落盘之前就被手拦下的，
 * 账上记的是写类失败（手按动作类型定 side_effect），可磁盘一个字节都没变。
 * 现场：手机派的那条任务，第 3 步已经把 recheck.txt 写出来了，第 5 步又写一次
 * 被「已存在、要覆盖请传 overwrite」拒掉——一次无用重试把整条任务判成 failed。
 * 这些错误码都是「还没动手就回来了」，按良性算。
 *
 * 2026-11-27 再收一次：`denied` / `human_required` 不算良性。
 * 它们不是「前置条件不满足」，是**有人或策略把这一步否了**——磁盘没变，但活也没干。
 * 原来按良性算，一条只会写一个文件的任务，那一步被拒之后仍会判 done（「写类步骤都成功或跳过」），
 * 产物根本不存在。现在：被拒的一步仍然留痕、不直接判死，但下面要求「至少一步成功」，
 * 一步都没成功就判 failed，原因写清。
 */
const NO_EFFECT_CODES = new Set([
  "exists",
  "not_found",
  "bad_path",
  "bad_action",
  "bad_content",
  "parent_missing",
  "parent_not_a_directory",
  "not_a_directory",
  "target_is_directory",
  "outside_root",
  "symlink_denied",
  "content_too_large",
]);

/** 失败步的错误文本形如 `code: 说明`（hand.ts 落账时拼的）。 */
function failedCodeOf(error: string | null): string | null {
  if (error === null) return null;
  const hit = /^([a-z_]+):/.exec(error.trim());
  return hit === null ? null : hit[1] ?? null;
}

/**
 * 「读不到数据」的只读失败码：连接/取数超时或被拒，活没干成是因为没拿到数据。
 * 典型是 email 手只读的 timeout / imap_*（2026-12-09 真机：亿邮限流后 helper 被
 * 20 秒砍掉，6 步只读全挂）。它们按良性不判死任务，但见 firstReadDataFailureError。
 */
const READ_DATA_CODES = new Set([
  "timeout",
  "imap_connect_failed",
  "imap_search_failed",
  "imap_fetch_failed",
  "imap_timeout",
  "imap_io_error",
  "imap_busy",
]);

/**
 * 最早一条「读不到数据」的只读失败步的 error 原文（截断前）；没有返回 null。
 * 只看 side_effect=safe 且错误码在 READ_DATA_CODES 里的失败步。
 */
function firstReadDataFailureError(db: LedgerDb, taskId: string): string | null {
  for (const step of listSteps(db, taskId)) {
    if (step.status !== "failed" || step.side_effect !== "safe") continue;
    const code = failedCodeOf(step.error ?? null);
    if (code === null || !READ_DATA_CODES.has(code)) continue;
    const error = (step.error ?? "").trim();
    if (error !== "") return error;
  }
  return null;
}

function countFatalFailures(db: LedgerDb, taskId: string): { fatal: number; benign: number } {
  let fatal = 0;
  let benign = 0;
  for (const step of listSteps(db, taskId)) {
    if (step.status === "failed") {
      const code = failedCodeOf(step.error ?? null);
      if (step.side_effect === "safe" || (code !== null && NO_EFFECT_CODES.has(code))) {
        benign += 1; // 没改东西 / 还没动手就拒了：留痕但不否决
        continue;
      }
      fatal += 1;
      continue;
    }
    if (step.status === "interrupted" || step.status === "rolled_back") {
      fatal += 1; // 会话中断、回滚都致命
    }
  }
  return { fatal, benign };
}

/** 截断到 limit 字，超出加省略号（B17：失败原因带原文但要有界）。 */
function clipText(text: string, limit: number): string {
  const t = text.trim();
  return t.length <= limit ? t : `${t.slice(0, limit)}…`;
}

/**
 * 第一步致命失败步的 error 前 120 字（B17：失败原因带原文，不保留模板头）。
 * 「致命」口径与 countFatalFailures 一致：failed 且不是 safe / 还没动手就拒的；
 * 没有就退到第一条 interrupted / rolled_back 的 error。都没有返回 null。
 */
function firstFatalStepError(db: LedgerDb, taskId: string): string | null {
  let interrupt: string | null = null;
  for (const step of listSteps(db, taskId)) {
    if (step.status === "failed") {
      const code = failedCodeOf(step.error ?? null);
      if (step.side_effect === "safe" || (code !== null && NO_EFFECT_CODES.has(code))) continue;
      const error = (step.error ?? "").trim();
      if (error !== "") return error;
      continue;
    }
    if (step.status === "interrupted" || step.status === "rolled_back") {
      if (interrupt === null) {
        const error = (step.error ?? "").trim();
        interrupt = error !== "" ? error : null;
      }
    }
  }
  return interrupt;
}

/** 任务声明的 workspace（declared_json.workspace），读不出来就空。 */
function declaredWorkspaceOf(task: { declared_json: string }): string {
  try {
    const parsed: unknown = JSON.parse(task.declared_json === "" ? "{}" : task.declared_json);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const ws = (parsed as Record<string, unknown>)["workspace"];
      return typeof ws === "string" ? ws.trim() : "";
    }
  } catch { /* 读不出来就空 */ }
  return "";
}

/** 与 checkContract 同口径：当前里程碑 seq；没有里程碑或查不到就当全部交付物都在范围内。 */
function currentMilestoneSeqOf(db: LedgerDb, task: { milestone_id: string | null }): number {
  if (task.milestone_id == null) return Infinity;
  try {
    const row = db.prepare("SELECT seq FROM milestones WHERE id = ?").get(task.milestone_id) as { seq?: number } | undefined;
    if (row?.seq != null) return row.seq;
  } catch { /* 查不到就按全部在范围内 */ }
  return Infinity;
}

/** 一句「像不像纯问答」：问句收尾或典型疑问词开头。
 *  只用来把 no_steps 的失败说明写得可行动，不参与判定。 */
function looksLikePureQuestion(intent: string): boolean {
  const text = intent.trim();
  if (text === "") return false;
  if (/[?？]\s*$/.test(text)) return true;
  return /^(?:什么|啥|怎么|怎样|为什么|为啥|是不是|有没有|能不能|可不可以|多少|谁|哪|何时|几点)/.test(text);
}

/** 读任务状态 + 步的统计，不改任何东西（状态页与测试用）。 */
export function inspectTaskRun(
  db: LedgerDb,
  taskId: string,
): { state: TaskState | null; counts: Record<StepStatus, number>; stepCount: number } {
  const task = getTask(db, taskId);
  const counts = countSteps(db, taskId);
  return {
    state: task?.state ?? null,
    counts,
    stepCount: Object.values(counts).reduce((a, b) => a + b, 0),
  };
}

export function settleTask(db: LedgerDb, taskId: string, opts: SettleOptions = {}): SettleReport {
  const task = getTask(db, taskId);
  const counts = countSteps(db, taskId);
  const stepCount = Object.values(counts).reduce((a, b) => a + b, 0);

  if (task === null) {
    return { taskId, outcome: "left", state: null, reason: "task_missing", counts, stepCount };
  }
  if (task.state !== "running") {
    // awaiting_approval / paused / 终态都不归派发器改。
    return {
      taskId,
      outcome: "left",
      state: task.state,
      reason: task.state_reason,
      counts,
      stepCount,
    };
  }

  if (opts.timeoutReason !== undefined) {
    const reason = opts.timeoutReason;
    const after = setTaskState(db, taskId, "paused", {
      reason,
      blocked_on: { type: "human", reason },
      expect: ["running"],
    });
    return {
      taskId,
      outcome: after === null ? "left" : "paused",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  // 需要人补充信息（方案 B 契约 4）：任务不是做砸了，是缺人才能给的东西。
  // 落 paused + blocked_on(needs_workspace) + state_reason「需要你补充信息」，
  // 不走 failed 也不当超时。恢复协议据此原样保留（契约 7）。
  // 必须放在 errorReason→failed 之前：这个信号就是借会话 error 通道传上来的。
  if (opts.errorReason !== undefined && opts.errorReason.startsWith(NEEDS_INPUT_PREFIX)) {
    const detail = opts.errorReason.slice(NEEDS_INPUT_PREFIX.length).trim() || "工作区未提供";
    const reason = needsWorkspaceReason(detail);
    const after = setTaskState(db, taskId, "paused", {
      reason,
      blocked_on: { type: "human", reason: `${NEEDS_WORKSPACE_PREFIX}${detail}` },
      expect: ["running"],
    });
    return {
      taskId,
      outcome: after === null ? "left" : "paused",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  if (opts.errorReason !== undefined) {
    const reason = opts.errorReason;
    const after = setTaskState(db, taskId, "failed", {
      reason,
      blocked_on: null,
      expect: ["running"],
    });
    return {
      taskId,
      outcome: after === null ? "left" : "failed",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  const fatal = countFatalFailures(db, taskId);
  if (fatal.fatal > 0) {
    const counts = countSteps(db, taskId);
    // B17（审查员 2.1 定夺）：失败原因直接用第一步致命失败的原文，计数放尾部，
    // 不保留「有 N 步致命失败」模板头——模板头让 selfeval 归不进原因桶。
    const firstError = firstFatalStepError(db, taskId);
    const head = firstError !== null
      ? clipText(firstError, 120)
      : `第 ${fatal.fatal} 步致命失败，账本里没留下错误原文`;
    // 2026-12-09 真机：首个致命常是 mcp_error（兜底动作，如模型转头开浏览器），
    // 根因却在更早「读不到数据」的只读失败（timeout / imap_*，亿邮限流）。
    // 那些步按良性不判死，但 state_reason 要写最早那条的原文，别把根因写成
    // 最后的兜底动作，否则排查看到的永远是「浏览器超时」。
    const readData =
      firstError !== null && failedCodeOf(firstError) === "mcp_error"
        ? firstReadDataFailureError(db, taskId)
        : null;
    const reasonHead = readData !== null ? `${clipText(readData, 120)}；兜底动作也失败：${head}` : head;
    const benignNote = fatal.benign > 0 ? `，另有 ${fatal.benign} 步只读探测失败不算致命` : "";
    const reason =
      `${reasonHead}（计数：failed=${counts.failed}，interrupted=${counts.interrupted}，` +
      `rolled_back=${counts.rolled_back}${benignNote}）`;
    const after = setTaskState(db, taskId, "failed", { reason, blocked_on: null, expect: ["running"] });
    return {
      taskId,
      outcome: after === null ? "left" : "failed",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  if (stepCount === 0) {
    // 明说要产出文件，或契约在当前里程碑范围内声明了交付物，零步骤就是没交东西，照旧 failed。
    // 意图文字不提文件不代表不用交：交付要求也可能写在 declared_json.contract 里。
    // 与 checkContract 一致，只算 milestone_seq <= 当前里程碑的交付物；未来段不算本段未交。
    // parseContract 对坏 declared_json 返回 null，按没有契约处理，不因此判失败。
    const contract = parseContract(task);
    const milestoneSeq = currentMilestoneSeqOf(db, task);
    const declaredDeliverables = (contract?.deliverables ?? []).filter(
      (d) => d.milestone_seq === undefined || d.milestone_seq <= milestoneSeq,
    ).length;
    if (intentExpectsDeliverable(task.intent) || declaredDeliverables > 0) {
      // B17：no_steps 分支拿不到 opts.errorReason（settle.ts 上面的 early return 之后它必为
      // undefined，见施工单 2.2 第 1 条），用任务自己的 intent 与 declared workspace 拼原因。
      const ws = declaredWorkspaceOf(task);
      // 把「为什么一步都没做、下一步怎么办」写进 reason，别只留一个 no_steps 码。
      const advice = looksLikePureQuestion(task.intent)
        ? "这句像纯问答，不动手是正常形态；如果其实要它动手，把要做的事和产物说具体些再派一次"
        : ws !== ""
          ? "声明了工作区却一步都没落账：多半是模型没调工具就收工，重派一次或把任务拆小一点"
          : "没声明工作区，要落盘的活做不了：先在设置里填工作区，或把任务改成不需要落盘的问答";
      const reason =
        `${clipText(task.intent, 80)}：一步都没做（no_steps${ws !== "" ? `，声明的 workspace ${ws}` : ""}）。${advice}`;
      const after = setTaskState(db, taskId, "failed", { reason, blocked_on: null, expect: ["running"] });
      return {
        taskId,
        outcome: after === null ? "left" : "failed",
        state: after?.state ?? task.state,
        reason: after?.state_reason ?? reason,
        counts,
        stepCount,
      };
    }
  }

  // 一步都没成功就别判完成（2026-11-27 加）。被闸门拒、需要人点、参数被手驳回——
  // 这些都记在 skipped / failed 上，凑不出一个 succeeded。原来这种任务会走到最后的 done，
  // 理由是「写类步骤都成功或跳过」，可它什么也没做出来。
  // 「崩溃恢复跳过重做」那类 skipped 不算：活上一轮已经干成了，只是这一轮没重做。
  // 零步骤的回复型任务已在上面放行；这里只管「有过步骤却一步没成」。
  if (stepCount > 0 && counts.succeeded === 0 && countReplaySkips(db, taskId) === 0) {
    // B17：原因带任务意图与第一条被拒/失败步的原文，计数放尾部，不保留模板头。
    const firstBlock = listSteps(db, taskId).find(
      (s) => (s.status === "skipped" || s.status === "failed") && (s.error ?? "").trim() !== "",
    );
    const firstError = (firstBlock?.error ?? "").trim();
    const head =
      `${clipText(task.intent, 80)}：一步都没成功，没有产物` +
      (firstError !== "" ? `，第一条没做成的记录是「${clipText(firstError, 80)}」` : "");
    const interruptedNote = counts.interrupted > 0 ? `，interrupted=${counts.interrupted}` : "";
    const reason =
      `${head}（计数：succeeded=0，skipped=${counts.skipped}，failed=${counts.failed}${interruptedNote}）`;
    const after = setTaskState(db, taskId, "failed", { reason, blocked_on: null, expect: ["running"] });
    return {
      taskId,
      outcome: after === null ? "left" : "failed",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  if (counts.started > 0 || counts.pending > 0) {
    // 有步停在 started：真实结局不明，不许冒充成功（A.9 第 3 条）。
    const reason = `会话结束时还有 ${counts.started + counts.pending} 步没结束（结局不明，等恢复协议）`;
    const after = setTaskState(db, taskId, "paused", {
      reason,
      blocked_on: { type: "human", reason },
      expect: ["running"],
    });
    return {
      taskId,
      outcome: after === null ? "left" : "paused",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  // 三道守门的第三道（决策包步骤 8）：同一个调用重复 REPEAT_LIMIT 次判打转。
  // 引擎自带的「完成」只当辅助信号；账本看到重复动作堆到阈值就不许 done。
  // 打转可能夹着真产物（真机常见 mkdir→list→mkdir），但外层没法像旧工人那样再问
  // 一句收尾自述，与零动手/零写入两道同口径：宁可标失败让人看。
  const spin = findSpinRepeat(db, taskId);
  if (spin !== null) {
    const reason =
      `[严格打转·重复动作] 一个动作重复 ${spin.count} 次（${spin.tool ?? "unknown"}），结果没变（账本口径）`;
    const after = setTaskState(db, taskId, "failed", { reason, blocked_on: null, expect: ["running"] });
    return {
      taskId,
      outcome: after === null ? "left" : "failed",
      state: after?.state ?? task.state,
      reason: after?.state_reason ?? reason,
      counts,
      stepCount,
    };
  }

  // 有契约就按契约收口（2026-11-27 加）。
  // 为什么：原来只看「写类步骤都成功」，工人把活读了一遍就收工，任务照样判完成。
  // 真机实测：一个「把结论写进 docs/session-state-machine.md」的任务读了 20 个文件、
  // 一个字没写，判 done，文件根本不存在。交付物和硬约束必须在这里过一遍。
  const contract = checkContract(db, taskId);
  if (contract !== null) {
    const missing = contract.outstanding;
    const hardBroken = contract.constraints.filter(
      (c) => c.severity === "hard" && !c.satisfied && !c.configError,
    );
    if (missing.length > 0 || hardBroken.length > 0) {
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`还有 ${missing.length} 个交付物没交（${missing.join("、")}）`);
      if (hardBroken.length > 0) {
        parts.push(`${hardBroken.length} 条硬约束没满足（${hardBroken.map((c) => c.constraintId).join("、")}）`);
      }
      const reason = `契约没完成：${parts.join("；")}`;
      const after = setTaskState(db, taskId, "paused", {
        reason,
        blocked_on: { type: "human", reason },
        expect: ["running"],
      });
      return {
        taskId,
        outcome: after === null ? "left" : "paused",
        state: after?.state ?? task.state,
        reason: after?.state_reason ?? reason,
        counts,
        stepCount,
      };
    }
  }

  const benignNote = fatal.benign > 0 ? `；另有 ${fatal.benign} 步只读探测失败（不改东西，不影响产物）` : "";
  const reason =
    stepCount === 0
      ? `${clipText(task.intent, 80)}：工人没调工具就给了结论（零步骤，没有本段交付要求）`
      : `写类步骤都成功或跳过（共 ${counts.succeeded + counts.skipped} 步，` +
        `succeeded=${counts.succeeded}，skipped=${counts.skipped}）${benignNote}`;
  const after = setTaskState(db, taskId, "done", { reason, blocked_on: null, expect: ["running"] });
  return {
    taskId,
    outcome: after === null ? "left" : "done",
    state: after?.state ?? task.state,
    reason: after?.state_reason ?? reason,
    counts,
    stepCount,
  };
}
