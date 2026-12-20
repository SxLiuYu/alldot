/**
 * src/bridge/push.ts —— 把「要你批」「任务结果」和「长任务进度」推到手机上。
 *
 * 为什么是桥里轮询，而不是在 dispatch 里加钩子：dispatch 每加一个钩子都要动核心语义，
 * 而桥本来就在读账本。10 秒一轮、按 id 去重，够用，也不碰别人的代码。
 *
 * 两个纪律：
 * - 启动那一刻只「登记」不发，否则一上线就把历史待批和旧任务全推一遍。
 * - 发送失败不记已推；同一个 key 按 15s/30s/60s/120s/300s 退避重试，超过
 *   maxAttempts 写一条死信、加入 seen、彻底停掉，避免 10 秒一轮的重试风暴。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { listApprovals } from "./approvals.ts";
import { approvalLinkQuery } from "./approval-link.ts";
import { buildApprovalCard, proposalBodyLines, type FeishuCard } from "./feishu-card.ts";
import { createDirectHttpInstance } from "./feishu-http.ts";
import { openLedger } from "../ledger/db.ts";
import { queryEvents, scanEventsDesc } from "../ledger/events.ts";
import { listTasks, listSteps, listMilestones, sumSpend, getTask, type TaskRow } from "../ledger/index.ts";
import { findUnexecutedApproved } from "../dispatch/orphan-approvals.ts";
import {
  classifyFailureKind,
  formatFailureReason,
  looksLikeShortConfirmation,
  redactFailureText,
} from "./failure-reason.ts";
import {
  APPROVAL_LIFECYCLE_EVENT,
  approvalLifecycleNotice,
  parseReclaimedPayload,
} from "../dispatch/approval-lifecycle.ts";
import { guardChildStreams } from "../runtime/child-streams.ts";

/** 一句话摘要的截断长度：手机上三行内看完，原文太长反而没人读。 */
const BRIEF = 60;
/** 失败原因摘要的截断长度：失败推送的「原因：」按它截断（做完的正文不截断）。 */
const CONCLUSION = 260;
/** 单条推送的保守分段长度。它不是正文上限：超出后分多条发，正文一个字不省。 */
const PUSH_MESSAGE_CHARS = 1500;

function brief(text: string, max = BRIEF): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

/**
 * 跑偏裁判的结论写进 drift_verdict 事件：理由字段是 why（不是 reason），兼容读 reason。
 * 取该任务最近一条（queryEvents 是 seq 升序，取 seq 最大的）；只有它判 off_track 才给
 * 复核提示，on_track / unclear / 没事件都返回 null，推送正文一个字不改。
 */
function latestDriftReviewLine(db: ReturnType<typeof openLedger>, taskId: string): string | null {
  try {
    let latest: { seq: number; verdict: string; why: string } | null = null;
    for (const row of queryEvents(db, { type: "drift_verdict", taskId, limit: 200 })) {
      try {
        const payload = JSON.parse(row.payload_json) as { verdict?: unknown; why?: unknown; reason?: unknown };
        const verdict = typeof payload.verdict === "string" ? payload.verdict : "";
        const rawWhy = typeof payload.why === "string" ? payload.why : payload.reason;
        const why = typeof rawWhy === "string" ? rawWhy : "";
        if (latest === null || row.seq > latest.seq) latest = { seq: row.seq, verdict, why };
      } catch {
        /* 单条解析不了就跳过，不能让整条推送丢掉 */
      }
    }
    if (latest === null || latest.verdict !== "off_track") return null;
    return `⚠ 需要复核：这轮跑偏裁判认为是 off_track——${brief(latest.why, 120) || "（没写理由）"}`;
  } catch {
    /* 读事件失败就只推原正文，不连累整条推送 */
  }
  return null;
}

/** 8 位任务短号：和状态清单、飞书回执用同一截法。child 前缀也取真任务号那一段。 */
export function shortTaskId(taskId: string): string {
  const s = String(taskId ?? "");
  const at = s.indexOf("task_");
  return at < 0 ? s.slice(0, 8) : s.slice(at + 5, at + 13);
}

/** Markdown 表格转纯文本条目：飞书文本消息不渲染表格，竖线会原样露出来。
 *  表头行与分隔行丢掉，数据行变成「· 列1：列2：列3」。 */
function markdownTablesToLines(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  const isRow = (s: string): boolean => /^\s*\|.*\|\s*$/.test(s);
  const isSep = (s: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(s);
  let i = 0;
  while (i < lines.length) {
    if (isRow(lines[i]!) && i + 1 < lines.length && isSep(lines[i + 1]!)) {
      i += 2;
      while (i < lines.length && isRow(lines[i]!)) {
        const cells = lines[i]!
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim())
          .filter((c) => c !== "");
        if (cells.length > 0) out.push(`· ${cells.join("：")}`);
        i += 1;
      }
      continue;
    }
    out.push(lines[i]!);
    i += 1;
  }
  return out.join("\n");
}

/** 结果正文：去掉工具输出围栏和纯文本不需要的 markdown 符号，但不截断正文。
 *  平台单条装不下时由 resultEvents 分段，不在此处补省略号。 */
