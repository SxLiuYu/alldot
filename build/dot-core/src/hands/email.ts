/**
 * src/hands/email.ts —— 邮箱手：accounts / list / read / send 四个动作。
 *
 * 子进程调 build/tools/email.py（Python 只用标准库 imaplib / smtplib / email），
 * 凭据读 ~/.allbot/dot/email.json；配置可含多个账号，工具按 account 选择，
 * 不写用 default。未配置时返回 not_configured，不假装成功。密码不进账本参数、
 * 日志、artifact：传 helper 的只有动作和参数，路径固定，日志只记动作名和错误码。
 *
 * 档位：accounts/list/read 是只读（第 1 档，直接做）；send 会往别人邮箱写东西，
 * 按第 4 档出请示卡，走现有审批/工人身份链，helper 自己不会绕过审批发信。
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { HandDeps, HandOutcome, HandPrepareResult, HandRequest, HandRunOverrides, HandSpec } from "./hand.ts";
import { runHandShell } from "./hand.ts";

export const EMAIL_TOOL_NAME = "email";

export const EMAIL_ACTIONS = ["accounts", "list", "read", "send"] as const;
export type EmailAction = (typeof EMAIL_ACTIONS)[number];

export const EMAIL_READONLY_ACTIONS: readonly EmailAction[] = Object.freeze(["accounts", "list", "read"]);

export const EMAIL_ACTION_HELP =
  "邮箱只认这些动作：accounts（列出已配置的邮箱账号，不连接邮箱）、" +
  "list（列邮件，可选 folder、limit、unread_only、since、before；since/before 用 YYYY-MM-DD）、" +
  "read（按 uid 读正文；默认标已读，peek=true 不标）、" +
  "send（发纯文本，要 to、subject、body）。" +
  "每个动作都能带 account（账号键、provider 或 label）；不写用默认账号。" +
  "读直接做；发邮件会先出请示卡等人同意。没配 ~/.allbot/dot/email.json 时会说未配置。";

/** build/dot-core/src/hands → build/tools */
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tools", "email.py");
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_HELPER_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_LIST_LIMIT = 50;

export interface EmailParams {
  /** 账号键、provider 或 label；不写用配置里的 default。 */
  account?: string;
  folder?: string;
  limit?: number;
  unreadOnly?: boolean;
  /** 起始日期 YYYY-MM-DD（IMAP SINCE，含当天）。 */
  since?: string;
  /** 截止日期 YYYY-MM-DD（IMAP BEFORE，不含当天）。 */
  before?: string;
  uid?: string;
  /** 只读正文不标已读；监控取正文专用，普通 read 仍标已读。 */
  peek?: boolean;
  to?: string;
  subject?: string;
  body?: string;
}

export interface EmailConfigLike {
  /** 测试用：替掉 Python 可执行文件路径。 */
  python?: string;
  /** 测试用：替掉配置路径。 */
  configPath?: string;
  /** 单次 helper 调用超时，毫秒。 */
  timeoutMs?: number;
}

export interface EmailHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
}

export function normalizeEmailAction(action: unknown): EmailAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  const alias: Record<string, EmailAction> = {
    accounts: "accounts",
    account: "accounts",
    "邮箱账号": "accounts",
    "账号列表": "accounts",
    list: "list",
    ls: "list",
    "列邮件": "list",
    read: "read",
    get: "read",
    "读邮件": "read",
    send: "send",
    mail: "send",
    "发邮件": "send",
  };
  return alias[a] ?? null;
}

