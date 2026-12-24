/**
 * src/proactive/pending-digest.ts —— 「需要你」定时清单（主动跟进，每天固定两次）。
 *
 * 扫账本里的待审批、卡住等人的根任务、在跑的角色与未读邮件，汇成一份短清单：
 * - 不调模型、不走派发器：命中时直接写一条已完成的主动任务（桌面端据此弹托盘提醒），
 *   再通过注入的 sendNotice 发一条飞书通知；
 * - 固定时段（默认 09:30 / 18:00，本地时间），同一个时段一天只推一次，状态落 state 文件；
 * - 没有可报的事就安静，不发空清单；未读邮件读取失败按忽略处理，不影响账本清单。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import {
  appendEvent,
  createTask,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";

/** 定时清单的默认推送时段（本地时间，HH:MM）。 */
export const PENDING_DIGEST_TIMES = ["09:30", "18:00"] as const;

/** 每类清单最多列几条。 */
export const PENDING_DIGEST_MAX_ITEMS = 10;

/** 未读邮件最多列几封。 */
const PENDING_DIGEST_MAX_EMAILS = 5;

export interface PendingApprovalItem {
  id: string;
  shortId: string;
  tier: number;
  title: string;
  pendingUntil: string;
  waitingHours: number | null;
}

export interface PendingWaitingItem {
  id: string;
  shortId: string;
  state: string;
  intent: string;
  reason: string;
  waitingHours: number | null;
}

export interface PendingActiveItem {
  id: string;
  shortId: string;
  state: string;
  intent: string;
}

export interface PendingEmailItem {
  subject: string;
  from: string;
}

export interface PendingDigest {
  generatedAt: string;
  approvals: PendingApprovalItem[];
  waitingTasks: PendingWaitingItem[];
  activeTasks: PendingActiveItem[];
  unreadEmails: PendingEmailItem[];
  counts: {
    approvals: number;
    waitingTasks: number;
    activeTasks: number;
    unreadEmails: number;
  };
}

function ageHours(iso: string, now: Date): number | null {
  const ms = now.getTime() - Date.parse(iso);
  return Number.isFinite(ms) && ms >= 0 ? Math.round((ms / 3_600_000) * 10) / 10 : null;
}

function shortId(id: string): string {
  if (id.startsWith("task_")) return id.slice(5, 13);
  if (id.startsWith("apv_")) return id.slice(4, 12);
  return id.slice(0, 8);
}