function toPushBody(text: string): string {
  return markdownTablesToLines(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^```[\s\S]*$/g, " ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .trim();
}

/** 失败任务的结论像不像「失败自辩/道歉」：像就仍走「没做成」+ 原因口径；
 *  不像（是正常答复或确认话）就当正文直接推。判据取保守正反例：
 *  - 正例（自辩/认错）：「请放行」「还没做成」「失败了」「无法完成」「很抱歉」；
 *  - 反例（确认话）：「好的，记下了」「后续按这个口径处理」。
 *  2026-12-14 15:16 真机翻车：失败任务 + 正常确认结论被套上「没做成：」帽子。 */
function looksLikeFailureApology(text: string): boolean {
  return /请放行|还没做成|没做成|失败了|失败：|无法完成|没法完成|做不到|很抱歉|抱歉[，,]。?$|请再给|请重新派/.test(text);
}

/** 失败任务的结论有没有足够信息量当正文直接推：真机翻车那条是 190 字的口径确认话
 *  （三条 bullet）；测试里的兜底短句「工人兜底结论」「好的，收到」没头没尾，直接推
 *  用户看不懂，仍走「没做成：」标题把 state_reason 带出来。长度是最保守的判据：
 *  真要短的确认话（「好的，记下了」这种 8 字）随长度阈值漏过，走原因口径也不亏。 */
function isSubstantialConclusion(text: string): boolean {
  return text.trim().length >= 30;
}

/**
 * 失败原因口径：只取结构化失败分类 + 一句事实（见 failure-reason.ts），
 * 不再拿工人结论自由文本兜底。返回空串时调用方省掉「原因：」行。
 */
function failureReason(intent: string, stateReason: string | null | undefined): string {
  const reason = formatFailureReason(stateReason, intent);
  return reason === "" ? "" : brief(reason, CONCLUSION);
}

/** 这条 state_reason 是不是一个真实的失败事实（而不是空/无步骤/确认语）：
 *  只有不是真实失败时，failed 的工人正常结论才直接当正文推、不戴「没做成」帽子。 */
function hasRealFailureReason(stateReason: string | null | undefined): boolean {
  const raw = (stateReason ?? "").trim();
  if (raw === "") return false;
  const kind = classifyFailureKind(raw);
  if (kind === "no_steps") return false;
  if (kind !== "unknown") return true;
  const formatted = formatFailureReason(raw);
  return formatted !== "" && formatted !== "原因不明";
}

/** 结论选段（2026-12-09 真机改，task_44f5b0f1）：一个任务可以有多条 worker_conclusion
 *  （每个 run 收工落一条），「字面最后一条」不等于「结论」——那个任务最后一条是 501 字的
 *  「为什么不写文件」自辩，真正的交付物（2529 字邮件清单）在更早的条目里，推送却选了自辩。
 *  口径：
 *  1. 「催写应答段」不作结论：worker_pushback_no_write（交付检查打回）之后紧跟着的收工
 *     消息是在跟守门讲理，不是交付物（真机 3 条全是「请放行」式自辩）；
 *  2. 其余结论取**最新**一条：后一轮的结论是最终交付状态（真机 2529 字那条是补全后的
 *     40 封清单，取代了上一轮 29 封的版本；「取最长」会拿到旧版，所以取最新）；
 *  3. 全是应答段才退回最长的一条（信息最密），一条结论都没有回空串。
 *  routes.ts 的成本汇总复用它，和推送读同一个口径。 */
export function lastConclusion(db: ReturnType<typeof openLedger>, taskId: string): string {
  try {
    const conclusions: Array<{ seq: number; ts: number; text: string }> = [];
    for (const row of queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 })) {
      try {
        const parsed = JSON.parse(row.payload_json) as { text?: unknown };
        if (typeof parsed.text === "string" && parsed.text.trim() !== "") {
          conclusions.push({ seq: row.seq, ts: Date.parse(row.ts), text: parsed.text });
        }
      } catch {
        /* 单条解析不了就跳过，不能让整条推送丢掉 */
      }
    }
    if (conclusions.length === 0) return "";
    const pushbacks = queryEvents(db, { type: "worker_pushback_no_write", taskId, limit: 200 }).map((r) => ({
      seq: r.seq,
      ts: Date.parse(r.ts),
    }));
    // 催写应答段 = 上一条结论（若有）之后、它自己之前出过催写打回，且打回到收工在 10 分钟内
    // （真机实测打回到收工只隔 7–8 秒；10 分钟兜住慢模型，也挡掉更早的失败 run 留下的旧打回）。
    const solid = conclusions.filter((c, i) => {
      const prevSeq = i > 0 ? conclusions[i - 1]!.seq : Number.NEGATIVE_INFINITY;
      return !pushbacks.some(
        (p) =>
          p.seq > prevSeq &&
          p.seq < c.seq &&
          Number.isFinite(p.ts) &&
          Number.isFinite(c.ts) &&
          c.ts - p.ts <= 10 * 60_000,
      );
    });
    if (solid.length > 0) return solid[solid.length - 1]!.text;
    // 全是催写应答段：退回最长的一条（信息最密），一样长取最新。
    let best = conclusions[0]!;
    for (const c of conclusions.slice(1)) {
      if (c.text.length >= best.text.length) best = c;
    }
    return best.text;
  } catch {
    /* 读结论失败就只推摘要，不能让整条推送丢掉 */
  }
  return "";
}

/** 本轮全部 worker_conclusion 文本（seq 正序）。终态结论缩水时的兜底素材（2026-12-10 审查）。 */
function roundConclusions(db: ReturnType<typeof openLedger>, taskId: string): string[] {
  const out: string[] = [];
  for (const row of queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 })) {
    try {
      const parsed = JSON.parse(row.payload_json) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim() !== "") out.push(parsed.text);
    } catch {
      /* 单条解析不了就跳过，不能让兜底整段丢掉 */
    }
  }
  return out;
}

/**
 * 任务「开跑」时刻：账本 tasks 表没有 started_at，取最早一条 step 的 started_at；
 * 一步都还没落就退回 created_at。排队 2 小时才开跑的任务，不能一进 running 就报
 * 「已跑 120 分钟」（2026-12-09 复核 N2）。
 */
function startedAtMs(t: TaskRow, steps: Array<{ started_at: string | null }>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const s of steps) {
    const at = Date.parse(s.started_at ?? "");
    if (Number.isFinite(at) && at < best) best = at;
  }
  return Number.isFinite(best) ? best : Date.parse(t.created_at);
}

/**
 * 账本 steps.status 的中文标签（N9：推送文案里不许印 succeeded 这类英文状态）。
 * 取值来自 ledger/schema.ts 的 steps.status CHECK；未知状态回落原值，不吞。
 */
export const STEP_STATUS_LABEL: Record<string, string> = {
  pending: "未开始",
  started: "进行中",
  succeeded: "已完成",
  failed: "失败",
  interrupted: "被打断",
  skipped: "跳过",
  rolled_back: "已回滚",
};

function stepStatusLabel(status: string): string {
  return STEP_STATUS_LABEL[status] ?? status;
}

/**
 * 长任务进度文案（2026-12-15 调性）：intent 摘要 + 一句白话说明。
 * 口径：
 * - 只说「已做 N 步」和最近一步的中文状态，不露内部工具名（todo_rules/query_email 这类用户看不懂）；
 * - 进度段叫「第 k/n 段」不叫「里程碑」；k = min(已完成数 + 1, n)，skipped 不算，全部完成时 k = n；
 * - 一步都没落（total=0）时整条文案里不出现「步」字；
 * - token 还没结算写「token 待结算」不显示 0；过万按「约 X.X 万」说。
 */
function spendText(spent: number): string {
  if (spent <= 0) return "token 待结算";
  if (spent >= 10_000) return `花了约 ${(spent / 10_000).toFixed(1)} 万 token`;
  return `花了 ${spent} token`;
}

function progressText(db: ReturnType<typeof openLedger>, t: TaskRow, now: Date, startedAt: number): string {
  const steps = listSteps(db, t.id);
  const total = steps.length;
  const last = total === 0 ? undefined : steps[total - 1];
  const bits: string[] = [];
  if (total > 0) {
    bits.push(`已做 ${total} 步`);
    if (last !== undefined) bits.push(`最近一步：${stepStatusLabel(last.status)}`);
  }
  const milestones = listMilestones(db, t.id);
  const msTotal = milestones.length;
  const msDone = milestones.filter((m) => m.state === "done").length;
  const msIndex = msTotal === 0 ? 0 : Math.min(msDone + 1, msTotal);
  const msTitle = msTotal === 0 ? "" : (milestones[msIndex - 1]?.title ?? "");
  if (msTotal > 0) bits.push(`第 ${msIndex}/${msTotal} 段：${msTitle}`);
  bits.push(spendText(sumSpend(db, t.id)));
  const minutes = Math.floor((now.getTime() - startedAt) / 60_000);
  bits.push(`已跑 ${minutes} 分钟`);
  return [`还在办：${brief(t.intent)}`, bits.join("，")].join("\n");
}

/** 推送抑制标记（2026-12-10 审查修复「没变化也推」）：写在任务 intent/declared_json 里的字面约定。
 *  - [push:silent]：巡检静默——空轮（终态结论含「本轮无新增」或连结论都没有）不推，
 *    有新增照推，失败永远推；进度不推；
 *  - [push:changes_only]：进度不推，结果只在有实质内容时推（见 pickPushEvents）。
 *  两个都不带就保持原行为。 */
function pushMute(intent: string, declaredJson: string | null | undefined): "silent" | "changes_only" | null {
  const s = `${intent}\n${declaredJson ?? ""}`;
  if (s.includes("[push:silent]")) return "silent";
  if (s.includes("[push:changes_only]")) return "changes_only";
  return null;
}

/** 无变化结论的约定标记：结论以「【无新增】」或「本轮无新增」开头就是这轮没东西可看。
 *  巡检模板要求没新增时必须用这个开头，推送侧认它、不推结果（2026-12-10 审查修复）。
 *  两个补丁（真机 task_2b4874b8 暴露）：结论可能写成 **【无新增】**——先剥掉开头的
 *  Markdown 装饰再比；带「取不到/失败」的算异常信号，瞎的时段必须让用户看见，照常推。 */
function isNoChangeConclusion(conclusion: string): boolean {
  const t = conclusion.trim().replace(/^[\s*#>\-•·`]+/u, "");
  const noChange = t.startsWith("【无新增】") || t.startsWith("本轮无新增");
  return noChange && !/取不到|失败/.test(t);
}

