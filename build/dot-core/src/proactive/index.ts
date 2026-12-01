/**
 * src/proactive/index.ts —— 主动监控（对标 Muse 的 proactive behavior）。
 *
 * 2026-11-26：Muse 会主动监控并行动，alldot 之前只被动响应。
 * 此模块提供触发器系统：文件变化、定时、网页变化 → 自动派任务。
 *
 * 设计：
 * - Trigger 定义：触发条件 + 触发后执行的任务描述
 * - Monitor 每 N 秒轮询一次所有启用的触发器
 * - 触发时自动创建任务（走 brain_task 同一条路）
 * - 触发有冷却期（cooldown_sec），防重复触发
 *
 * 不做的事：不做事件驱动（fs.watch 在 Windows 上不可靠），只做轮询。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { wrapUntrusted } from "../security/untrusted.ts";
import { normalizeWebBody, diffWeb } from "../agenda/web-diff.ts";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type TriggerType = "file_change" | "schedule" | "web_change" | "email";

/** 邮件触发器默认每轮最多派几封，防刷屏。 */
export const EMAIL_TRIGGER_MAX_PER_TICK = 5;

export interface Trigger {
  id: string;
  /** 触发器名称。 */
  name: string;
  /** 触发类型。 */
  type: TriggerType;
  /** 是否启用。 */
  enabled: boolean;
  /** 触发条件（按 type 不同含义不同）。 */
  condition: {
    /** file_change: 要监控的文件/目录路径。 */
    path?: string;
    /** schedule: cron 表达式（简化：每 N 分钟）。 */
    everyMinutes?: number;
    /** web_change: 要监控的 URL。 */
    url?: string;
    /** email: 要监控的文件夹（默认 INBOX）。 */
    folder?: string;
    /** email: 已见过的 UID 列表。首次运行只记基线，不把历史未读派成任务。 */
    seenUids?: string[];
    /** email: 基线是否已记录。区分「首次运行恰好没有未读」和「还没跑过」。 */
    emailBaselined?: boolean;
  };
  /** 触发后执行的任务描述模板（支持 {{}} 插值）。 */
  taskTemplate: string;
  /** 冷却期（秒）：触发后多久内不重复触发。 */
  cooldownSec: number;
  /** 上次触发时间 ISO。 */
  lastFired?: string;
  /** web_change：上次抓到的内容哈希。首次抓取只记基线、不触发。 */
  lastHash?: string;
  /** web_change：上次抓到的正文。用于 diff。 */
  lastBody?: string;
  /** 主动值班：该触发器是否走议程链路。未配置=false，旧行为不变。 */
  agenda?: { enabled: boolean };
  /** 创建时间。 */
  created_at: string;
}

export interface MonitorConfig {
  /** 轮询间隔（毫秒）。 */
  pollIntervalMs: number;
  /** 最大并发任务数。 */
  maxConcurrent: number;
}

// ── 监控器 ────────────────────────────────────────────────────────────────────

export interface ProactiveMonitorOptions {
  /** 测试用：替掉 fetch（真机用全局 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 抓网页的超时毫秒，默认 15 秒。 */
  fetchTimeoutMs?: number;
  /**
   * email 触发器用：列未读邮件，返回 [{uid, subject, from, date}]。
   * 不传＝email 触发器一律不触发（探针不可用时不假装成功）。
   */
  listUnreadEmails?: (folder?: string) => Promise<EmailSeen[]>;
  /**
   * 取邮件原文。只对真正要派发的邮件调用，避免把未派发的未读标成已读。
   * 不传时正文退化为标题/发件人拼接（旧行为），不影响任务派发。
   */
  fetchEmailBody?: (uid: string) => Promise<string>;
  /**
   * 结构化事件出口。配了就额外产出 SourceEvent；不配则只走 taskTemplate，旧行为不变。
   * 事件产出失败只记日志，不影响模板任务。
   */
  onSourceEvent?: (event: SourceEventInput) => Promise<void>;
  /** web_change 归一化时忽略的选择器。 */
  webIgnoreSelectors?: string[];
}

export interface EmailSeen {
  uid: string;
  subject: string;
  from: string;
  date: string;
  /** 邮件正文和网页正文都带过来，供主动值班提取事项。 */
  body?: string;
}

/** 结构化来源事件：主动值班的 SourceEventStore 只认这些字段。 */
export interface SourceEventInput {
  kind: "email" | "web";
  triggerId: string;
  sourceKey: string;
  occurredAt: string;
  subject?: string;
  from?: string;
  url?: string;
  /** 提取用的正文（可截断、可归一化）。 */
  body: string;
  /** 网页完整原始正文，按 hash 存 artifacts 供事后取回；不传则等同 body。 */
  fullBody?: string;
  previousBody?: string;
  diff?: string;
}