export function isEmailReadOnly(action: string): boolean {
  return (EMAIL_READONLY_ACTIONS as readonly string[]).includes(action);
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 参数白名单裁剪：不认识的键一律不往下递，limit 有硬上限防刷屏。 */
export function filterEmailParams(action: EmailAction, raw: Record<string, unknown> | undefined): EmailParams {
  const p = raw ?? {};
  const account = textOf(p["account"]) ?? undefined;
  if (action === "accounts") {
    return { account };
  }
  if (action === "list") {
    const limitRaw = Number(p["limit"]);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), MAX_LIST_LIMIT) : 20;
    const since = textOf(p["since"]);
    const before = textOf(p["before"]);
    return {
      account,
      folder: textOf(p["folder"]) ?? undefined,
      limit,
      unreadOnly: p["unread_only"] === true || p["unreadOnly"] === true,
      ...(since !== undefined ? { since } : {}),
      ...(before !== undefined ? { before } : {}),
    };
  }
  if (action === "read") {
    return {
      account,
      uid: textOf(p["uid"]) ?? undefined,
      folder: textOf(p["folder"]) ?? undefined,
      peek: p["peek"] === true || p["peek"] === "true",
    };
  }
  return {
    account,
    to: textOf(p["to"]) ?? undefined,
    subject: textOf(p["subject"]) ?? undefined,
    body: typeof p["body"] === "string" ? p["body"] : undefined,
  };
}

export function validateEmailRequest(
  action: EmailAction,
  params: EmailParams,
): { code: string; text: string } | null {
  if (action === "read" && params.uid === undefined) {
    return { code: "missing_uid", text: "read 要 uid（先 list 拿到 uid），uid 是数字" };
  }
  if (action === "send") {
    if (params.to === undefined || !params.to.includes("@")) {
      return { code: "missing_to", text: "send 要 to（一个收件人地址；不静默群发）" };
    }
    if (params.subject === undefined) return { code: "missing_subject", text: "send 要 subject（邮件主题）" };
    if (params.body === undefined || params.body.trim() === "") {
      return { code: "missing_body", text: "send 要 body（纯文本正文）" };
    }
  }
  return null;
}

/**
 * 邮箱凭据固定放这里。DOT_SELF_PATH_RE 只保护「写」，读由下面的邮箱手自己挡：
 * 任何工具都不该以「只读」档把明文密码读走（gate 的 read 分支只放普通只读文件）。
 */
export const EMAIL_CREDENTIALS_PATH = join(homedir(), ".allbot", "dot", "email.json");

/** send 的审批主题键要含正文指纹：改一个字就是另一张单，批准不能跨内容复用。 */
function bodyFingerprint(body: string | undefined): string {
  return createHash("sha256").update(body ?? "").digest("hex").slice(0, 16);
}

/** 把 POST 正文渲染进请示卡：给人看一段预览，完整正文写在账本 detail_json 里。 */
function bodyPreview(body: string | undefined, maxChars = 500): string {
  const text = body ?? "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars)}…（共 ${text.length} 字）` : oneLine || "(空)";
}

class EmailHandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EmailHandError";
    this.code = code;
  }
}