/** 「这轮不推送」结论（2026-12-18 上线首跑暴露）：恢复的行情/盘前触发器在非交易时段
 *  零步骤回一句「非交易时段，不推送」「已经过了盘前窗口…就不推送了」，却仍被当结果推到
 *  飞书。推送侧跳过这类结论，只对 proactive 来源生效，不误伤用户的普通问答；带
 *  「取不到/失败」的仍算异常信号照推。新模板用「【不推送】」开头，老模板短句也认。 */
function isQuietConclusion(source: string | null | undefined, conclusion: string): boolean {
  if (source !== "proactive") return false;
  const t = conclusion.trim().replace(/^[\s*#>\-•·`]+/u, "");
  if (t === "" || /取不到|失败/.test(t)) return false;
  if (t.startsWith("【不推送】") || t.startsWith("本轮不推送")) return true;
  return t.length <= 120 && /不推送|非交易时段|非交易日|非提醒时段/.test(t);
}

/** 一条要推给用户的事。key 是去重键，形如 approval:apv_x / result:task_x / progress:task_x:<桶号>。 */
export interface PushEvent {
  key: string;
  kind: "approval" | "result" | "progress" | "orphan_approval" | "paused";
  text: string;
  /** 审批专用的飞书 interactive 卡片（同意/拒绝按钮走 card.action.trigger 回调）。
   *  只有应用机器人通道发卡片；webhook 兜底和微信仍发 text，text 里保留一键链接。 */
  card?: FeishuCard;
}

/** 结果完整分段：优先收在换行或句界，找不到边界才硬切。切分只改消息包装，
 *  不删文字、不补省略号；每段独立 key，失败重试不会把已经成功的段再发一遍。
 *  2026-12-15：结果正文前不再加短号与「（i/n 段）」前缀——那是机器话，用户看不懂也不需要。 */
function resultEvents(taskId: string, text: string): PushEvent[] {
  const t = text.trim();
  if (t.length <= PUSH_MESSAGE_CHARS) {
    return [{ key: `result:${taskId}`, kind: "result", text: t }];
  }
  const parts: string[] = [];
  let start = 0;
  while (t.length - start > PUSH_MESSAGE_CHARS) {
    const end = start + PUSH_MESSAGE_CHARS;
    const minCut = start + Math.floor(PUSH_MESSAGE_CHARS * 0.6);
    let cut = -1;
    for (let i = end - 1; i >= minCut; i--) {
      if ("。！？；\n".includes(t[i] as string)) {
        cut = i + 1;
        break;
      }
    }
    if (cut <= start) cut = end;
    parts.push(t.slice(start, cut));
    start = cut;
  }
  parts.push(t.slice(start));
  return parts.map((part, i): PushEvent => ({
    key: `result:${taskId}:part:${i + 1}`,
    kind: "result",
    text: part,
  }));
}

/** 生成一键批准链接所需的原料；不给就只推文字（没有公网入口时不硬凑链接）。 */
export interface ApprovalLinkSource {
  /** 公网入口前缀，如 https://relay.example.com/dot；空串=不给链接。 */
  base: string;
  /** 签名用的密钥（桥 token）；null=不给链接。 */
  secret: string | null;
  /** 链接有效期（毫秒），默认 24 小时。 */
  ttlMs?: number;
}

/** 发送一条；实现自己吞异常，失败返回 ok=false 与原因。
 *  card 只有审批事件才带；不认卡片的通道（webhook/微信）忽略它发 text 就好。 */
export type PushSend = (text: string, card?: FeishuCard) => Promise<{ ok: boolean; detail: string }>;

/** 终态要「稳」多久才推（2026-12-08 真机抓到误报）：
 *  本地工人做完一个里程碑会先 settle 成 done，紧接着里程碑管理器把它 requeue 回 queued
 *  （`task_requeued` 事件，间隔不到 1 秒）。15 秒一轮的轮询正好可能抓到那个瞬间，
 *  结果推给用户「做完了」，其实才做完第 1/4 个里程碑。等 90 秒还没变再推。 */
const SETTLE_GRACE_MS = 90_000;

/** 长任务进度：跑超 5 分钟才开始报（从第一条 step 的 started_at 算）；
 *  10 分钟一个桶，桶号进 key，靠 seen 保证同桶只推一次。 */
const PROGRESS_AFTER_MS = 5 * 60_000;
const PROGRESS_BUCKET_MS = 10 * 60_000;

/**
 * D5d：父任务已终态时补推子任务结论的可选项。
 * 未传 = 今天的行为（子任务一律不推）。
 */
export interface PickPushOptions {
  /** 父任务已终态时是否补推子任务结论。未传 = 不推（今天的行为）。 */
  childResultWhenParentDone?: boolean;
  /** 同一父任务本次最多推几条，默认 3。 */
  childResultMaxPerParent?: number;
  /**
   * L5：某个 key 是否已经推送过（startPushLoop 用 seen/approvalSent 注入）。
   * 每父限额在**未推送**的候选里数，避免「已推的最新 N 条」每轮都占满名额、
   * 让限额外的旧结果永久挨饿。不传 = 不知道（原行为）。
   */
  isSent?: (key: string) => boolean;
  /**
   * D4：是否检测「批过没执行」的卡。未传 = 不检测（今天的行为）。
   * 打开时每张卡单独产出一条 `kind:"orphan_approval"`（key=`orphan:<审批 id>`），只读、无副作用。
   */
  orphanSweepEnabled?: boolean;
  /** D4：每轮孤儿卡最多推几张（默认 3）。检测端还有 7 天窗口挡历史存量，这里再防
   *  短时间集中出现的一批卡把对话刷屏；溢出的张数附在最后一条里，不逐条推。 */
  orphanMaxPerSweep?: number;
  /**
   * 审批卡生命周期合并提示（2026-12-18）：读取大脑回收事件
   * `approval_lifecycle_reclaimed`，每轮回收合并成一条提示（不再每张卡一条）。
   * 打开时旧的孤儿逐张提醒分支自动让位，避免重复提示。
   */
  approvalLifecycleEnabled?: boolean;
  /** 挑事件时的日志出口（被截断的子结果、扫描失败都记一行，不静默丢）。 */
  log?: (line: string) => void;
}

/** D5d 条件 4：父任务账本上有没有这个子任务的合并标记。
 *  两处会写 `local_subagent_completed`（对话内注入 `local-worker.ts` 的终态通知、收工 tail），
 *  两处都算「父已经收到过这条结论」。用 `scanEventsDesc` 倒序扫：`queryEvents` 是
 *  `ORDER BY seq ASC LIMIT ?` 的升序窗口，父任务事件一多，tail 末尾落的标记不在前 N 条里。
 *  扫满 maxEvents 仍未命中会抛错（它拒绝把「没找到」当「不存在」）→ 调用方保守不推。 */
function hasChildMergeMarker(db: ReturnType<typeof openLedger>, parentId: string, childId: string): boolean {
  const hit = scanEventsDesc(db, {
    type: "local_subagent_completed",
    pageSize: 500,
    maxEvents: 20_000,
    match: (event) => {
      if (event.task_id !== parentId) return null;
      try {
        const payload = JSON.parse(event.payload_json) as { child_task_id?: unknown };
        return payload.child_task_id === childId ? event : null;
      } catch {
        return null;
      }
    },
  });
  return hit !== null;
}

/** D5d 条件 5：父任务收工 tail 放弃这个子任务时落的标记（毫秒；没有返回 null）。 */
function childAbandonedAtMs(
  db: ReturnType<typeof openLedger>,
  parentId: string,
  childId: string,
): number | null {
  const hit = scanEventsDesc(db, {
    type: "local_subagent_abandoned",
    pageSize: 500,
    maxEvents: 20_000,
    match: (event) => {
      if (event.task_id !== parentId) return null;
      try {
        const payload = JSON.parse(event.payload_json) as { child_task_id?: unknown };
        return payload.child_task_id === childId ? event : null;
      } catch {
        return null;
      }
    },
  });
  return hit === null ? null : Date.parse(hit.ts);
}

/** D5d：子任务结论的推送文案与分段。复用 resultEvents（1500 字分段、独立 key），
 *  key 用 `result:child:<childId>`（分段时带 `:part:N`），与父任务的 key 不撞。 */
function childResultEvents(t: TaskRow, parentId: string, conclusion: string): PushEvent[] {
  const body = toPushBody(conclusion);
  const tag = `（父任务 ${parentId} 的子任务）`;
  if (t.state === "done" && body !== "") {
    return resultEvents(`child:${t.id}`, `${tag}\n${body}`);
  }
  const head = t.state === "done" ? `${tag}做完了：${brief(t.intent)}` : `${tag}没做成：${brief(t.intent)}`;
  const tail = failureReason(t.intent, t.state_reason);
  return resultEvents(`child:${t.id}`, tail === "" ? head : `${head}\n原因：${tail}`);
}

/** 从账本挑出此刻值得推的事件。纯读，不发。 */
export function pickPushEvents(
  ledgerPath: string,
  now: Date,
  windowMs = 15 * 60_000,
  settleGraceMs = SETTLE_GRACE_MS,
  link?: ApprovalLinkSource,
  opts?: PickPushOptions,
): PushEvent[] {
  const out: PushEvent[] = [];
  const log = opts?.log ?? (() => {});
  /** D5d：本次要补推的子任务结论（父任务已终态、子任务晚于 cutoff 完成、父账本里没有合并标记）。 */
  const childCandidates: Array<{ task: TaskRow; parentId: string; conclusion: string }> = [];
  const ap = listApprovals(ledgerPath, now);
  for (const it of ap.items) {
    if (it.expired) continue;
    const base = (link?.base ?? "").replace(/\/+$/, "");
    let links = "";
    let agreeUrl: string | undefined;
    let rejectUrl: string | undefined;
    if (base !== "" && link?.secret != null && link.secret !== "") {
      const agree = approvalLinkQuery({ approvalId: it.id, decision: "agree", secret: link.secret, now, ...(link.ttlMs === undefined ? {} : { ttlMs: link.ttlMs }) });
      const reject = approvalLinkQuery({ approvalId: it.id, decision: "reject", secret: link.secret, now, ...(link.ttlMs === undefined ? {} : { ttlMs: link.ttlMs }) });
      if (agree !== null && reject !== null) {
        agreeUrl = `${base}/a/${encodeURIComponent(it.id)}${agree}`;
        rejectUrl = `${base}/a/${encodeURIComponent(it.id)}${reject}`;
        links = `\n点一下就批：\n同意 ${agreeUrl}\n拒绝 ${rejectUrl}`;
      }
    }
    // 标题一行讲要干什么（审批单 title），正文一行讲影响什么（问句剥掉「允许这一步吗：」前缀）
    // （2026-12-11 说人话：请示话术不许原样搬上推送）。
    // 2026-12-14：有任务号的卡带 8 位短号，方便回一句「取消 #xxxxxxxx」。
    const what0 = it.title.trim() !== "" ? it.title : it.summary;
    const what = it.taskId === null || it.taskId === "" ? what0 : `${what0} #${shortTaskId(it.taskId)}`;
    const why = it.summary.replace(/^允许这一步吗：\s*/, "").trim();
    const whyLine = why !== "" && why !== what0.trim() ? `\n${brief(why, 120)}` : "";
    // 自我优化提案（detail_json 带 why/proposedChange）：正文拼「想改什么/为什么/风险」，
    // 不再把标题当正文重复一遍（2026-12-11 用户：收到的卡只有标题两遍）；
    // 普通工具审批（detail 是命令/路径那类）没有 proposal，走上面 whyLine 原路一个字不动。
    const proposalLines = it.proposal != null ? proposalBodyLines(it.proposal) : [];
    const bodyBlock = proposalLines.length > 0 ? `\n${proposalLines.join("\n")}` : whyLine;
    out.push({
      key: `approval:${it.id}`,
      kind: "approval",
      text:
        `想请你点头：${brief(what, 120)}${bodyBlock}\n` +
        (links !== "" ? links : "你同意我就去办，办完告诉你。"),
      // 卡片只走应用机器人通道（PushSend 的 card 参数）；webhook/微信发上面的 text。
      // 卡片只留标题、事由、按钮（2026-12-09 减负）：签名链接只在 text 里，不上卡。
      card: buildApprovalCard({
        approvalId: it.id,
        tier: it.tier,
        summary: it.summary,
        // 卡片也带短号：应用机器人只发卡、不发上面的 text（2026-12-14）。
        what,
        ...(it.proposal == null ? {} : { proposal: it.proposal }),
      }),
    });
  }
  const since = now.getTime() - windowMs;
  let db: ReturnType<typeof openLedger> | null = null;
  try {
    db = openLedger(ledgerPath, { readOnly: true, createDir: false });
    // 窗口内终态任务全取：按 updated_at 在 SQL 层过滤并排序。
    // 旧写法按 created_at 取前 20 条，昨天建今天完成的老任务/晚完成的父任务会被挤掉，result 永久丢失。
    const tasks = listTasks(db, {
      state: ["done", "failed", "cancelled", "paused"],
      orderBy: "updated_at",
      updatedAfter: new Date(since).toISOString(),
      limit: 1000,
    });
    for (const t of tasks) {
      const at = Date.parse(t.updated_at);
      if (!Number.isFinite(at) || at < since) continue;
      // 暂停单独一条：只推顶层任务一次，原因进正文，seen key 带 updated_at（每次暂停一次）。
      if (t.state === "paused") {
        if (settleGraceMs > 0 && now.getTime() - at < settleGraceMs) continue;
        const parentId = t.parent_id === null || t.parent_id === undefined ? "" : String(t.parent_id);
        if (parentId === "") {
          const short = shortTaskId(t.id);
          const reason = t.state_reason === null || t.state_reason.trim() === ""
            ? "没写原因"
            : brief(redactFailureText(t.state_reason), CONCLUSION);
          out.push({
            key: `paused:${t.id}:${t.updated_at}`,
            kind: "paused",
            text: `#${short} 停住了：${reason}。回 #${short} 看详情`,
          });
        }
        continue;
      }
      // 只推用户关心的事（2026-12-08 定的口径，用户要求「推有用的，别刷屏」）：
      // - 取消不推：绝大多数是自己叫停的，推了只是噪音（曾经一天十几条）。
      // - 子任务不推：delegate 子任务终态一次能出二十几条，父任务完成时已经代表结果了。
      if (t.state === "cancelled") continue;
      const parentId = t.parent_id === null || t.parent_id === undefined ? "" : String(t.parent_id);
      if (parentId !== "") {
        // D5d：子任务默认不推（今天的行为）。父任务已终态时，满足下面全部条件才补推一条：
        //   1. 配置显式打开（未传 opts = 不推）；
        //   2. 父任务终态且不是 cancelled（与上面「取消不推」同口径）；
        //   3. 子任务自己是 done/failed（cancelled 上面已经 continue）；
        //   4. 父任务账本上没有这个子任务的合并标记（父对话里已经收到过）；
        //   5. 子任务完成时间严格晚于 cutoff（有 abandoned 标记用它，否则用父任务 updated_at）；
        //   6. settle grace 照常生效。
        if (opts?.childResultWhenParentDone !== true) continue;
        if (settleGraceMs > 0 && now.getTime() - at < settleGraceMs) continue;
        if (t.state !== "done" && t.state !== "failed") continue;
        const parent = getTask(db, parentId);
        if (parent === null) continue;
        if (parent.state !== "done" && parent.state !== "failed") continue;
        try {
          if (hasChildMergeMarker(db, parentId, t.id)) continue;
        } catch (err) {
          log(`子任务 ${t.id} 的合并标记扫描失败，本次不推：${(err as Error).message}`);
          continue;
        }
        let abandonedAt: number | null = null;
        try {
          abandonedAt = childAbandonedAtMs(db, parentId, t.id);
        } catch (err) {
          log(`子任务 ${t.id} 的放弃标记扫描失败，按父任务 updated_at 兜底：${(err as Error).message}`);
        }
        // r5-1：两个分支都先 Date.parse 成毫秒数再比，不能拿数字和 ISO 字符串比（恒假）。
        const cutoff = abandonedAt ?? Date.parse(parent.updated_at);
        // 时间戳坏了就保守不推：宁可漏推，不能重复推。
        if (!Number.isFinite(cutoff) || !Number.isFinite(at)) continue;
        if (!(at > cutoff)) continue;
        childCandidates.push({ task: t, parentId, conclusion: lastConclusion(db, t.id) });
        continue;
      }
      // 刚变成终态的先不推：多里程碑任务会在 done 与 queued 之间闪一下。
      if (settleGraceMs > 0 && now.getTime() - at < settleGraceMs) continue;
      const conclusion = lastConclusion(db, t.id);
      // 无变化不推（2026-12-10 审查修复：巡检轮「本轮无新增」也照样推了一条结果）：
      // - 结论带约定标记（【无新增】/本轮无新增）= 这轮没东西可看，不推；
      // - [push:silent] 静默标记（declared_json/意图）同口径：空轮不推，有新增照推；
      // - [push:changes_only] 任务收工连结论都没有 = 同样没东西可看，不推；
      // - 失败永远推——故障不是噪音，不能静音。
      const mute = pushMute(t.intent, t.declared_json);
      const done = t.state === "done";
      // 终态结论缩水兜底（2026-12-10 审查：task_2b4874b8 里程碑 2/3/4 都报了有新增，
      // 终态却写【无新增】，空轮静默把真实新增全漏推）。本轮只要有一条结论喊过「有新增」，
      // 终态就不许按空轮静默——改推最后一条带新增的结论，条目不丢。
      let resultText = conclusion;
      if (done && isNoChangeConclusion(conclusion)) {
        const items = roundConclusions(db, t.id).filter(
          (c) => /(^|[^没无])有新增/.test(c) && !isNoChangeConclusion(c),
        );
        if (items.length > 0) resultText = items[items.length - 1]!;
      }
      const noChange = isNoChangeConclusion(resultText);
      const quiet = done && isQuietConclusion(t.source, resultText);
      if (done && (noChange || quiet || (mute !== null && resultText.trim() === ""))) continue;
      // 工具输出围栏不当正文；清理后保留完整结果，单条装不下就分段。
      const body = toPushBody(resultText);
      // 跑偏裁判说跑偏时，done 的结果正文前面加一行复核提示；别的终态、别的结论不动。
      const driftReview = done ? latestDriftReviewLine(db, t.id) : null;
      const withReview = (text: string): string => (driftReview === null ? text : `${driftReview}\n${text}`);
      // 完成且有正文：正文本身就是结论，直接推正文；正文为空才退回标题式。
      if (done && body !== "") {
        out.push(...resultEvents(t.id, withReview(body)));
        continue;
      }
      // 零步骤 done：工人没调工具、直接回的那句话就是答复，上面已经按正文推出去了；
      // 连结论都没有就没东西可推，不能再拼「做完了：<用户原话>／原因：…」重复一遍原话。
      // 有步骤的 done 与 failed 仍走下面的标题 + 原因口径，一个字不改。
      if (done && listSteps(db, t.id).length === 0) continue;
      // 失败但结论是工人给的正常答复（2026-12-14 15:16 真机：用户发口径句，工人回了
      // 一段正常的确认话，旧版结算把零步骤回复型判 failed，推送套上「没做成：」帽子、
      // 又把确认话原文放进「原因：」，一条消息里自相矛盾）。这种任务正文本身就是答复，
      // 直接推正文，不套失败框架。空轮标记（【无新增】）和兜底短句没信息量，仍走
      // 「没做成」口径把真实 state_reason 带出来；像失败自辩的也走原因口径。
      if (!done && body !== "" && !isNoChangeConclusion(body) && !looksLikeFailureApology(body) &&
          (isSubstantialConclusion(body) || looksLikeShortConfirmation(body)) &&
          !hasRealFailureReason(t.state_reason)) {
        out.push(...resultEvents(t.id, body));
        continue;
      }
      const head = done ? `做完了：${brief(t.intent)}` : `没做成：${brief(t.intent)}`;
      const tail = failureReason(t.intent, t.state_reason);
      const text = tail === "" ? head : `${head}\n原因：${tail}`;
      out.push(...resultEvents(t.id, withReview(text)));
    }
    // D5d：每父最多推 N 条（默认 3），超出按 updated_at 新的优先保留（listTasks 已是倒序），
    // 被截掉的记一行日志，不静默丢。L5：已经推过的子结果不占名额（按 seen 游标跳过），
    // 这样第一轮推最新 3 条、下一轮轮到余下的，不会永远只推最新 3 条。
    if (childCandidates.length > 0) {
      const rawMax = opts?.childResultMaxPerParent ?? 3;
      const maxPerParent = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 3;
      const isSent = opts?.isSent ?? (() => false);
      const perParent = new Map<string, number>();
      for (const c of childCandidates) {
        // R2-L5：长结果会拆成多个 part；先按每个真实 key 过滤已发段，只有全部段都发过
        // 才跳过（不占名额）。part:1 已发不代表整条长结果已发。
        const pending = childResultEvents(c.task, c.parentId, c.conclusion).filter((e) => !isSent(e.key));
        if (pending.length === 0) continue;
        const used = perParent.get(c.parentId) ?? 0;
        if (used >= maxPerParent) {
          log(`父任务 ${c.parentId} 的子结果超过每父 ${maxPerParent} 条上限，子任务 ${c.task.id} 本次不推`);
          continue;
        }
        perParent.set(c.parentId, used + 1);
        out.push(...pending);
      }
    }
    // 长任务进度：顶层 running 任务跑超 5 分钟后每 10 分钟报一条。终态由上面的 result 负责，
    // 这里只挑 running，两者不重叠；桶号进 key，seen 保证同一桶只推一次。
    // 等人批的不推「还在跑」：那不是在跑，是在等你，审批推文已经叫过一次了。
    const awaitingIds = new Set(
      ap.items.filter((it) => !it.expired && it.taskId != null && it.taskId !== "").map((it) => String(it.taskId)),
    );
    const bucket = Math.floor(now.getTime() / PROGRESS_BUCKET_MS);
    const runningTasks = listTasks(db, { state: "running", parent_id: null, limit: 1000 });
    for (const t of runningTasks) {
      if (t.parent_id !== null && t.parent_id !== undefined && t.parent_id !== "") continue;
      if (awaitingIds.has(t.id)) continue;
      // [push:silent]/[push:changes_only] 的任务不推「还在跑」：巡检轮要的是有变化才说话。
      if (pushMute(t.intent, t.declared_json) !== null) continue;
      const started = startedAtMs(t, listSteps(db, t.id));
      if (!Number.isFinite(started)) continue;
      if (now.getTime() - started <= PROGRESS_AFTER_MS) continue;
      out.push({
        key: `progress:${t.id}:${bucket}`,
        kind: "progress",
        text: progressText(db, t, now, started),
      });
    }
    // D4：批过没执行的卡（只读检测 + 告知，不自动重放）。逐张一条，key 用审批 id。
    // 每轮上限（默认 3）：检测端 7 天窗口挡掉了历史存量，这里再防新卡扎堆刷屏；
    // 溢出的张数附在最后一条文本末尾，不逐条推。
    if (opts?.approvalLifecycleEnabled === true) {
      // 2026-12-18：回收已由大脑 reconcileApprovalLifecycle 做掉，这里只把每次回收
      // 合并成一条提示（key 按事件 seq 唯一），不再逐张卡推、也不刷「另有 N 张」。
      for (const row of queryEvents(db, { type: APPROVAL_LIFECYCLE_EVENT, limit: 200 })) {
        const payload = parseReclaimedPayload(row.payload_json);
        if (payload === null) continue;
        out.push({
          key: `approval_cleanup:${row.seq}`,
          kind: "orphan_approval",
          text: approvalLifecycleNotice(payload),
        });
      }
    } else if (opts?.orphanSweepEnabled === true) {
      const orphans = findUnexecutedApproved(db, { now });
      const maxPerSweep = Math.max(1, opts?.orphanMaxPerSweep ?? 3);
      const shown = orphans.slice(0, maxPerSweep);
      const overflow = orphans.length - shown.length;
      shown.forEach((orphan, i) => {
        const text =
          orphan.reason === "task_ended"
            ? `你批过的这张卡没执行（任务已经结束）：${brief(orphan.title, 120)}`
            : `你批过的这张卡挂了很久还没执行：${brief(orphan.title, 120)}`;
        const suffix =
          i === shown.length - 1 && overflow > 0
            ? `（另有 ${overflow} 张同类卡没逐条列出，要清的话找我说一声）`
            : "";
        out.push({ key: `orphan:${orphan.id}`, kind: "orphan_approval", text: text + suffix });
      });
    }
  } catch {
    /* 读不到账本就只推审批，不抛 */
  } finally {
    try {
      db?.close();
    } catch {
      /* 关不上不影响结果 */
    }
  }
  return out;
}

/** 飞书应用机器人（charlie）发送：用官方 SDK 走 im.v1.message，消息从头像和名字都对。
 *  审批带 card 时发 msg_type=interactive（真卡片，按钮走 card.action.trigger 回调），
 *  其余仍发 text。凭据复用 ~/.allbot/allbot.json 的 channels.feishu，目标会话是
 *  config 的 notify.feishu_app_chat_id。SDK 只在这个函数里动态 import，别的测试不装它也能跑。 */
export interface FeishuAppBotCreds {
  appId: string;
  appSecret: string;
  /** 会话 id（oc_ 开头）：和机器人单聊后从 feishu-ws 日志里拿。 */
  chatId: string;
  /** lark 国际版填 "lark"，默认飞书。 */
  domain?: "feishu" | "lark";
}

export function createFeishuAppBotSender(creds: FeishuAppBotCreds): PushSend {
  let clientPromise: Promise<{ send: (text: string, card?: FeishuCard) => Promise<{ ok: boolean; detail: string }> }> | null = null;
  const getClient = (): typeof clientPromise => {
    if (clientPromise === null) {
      clientPromise = (async () => {
        const mod = await import("@larksuiteoapi/node-sdk");
        const lark = ((mod as unknown as { default?: unknown }).default ?? mod) as {
          Client: new (o: Record<string, unknown>) => {
            im: { v1: { message: { create: (o: Record<string, unknown>) => Promise<{ code?: number; msg?: string; data?: { message_id?: string } }> } } };
          };
          Domain: { Feishu: string; Lark: string };
        };
        const client = new lark.Client({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: creds.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
          // SDK 默认 axios 会读环境变量 HTTP_PROXY/HTTPS_PROXY。本机环境里残留了指向
          // 127.0.0.1:1081 的死代理：每条审批卡都 ECONNREFUSED、悄悄回落 webhook 变成
          // 纯文本链接（2026-12-19 用户「飞书卡片都这样了」）。飞书开放平台可直连，
          // 这里给 SDK 一个不走代理的 axios 实例，并照 SDK 默认实例解包 response.data。
          httpInstance: await createDirectHttpInstance(),
        });
        return {
          send: async (text, card) => {
            const payload =
              card !== undefined
                ? { msg_type: "interactive", content: JSON.stringify(card) }
                : { msg_type: "text", content: JSON.stringify({ text }) };
            const res = await client.im.v1.message.create({
              params: { receive_id_type: "chat_id" },
              data: { receive_id: creds.chatId, ...payload },
            });
            const ok = res?.code === 0 || (res?.code === undefined && res?.data?.message_id !== undefined);
            return { ok, detail: ok ? "已发" : `飞书 code=${String(res?.code ?? "?")}：${String(res?.msg ?? "").slice(0, 120)}` };
          },
        };
      })();
    }
    return clientPromise;
  };
  return async (text, card) => {
    try {
      const c = await getClient();
      if (c === null) return { ok: false, detail: "SDK 没装（@larksuiteoapi/node-sdk）" };
      return await c.send(text, card);
    } catch (err) {
      // 连接级失败别把 SDK 缓存成坏的，下次重试重新建。
      clientPromise = null;
      return { ok: false, detail: `发不出去：${(err as Error).message}` };
    }
  };
}

/** 飞书自定义机器人（webhook）发送。不需要 token、不需要权限，最省事。 */
export function createFeishuWebhookSender(webhook: string, fetchImpl: typeof fetch = fetch): PushSend {
  return async (text) => {
    try {
      const res = await fetchImpl(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_type: "text", content: { text } }),
      });
      const body = await res.text().catch(() => "");
      // 飞书成功返回 {"code":0,...} 或老版 {"StatusCode":0,...}
      const ok = res.ok && /"(?:code|StatusCode)"\s*:\s*0\b/.test(body);
      return { ok, detail: ok ? "已发" : `HTTP ${res.status}：${body.slice(0, 160)}` };
    } catch (err) {
      return { ok: false, detail: `发不出去：${(err as Error).message}` };
    }
  };
}

