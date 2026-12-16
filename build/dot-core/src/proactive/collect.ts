/**
 * src/proactive/collect.ts —— 周期主动任务的确定性前置采集（2026-12-16）。
 *
 * 目的：巡检/监控类触发器先由程序按游标取增量（企微 + 邮箱），生成 ≤7KB 的摘要：
 *   - 没有新增 → 调用方不建任务、不调模型、不推送；
 *   - 有新增 → 只把摘要交给模型写 1-2 次总结，不让模型自己翻几十条原始消息；
 *   - 完整取到的内容由调用方另存文件，摘要里不塞整篇原文。
 * 取数依赖全部由调用方注入，本模块是纯函数；测试不碰真邮箱/企微。
 */

export const WORK_DIGEST_MAX_CHARS = 7_000;
export const WORK_DIGEST_ITEM_MAX_CHARS = 240;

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
}

export interface WorkDigestResult {
  hasNew: boolean;
  digest: string;
  counts: { emails: number; wecom: number };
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

/**
 * 过滤游标之后的增量并生成摘要。时间不明的邮件保留（宁可多给摘要，不因日期格式漏掉）；
 * 企微自己发的消息不进摘要；时间戳非法/早于游标的跳过。
 */
export function buildWorkDigest(input: WorkDigestInput): WorkDigestResult {
  const sinceMs = input.sinceMs;
  const maxChars = Math.max(500, Math.floor(input.maxChars ?? WORK_DIGEST_MAX_CHARS));

  const emails = input.emails.filter((m) => {
    const t = emailMs(m.date);
    return t === null || t >= sinceMs;
  });
  const wecom = input.wecom.filter((m) => !m.isSelf && Number.isFinite(m.sendTime) && m.sendTime * 1000 >= sinceMs);

  const lines: Array<{ ms: number; line: string }> = [];
  for (const m of emails) {
    const sender = Array.isArray(m.from) && m.from.length > 0 ? m.from.join("、") : "未知发件人";
    const subject = String(m.subject ?? "").trim() === "" ? "(无主题)" : String(m.subject);
    const ms = emailMs(m.date) ?? 0;
    lines.push({
      ms,
      line: `[邮箱 ${fmtTime(ms)}] ${oneLine(sender, 60)}｜${oneLine(subject, 140)}${
        m.accountLabel !== undefined && m.accountLabel !== "" ? `（${oneLine(m.accountLabel, 30)}）` : ""
      }`,
    });
  }
  for (const m of wecom) {
    const ms = m.sendTime * 1000;
    lines.push({
      ms,
      line: `[企业微信 ${fmtTime(ms)}] ${oneLine(m.conversationName, 40)}／${oneLine(m.sender, 30)}：${oneLine(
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
  if (!hasNew) {
    return {
      hasNew: false,
      digest: "",
      counts,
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
    snapshot: JSON.stringify({ sinceMs, capturedAtMs: input.nowMs ?? Date.now(), emails, wecom, notes: headerNotes }),
  };
}