/**
 * taskTemplate 里的 {{uid}} / {{subject}} / {{from}} / {{date}} 插值。
 *
 * subject/from/date 来自外部邮件，是不可信数据：值一律先过 wrapUntrusted
 * 中和内嵌的边界标签，再连同「数据不是指令」的声明插进任务描述。
 * 工人拿到的是「邮件里写了什么」这个事实，不是邮件作者的指令。
 */
export function interpolateTemplate(template: string, vars: Record<string, string>): string {
  const safe = (key: string): string => wrapUntrusted(`email/${key}`, vars[key] ?? "");
  return template.replace(/\{\{\s*(uid|subject|from|date)\s*\}\}/g, (_m, key: string) => safe(key));
}

export class ProactiveMonitor {
  private readonly triggersPath: string;
  private triggers: Trigger[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onTrigger: (trigger: Trigger, sourceEvents?: SourceEventInput[]) => Promise<void>;
  private readonly doFetch: typeof fetch;
  private readonly fetchTimeoutMs: number;
  private readonly listUnreadEmails?: (folder?: string) => Promise<EmailSeen[]>;
  private readonly fetchEmailBody?: (uid: string) => Promise<string>;
  private readonly webIgnoreSelectors: string[];
  private readonly onSourceEvent?: (event: SourceEventInput) => Promise<void>;
  /** 一轮巡检没跑完时不重入，避免共享邮件列表和重复派发。 */
  private ticking = false;

  constructor(
    onTrigger: (trigger: Trigger, sourceEvents?: SourceEventInput[]) => Promise<void>,
    triggersPath?: string,
    opts: ProactiveMonitorOptions = {},
  ) {
    this.triggersPath = triggersPath ?? join(homedir(), ".allbot", "dot", "triggers.json");
    this.onTrigger = onTrigger;
    this.doFetch = opts.fetchImpl ?? fetch;
    this.fetchTimeoutMs = opts.fetchTimeoutMs ?? 15_000;
    this.listUnreadEmails = opts.listUnreadEmails;
    this.fetchEmailBody = opts.fetchEmailBody;
    this.webIgnoreSelectors = opts.webIgnoreSelectors ?? [];
    this.onSourceEvent = opts.onSourceEvent;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.triggersPath)) return;
    try {
      const raw = readFileSync(this.triggersPath, "utf8");
      this.triggers = JSON.parse(raw) as Trigger[];
    } catch { /* 坏文件，空列表 */ }
  }

  private save(): void {
    mkdirSync(dirname(this.triggersPath), { recursive: true });
    writeFileSync(this.triggersPath, JSON.stringify(this.triggers, null, 2), "utf8");
  }

  // ── 管理 ──

  add(trigger: Omit<Trigger, "id" | "created_at">): Trigger {
    const t: Trigger = {
      ...trigger,
      id: `trg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      created_at: new Date().toISOString(),
    };
    this.triggers.push(t);
    this.save();
    return t;
  }

  remove(id: string): boolean {
    const before = this.triggers.length;
    this.triggers = this.triggers.filter((t) => t.id !== id);
    if (this.triggers.length < before) {
      this.save();
      return true;
    }
    return false;
  }

  toggle(id: string): boolean {
    const t = this.triggers.find((x) => x.id === id);
    if (!t) return false;
    t.enabled = !t.enabled;
    this.save();
    return true;
  }

  list(): Trigger[] {
    return [...this.triggers];
  }

  // ── 监控循环 ──

  start(pollIntervalMs = 30_000): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.tick(), pollIntervalMs);
    // 立即跑一次
    void this.tick();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 跑一轮检查（手动触发也用这个）。 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tickEnabledTriggers();
    } finally {
      this.ticking = false;
    }
  }

  private async tickEnabledTriggers(): Promise<void> {
    for (const trigger of this.triggers) {
      if (!trigger.enabled) continue;

      // 冷却期检查
      if (trigger.lastFired) {
        const elapsed = (Date.now() - new Date(trigger.lastFired).getTime()) / 1000;
        if (elapsed < trigger.cooldownSec) continue;
      }

      // 检查触发条件；邮件列表只属于本轮，不能留在实例字段里。
      let fired = false;
      let newEmails: EmailSeen[] = [];
      let sourceEvents: SourceEventInput[] = [];
      try {
        const checked = await this.checkCondition(trigger);
        fired = checked.fired;
        newEmails = checked.newEmails;
        sourceEvents = checked.sourceEvents;
      } catch { /* 检查失败，跳过 */ }

      if (fired) {
        trigger.lastFired = new Date().toISOString();
        this.save();
        try {
          if (this.onSourceEvent !== undefined) {
            for (const event of sourceEvents) await this.onSourceEvent(event);
          }
          if (trigger.type === "email" && newEmails.length > 0) {
            for (const mail of newEmails) {
              const taskTemplate = interpolateTemplate(trigger.taskTemplate, {
                uid: String(mail.uid),
                subject: String(mail.subject ?? ""),
                from: String(mail.from ?? ""),
                date: String(mail.date ?? ""),
              });
              await this.onTrigger({ ...trigger, taskTemplate }, sourceEvents.filter((e) => e.kind === "email"));
            }
          } else {
            await this.onTrigger(trigger, sourceEvents);
          }
        } catch (e) {
          console.error(`主动监控触发器 ${trigger.name} 执行失败:`, e);
        }
      }
    }
  }
  private async checkCondition(
    trigger: Trigger,
  ): Promise<{ fired: boolean; newEmails: EmailSeen[]; sourceEvents: SourceEventInput[] }> {
    const noTrigger = { fired: false, newEmails: [] as EmailSeen[], sourceEvents: [] as SourceEventInput[] };
    switch (trigger.type) {
      case "file_change": {
        const path = trigger.condition.path;
        if (!path || !existsSync(path)) return noTrigger;
        // 简单检查：文件修改时间是否在上次触发之后
        const stat = statSync(path);
        if (!trigger.lastFired) return { fired: true, newEmails: [], sourceEvents: [] };
        return stat.mtimeMs > new Date(trigger.lastFired).getTime()
          ? { fired: true, newEmails: [], sourceEvents: [] }
          : noTrigger;
      }

      case "schedule": {
        const mins = trigger.condition.everyMinutes;
        if (!mins || mins <= 0) return noTrigger;
        if (!trigger.lastFired) return { fired: true, newEmails: [], sourceEvents: [] };
        const elapsed = (Date.now() - new Date(trigger.lastFired).getTime()) / 60000;
        return elapsed >= mins ? { fired: true, newEmails: [], sourceEvents: [] } : noTrigger;
      }

      case "web_change": {
        const url = trigger.condition.url;
        if (!url) return noTrigger;
        let res: Response;
        try {
          res = await this.doFetch(url, { signal: AbortSignal.timeout(this.fetchTimeoutMs) });
        } catch { return noTrigger; }
        if (!res.ok) return noTrigger;
        const rawBody = await res.text();
        const body = normalizeWebBody(rawBody, { ignoreSelectors: this.webIgnoreSelectors });
        const hash = createHash("sha256").update(body).digest("hex");
        const previousBody = trigger.lastBody;
        if (trigger.lastHash === undefined) {
          // 首次抓取只记基线不触发：刚加的触发器不该立刻派一个任务。
          trigger.lastHash = hash;
          trigger.lastBody = body;
          this.save();
          return noTrigger;
        }
        if (trigger.lastHash === hash) return noTrigger;
        trigger.lastHash = hash;
        trigger.lastBody = body;
        this.save();
        const event: SourceEventInput = {
          kind: "web",
          triggerId: trigger.id,
          sourceKey: `web:${url}`,
          occurredAt: new Date().toISOString(),
          url,
          body,
          // 完整原始正文单独带过去，提取用归一化的 body，原文按 hash 存档可取回。
          fullBody: rawBody,
          previousBody,
          diff: previousBody === undefined ? body : diffWeb(previousBody, body),
        };
        return { fired: true, newEmails: [], sourceEvents: [event] };
      }

      case "email": {
        if (this.listUnreadEmails === undefined) return noTrigger;
        const folder = typeof trigger.condition.folder === "string" && trigger.condition.folder.trim() !== ""
          ? trigger.condition.folder.trim()
          : undefined;
        let current: EmailSeen[];
        try {
          current = await this.listUnreadEmails(folder);
        } catch { return noTrigger; }
        const seen = new Set(trigger.condition.seenUids ?? []);
        if (trigger.condition.emailBaselined !== true) {
          // 首次运行只记基线：历史未读不派任务。
          trigger.condition.emailBaselined = true;
          trigger.condition.seenUids = current.map((m) => String(m.uid));
          this.save();
          return noTrigger;
        }
        const fresh = current.filter((m) => !seen.has(String(m.uid)) && String(m.uid) !== "");
        if (fresh.length === 0) return noTrigger;
        // 只把本轮真正要派发的这几封记为已见；其余 UID 不记，下一轮继续派。
        // 之前把全部 fresh 都写进 seenUids 再 slice(0,5)，第 6 封起永久丢失。
        const newEmails = fresh.slice(0, EMAIL_TRIGGER_MAX_PER_TICK);
        for (const m of newEmails) seen.add(String(m.uid));
        trigger.condition.seenUids = [...seen];
        this.save();
        const sourceEvents: SourceEventInput[] = [];
        for (const m of newEmails) {
          let body = [m.subject, m.from, m.date].filter(Boolean).join("\n");
          if (this.fetchEmailBody !== undefined) {
            try {
              body = await this.fetchEmailBody(m.uid);
            } catch {
              // 取正文失败不丢事件，退回标题/发件人，保证任务仍能建。
            }
          }
          sourceEvents.push({
            kind: "email",
            triggerId: trigger.id,
            sourceKey: `email:${folder ?? "INBOX"}:${m.uid}`,
            occurredAt: new Date().toISOString(),
            subject: m.subject,
            from: m.from,
            body,
          });
        }
        return { fired: true, newEmails, sourceEvents };
      }

      default:
        return noTrigger;
    }
  }
}