/**
 * 微信发送：起一个 helper 进程，把文字交给它。
 *
 * 为什么不用 wx_send：那条路要切虚拟桌面、抢焦点，10 秒一轮会把屏幕闪瞎。
 * helper 走 UIA 写输入框 + PostMessage 回车，不需要窗口可见（实测微信在别的
 * 虚拟桌面也能发）。helper 自己会校验当前会话，对不上就拒发，避免发错人。
 */
export function createWechatSender(pythonExe: string, scriptPath: string, marker = "alldot"): PushSend {
  return (text) =>
    new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(pythonExe, ["-I", scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        resolve({ ok: false, detail: `起不来：${(err as Error).message}` });
        return;
      }
      let out = "";
      let err = "";
      let settled = false;
      // 子进程被 kill 后管道可能发 ECONNRESET/EPIPE；没监听会变成未捕获异常（2026-12-20）。
      guardChildStreams(child);
      const done = (r: { ok: boolean; detail: string }): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      child.stderr?.on("data", (d) => {
        err += String(d);
      });
      child.on("error", (e) => done({ ok: false, detail: `起不来：${e.message}` }));
      child.on("close", (code) => {
        const line = out
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith("{"));
        if (line !== undefined) {
          try {
            const j = JSON.parse(line) as { ok?: unknown; detail?: unknown };
            done({ ok: j.ok === true, detail: String(j.detail ?? "") });
            return;
          } catch {
            /* 落到下面按退出码报 */
          }
        }
        done({ ok: false, detail: `helper 退出 ${code}：${(out + err).slice(-200)}` });
      });
      child.stdin?.end(JSON.stringify({ text, marker }));
    });
}

