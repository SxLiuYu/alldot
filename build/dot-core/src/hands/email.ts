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
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { HandDeps, HandOutcome, HandPrepareResult, HandRequest, HandRunOverrides, HandSpec } from "./shell.ts";
import { runHandShell } from "./shell.ts";
import { guardChildStreams } from "../runtime/child-streams.ts";

import { EMAIL_TOOL_NAME } from "./tool-names.ts";
export { EMAIL_TOOL_NAME };

export const EMAIL_ACTIONS = ["accounts", "list", "read", "send"] as const;
export type EmailAction = (typeof EMAIL_ACTIONS)[number];

export const EMAIL_READONLY_ACTIONS: readonly EmailAction[] = Object.freeze(["accounts", "list", "read"]);

export const EMAIL_ACTION_HELP =
  "邮箱只认这些动作：accounts（列出已配置的邮箱账号，不连接邮箱）、" +
  "list（列邮件，可选 folder、limit、unread_only、since、before；since/before 用 YYYY-MM-DD）、" +
  "read（按 uid 读正文；默认标已读，peek=true 不标）、" +
  "send（发纯文本，要 to、subject、body）。" +
  "每个动作都能带 account（账号键、provider 或 label）；不写用默认账号。" +
  "读直接做；发邮件会先出请示卡等人同意。没配 ~/.allbot/dot/email.json 时会说未配置。" +
  "公司邮箱（亿邮）只走这只手的 IMAP，不要开浏览器进网页版；万一要人工兜底，" +
  "网页版是 https://mail.company.example.com:32035（必须带 :32035 端口，不带端口的地址本机连不上）。";

/** build/dot-core/src/hands → build/tools */
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tools", "email.py");
/**
 * helper 总超时。公司账号单次 imap.timeout=20 秒，第一次超时后还要留 3 秒退避 +
 * 再试一次的 20 秒；60 秒总窗口（内层预算 57 秒）才放得下两轮。30 秒时
 * 第一次超时只剩约 7 秒，第二次尝试基本放不下，10/30 秒退避档也用不上。
 * mail-digest 有自己的 120 秒，不受这里影响。
 */
const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * 只读动作失败后的退避（毫秒）。同一账号连续失败：3 秒 → 10 秒 → 30 秒 → 60 秒，
 * 第四次及以后 60 秒封顶；成功一次清零。按账号记在进程内存，重开进程从头算。
 */
const RETRY_BACKOFF_MS = [3_000, 10_000, 30_000, 60_000] as const;
const MAX_RETRY_BACKOFF_MS = 60_000;
/**
 * 只读动作（list/read）失败后值得重试的错误码：连接被卡/被砍的瞬时故障。
 * 不含 imap_fetch_failed / unknown_account / not_configured——那是服务端明确拒绝
 * 或配置问题，重试只是再打一次登录（亿邮防暴力限流会被打得更死，见
 * eyou-regulatory-mailroom/references/eyou-server-quirks.md）。每次调用最多重试 1 次，
 * 再失败就如实报错（怪癖文档：连续失败还重试是在自己打限流）。
 */
const RETRYABLE_ERRORS: ReadonlySet<string> = new Set([
  "timeout",
  "imap_timeout",
  "imap_connect_failed",
  "imap_io_error",
  "imap_busy",
]);
const MAX_HELPER_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_LIST_LIMIT = 50;

/** 进程内按账号记连续失败次数；测试可直接清掉，避免跨用例串扰。 */
const retryFailures = new Map<string, number>();

export function resetEmailRetryBackoffForTests(): void {
  retryFailures.clear();
}

function retryAccountKey(params: EmailParams, out?: HelperOutcome): string {
  const fromOut = typeof out?.account === "string" ? out.account.trim() : "";
  const fromParams = typeof params.account === "string" ? params.account.trim() : "";
  return fromOut || fromParams || "default";
}