export interface HelperOutcome {
  ok: boolean;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

export interface EmailRunnerOptions extends EmailConfigLike {
  /** 测试用：替掉整个 helper 调用，走不到 Python。 */
  runHelper?: (args: string[]) => Promise<HelperOutcome>;
}

/**
 * 真正调 helper 的地方。只传动作与参数，不传任何凭据；配置路径作为位置参数固定传入。
 * 输出只取最后一行 JSON，累计超过上限就杀掉子进程，避免把内存/账本撑爆。
 */
export function createEmailRunner(opts: EmailRunnerOptions = {}): (action: EmailAction, params: EmailParams) => Promise<HelperOutcome> {
  const python = opts.python ?? process.env.ALLDOT_EMAIL_PYTHON ?? "python";
  const configPath = opts.configPath ?? EMAIL_CREDENTIALS_PATH;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const defaultRun = (args: string[]): Promise<HelperOutcome> =>
    new Promise((resolve) => {
      let child;
      try {
        child = spawn(python, ["-I", HELPER, "--config", configPath, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        resolve({ ok: false, error: "spawn_failed", message: (err as Error).message });
        return;
      }
      let out = "";
      let err = "";
      let killed = false;
      let settled = false;
      const timer = setTimeout(() => {
        killed = true;
        child.kill();
      }, timeoutMs);
      child.stdout?.on("data", (d: Buffer) => {
        if (out.length < MAX_HELPER_OUTPUT_BYTES) out += String(d).slice(0, MAX_HELPER_OUTPUT_BYTES - out.length);
      });
      child.stderr?.on("data", (d: Buffer) => {
        if (err.length < 4096) err += String(d).slice(0, 4096 - err.length);
      });
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: "spawn_failed", message: e.message });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killed) {
          resolve({ ok: false, error: "timeout", message: `邮箱 helper 超过 ${timeoutMs} 毫秒没结束，已中止` });
          return;
        }
        if (code !== 0) {
          resolve({ ok: false, error: "helper_failed", message: `邮箱 helper 退出码 ${code}` });
          return;
        }
        const line = out.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
        if (line === undefined) {
          resolve({ ok: false, error: "bad_helper_output", message: "邮箱 helper 没回 JSON" + (err ? `：${err.slice(0, 120)}` : "") });
          return;
        }
        try {
          resolve(JSON.parse(line) as HelperOutcome);
        } catch {
          resolve({ ok: false, error: "bad_helper_output", message: "邮箱 helper 回的 JSON 读不懂" });
        }
      });
    });

  const run = opts.runHelper ?? defaultRun;
  return async (action, params) => {
    // --account 是 argparse 的全局参数，必须放在子命令前面。
    const args: string[] = [];
    if (params.account !== undefined) args.push("--account", params.account);
    args.push(action);
    if (action === "list") {
      args.push("--limit", String(params.limit ?? 20));
      if (params.folder !== undefined) args.push("--folder", params.folder);
      if (params.unreadOnly === true) args.push("--unread-only");
      if (params.since !== undefined) args.push("--since", params.since);
      if (params.before !== undefined) args.push("--before", params.before);
    } else if (action === "read") {
      args.push("--uid", String(params.uid ?? ""));
      if (params.folder !== undefined) args.push("--folder", params.folder);
      if (params.peek === true) args.push("--peek");
    } else if (action === "send") {
      args.push("--to", String(params.to ?? ""), "--subject", String(params.subject ?? ""), "--body", String(params.body ?? ""));
    }
    return run(args);
  };
}

interface EmailContext {
  action: EmailAction;
  params: EmailParams;
}

function accountLabel(out: HelperOutcome): string {
  const label = typeof out["account_label"] === "string" ? out["account_label"].trim() : "";
  if (label !== "") return label;
  const account = typeof out["account"] === "string" ? out["account"].trim() : "";
  return account !== "" ? account : "默认账号";
}

function accountData(out: HelperOutcome): Record<string, unknown> {
  return {
    account: out["account"] ?? null,
    account_label: out["account_label"] ?? null,
    account_address: out["account_address"] ?? null,
  };
}

