/**
 * src/proactive/collect.ts —— 周期主动任务的确定性前置采集（2026-12-16）。
 *
 * 目的：巡检/监控类触发器先由程序按游标取增量（企微 + 邮箱），生成 ≤7KB 的摘要：
 *   - 没有新增 → 调用方不建任务、不调模型、不推送；
 *   - 有新增 → 只把摘要交给模型写 1-2 次总结，不让模型自己翻几十条原始消息；
 *   - 完整取到的内容由调用方另存文件，摘要里不塞整篇原文。
 * 取数依赖全部由调用方注入，本模块是纯函数；测试不碰真邮箱/企微。
 */

import {
  hasExplicitTodoRequest,
  normalizeTodoRules,
  todoTopicMatches,
  type NormalizedTodoRules,
  type TodoRules,
  type TodoTopicRule,
} from "../reply/todo-source.ts";

export const WORK_DIGEST_MAX_CHARS = 7_000;
export const WORK_DIGEST_ITEM_MAX_CHARS = 240;

/** 来源连续失败多少次才提醒一次（未达阈值不推，成功后归零）。 */
export const SOURCE_FAILURE_REMIND_THRESHOLD = 3;

export interface WorkEmailItem {
  uid: string;
  subject: string;
  from: string[];
  date: string;
  accountLabel?: string;
  folder?: string;
}

export interface WorkWecomItem {
  messageId: string;
  conversationName: string;
  sender: string;
  isSelf: boolean;
  sendTime: number;
  text: string;
}

export interface WorkDigestInput {
  /** 游标：只收这之后的新增（毫秒时间戳）。 */
  sinceMs: number;
  /** 当前时间（毫秒），测试可注入。 */
  nowMs?: number;
  emails: readonly WorkEmailItem[];
  wecom: readonly WorkWecomItem[];
  notes?: readonly string[];
  maxChars?: number;
  /** 用户待办口径（todo-rules.json 的形状）：忽略会话 / 只认明确要求 / 总是提醒。 */
  rules?: TodoRules | null;
}

export interface WorkDigestResult {
  hasNew: boolean;
  digest: string;
  counts: { emails: number; wecom: number };
  /** 被规则/非工作邮件过滤掉的条数（不进摘要、快照和 counts）。 */
  filtered: { emails: number; wecom: number };
  /** 供调用方落文件的完整增量快照（JSON 字符串）。 */
  snapshot: string;
}

function oneLine(text: string, max: number): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function fmtTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "时间不明";
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function emailMs(date: string): number | null {
  const t = Date.parse(date);
  return Number.isFinite(t) ? t : null;
}

// ── 非工作邮件与待办口径过滤（确定性，不调模型） ─────────────────────────────

const GITHUB_CI_SENDER_RE = /(github\.com|githubactions|github-actions)/i;
const GITHUB_CI_SUBJECT_RE =
  /(\brun (?:failed|succeeded|cancelled|started)\b|\bworkflow run\b|\bworkflow\b|\bactions? (?:failed|succeeded|run)\b|\bchecks? (?:failed|succeeded)\b|构建失败|构建成功)/i;
const MARKETING_SENDER_RE =
  /(newsletter|marketing|promo(?:tion)?|edm|mailchimp|sendgrid|campaign|noreply@.*(?:shop|store|news)|no-reply@.*(?:shop|store|news))/i;
const MARKETING_SUBJECT_RE =
  /(退订|取消订阅|unsubscribe|营销|促销|优惠券|限时优惠|特惠|折扣|新品发布|会员专享|限时活动|weekly digest|newsletter|webinar|双十一|双十二|618|年货节|订阅周报)/i;

/** GitHub CI 通知（只认 GitHub 发件人 + CI 主题，普通 issue/PR 通知保留）与营销订阅邮件。 */
export function isNonWorkEmail(m: WorkEmailItem): boolean {
  const from = Array.isArray(m.from) ? m.from.join(" ") : String(m.from ?? "");
  const subject = String(m.subject ?? "");
  if (GITHUB_CI_SENDER_RE.test(from) && GITHUB_CI_SUBJECT_RE.test(subject)) return true;
  if (MARKETING_SENDER_RE.test(from)) return true;
  return MARKETING_SUBJECT_RE.test(subject);
}

function hasAnyRules(rules: NormalizedTodoRules): boolean {
  return (
    rules.ignoreConversations.length > 0 ||
    rules.explicitOnlyTopics.length > 0 ||
    rules.alwaysRemindTopics.length > 0
  );
}

function isIgnoredByRules(
  source: "email" | "wecom",
  conversationName: string,
  rules: NormalizedTodoRules,
): boolean {
  if (rules.ignoreConversations.length === 0) return false;
  const name = String(conversationName ?? "").toLowerCase();
  if (name === "") return false;
  return rules.ignoreConversations.some(
    (rule) => rule.source === source && name.includes(rule.nameContains),
  );
}

function matchesTopics(text: string, topics: readonly TodoTopicRule[]): boolean {
  return topics.some((rule) => todoTopicMatches(text, rule.keywords));
}