function retryDelayMs(consecutiveFailures: number, disabledForTests: boolean): number {
  if (disabledForTests) return 0;
  const index = Math.min(Math.max(1, consecutiveFailures) - 1, RETRY_BACKOFF_MS.length - 1);
  return Math.min(RETRY_BACKOFF_MS[index] ?? MAX_RETRY_BACKOFF_MS, MAX_RETRY_BACKOFF_MS);
}
/**
 * 结果 artifact 里 recall_text 的上限（字符）。
 * 正文进产物只为「续跑/去重命中时能把内容还给模型」，不是留档；
 * 超过这个长度就截断，摘要仍由 body_chars 给出真实字数。
 * 2026-12-14 用户拍板「邮箱正文可以进」：6000 提到 20000，与 email.py 读出的正文上限同口径，
 * 免得长邮件续跑/去重命中时只拿到半截正文，模型又去重读一遍。
 */
const RECALL_TEXT_CHARS = 20_000;
/**
 * 结果 artifact 里 list 清单的条数上限（uid/主题/发件人/日期/已读 五字段）。
 * 2026-12-09：list 清单要能在去重/崩溃恢复命中时原样还给工人，裁 30 条够用
 * （任务普遍要求 ≤30 封）；再长的让工人换 limit 重新查。
 */
