/**
 * src/bridge/push.ts —— 把「要你批」和「任务结果」推到手机上。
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
import { openLedger } from "../ledger/db.ts";
import { queryEvents } from "../ledger/events.ts";
import { listTasks } from "../ledger/index.ts";

/** 推文里每条首行的标记，用户靠它在飞书里一眼认出是 alldot 发的。 */
const TAG = "【alldot】";
/** 一句话摘要的截断长度：手机上三行内看完，原文太长反而没人读。 */
const BRIEF = 60;
/** 结论的截断长度：够看清做成了什么，又不至于把一整篇报告塞进聊天窗口。 */
const CONCLUSION = 260;

function brief(text: string, max = BRIEF): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** 取这条任务最后一条 worker_conclusion 的正文；没有就返回空串。 */
function lastConclusion(db: ReturnType<typeof openLedger>, taskId: string): string {
  try {
    const rows = queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 });
    for (let i = rows.length - 1; i >= 0; i--) {
      const payload = rows[i].payload_json;
      const parsed = JSON.parse(payload) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim() !== "") return parsed.text;
    }
  } catch {
    /* 读结论失败就只推摘要，不能让整条推送丢掉 */
  }
  return "";
}

/** 一条要推给用户的事。key 是去重键，形如 approval:apv_x / result:task_x。 */
export interface PushEvent {
  key: string;
  kind: "approval" | "result";
  text: string;
}

/** 发送一条；实现自己吞异常，失败返回 ok=false 与原因。 */
export type PushSend = (text: string) => Promise<{ ok: boolean; detail: string }>;

/** 终态要「稳」多久才推（2026-12-08 真机抓到误报）：
 *  本地工人做完一个里程碑会先 settle 成 done，紧接着里程碑管理器把它 requeue 回 queued
 *  （`task_requeued` 事件，间隔不到 1 秒）。15 秒一轮的轮询正好可能抓到那个瞬间，
 *  结果推给用户「做完了」，其实才做完第 1/4 个里程碑。等 90 秒还没变再推。 */
const SETTLE_GRACE_MS = 90_000;

/** 从账本挑出此刻值得推的事件。纯读，不发。 */
export function pickPushEvents(
  ledgerPath: string,
  now: Date,
  windowMs = 15 * 60_000,
  settleGraceMs = SETTLE_GRACE_MS,
): PushEvent[] {
  const out: PushEvent[] = [];
  const ap = listApprovals(ledgerPath, now);
  for (const it of ap.items) {
    if (it.expired) continue;
    out.push({
      key: `approval:${it.id}`,
      kind: "approval",
      text: `${TAG}要你批一下（第 ${it.tier} 档）：${brief(it.summary, 120)}\n打开 alldot 界面的「审批」抽屉就能点同意或拒绝。`,
    });
  }
  const since = now.getTime() - windowMs;
  let db: ReturnType<typeof openLedger> | null = null;
  try {
    db = openLedger(ledgerPath, { readOnly: true, createDir: false });
    // 窗口内终态任务全取：按 updated_at 在 SQL 层过滤并排序。
    // 旧写法按 created_at 取前 20 条，昨天建今天完成的老任务/晚完成的父任务会被挤掉，result 永久丢失。
    const tasks = listTasks(db, {
      state: ["done", "failed", "cancelled"],
      orderBy: "updated_at",
      updatedAfter: new Date(since).toISOString(),
      limit: 1000,
    });
    for (const t of tasks) {
      const at = Date.parse(t.updated_at);
      if (!Number.isFinite(at) || at < since) continue;
      // 只推用户关心的事（2026-12-08 定的口径，用户要求「推有用的，别刷屏」）：
      // - 取消不推：绝大多数是自己叫停的，推了只是噪音（曾经一天十几条）。
      // - 子任务不推：delegate 子任务终态一次能出二十几条，父任务完成时已经代表结果了。
      if (t.state === "cancelled") continue;
      if (t.parent_id !== null && t.parent_id !== undefined && t.parent_id !== "") continue;
      // 刚变成终态的先不推：多里程碑任务会在 done 与 queued 之间闪一下。
      if (settleGraceMs > 0 && now.getTime() - at < settleGraceMs) continue;
      const conclusion = lastConclusion(db, t.id);
      const done = t.state === "done";
      const head = done ? `${TAG}做完了：${brief(t.intent)}` : `${TAG}没做成：${brief(t.intent)}`;
      const tail = conclusion !== ""
        ? `${done ? "结论" : "原因"}：${brief(conclusion, CONCLUSION)}`
        : t.state_reason !== null && t.state_reason !== undefined && t.state_reason.trim() !== ""
          ? `原因：${brief(t.state_reason, CONCLUSION)}`
          : "";
      out.push({ key: `result:${t.id}`, kind: "result", text: tail === "" ? head : `${head}\n${tail}` });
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

/** 起一轮轮询；返回 stop()。启动时只登记不发。 */
export function startPushLoop(o: PushLoopOptions): () => void {
  const now = o.now ?? (() => new Date());
  const maxAttempts = Math.max(1, Math.floor(o.maxAttempts ?? 5));
  const delays = o.retryDelaysSec ?? RETRY_DELAYS_SEC;
  const deadLetterPath = o.deadLetterPath ?? join(dirname(o.seenPath), "push-dead-letter.jsonl");
  const seen = new Set<string>(readSeen(o.seenPath));
  const retries = new Map<string, RetryState>();
  let stopped = false;
  // sender 比 pollSec 慢时，多个 tick 会并发挑到同一事件。一次只跑一个 tick，
  // 正在跑的直接跳过；用 finally 清标志，sender/ensure 抛错也不会把巡环卡死。
  let inFlight = false;

  const giveUp = (key: string): void => {
    retries.delete(key);
    seen.add(key);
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
      events = (o.pickEvents ?? pickPushEvents)(o.ledgerPath, now());
    } catch (err) {
      o.log?.(`挑选失败：${(err as Error).message}`);
      return;
    }
    for (const e of events) {
      if (stopped) return;
      if (seen.has(e.key)) continue;
      if (!announce) {
        seen.add(e.key);
        continue;
      }
      const state = retries.get(e.key);
      if (state !== undefined && now().getTime() < state.nextAt) continue;
      const attempt = (state?.attempts ?? 0) + 1;
      const r = await o.sender(e.text);
      if (r.ok) {
        retries.delete(e.key);
        seen.add(e.key);
        appendSeen(o.seenPath, e.key);
        o.log?.(`推送成功 ${e.key}`);
      } else if (attempt >= maxAttempts) {
        o.log?.(`推送失败 ${e.key}：${r.detail}`);
        appendDeadLetter(deadLetterPath, e, attempt, now());
        giveUp(e.key);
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

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