/**
 * 规则判定：返回 keep=false 表示采集阶段就过滤掉；always=true 表示命中「总是提醒」（优先，
 * 即使同时命中「只认明确要求」也保留）。ignoreConversations 在最前面（忽略会话优先）。
 */
function ruleDecision(
  source: "email" | "wecom",
  conversationName: string,
  text: string,
  rules: NormalizedTodoRules,
): { keep: boolean; always: boolean } {
  if (isIgnoredByRules(source, conversationName, rules)) return { keep: false, always: false };
  if (matchesTopics(text, rules.alwaysRemindTopics)) return { keep: true, always: true };
  if (matchesTopics(text, rules.explicitOnlyTopics) && !hasExplicitTodoRequest(text)) {
    return { keep: false, always: false };
  }
  return { keep: true, always: false };
}

/**
 * 过滤游标之后的增量并生成摘要。时间不明的邮件保留（宁可多给摘要，不因日期格式漏掉）；
 * 企微自己发的消息不进摘要；时间戳非法/早于游标的跳过。
 * 采集阶段同时应用待办规则（忽略会话 / 只认明确要求 / 总是提醒优先）并过滤 GitHub CI
 * 通知与营销订阅邮件；被过滤的不进摘要、快照和 counts，所以「只有被忽略/非工作新增」
 * 时 hasNew=false（调用方不建任务、不推送）。
 */
export function buildWorkDigest(input: WorkDigestInput): WorkDigestResult {
  const sinceMs = input.sinceMs;
  const maxChars = Math.max(500, Math.floor(input.maxChars ?? WORK_DIGEST_MAX_CHARS));
  const rules = normalizeTodoRules(input.rules);
  const ruleActive = hasAnyRules(rules);

  let filteredEmails = 0;
  const emails: Array<{ item: WorkEmailItem; always: boolean }> = [];
  for (const m of input.emails) {
    const t = emailMs(m.date);
    if (!(t === null || t >= sinceMs)) continue;
    if (isNonWorkEmail(m)) {
      filteredEmails += 1;
      continue;
    }
    if (ruleActive) {
      const decision = ruleDecision("email", m.folder ?? "INBOX", String(m.subject ?? ""), rules);
      if (!decision.keep) {
        filteredEmails += 1;
        continue;
      }
      emails.push({ item: m, always: decision.always });
      continue;
    }
    emails.push({ item: m, always: false });
  }

  let filteredWecom = 0;
  const wecom: Array<{ item: WorkWecomItem; always: boolean }> = [];
  for (const m of input.wecom) {
    if (m.isSelf || !Number.isFinite(m.sendTime) || m.sendTime * 1000 < sinceMs) continue;
    if (ruleActive) {
      const decision = ruleDecision("wecom", m.conversationName, String(m.text ?? ""), rules);
      if (!decision.keep) {
        filteredWecom += 1;
        continue;
      }
      wecom.push({ item: m, always: decision.always });
      continue;
    }
    wecom.push({ item: m, always: false });
  }
  const filtered = { emails: filteredEmails, wecom: filteredWecom };

  const lines: Array<{ ms: number; line: string }> = [];
  for (const { item: m, always } of emails) {
    const sender = Array.isArray(m.from) && m.from.length > 0 ? m.from.join("、") : "未知发件人";
    const subject = String(m.subject ?? "").trim() === "" ? "(无主题)" : String(m.subject);
    const ms = emailMs(m.date) ?? 0;
    lines.push({
      ms,
      line: `[邮箱 ${fmtTime(ms)}]${always ? "【总是提醒】" : ""} ${oneLine(sender, 60)}｜${oneLine(subject, 140)}${
        m.accountLabel !== undefined && m.accountLabel !== "" ? `（${oneLine(m.accountLabel, 30)}）` : ""
      }`,
    });
  }
  for (const { item: m, always } of wecom) {
    const ms = m.sendTime * 1000;
    lines.push({
      ms,
      line: `[企业微信 ${fmtTime(ms)}]${always ? "【总是提醒】" : ""} ${oneLine(m.conversationName, 40)}／${oneLine(m.sender, 30)}：${oneLine(
        m.text,
        WORK_DIGEST_ITEM_MAX_CHARS,
      )}`,
    });
  }
  // 新的在后；超预算时优先保留最新，丢掉最旧的，并在开头交代丢了多少条。
  lines.sort((a, b) => a.ms - b.ms);
  const headerNotes = (input.notes ?? []).filter((s) => s.trim() !== "");
  const counts = { emails: emails.length, wecom: wecom.length };
  const hasNew = lines.length > 0;
  const snapshotEmails = emails.map((e) => e.item);
  const snapshotWecom = wecom.map((e) => e.item);
  if (!hasNew) {
    return {
      hasNew: false,
      digest: "",
      counts,
      filtered,
      snapshot: JSON.stringify({ sinceMs, capturedAtMs: input.nowMs ?? Date.now(), emails: [], wecom: [], notes: headerNotes }),
    };
  }

  const head = `新增 ${emails.length} 封邮件、${wecom.length} 条企业微信消息：`;
  const noteLines = headerNotes.map((n) => `（${n}）`);
  let kept = [...lines];
  let dropped = 0;
  const render = (): string => {
    const parts = [head, ...noteLines, ...(dropped > 0 ? [`（更早的 ${dropped} 条未列出，完整内容在快照文件里）`] : []), ...kept.map((x) => x.line)];
    return parts.join("\n");
  };
  let text = render();
  while (text.length > maxChars && kept.length > 1) {
    kept = kept.slice(1);
    dropped += 1;
    text = render();
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }

  return {
    hasNew: true,
    digest: text,
    counts,
    filtered,
    snapshot: JSON.stringify({ sinceMs, capturedAtMs: input.nowMs ?? Date.now(), emails: snapshotEmails, wecom: snapshotWecom, notes: headerNotes }),
  };
}