const LIST_ARTIFACT_MAX = 30;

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
    // 模型常把 uid 写成 JSON 数字（1057）。以前只收字符串，于是被判 missing_uid，
    // 而报错又说「uid 是数字」，它就一直传数字 —— 2026-12-09 真机连踩 5 次。
    const uidRaw = p["uid"];
    const uid =
      textOf(uidRaw) ??
      (typeof uidRaw === "number" && Number.isFinite(uidRaw) ? String(Math.trunc(uidRaw)) : undefined);
    return {
      account,
      uid,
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
    return { code: "missing_uid", text: "read 要 uid（先 list 拿到 uid，例如 1057；数字或字符串都行）" };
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

/**
 * 把用户/模型嘴里的账号说法归一成 email.json 里的账号键。
 *
 * 为什么需要：2026-12-09 真机一单任务里，同一封邮件（uid 1051）被读了两遍——
 * 第一轮写 `work@example.com`，第二轮写 `公司邮箱`。两种说法都指向同一个账号，
 * 但 subject_key 不同，去重认不出来，45 次成功 read 只有 24 个不同 uid。
 * 归一后 subject_key 相同，第二遍直接走去重、把上次的正文还回去。
 *
 * 只读 email.json 的账号键和别名（provider/label/address、imap/smtp 里的 user/from/address），
 * 不碰密码；文件读不到或匹配不上就原样返回，交给 helper 报 unknown_account。
 */
export function canonicalEmailAccount(requested: string | undefined, configPath: string = EMAIL_CREDENTIALS_PATH): string | null {
  const wanted = (requested ?? "").trim();
  if (wanted === "") return null;
  try {
    if (!existsSync(configPath)) return wanted;
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
    if (raw === null || typeof raw !== "object") return wanted;
    const accounts = (raw as { accounts?: unknown }).accounts;
    if (accounts === null || typeof accounts !== "object" || Array.isArray(accounts)) return wanted;
    const folded = wanted.toLowerCase();
    const names = Object.keys(accounts as Record<string, unknown>);
    const exact = names.find((n) => n.toLowerCase() === folded);
    if (exact !== undefined) return exact;
    for (const name of names) {
      const account = (accounts as Record<string, unknown>)[name];
      if (account === null || typeof account !== "object") continue;
      const aliases = new Set<string>([name]);
      const bag = account as Record<string, unknown>;
      for (const key of ["provider", "label", "address"]) {
        const v = bag[key];
        if (typeof v === "string" && v.trim() !== "") aliases.add(v.trim());
      }
      for (const section of ["imap", "smtp"]) {
        const sec = bag[section];
        if (sec === null || typeof sec !== "object") continue;
        for (const field of ["user", "from", "address"]) {
          const v = (sec as Record<string, unknown>)[field];
          if (typeof v === "string" && v.trim() !== "") aliases.add(v.trim());
        }
      }
      for (const alias of aliases) {
        if (alias.toLowerCase() === folded) return name;
      }
    }
    return wanted;
  } catch {
    return wanted;
  }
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
  /** 只读动作失败重试前的退避；测试传 0 关掉等待，正常传不覆盖退避表。 */
  retryBackoffMs?: number;
  /** 测试用：替掉 sleep 并记录等待毫秒，不真睡。 */
  retrySleep?: (ms: number) => Promise<void>;
  /** 测试用：替掉 Python helper 脚本路径，默认 build/tools/email.py。 */
  helperPath?: string;
}

const EMAIL_ACTION_LABELS: Record<EmailAction, string> = {
  accounts: "列账号",
  list: "列邮件",
  read: "读邮件",
  send: "发邮件",
};

/**
 * 内层预算：外层时限减 3 秒留给进程启动、打印 JSON 和管道刷新。
 * 钳位只为小超时保证内层严格早于外层（timeoutMs ≥ 201 时成立）。
 */
export function innerBudgetMs(timeoutMs: number): number {
  return Math.min(Math.max(1000, timeoutMs - 3000), Math.max(200, timeoutMs - 500));
}

function publicString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 生成不凭据化的「邮箱＋动作」前缀。任何异常都回退，绝不读 password。 */
export function describeEmailCall(
  action: EmailAction,
  params: EmailParams,
  configPath: string = EMAIL_CREDENTIALS_PATH,
): string {
  const act = EMAIL_ACTION_LABELS[action] ?? action;
  const fallback = `邮箱「默认账号（未能从配置解析）」${act}`;
  const unresolved = `邮箱「默认账号（未能从配置解析）」${act}`;
  try {
    if (!existsSync(configPath)) return params.account ? `邮箱「${params.account}」${act}` : unresolved;
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const accounts = raw["accounts"];
    if (accounts === null || typeof accounts !== "object" || Array.isArray(accounts)) {
      return params.account ? `邮箱「${params.account}」${act}` : unresolved;
    }
    const bag = accounts as Record<string, unknown>;
    const requested = (params.account ?? "").trim();
    let name = requested !== "" ? canonicalEmailAccount(requested, configPath) : null;
    if (name === null || name === undefined) {
      const def = publicString(raw["default"]);
      const first = Object.keys(bag)[0] ?? "";
      name = def !== "" && bag[def] !== undefined ? def : first;
    }
    const account = name !== "" ? bag[name] : undefined;
    if (account === null || typeof account !== "object") {
      return requested !== "" ? `邮箱「${requested}」${act}` : unresolved;
    }
    const a = account as Record<string, unknown>;
    const imap = a["imap"] !== null && typeof a["imap"] === "object" ? (a["imap"] as Record<string, unknown>) : {};
    const smtp = a["smtp"] !== null && typeof a["smtp"] === "object" ? (a["smtp"] as Record<string, unknown>) : {};
    const address = publicString(a["address"]) || publicString(smtp["from"]) || publicString(smtp["user"]) || publicString(imap["user"]) || "";
    const label = publicString(a["label"]) || publicString(a["provider"]) || address || name || "";
    if (label === "") return unresolved;
    return `邮箱「${label}」${address !== "" ? `（${address}）` : ""}${act}`;
  } catch {
    return fallback;
  }
}

/**
 * 真正调 helper 的地方。只传动作与参数，不传任何凭据；配置路径作为位置参数固定传入。
 * 输出只取最后一行 JSON，累计超过上限就杀掉子进程，避免把内存/账本撑爆。
 */
export function createEmailRunner(opts: EmailRunnerOptions = {}): (action: EmailAction, params: EmailParams) => Promise<HelperOutcome> {
  const python = opts.python ?? process.env.CHARLIE_EMAIL_PYTHON ?? "python";
  const configPath = opts.configPath ?? EMAIL_CREDENTIALS_PATH;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const helperPath = opts.helperPath ?? HELPER;

  /**
   * 真实 spawn 路径。只有 list/read 追加 --budget-ms（进程级参数，放在子命令前）；
   * 四类外层错误在这里加「邮箱＋动作」前缀，helper 自己回的结构化错误不加。
   */
  const spawnHelper = (
    action: EmailAction,
    params: EmailParams,
    args: string[],
    attemptTimeoutMs: number,
  ): Promise<HelperOutcome> => {
    const who = () => describeEmailCall(action, params, configPath);
    const argv = ["-I", helperPath, "--config", configPath];
    if (action === "list" || action === "read") argv.push("--budget-ms", String(innerBudgetMs(attemptTimeoutMs)));
    argv.push(...args);
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(python, argv, {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        resolve({ ok: false, error: "spawn_failed", message: `${who()}：helper 没启动起来` });
        return;
      }
      let out = "";
      let err = "";
      let killed = false;
      let settled = false;
      // 超时 child.kill() 后管道读端可能发 ECONNRESET/EPIPE；没监听会变成未捕获异常（2026-12-20）。
      guardChildStreams(child);
      const timer = setTimeout(() => {
        killed = true;
        child.kill();
      }, attemptTimeoutMs);
      child.stdout?.on("data", (d: Buffer) => {
        if (out.length < MAX_HELPER_OUTPUT_BYTES) out += String(d).slice(0, MAX_HELPER_OUTPUT_BYTES - out.length);
      });
      child.stderr?.on("data", (d: Buffer) => {
        if (err.length < 4096) err += String(d).slice(0, 4096 - err.length);
      });
      child.on("error", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: "spawn_failed", message: `${who()}：helper 没启动起来` });
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (killed) {
            resolve({ ok: false, error: "timeout", message: `${who()}：helper 超过 ${attemptTimeoutMs} 毫秒没结束，已中止` });
            return;
          }
          if (code !== 0) {
            resolve({ ok: false, error: "helper_failed", message: `${who()}：helper 退出码 ${code}` });
            return;
          }
          const line = out.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
          if (line === undefined) {
            resolve({ ok: false, error: "bad_helper_output", message: `${who()}：helper 没回 JSON` });
            return;
          }
          try {
            resolve(JSON.parse(line) as HelperOutcome);
          } catch {
            resolve({ ok: false, error: "bad_helper_output", message: `${who()}：helper 回的 JSON 读不懂` });
          }
        });
      });
  };

  return async (action, params) => {
    const deadline = Date.now() + timeoutMs;
    const account = retryAccountKey(params);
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
    const run = (attemptTimeoutMs: number): Promise<HelperOutcome> => {
      const helper = opts.runHelper ?? ((a: string[]) => spawnHelper(action, params, a, attemptTimeoutMs));
      return helper(args);
    };
    const first = await run(Math.max(1, deadline - Date.now()));
    if (first.ok === true) {
      retryFailures.delete(account);
      return first;
    }
    // 只读动作的瞬时故障退避重试一次；send 永不重试（重发=重复邮件），
    // 服务端明确拒绝（imap_fetch_failed 等）也不重试，见 RETRYABLE_ERRORS。
    if (!isEmailReadOnly(action)) return first;
    const code = typeof first.error === "string" ? first.error : "";
    if (!RETRYABLE_ERRORS.has(code)) return first;
    const failures = (retryFailures.get(account) ?? 0) + 1;
    retryFailures.set(account, failures);
    const waitMs = retryDelayMs(failures, opts.retryBackoffMs === 0);
    // 等待本身不能吃掉剩余预算；不够就如实失败，不为了重试把调用方的时间烧光。
    if (waitMs > deadline - Date.now()) return first;
    if (waitMs > 0) {
      if (opts.retrySleep !== undefined) await opts.retrySleep(waitMs);
      else await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return first;
    const second = await run(remaining);
    // 重试失败仍算这次调用的失败，但不额外再跳一档：退避档按调用次数递进，
    // 3/10/30 才都走得到。成功一次清零，下次从 3 秒起。
    if (second.ok === true) retryFailures.delete(account);
    return second;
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
      // 账号说法归一成 email.json 里的账号键，否则「公司邮箱」和
      // 「work@example.com」算出两个主题键，同一封邮件被读两遍（2026-12-09 真机）。
      const account = canonicalEmailAccount(ctx.params.account);
      if (action === "accounts") return { action };
      if (action === "read") return { action, account, uid: ctx.params.uid ?? null };
      if (action === "send") {
        // 正文必须进主题键：人只批准「这封」邮件，改一个字就是另一封，不能复用已批的单。
        // 账号也进主题键：同一封正文从另一个邮箱发，是另一张单。
        // 用指纹而不是全文，避免把正文塞进 subject_key 的账本字段。
        return { action, account, to: ctx.params.to ?? null, subject: ctx.params.subject ?? null, body_sha: bodyFingerprint(ctx.params.body) };
      }
      // since/before/unreadOnly 必须进主题键（2026-12-09 真机：seq 54/55/58/60 窗口参数
      // 不同却共用一个主题键，「2026-11-01 以来」的清单被另一窗口的 2 封去重短路顶掉）。
      return {
        action,
        account,
        folder: ctx.params.folder ?? null,
        limit: ctx.params.limit ?? 20,
        since: ctx.params.since ?? null,
        before: ctx.params.before ?? null,
        unread_only: ctx.params.unreadOnly === true,
      };
    },

    // 发信前给模型审批员看正文开头（2026-12-16 优化：主题键里只放正文指纹，模型看不到要发什么）。
    approvalMaterials(action, _req, ctx) {
      if (action !== "send") return [];
      const body = typeof ctx.params.body === "string" ? ctx.params.body : "";
      const subject = typeof ctx.params.subject === "string" ? ctx.params.subject : "";
      return body.trim() === "" ? [] : [{ label: `邮件正文（主题：${subject || "(无主题)"}）`, text: body }];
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
      if (ctx.action === "list") {
        // 窗口参数也记（2026-12-09）：不记的话不同窗口的 list 在账本里共用同一个
        // args_ref，事后无法复核（seq 54/55/58/60 全是 f285c790…，count 却 20/19/2/2）。
        args.folder = ctx.params.folder ?? null;
        args.limit = ctx.params.limit ?? 20;
        args.since = ctx.params.since ?? null;
        args.before = ctx.params.before ?? null;
        args.unread_only = ctx.params.unreadOnly === true;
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
      // 例外是 recall_text：只给 read 用，是模型自己已经看过的正文，
      // 崩溃恢复/去重命中时手要靠它把内容还回去（2026-12-09 真机：只存 body_chars
      // 时重读被去重拦住、又没有内容可给，工人连踩 5 次「没有这一步」死掉）。
      const body = typeof data["body"] === "string" ? data["body"] : "";
      if (ctx.action === "list") {
        // list 的清单不是凭据：裁到 30 条（uid/主题/发件人/日期/已读）存进 artifact，
        // summary 存渲染清单。2026-12-09 真机：以前只存 count、summary 写死
        // 「明细见上式字段」，去重回给工人的只有那句占位（seq 56/57/59 连问 3 遍拿不到清单）。
        const messages = Array.isArray(data["messages"]) ? (data["messages"] as unknown[]) : [];
        const trimmed = messages.slice(0, LIST_ARTIFACT_MAX).map((m) => {
          const row = m !== null && typeof m === "object" ? (m as Record<string, unknown>) : {};
          const from = Array.isArray(row["from"]) ? (row["from"] as unknown[]).join("、") : String(row["from"] ?? "");
          return { uid: row["uid"] ?? null, subject: row["subject"] ?? null, from, date: row["date"] ?? null, seen: row["seen"] === true };
        });
        const lines = trimmed.map(
          (t) =>
            `· uid ${String(t.uid ?? "?")}｜${String(t.subject ?? "(无主题)")}｜${t.from === "" ? "?" : t.from}｜${String(t.date ?? "?")}｜${t.seen ? "已读" : "未读"}`,
        );
        const label = String(data["account_label"] ?? data["account"] ?? "").trim() || "默认账号";
        const folder = String(data["folder"] ?? "INBOX");
        const count = typeof data["count"] === "number" ? data["count"] : messages.length;
        const summary =
          lines.length === 0
            ? `${label} 的 ${folder} 里没有邮件`
            : `${label} 的 ${folder} 有 ${count} 封${trimmed.length < messages.length ? `（明细只留前 ${trimmed.length} 封）` : ""}：\n${lines.join("\n")}`;
        return {
          ok: true,
          tool: EMAIL_TOOL_NAME,
          action,
          data: { account: data["account"] ?? null, folder: data["folder"] ?? null, count, messages: trimmed },
          summary,
        };
      }
      const safe =
        ctx.action === "accounts"
          ? { accounts: data["accounts"] ?? [], count: data["count"] ?? 0 }
          : ctx.action === "read"
            ? {
                account: data["account"] ?? null,
                uid: data["uid"] ?? null,
                subject: data["subject"] ?? null,
                from: data["from"] ?? null,
                date: data["date"] ?? null,
                body_chars: body.length,
                ...(body === "" ? {} : { recall_text: body.slice(0, RECALL_TEXT_CHARS) }),
                attachments: data["attachments"] ?? [],
              }
            : { account: data["account"] ?? null, to: data["to"] ?? null, subject: data["subject"] ?? null, sent: true };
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