function readSeen(path: string): string[] {  try {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .map((l) => {
        try {
          return String((JSON.parse(l) as { key?: unknown }).key ?? "");
        } catch {
          return "";
        }
      })
      .filter((k) => k !== "");
  } catch {
    return [];
  }
}

function appendSeen(path: string, key: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify({ key, at: new Date().toISOString() }) + "\n", "utf8");
  } catch {
    /* 记不下最多重推一次，不值得让巡环挂掉 */
  }
}

/** 失败次数 -> 下次重试要等多久；第 5 次失败后不再重试。 */
const RETRY_DELAYS_SEC = [15, 30, 60, 120, 300] as const;
/** 一个 key 的失败次数与下次允许重试的时间（epoch ms）。 */
interface RetryState {
  attempts: number;
  nextAt: number;
}

/** 每个 key 独立退避，互不影响。 */
export interface PushLoopOptions {
  ledgerPath: string;
  sender: PushSend;
  /** 已推记录，按行存 {key, at}。 */
  seenPath: string;
  pollSec: number;
  log?: (line: string) => void;
  now?: () => Date;
  /** 最多尝试几次，默认 5；用完写死信并停推。 */
  maxAttempts?: number;
  /** 死信记录，默认与 seenPath 同目录的 push-dead-letter.jsonl。 */
  deadLetterPath?: string;
  /** 退避序列（秒），默认 [15, 30, 60, 120, 300]。 */
  retryDelaysSec?: readonly number[];
  /** 覆盖事件挑选（测试用）；默认 pickPushEvents。 */
  pickEvents?: (ledgerPath: string, now: Date) => PushEvent[];
  /** D5d/D4：传给 `pickPushEvents` 的第 6 个可选参（notify.child_result_* 等配置）。 */
  pickOptions?: PickPushOptions;
  /** 一键批准链接的原料；不给就只推文字。 */
  link?: ApprovalLinkSource;
  /** 覆盖轮询周期（毫秒，测试用）；默认 pollSec * 1000。 */
  tickMs?: number;
}