// ── 来源失败阈值（连续失败才提醒一次） ──────────────────────────────────────

export type PatrolSource = "email" | "wecom";

export interface PatrolSourceHealth {
  /** 连续失败次数（成功一次归零）。 */
  failures: Partial<Record<PatrolSource, number>>;
  /** 这一轮连续失败是否已经提醒过（成功后归零才允许再提醒）。 */
  reminded: Partial<Record<PatrolSource, boolean>>;
}

/** 从游标状态文件里解析来源健康状态；坏形状按空状态处理。 */
export function parseSourceHealth(raw: unknown): PatrolSourceHealth {
  const out: PatrolSourceHealth = { failures: {}, reminded: {} };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const rec = raw as Record<string, unknown>;
  const failures = rec["failures"];
  if (failures !== null && typeof failures === "object" && !Array.isArray(failures)) {
    for (const source of ["email", "wecom"] as const) {
      const n = (failures as Record<string, unknown>)[source];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0) out.failures[source] = Math.floor(n);
    }
  }
  const reminded = rec["reminded"];
  if (reminded !== null && typeof reminded === "object" && !Array.isArray(reminded)) {
    for (const source of ["email", "wecom"] as const) {
      if ((reminded as Record<string, unknown>)[source] === true) out.reminded[source] = true;
    }
  }
  return out;
}

/**
 * 推进来源健康状态：round 里 true=本轮查成（归零），false=本轮失败（+1），
 * 不传=本轮没查这个来源（保持原计数）。连续失败达到阈值且这次连续还没提醒过时，
 * 返回一次提醒；同一次连续失败不重复提醒，成功后重新计数。
 */
export function updateSourceHealth(
  prev: PatrolSourceHealth | undefined,
  round: Partial<Record<PatrolSource, boolean>>,
  threshold: number = SOURCE_FAILURE_REMIND_THRESHOLD,
): { health: PatrolSourceHealth; reminders: PatrolSource[] } {
  const base = prev ?? { failures: {}, reminded: {} };
  const failures: Partial<Record<PatrolSource, number>> = { ...base.failures };
  const reminded: Partial<Record<PatrolSource, boolean>> = { ...base.reminded };
  const reminders: PatrolSource[] = [];
  const limit = Math.max(1, Math.floor(threshold));
  for (const source of ["email", "wecom"] as const) {
    const status = round[source];
    if (status === undefined) continue;
    if (status) {
      failures[source] = 0;
      reminded[source] = false;
      continue;
    }
    const next = (failures[source] ?? 0) + 1;
    failures[source] = next;
    if (next >= limit && reminded[source] !== true) {
      reminded[source] = true;
      reminders.push(source);
    }
  }
  return { health: { failures, reminded }, reminders };
}

// ── 工作巡检 intent 组装（规则摘要 + 采集摘要 + 来源失败提醒） ───────────────

export interface WorkMonitorIntentInput {
  taskTemplate: string;
  /** formatTodoRulesSummary 的结果；空串不追加。 */
  rulesSummary?: string;
  /** buildWorkDigest 的摘要；没有新增就不传。 */
  digest?: string;
  snapshotPath?: string | null;
  /** 来源连续失败达到阈值时给用户的一次提醒（人话）。 */
  failureNotices?: readonly string[];
}

/**
 * 工作巡检 intent：模板 + 规则摘要（工人不再捡被忽略会话）+ 采集摘要 + 来源失败提醒。
 * 各段只在有内容时追加，旧模板文本原样保留在最前面。
 */
export function buildWorkMonitorIntent(input: WorkMonitorIntentInput): string {
  let out = input.taskTemplate;
  const rules = (input.rulesSummary ?? "").trim();
  if (rules !== "") out += `\n\n${rules}`;
  if (input.digest !== undefined && input.digest.trim() !== "") {
    out +=
      `\n\n【本次预采集摘要】\n${input.digest}` +
      (input.snapshotPath ? `\n（完整数据在 ${input.snapshotPath}）` : "") +
      "\n（这是程序按游标取的增量摘要：直接据此总结，不要重新翻旧聊天或邮件。）";
  }
  const notices = (input.failureNotices ?? []).filter((s) => s.trim() !== "");
  if (notices.length > 0) {
    out += `\n\n【来源失败提醒】\n${notices.join("\n")}\n（来源连续失败才提醒这一次，好转后不用再提。）`;
  }
  return out;
}