export function createEmailHand(deps: HandDeps, opts: EmailRunnerOptions = {}): EmailHand {
  const runHelper = createEmailRunner(opts);

  async function act(ctx: EmailContext): Promise<{ summary: string; data: Record<string, unknown> }> {
    const out = await runHelper(ctx.action, ctx.params);
    if (out.ok !== true) {
      throw new EmailHandError(
        typeof out.error === "string" && out.error !== "" ? out.error : "email_failed",
        typeof out.message === "string" && out.message !== "" ? out.message : "邮箱操作失败",
      );
    }
    if (ctx.action === "accounts") {
      const rows = Array.isArray(out["accounts"]) ? out["accounts"] : [];
      const lines = rows.map((item) => {
        const row = item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
        const address = String(row["address"] ?? "");
        return `· ${String(row["id"] ?? "?")}｜${String(row["label"] ?? "?")}${address !== "" ? `｜${address}` : ""}${row["default"] === true ? "｜默认" : ""}`;
      });
      return {
        summary:
          rows.length === 0
            ? "没有配置邮箱账号"
            : `已配置 ${rows.length} 个邮箱账号：\n${lines.join("\n")}`,
        data: { accounts: rows, count: rows.length },
      };
    }
    if (ctx.action === "list") {
      const messages = Array.isArray(out["messages"]) ? out["messages"] : [];
      const lines = messages.map((m) => {
        const row = m !== null && typeof m === "object" ? (m as Record<string, unknown>) : {};
        const from = Array.isArray(row["from"]) ? (row["from"] as unknown[]).join("、") : String(row["from"] ?? "?");
        return `· uid ${String(row["uid"] ?? "?")}｜${String(row["subject"] ?? "(无主题)")}｜${from}｜${String(row["date"] ?? "?")}｜${row["seen"] === true ? "已读" : "未读"}`;
      });
      return {
        summary:
          messages.length === 0
            ? `${accountLabel(out)} 的 ${String(out["folder"] ?? "INBOX")} 里没有邮件`
            : `${accountLabel(out)} 的 ${String(out["folder"] ?? "INBOX")} 有 ${messages.length} 封：\n${lines.join("\n")}`,
        data: { ...accountData(out), folder: out["folder"] ?? null, count: messages.length, messages },
      };
    }
    if (ctx.action === "read") {
      const body = typeof out["body"] === "string" ? out["body"] : "";
      return {
        summary:
          `${accountLabel(out)}｜uid ${String(out["uid"] ?? "?")}｜${String(out["subject"] ?? "")}\n` +
          `发件人：${String((out["from"] as unknown[] | undefined)?.join("、") ?? "?")}\n` +
          `---\n${body || "(正文为空)"}\n---` +
          (out["truncated"] === true ? "\n（正文太长，已截短）" : "") +
          (Array.isArray(out["attachments"]) && out["attachments"].length > 0
            ? `\n附件 ${out["attachments"].length} 个：${(out["attachments"] as Record<string, unknown>[]).map((a) => String(a["filename"] ?? "?")).join("、")}`
            : ""),
        data: {
          ...accountData(out),
          uid: out["uid"] ?? null,
          subject: out["subject"] ?? null,
          from: out["from"] ?? null,
          date: out["date"] ?? null,
          body,
          truncated: out["truncated"] === true,
          attachments: Array.isArray(out["attachments"]) ? out["attachments"] : [],
        },
      };
    }
    return {
      summary: `邮件已发出（${accountLabel(out)}）：发给 ${String(out["to"] ?? "?")}，主题「${String(out["subject"] ?? "")}」`,
      data: { ...accountData(out), to: out["to"] ?? null, subject: out["subject"] ?? null, sent: true },
    };
  }

  const spec: HandSpec<EmailContext> = {
    toolName: EMAIL_TOOL_NAME,
    gateTool: EMAIL_TOOL_NAME,
    normalize: (req) => normalizeEmailAction(req.action),
    badActionText: EMAIL_ACTION_HELP,

    prepare(_deps, task, action, req) {
      const typed = action as EmailAction;
      const params = filterEmailParams(typed, req.params);
      const bad = validateEmailRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action" as const, text: bad.text };
      return { ok: true, ctx: { action: typed, params } };
    },

    gateInput(action, _req, ctx) {
      return {
        tool: EMAIL_TOOL_NAME,
        // 只读动作 1 档；send 要人点（第 4 档），side_effect=unknown 不给快照放行。
        action: ctx.action,
        args: {
          action: ctx.action,
          side_effect: isEmailReadOnly(action) ? "safe" : "unknown",
          ...(ctx.params.account !== undefined ? { account: ctx.params.account } : {}),
          // 只放必要的键：to 可能出现的地址也不写正文进参数 artifact。
          ...(ctx.action === "read" ? { uid: ctx.params.uid ?? null } : {}),
        },
      };
    },

    adjustVerdict(verdict, action) {
      // 只补「闸门判漏的只读」：原本要 deny（6 档）或交人（5 档）的绝不放宽成 1 档。
      // 以前只看 isEmailReadOnly(action)，把 denyTools 给的 6 档也强制成 allow，
      // 一旦生产把 email 加进 DENY，只读动作仍会越过 DENY 执行。
      if (
        isEmailReadOnly(action) &&
        verdict.handling !== "deny" &&
        verdict.handling !== "human" &&
        verdict.handling !== "ask" &&
        verdict.tier > 1
      ) {
        return {
          tier: 1,
          rule: "email_readonly",
          reason: `邮箱只读动作（${action}）`,
          handling: "allow",
          sideEffect: "safe",
          judgeNeeded: false,
        };
      }
      return verdict;
    },

    subjectParams(action, _req, ctx) {
      const account = ctx.params.account ?? null;
      if (action === "accounts") return { action };
      if (action === "read") return { action, account, uid: ctx.params.uid ?? null };
      if (action === "send") {
        // 正文必须进主题键：人只批准「这封」邮件，改一个字就是另一封，不能复用已批的单。
        // 账号也进主题键：同一封正文从另一个邮箱发，是另一张单。
        // 用指纹而不是全文，避免把正文塞进 subject_key 的账本字段。
        return { action, account, to: ctx.params.to ?? null, subject: ctx.params.subject ?? null, body_sha: bodyFingerprint(ctx.params.body) };
      }
      return { action, account, folder: ctx.params.folder ?? null, limit: ctx.params.limit ?? 20 };
    },

    snapshotTarget() {
      return null;
    },

    async act(_action, _req, ctx) {
      try {
        return await act(ctx);
      } catch (err) {
        if (err instanceof EmailHandError) throw err;
        throw new EmailHandError("email_failed", `邮箱操作失败：${(err as Error).message}`);
      }
    },

    approvalCard(action, _req, ctx, task, _verdict) {
      const body = ctx.params.body ?? "";
      const preview = bodyPreview(body);
      const account = ctx.params.account ?? "默认账号";
      return {
        args: { action, params: ctx.params },
        title: `发邮件需要批准：${action}`,
        detail: {
          question: `允许发出这封邮件吗：用 ${account} 发给 ${ctx.params.to ?? "?"}，主题「${ctx.params.subject ?? "?"}」，正文「${preview}」？`,
          options: ["同意", "拒绝"],
          detail:
            `${task.intent}\n动作：email/send\n发信账号：${account}\n收件人：${ctx.params.to ?? "?"}\n主题：${ctx.params.subject ?? "?"}\n` +
            `正文预览：${preview}\n正文全文（${body.length} 字）：\n${body || "(空)"}`,
        },
      };
    },

    stepArgs(action, _req, ctx, extra) {
      // 故意不带 body：邮件正文不进账本参数 artifact。
      const args: Record<string, unknown> = { action, task_id: extra.taskId, approval_id: extra.approvalId };
      if (ctx.params.account !== undefined) args.account = ctx.params.account;
      if (ctx.action === "read") args.uid = ctx.params.uid ?? null;
      if (ctx.action === "send") {
        args.to = ctx.params.to ?? null;
        args.subject = ctx.params.subject ?? null;
      }
      return args;
    },

    errorCode(err) {
      return err instanceof EmailHandError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      const data = extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
      // 正文只留长度，不把邮件全文复制进 artifacts/summary 回传链。
      // 关键：不能把 actResult.summary 写进结果 artifact——read 的 summary 含全文，
      // send 的 summary 也带主题；壳会把 actResult.summary 合并进结果 artifact，
      // 所以这里返回自己的安全摘要，并让壳对这只手跳过 summary 合并。
      const safe =
        ctx.action === "accounts"
          ? { accounts: data["accounts"] ?? [], count: data["count"] ?? 0 }
          : ctx.action === "read"
            ? {
                account: data["account"] ?? null,
                uid: data["uid"] ?? null,
                subject: data["subject"] ?? null,
                body_chars: String(data["body"] ?? "").length,
                attachments: data["attachments"] ?? [],
              }
            : ctx.action === "send"
              ? { account: data["account"] ?? null, to: data["to"] ?? null, subject: data["subject"] ?? null, sent: true }
              : { account: data["account"] ?? null, folder: data["folder"] ?? null, count: data["count"] ?? 0 };
      return { ok: true, tool: EMAIL_TOOL_NAME, action, data: safe, summary: `邮箱 ${ctx.action} 已完成（明细见上式字段）` };
    },

    lockResource() {
      return null; // 远端服务，不需要单例锁
    },

    // 邮件正文是凭据级数据：actResult.summary 含 read 的全文，绝不能进
    // artifacts/summary/崩溃恢复回带链。结果 artifact 只留手自己挑的安全字段。
    artifactIncludesSummary: false,
  };

  return {
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