function appendDeadLetter(path: string, e: PushEvent, attempts: number, now: Date): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      JSON.stringify({ key: e.key, kind: e.kind, text: e.text, attempts, at: now.toISOString() }) + "\n",
      "utf8",
    );
  } catch {
    /* 死信写不下也不能让巡环挂掉，seen 仍会落盘，保证不重推 */
  }
}

export interface PushLoopHandle {
  (): void;
  /** 桥的 /api/approvals/resend 重发成功后登记，避免推送循环下一轮再推一遍。 */
  markApprovalSent(key: string): void;
}

/** 起一轮轮询；返回 stop()（带 markApprovalSent）。启动时只登记不发。 */
export function startPushLoop(o: PushLoopOptions): PushLoopHandle {
  const now = o.now ?? (() => new Date());
  const maxAttempts = Math.max(1, Math.floor(o.maxAttempts ?? 5));
  const delays = o.retryDelaysSec ?? RETRY_DELAYS_SEC;
  const deadLetterPath = o.deadLetterPath ?? join(dirname(o.seenPath), "push-dead-letter.jsonl");
  const seen = new Set<string>(readSeen(o.seenPath));
  // 审批卡单独记「本次运行已发」：没批完的卡在每次桥重启后要重新推一次
  // （2026-12-09 实测：凌晨生成的卡被启动登记吞掉，用户一整天没收到，单子干等）。
  // 运行中发过就不再重复，靠 approvalSent + seen 双保险。
  const approvalSent = new Set<string>();
  const retries = new Map<string, RetryState>();
  let stopped = false;
  // sender 比 pollSec 慢时，多个 tick 会并发挑到同一事件。一次只跑一个 tick，
  // 正在跑的直接跳过；用 finally 清标志，sender/ensure 抛错也不会把巡环卡死。
  let inFlight = false;

  const giveUp = (key: string, kind?: string): void => {
    retries.delete(key);
    seen.add(key);
    if (kind === "approval") approvalSent.add(key);
    appendSeen(o.seenPath, key);
  };

  const tick = async (announce: boolean): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await tickInner(announce);
    } finally {
      inFlight = false;
    }
  };

  const tickInner = async (announce: boolean): Promise<void> => {
    let events: PushEvent[] = [];
    try {
      const po = o.pickOptions;
      events = o.pickEvents
        ? o.pickEvents(o.ledgerPath, now())
        : pickPushEvents(
            o.ledgerPath,
            now(),
            undefined,
            undefined,
            o.link,
            po === undefined
              ? undefined
              : {
                  ...po,
                  // L5：把「已推过」告诉挑选阶段，每父限额只数没推过的。
                  isSent: po.isSent ?? ((key: string) => seen.has(key) || approvalSent.has(key)),
                  log: po.log ?? o.log,
                },
          );
    } catch (err) {
      o.log?.(`挑选失败：${(err as Error).message}`);
      return;
    }
    for (const e of events) {
      if (stopped) return;
      const isApproval = e.kind === "approval";
      if (isApproval ? approvalSent.has(e.key) : seen.has(e.key)) continue;
      if (!announce) {
        // 登记阶段：审批卡不登记（留给第一轮 announce 重发），其余登记不发。
        if (!isApproval) seen.add(e.key);
        continue;
      }
      const state = retries.get(e.key);
      if (state !== undefined && now().getTime() < state.nextAt) continue;
      const attempt = (state?.attempts ?? 0) + 1;
      const r = await o.sender(e.text, e.card);
      if (r.ok) {
        retries.delete(e.key);
        seen.add(e.key);
        if (isApproval) approvalSent.add(e.key);
        appendSeen(o.seenPath, e.key);
        o.log?.(`推送成功 ${e.key}`);
      } else if (attempt >= maxAttempts) {
        o.log?.(`推送失败 ${e.key}：${r.detail}`);
        appendDeadLetter(deadLetterPath, e, attempt, now());
        giveUp(e.key, e.kind);
        o.log?.(`放弃推送 ${e.key}：已试 ${attempt} 次，写入死信`);
      } else {
        const delaySec = delays[Math.min(attempt - 1, delays.length - 1)] ?? 300;
        retries.set(e.key, { attempts: attempt, nextAt: now().getTime() + delaySec * 1000 });
        o.log?.(`推送失败 ${e.key}：${r.detail}，${delaySec}s 后重试`);
      }
    }
  };

  void tick(false);
  const timer = setInterval(() => {
    if (!stopped) void tick(true);
  }, o.tickMs ?? Math.max(5, Math.floor(o.pollSec)) * 1000);
  if (typeof timer.unref === "function") timer.unref();

  const stop = (() => {
    stopped = true;
    clearInterval(timer);
  }) as PushLoopHandle;
  stop.markApprovalSent = (key: string): void => {
    approvalSent.add(key);
  };
  return stop;
}