function compact(text: unknown, max: number): string {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function toApprovalItem(row: Record<string, unknown>, now: Date): PendingApprovalItem {
  const id = String(row["id"] ?? "");
  const createdAt = String(row["created_at"] ?? "");
  return {
    id,
    shortId: shortId(id),
    tier: Number(row["tier"] ?? 0),
    title: compact(row["title"], 80),
    pendingUntil: String(row["pending_until"] ?? ""),
    waitingHours: ageHours(createdAt, now),
  };
}

function toWaitingItem(row: Record<string, unknown>, now: Date): PendingWaitingItem {
  const id = String(row["id"] ?? "");
  return {
    id,
    shortId: shortId(id),
    state: String(row["state"] ?? ""),
    intent: compact(row["intent"], 80),
    reason: compact(row["state_reason"] ?? "", 120),
    waitingHours: ageHours(String(row["updated_at"] ?? ""), now),
  };
}

function toActiveItem(row: Record<string, unknown>): PendingActiveItem {
  const id = String(row["id"] ?? "");
  return {
    id,
    shortId: shortId(id),
    state: String(row["state"] ?? ""),
    intent: compact(row["intent"], 80),
  };
}

export interface BuildPendingDigestOptions {
  now?: Date;
  limit?: number;
  unreadEmails?: readonly PendingEmailItem[];
}

/** 只读账本 + 传入的未读邮件，生成一份「需要你」清单。 */
export function buildPendingDigest(db: LedgerDb, opts: BuildPendingDigestOptions = {}): PendingDigest {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? PENDING_DIGEST_MAX_ITEMS;
  const approvalRows = db
    .prepare(
      "SELECT id, task_id, tier, title, status, created_at, pending_until FROM approvals WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?",
    )
    .all(limit) as Array<Record<string, unknown>>;
  const waitingRows = db
    .prepare(
      "SELECT id, state, intent, state_reason, updated_at FROM tasks WHERE parent_id IS NULL AND state IN ('awaiting_approval','paused') ORDER BY updated_at ASC LIMIT ?",
    )
    .all(limit) as Array<Record<string, unknown>>;
  const activeRows = db
    .prepare(
      "SELECT id, state, intent, updated_at FROM tasks WHERE parent_id IS NULL AND state IN ('running','queued') ORDER BY CASE state WHEN 'running' THEN 0 ELSE 1 END, updated_at ASC LIMIT ?",
    )
    .all(limit) as Array<Record<string, unknown>>;
  const emails = (opts.unreadEmails ?? []).slice(0, PENDING_DIGEST_MAX_EMAILS).map((e) => ({
    subject: compact(e.subject, 80),
    from: compact(e.from, 40),
  }));
  const approvals = approvalRows.map((r) => toApprovalItem(r, now));
  const waitingTasks = waitingRows.map((r) => toWaitingItem(r, now));
  const activeTasks = activeRows.map((r) => toActiveItem(r));
  return {
    generatedAt: now.toISOString(),
    approvals,
    waitingTasks,
    activeTasks,
    unreadEmails: emails,
    counts: {
      approvals: approvals.length,
      waitingTasks: waitingTasks.length,
      activeTasks: activeTasks.length,
      unreadEmails: emails.length,
    },
  };
}

/** 一行汇总，例如「待批 2、卡住 1、未读邮件 3、在跑 1」；空清单返回空串。 */
export function formatPendingSummary(d: PendingDigest): string {
  const parts: string[] = [];
  if (d.counts.approvals > 0) parts.push(`待批 ${d.counts.approvals}`);
  if (d.counts.waitingTasks > 0) parts.push(`卡住 ${d.counts.waitingTasks}`);
  if (d.counts.unreadEmails > 0) parts.push(`未读邮件 ${d.counts.unreadEmails}`);
  if (d.counts.activeTasks > 0) parts.push(`在跑 ${d.counts.activeTasks}`);
  return parts.join("、");
}

function localStamp(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function waitText(hours: number | null): string {
  return hours === null ? "" : `，已等 ${hours}h`;
}

function approvalLines(items: readonly PendingApprovalItem[]): string[] {
  return items.map((a) => {
    const until = localStamp(a.pendingUntil);
    return `- #${a.shortId} [第${a.tier}档] ${a.title}（到期 ${until}${waitText(a.waitingHours)}）`;
  });
}

function waitingLines(items: readonly PendingWaitingItem[]): string[] {
  return items.map((t) => {
    const reason = t.reason === "" ? "" : `（${t.reason}）`;
    return `- #${t.shortId} ${t.state} ${t.intent}${reason}${waitText(t.waitingHours)}`;
  });
}

function activeLines(items: readonly PendingActiveItem[]): string[] {
  return items.map((t) => `- #${t.shortId} ${t.state} ${t.intent}`);
}

function emailLines(items: readonly PendingEmailItem[]): string[] {
  return items.map((e) => `- ${e.subject}${e.from === "" ? "" : ` — ${e.from}`}`);
}

/** 渲染短清单；没有任何要报的事返回空串（调用方据此静默）。 */
export function formatPendingDigest(d: PendingDigest): string {
  const summary = formatPendingSummary(d);
  if (summary === "") return "";
  const lines: string[] = [`需要你（${localStamp(d.generatedAt)}）：${summary}`];
  const sections: Array<[string, string[]]> = [
    ["等你点头", approvalLines(d.approvals)],
    ["卡住等人", waitingLines(d.waitingTasks)],
    ["未读邮件", emailLines(d.unreadEmails)],
    ["正在办", activeLines(d.activeTasks)],
  ];
  for (const [title, items] of sections) {
    if (items.length === 0) continue;
    lines.push("", `${title}（${items.length}）`, ...items);
  }
  return lines.join("\n");
}

/** 按本地时间算出当前应推的时段键（`YYYY-MM-DD HH:MM`）；当天还没到第一个时段返回 null。 */
export function pendingDigestSlot(now: Date, times: readonly string[] = PENDING_DIGEST_TIMES): string | null {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const dateKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  let due: string | null = null;
  let dueMinutes = -1;
  for (const raw of times) {
    const m = /^(\d{2}):(\d{2})$/.exec(String(raw).trim());
    if (m === null) continue;
    const minutes = Number(m[1]) * 60 + Number(m[2]);
    if (minutes <= nowMinutes && minutes > dueMinutes) {
      due = String(raw).trim();
      dueMinutes = minutes;
    }
  }
  return due === null ? null : `${dateKey} ${due}`;
}

interface DigestState {
  lastSlot: string | null;
}

function readDigestState(path: string): DigestState {
  if (!existsSync(path)) return { lastSlot: null };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return { lastSlot: typeof raw["lastSlot"] === "string" ? raw["lastSlot"] : null };
  } catch {
    return { lastSlot: null };
  }
}

function writeDigestState(path: string, state: DigestState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
}

async function safeUnreadEmails(
  fn: (() => Promise<readonly PendingEmailItem[]>) | undefined,
  log: ((line: string) => void) | undefined,
): Promise<PendingEmailItem[]> {
  if (fn === undefined) return [];
  try {
    return [...(await fn())];
  } catch (err) {
    log?.(`需要你清单：未读邮件读取失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

function createDigestTask(db: LedgerDb, summary: string, text: string, slot: string): string {
  const row = createTask(db, {
    intent: `需要你：${summary}`,
    declared: { pending_digest: true },
    source: "proactive",
    source_ref: { via: "pending_digest", slot },
  });
  appendEvent(db, { task_id: row.id, type: "worker_conclusion", payload: { text } });
  setTaskState(db, row.id, "done", { reason: "pending_digest" });
  return row.id;
}

export interface RunPendingDigestInput {
  db: LedgerDb;
  /** 记录上次推送时段的状态文件（防同一天同一时段重复推）。 */
  statePath: string;
  now?: Date;
  times?: readonly string[];
  limit?: number;
  listUnreadEmails?: () => Promise<readonly PendingEmailItem[]>;
  /** 发通知（index.ts 注入 outbox；测试注入记录器）。 */
  sendNotice?: (text: string) => void;
  log?: (line: string) => void;
}

export type PendingDigestRunResult =
  | { status: "skip"; slot: string | null; reason: "not_due" | "already_sent" }
  | { status: "empty"; slot: string }
  | { status: "sent"; slot: string; taskId: string; text: string };

/** 到点就跑一次：生成清单 → 建一条已完成主动任务 → 发通知 → 记状态。 */
export async function runPendingDigest(input: RunPendingDigestInput): Promise<PendingDigestRunResult> {
  const now = input.now ?? new Date();
  const slot = pendingDigestSlot(now, input.times ?? PENDING_DIGEST_TIMES);
  if (slot === null) return { status: "skip", slot: null, reason: "not_due" };
  const state = readDigestState(input.statePath);
  if (state.lastSlot === slot) return { status: "skip", slot, reason: "already_sent" };
  const unread = await safeUnreadEmails(input.listUnreadEmails, input.log);
  const digest = buildPendingDigest(input.db, {
    now,
    ...(input.limit === undefined ? {} : { limit: input.limit }),
    unreadEmails: unread,
  });
  const text = formatPendingDigest(digest);
  if (text === "") {
    writeDigestState(input.statePath, { lastSlot: slot });
    return { status: "empty", slot };
  }
  const summary = formatPendingSummary(digest);
  const taskId = createDigestTask(input.db, summary, text, slot);
  input.sendNotice?.(text);
  writeDigestState(input.statePath, { lastSlot: slot });
  input.log?.(`需要你清单已推送（${slot}）：${summary}`);
  return { status: "sent", slot, taskId, text };
}
