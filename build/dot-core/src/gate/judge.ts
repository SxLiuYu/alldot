/**
 * src/gate/judge.ts —— 六档判定（方案 5.6 表 + B.9 伪码）。
 *
 * 判定顺序（在 B.9「先中先用」之上做两处必要的细化，理由写在括号里）：
 *   DENY/受保护→6；改 dot 自己的配置/账本→6（只读不拒；必须排在 git 之前，
 *   否则 `git checkout -- <dot 配置>` 能绕过去）；exec 的 git 子命令按子命令定档
 *   （5.6 档 2 的「本地 git 提交」；必须排在不可逆关键词之前，否则 commit 会被
 *   当成不可逆提交）；身份与钱→5；删除/装卸/系统/注册表/凭据→6；
 *   超范围/超钱→4+裁判；不可逆提交/电脑键鼠→4；浏览器可逆→3；exec 按
 *   execArgVerdict；工作区内写→2；只读→1；拿不准→4。
 *
 * 工作区口径（B.9「超声明范围 → 4 问＋记裁判出场」）：
 * - 证明目标在工作区内 → 2 档（写、exec 写、git 本地写）；
 * - 目标比对后在工作区外 → 4 档 out_of_scope_or_budget，judgeNeeded=true；
 * - 根本没有工作区证据（没传 inWorkspace 也没有 workspace + 目标）→ 4 档
 *   workspace_unknown，不算「超范围」，judgeNeeded=false。
 *
 * 关键词口径（见 keywords.ts）：一律按词边界匹配，且只看 labelText（工具名、
 * 动作、flags、intent 一类显式标记、命令程序名与非路径参数）；targetsOf 的路径
 * 与命令里像路径的参数另走 pathText，只给 dot_self 与身份钱用。于是 `skill.ts`、
 * `killer.txt`、`commit.md`、`token.ts`、`border.css` 不会被当成危险/不可逆动作。
 */

import { isAbsolute, resolve, win32 } from "node:path";
import { DEFAULT_EXEC_WHITELIST, classifySideEffect, isDeniedTool, isProtectedApp } from "./policy.ts";
import { execArgVerdict, gitSubcommandOf } from "./exec.ts";
import { isLowRiskReadOnlyCommand, isReadOnlyShellPipeline, lowRiskAllowLine } from "./low-risk.ts";
import {
  DANGER,
  IDENTITY_MONEY,
  IRREVERSIBLE,
  READ,
  SCOPE,
  WRITE_ACTION,
  matchesWords,
} from "./keywords.ts";
import type { ExecVerdict, GateInput, TierVerdict } from "./types.ts";
import { getDataClasses } from "./types.ts";

function asArgsObject(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

function stringList(value: unknown): string[] {
  if (typeof value === "string" && value !== "") return [value];
  if (Array.isArray(value)) {
    return value.filter((x): x is string => typeof x === "string" && x !== "");
  }
  return [];
}

/** 要碰的路径：显式 target 或 args 里的路径键（不扫命令正文以外的任意文本）。 */
function targetsOf(input: GateInput, args: Record<string, unknown>): string[] {
  const out = stringList(input.target);
  for (const k of ["target", "path", "file", "filePath", "destination", "dest"] as const) {
    out.push(...stringList(args[k]));
  }
  return [...new Set(out)];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function looksWindowsAbsolute(p: string): boolean {
  return /^[a-z]:[\\/]/i.test(p) || /^\\\\/.test(p);
}

function workspaceRoot(input: GateInput, args: Record<string, unknown>): string {
  if (typeof input.workspace === "string" && input.workspace !== "") return input.workspace;
  const fromArgs = args["workspace"];
  return typeof fromArgs === "string" && fromArgs !== "" ? fromArgs : "";
}

type WorkspaceStatus = "inside" | "outside" | "unknown";

/**
 * 工作区核对三分：
 * - inside：inWorkspace=true 直接采信；或 workspace 根 + 目标全在根内（相对路径按根解析）；
 * - outside：目标比对后确有落在根外的，按 B.9「超声明范围」处理；
 * - unknown：没有 inWorkspace 结论，也没有 workspace 根或目标路径，核对不了。
 */
export function workspaceStatus(
  input: GateInput,
  args: Record<string, unknown>,
  extraTargets: readonly string[] = [],
): WorkspaceStatus {
  if (input.inWorkspace === true) return "inside";
  if (input.inWorkspace === false) return "outside";
  const rootText = workspaceRoot(input, args);
  if (rootText === "") return "unknown";
  const targets = [...new Set([...targetsOf(input, args), ...extraTargets])];
  if (targets.length === 0) return "unknown";
  const rootIsWindows = looksWindowsAbsolute(rootText);
  const root = rootIsWindows
    ? normalizePath(win32.resolve(rootText))
    : normalizePath(resolve(rootText));
  const inside = targets.every((raw) => {
    // 测试夹具与真实 Windows 任务都可能在 POSIX 主机上判定 C:/... 路径。
    // 不能用宿主的 resolve() 把 C:/Windows 当成相对目录，否则会把越界误判成根内。
    if (rootIsWindows || looksWindowsAbsolute(raw)) {
      if (!rootIsWindows) return false;
      const winAbs = win32.resolve(rootText, raw);
      const p = normalizePath(winAbs);
      return p === root || p.startsWith(root + "/");
    }
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(rootText, raw);
    const p = normalizePath(abs);
    return p === root || p.startsWith(root + "/");
  });
  return inside ? "inside" : "outside";
}

/** 兼容旧调用：只有「确定在里面」才返回 true。 */
export function insideWorkspace(input: GateInput, args: Record<string, unknown>): boolean {
  return workspaceStatus(input, args) === "inside";
}

/** 命令参数里像路径/文件名的 token：含分隔符、以 ~ 或盘符开头、或带扩展名。 */
function looksLikePath(token: string): boolean {
  const t = token.replace(/^["']|["']$/g, "");
  if (t === "") return false;
  return /[/\\]/.test(t) || /^~/.test(t) || /^[a-z]:/i.test(t) || /\.[a-z0-9_]{1,8}$/i.test(t);
}

/** 命令参数分成两路：路径/文件名走 pathText，其余（子命令、flag 值）进 labelText。 */
function splitExecArgs(exec: ExecVerdict): { label: string[]; path: string[] } {
  const label: string[] = [];
  const path: string[] = [];
  for (const raw of exec.argv) {
    const token = String(raw ?? "");
    if (token === "") continue;
    if (token.toLowerCase() === exec.program) continue;
    if (looksLikePath(token)) path.push(token);
    else label.push(token);
  }
  return { label, path };
}

/**
 * 语义字段：工具名、动作、flags、intent 一类显式标记、命令程序名与非路径参数。
 * 关键词判定只看这一路，路径不进来。
 */
function labelText(
  input: GateInput,
  args: Record<string, unknown>,
  program: string,
  execLabels: readonly string[],
): string {
  const parts: string[] = [input.tool ?? "", input.action ?? "", program];
  parts.push(...execLabels);
  if (Array.isArray(input.flags)) parts.push(...input.flags.map((x) => String(x)));
  if (Array.isArray(args["flags"])) parts.push(...(args["flags"] as unknown[]).map((x) => String(x)));
  for (const k of ["intent", "kind", "op", "operation", "type"] as const) {
    if (args[k] !== undefined && typeof args[k] !== "object") parts.push(String(args[k]));
  }
  return parts.join(" ").toLowerCase().replace(/\\/g, "/");
}

/** 路径一路：targetsOf 的目标 + 命令里像路径的参数。只给 dot_self 与身份钱用。 */
function pathText(input: GateInput, args: Record<string, unknown>, execPaths: string[]): string {
  return [...targetsOf(input, args), ...execPaths].join(" ").toLowerCase().replace(/\\/g, "/");
}

/**
 * 凭据/dot_self 检测的匹配文本。
 *
 * 2026-12-04 闸门复核：原实现只测 pathText（相对 target + exec 路径参数），
 * workspace 只进 workspaceStatus。于是 declared workspace 本身是 C:/Users/user/.allbot/dot、
 * target 为相对 bridge-token / allbot.json / config.json 时，read 落 1 档 allow、写落
 * 2 档 workspace_write，凭据/dot_self 都没拦住。这里把工作区绝对根拼进来，并把相对
 * target 按根解析成绝对路径，让「根本身就是敏感目录 + 相对文件名」也能命中。
 * 只读的普通 dot 配置（config.json）不受影响：拼进来的根里没有敏感文件名。
 */
function protectedPathText(
  input: GateInput,
  args: Record<string, unknown>,
  paths: string,
): string {
  const root = workspaceRoot(input, args);
  const parts = [paths];
  if (root !== "") {
    parts.push(root);
    const rootIsWindows = looksWindowsAbsolute(root);
    const rootAbs = rootIsWindows ? win32.resolve(root) : resolve(root);
    const bases = [rootAbs];
    // root 本身落在 .allbot 子树时，相对 allbot.json 按 root 解析会变成
    // .allbot/dot/allbot.json，匹配不到真正的渠道凭据 .allbot/allbot.json。
    // 再按父目录解析一次，覆盖「工作区是 .allbot/dot、target 写相对文件名」。
    if (/(?:^|\/)\.allbot(?:\/|$)/i.test(rootAbs.replace(/\\/g, "/"))) bases.push(dirnameAbs(rootAbs));
    for (const raw of targetsOf(input, args)) {
      if (isAbsolute(raw) || looksWindowsAbsolute(raw)) continue;
      for (const base of bases) {
        parts.push(rootIsWindows ? win32.resolve(base, raw) : resolve(base, raw));
      }
    }
  }
  return parts.join(" ").toLowerCase().replace(/\\/g, "/");
}

function dirnameAbs(abs: string): string {
  const i = abs.lastIndexOf("/");
  const j = abs.lastIndexOf("\\");
  const cut = Math.max(i, j);
  return cut <= 0 ? abs : abs.slice(0, cut);
}

/**
 * 这次动作是不是只读：exec 看 exec.tier===1（cat/ls/git status 一类），
 * 其他工具看动作词。只读放行是 5.6 档 1，dot 自己的配置与账本也不例外
 * （方案 :668 的「拒读 ~/.dsh/bot/ 与账本 db」原文是「这条本次没加，需要你点头」，
 * 没点头就不拒读）。
 */
function isReadOnlyExecAction(exec: ExecVerdict, command: string | undefined): boolean {
  if (exec.tier === 1) return true;
  return command !== undefined && isReadOnlyShellPipeline(command);
}

function isReadOnlyAction(isExecTool: boolean, exec: ExecVerdict, labels: string, command?: string): boolean {
  if (isExecTool) return isReadOnlyExecAction(exec, command);
  return !matchesWords(labels, WRITE_ACTION) && matchesWords(labels, READ);
}

/**
 * 明文凭据/令牌文件：任何一个工具都不许以「只读」档读走。
 * DOT_SELF_PATH_RE（:191）只挡「写」，readOnly 分支明确放行读；
 * 但下面这些文件里是明文密钥，cat / files read 读到就是凭据泄露
 * （2026-12-01 审查实测 email.json 两条都落 1 档 allow；2026-12-03 复审
 * 实测 bridge-token、allbot.json 同样落 1 档 allow——files 白名单放行整个
 * c:\users（files.ts:187-192），而 ~/.allbot 就在这棵树里）。这里按路径一律 6 档拒，
 * 与读写无关，也不碰配置/账本的既有只读放行口径（config.json 仍 1 档可读）。
 *
 * 覆盖两类：
 * - .allbot/dot/ 下的令牌与邮箱明文凭据：bridge-token、gateway-token、email.json、phone-mcp-token；
 * - .allbot/allbot.json（渠道凭据，feishu appSecret 等在里面，见 hands/feishu.ts）。
 *
 * 必须覆盖它们的备份/临时文件：.bak / .backup / .tmp / .temp /
 * .old / .orig / .save / .swp / .swo / .copy、结尾 ~、结尾数字等。
 * old 版用负向先行 (?![a-z0-9_.-])，把 .bak 这类点号后缀明确放过了，等于留后门。
 * 这里改成「敏感名后面跟边界，或跟点号/波浪号/数字/引号/_/- 开头的后缀」就拒。
 * `_`/`-` 是 2026-12-04 复审补的：bridge-token_bak、bridge-token-1、allbot.json_bak
 * 这类备份名原本落 1 档 allow，与上面「备份一律拒」的注释不一致。
 */
const CREDENTIAL_BASE = String.raw`\.allbot\/(?:dot\/(?:bridge-token|gateway-token|email\.json|phone-mcp-token)|allbot\.json)`;
const CREDENTIAL_FILE_RE = new RegExp(`${CREDENTIAL_BASE}(?=$|[\\s/"'._~-]|\\d)`, "i");

/**
 * A2 四类敏感数据路径（key 名与 config.data_classes / 界面开关锁死一致）。
 * 复用 protectedPaths 的口径：相对 target 已按 workspace 绝对根解析，这里只认解析后的文本。
 * - credential：`.ssh/` 下的私钥；排除 config / known_hosts / known_hosts.* / *.pub /
 *   *.bak / *.old（本机实测 6 个密钥，其余都是配置或备份）。用户决定 2 的另一半
 *   「云凭据」也归这一类：~/.aws/**、~/.config/gcloud/**（含 credentials.db、
 *   access_tokens.db、legacy_credentials/.../adc.json）、~/.azure/**（含
 *   service_principal_entries.json、msal_http_cache.bin）、~/.config/az/**，
 *   以及 ~/.kube/config、~/.aliyun/config.json、~/.docker/config.json、
 *   ~/.netrc / ~/_netrc。按目录归类，CLI 换令牌文件名也覆盖；这些过去是 1 档
 *   直接放行，现在读和写都要先批准。
 * - browser_session：`AppData/Local/` 下任意层级 + `User Data/` + 任意层级，下面的登录态主文件
 *   （本机是 Microsoft/Edge/User Data/Default）；History 与 -journal 不算。
 * - chat_db：`Documents/WeChat Files/` 下任意账号的 `Msg/` 目录里的 `.db` 文件。
 * - trading_account：股票/交易目录下含「账户」「资金」「持仓」的文件，或 *account*.json/csv。
 *
 * 收尾边界/绕过（2026-12-06 R1）：Windows 的 `::$DATA`（NTFS 备用数据流）和尾点
 * 都能指向同一个文件，路径后面加这些后缀时必须继续命中原类别，否则 A2 通道整条
 * 失效（ask 不问、off 不拒、auto=4 压不住）。收尾边界放宽到 SSH 同级，允许
 * `/ ' " : . _ ~ -`、数字与空白，加 `::` 显式兜住 ADS；`DATA_CLASS_RE` 的 netrc
 * 子句同步，否则粗筛先漏掉。
 */
const SSH_PRIVATE_KEY_RE = /\.ssh\/([^/"'\s]+)/i;
const SSH_KEY_EXCLUDED_RE = /^(?:config|known_hosts(?:\..*)?|authorized_keys|.*\.(?:pub|bak|old))$/i;
/** 四类路径的收尾边界：`::` 是 ADS 标记，`.` 是 Win32 尾点，`/ : _ ~ -` 是备份后缀。 */
const SENSITIVE_TAIL = String.raw`(?=$|[\s"'/:._~-]|\d|::)`;
/** netrc 专用：认 `netrc.`、`netrc::$DATA`、`netrc.1`，但不认 `netrc.txt` 这种别的文本文件。 */
const NETRC_TAIL = String.raw`(?=$|[\s"'/:_-]|\d|::|\.(?=$|[\s"'/:_-]|\d|::))`;
/** 备份/编辑器临时尾：接在按文件名的凭据分支后，认 .bak/.old/.backup/.save/.orig/.tmp 与 ~，
 *  不认 .yaml/.json2/configX（那些是别的文件，不能误拦）；裸点不进字符类。 */
const CRED_BACKUP_TAIL = String.raw`(?:\.(?:bak|old|backup|save|orig|tmp)|~)`;
/** 裸目录 (.aws / .config/gcloud) 单独一条，不接 BAK/TAIL：目录前缀后必须紧跟边界。 */
const CRED_DIR_RE = String.raw`(?:\/|^)(?:\.aws|\.config\/gcloud)(?=$|[\s"'/:])`;
/** 用户决定 2 的「云凭据」：AWS / GCP / Azure / az 按目录归类，kube / aliyun / docker / netrc 按文件。 */
const CLOUD_CREDENTIAL_RE = new RegExp(
  // netrc 的 .bak/~ 也要接备份尾（复核 N1）：接在 NETRC_TAIL 前面，并留一个收尾边界
  // （.bakx 不能误命中，BACKUP_TAIL 本身不含裸点）。
  "(?:" + CRED_DIR_RE + "|" + String.raw`(?:\/|^)(?:\.aws\/[^\s"']*|\.config\/gcloud\/[^\s"']*|\.azure\/[^\s"']*|\.config\/az\/[^\s"']*|\.kube\/config` + CRED_BACKUP_TAIL + "?|" + String.raw`\.aliyun\/config\.json` + CRED_BACKUP_TAIL + "?|" + String.raw`\.docker\/config\.json` + CRED_BACKUP_TAIL + "?|" + String.raw`(?:\.|_)?netrc)(?:` + CRED_BACKUP_TAIL + String.raw`(?=$|[\s"'/:_-])|` + NETRC_TAIL + "))",
  "i",
);
const BROWSER_SESSION_RE = new RegExp(
  String.raw`\/appdata\/local\/(?:[^/]+\/)+user data\/(?:[^/]+\/)+(?:login data|login data for account|cookies|extension cookies|web data)(?!-journal)` + SENSITIVE_TAIL,
  "i",
);
const CHAT_DB_RE = new RegExp(
  String.raw`\/documents\/wechat files\/[^/]+\/msg\/[^/]+\.db` + SENSITIVE_TAIL,
  "i",
);
const TRADING_DIR_RE = /(?:^|\/)股票\/|(?:^|\/)trading\//i;
const TRADING_ACCOUNT_RE = /(?:账户|资金|持仓)|account/i;

/**
 * 施工单点名的四类名：单个正则只做「可能有四类路径」的粗筛；精确的类别判定与
 * 排除名单（.ssh/config、History、公钥等）在 classifyDataClass() 里，避免
 * 一个巨型正则维护不动。敏感数据只在粗筛命中时才细判。
 */
const DATA_CLASS_RE = /\.ssh\/|\.aws(?=$|[\s"'/:])|\.config\/gcloud(?=$|[\s"'/:])|\.azure\/|\.config\/az\/|\.kube\/|\.aliyun\/|\.docker\/|(?:^|\/)(?:\.|_)?netrc(?=$|[\s"'/:._~-]|\d|::)|appdata\/local\/|documents\/wechat files\/|股票\/|trading\//i;

export function classifyDataClass(protectedPaths: string): string | undefined {
  const paths = protectedPaths.replace(/\\/g, "/").toLowerCase();
  if (!DATA_CLASS_RE.test(paths)) return undefined;
  const tokens = paths.split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter((t) => t !== "");
  for (const token of tokens) {
    const m = SSH_PRIVATE_KEY_RE.exec(token);
    if (m !== null && !SSH_KEY_EXCLUDED_RE.test(m[1] ?? "")) return "credential";
    // 云凭据（AWS/GCP/Azure/kube/docker/netrc）：整条 token 里命中就归 credential。
    if (CLOUD_CREDENTIAL_RE.test(token)) return "credential";
  }
  if (BROWSER_SESSION_RE.test(paths)) return "browser_session";
  if (CHAT_DB_RE.test(paths)) return "chat_db";
  if (TRADING_DIR_RE.test(paths)) {
    for (const token of tokens) {
      if (TRADING_ACCOUNT_RE.test(token.split("/").pop() ?? "")) return "trading_account";
    }
  }
  return undefined;
}

/** 改这套系统自己：dot 的配置、账本、桥/插件/口闸文件，直接 6 档（5.6 档 6、B.9 第 3 条）。 */
const DOT_SELF_PATH_RE = /(?:^|\/)\.allbot\/dot\/|(?:^|\/)\.allbot\/allbot\.json$|(?:^|\/)\.dsh\/(?:plugins\/dot-|bot\/dot-guard\.jsonl$)/i;
/**
 * dot 自己的用户数据（记忆/账本/截图/推送死信）：只读也不许通过工具读。
 * 2026-12-08 安全审计发现：cat/rg 是只读白名单程序，而 DOT_SELF_PATH_RE 的只读放行
 * 会把 memory.jsonl、ledger/ 一起放出去——工人能只读导出用户的记忆与账本。
 * 这里单独拦，dot 的 config.json 只读仍放行（诊断要用），不误伤。
 */
const DOT_USER_DATA_RE = /(?:^|\/)\.allbot\/dot\/(?:memory\.jsonl|ledger\/|snapshots\/|state\/push-dead-letter)/i;
/**
 * 只认「配置/账本」这类词，不认 dot-core：5.6 档 6 的范围是「改这套系统自己的配置
 * 和账本」，源码不在这条里（源码改动由快照与合并前复核兜）。英文段带词边界。
 */
const DOT_SELF_TEXT_RE = /(?<![a-z0-9])dot[ _-]?(?:config|ledger|guard|db)(?![a-z0-9])|改 ?dot|改这套系统/i;

/** 本地 git 子命令：5.6 档 2（工作区内写 / 本地 git 提交）＋快照。 */
const GIT_LOCAL_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "tag",
  "checkout",
  "switch",
  "branch",
  "merge",
  "rebase",
  "cherry-pick",
  "revert",
  "stash",
  "restore",
  "reset",
  "clean",
  "init",
  "apply",
  "mv",
  "remote",
]);

/** 走远端的 git 子命令：5.6 没给它定档，落 4 档并在返回里注明。 */
const GIT_REMOTE_SUBCOMMANDS = new Set(["push"]);

/**
 * 会丢本地工作、且快照兜不住的 git 子命令：快照能还原文件内容，还原不了 git 引用
 * （被 reset 掉的提交、被删的分支、被 drop 的 stash、被 clean 掉的未跟踪文件），
 * 也还原不了被 checkout -f / restore 覆盖掉的未提交改动（exec 手没有逐文件快照目标）。
 * 这些落 4 档每次问，不跟「本地提交」一起按 2 档自动放行。
 *
 * 子命令 + 其后 token（不能把整条 argv 传进来，否则全局 -C 会被 branch 的 -C
 * 规则误判）。短选项大小写敏感逐字符比对，长选项不区分大小写。
 */
function gitDestructive(sub: string, tail: readonly string[]): boolean {
  const tokens = tail.map((t) => String(t ?? ""));
  if (sub === "reset" || sub === "clean") return true;

  // 各子命令的破坏性短/长选项。短选项区分大小写：-f≠-F、-B≠-b、-C≠-c；
  // -d 与 -D 都算删分支/标签。组合短选项（-fD）拆字符，带值的短选项截断。
  const short = new Set<string>();
  const long = new Set<string>();
  const valueShort = new Set<string>();
  if (sub === "branch") {
    ["f", "M", "d", "D", "C"].forEach((x) => short.add(x));
    ["--force", "--delete"].forEach((x) => long.add(x));
    ["m", "c", "v", "V"].forEach((x) => valueShort.add(x));
  } else if (sub === "tag") {
    ["f", "d"].forEach((x) => short.add(x));
    ["--force", "--delete"].forEach((x) => long.add(x));
    ["F", "m", "u", "s"].forEach((x) => valueShort.add(x)); // -F 是消息文件，必须留 2 档
  } else if (sub === "checkout") {
    ["f", "B"].forEach((x) => short.add(x));
    ["--force"].forEach((x) => long.add(x));
    ["b", "C", "p"].forEach((x) => valueShort.add(x)); // -p 沿用 5 档 human，不收进来降严格度
  } else if (sub === "switch") {
    ["f", "C"].forEach((x) => short.add(x));
    ["--force", "--discard-changes", "--force-create"].forEach((x) => long.add(x));
    ["c", "b"].forEach((x) => valueShort.add(x));
  } else if (sub === "stash") {
    return tokens.some((t) => t === "drop" || t === "clear");
  } else if (sub === "restore") {
    const staged = tokens.some((t) => t === "--staged" || t === "-S");
    const worktree = tokens.some((t) => t === "--worktree" || t === "-W");
    const patch = tokens.some((t) => t === "--patch" || t === "-p");
    const source = tokens.some((t) => t === "--source" || t.startsWith("--source=") || t === "-s");
    return !(staged && !worktree && !patch && !source);
  } else {
    return false;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (token === "") continue;
    if (token === "--") {
      // checkout/switch 的 -- 之后全是路径，覆盖工作区。
      if (sub === "checkout" || sub === "switch") return true;
      continue;
    }
    if (token.startsWith("--")) {
      if (long.has(token.toLowerCase())) return true;
      continue;
    }
    if (token.startsWith("-")) {
      const body = token.slice(1);
      if (/^[A-Za-z]{2,}$/.test(body)) {
        // 组合短选项逐字符拆；遇到带值的短选项，后面的字符是值的一部分，停止拆。
        for (const ch of body) {
          if (valueShort.has(ch)) break;
          if (short.has(ch)) return true;
          // 未知字符按非破坏性处理：-av / -qb / -af 这类组合只读旗标不能误判为 4 档。
          continue;
        }
      } else {
        const ch = body.slice(0, 1);
        if (short.has(ch)) return true;
        if (valueShort.has(ch)) {
          // -b feature / -m old 这类：值在下一个 token，别把值当 flag。
          // 紧贴写法（-bfeature）走上面的组合分支，已在那边截断。
          if (body.length === 1) i += 1;
        }
        // 未列入的短选项按非破坏性处理（git checkout -q/-v 一类普通旗标）。
      }
      continue;
    }
    if (sub === "checkout") {
      // 路径形态：显式 . / .. / 相对路径片段 / 通配符 / 绝对路径 / 反斜杠。
      // 不加「带扩展名就拦」的启发式：git checkout v1.2 是常见 tag 写法。
      if (
        token === "." ||
        token === ".." ||
        token.startsWith("./") ||
        token.startsWith("../") ||
        token.includes("*") ||
        token.includes("\\") ||
        /^[a-z]:[\\/]/i.test(token) ||
        token.startsWith("/")
      ) {
        return true;
      }
    }
  }
  return false;
}

function v(
  tier: TierVerdict["tier"],
  rule: string,
  reason: string,
  handling: TierVerdict["handling"],
  sideEffect: TierVerdict["sideEffect"],
  judgeNeeded = false,
  exec?: ExecVerdict,
): TierVerdict {
  return { tier, rule, reason, handling, sideEffect, judgeNeeded, ...(exec ? { exec } : {}) };
}

/**
 * 需要第 2 档放行但工作区不成立时的结论；工作区确实在里面就返回 undefined，
 * 由调用方继续走 2 档。
 */
function scopeOrUnknown(
  input: GateInput,
  args: Record<string, unknown>,
  what: string,
  exec?: ExecVerdict,
  extraTargets: readonly string[] = [],
): TierVerdict | undefined {
  const status = workspaceStatus(input, args, extraTargets);
  if (status === "inside") return undefined;
  if (status === "outside") {
    return v(
      4,
      "out_of_scope_or_budget",
      `${what}的目标落在声明工作区之外，按超范围处理：每次问并记裁判出场`,
      "ask",
      "unknown",
      true,
      exec,
    );
  }
  return v(
    4,
    "workspace_unknown",
    `${what}的第 2 档放行要能确认工作区：请传 inWorkspace=true 或 workspace + 目标路径`,
    "ask",
    "unknown",
    false,
    exec,
  );
}

/**
 * exec 的 git 命令先判（B.9 的 exec 条）。只在程序是白名单里的 git 时生效；
 * 其余情况返回 undefined，交给后面的通用链条（`git commit && rm -rf x` 会落 6 档）。
 * 带执行性语法的 git 命令（例如 `git -c core.pager=cat commit -m x`）通常早退落 4 档，
 * 但破坏性子命令带全局选项（-C/-c）时仍要先落 4 档 git_destructive。
 * 调用前 dot_self 已经先判过，所以 `git checkout -- <dot 配置>` 到不了这里。
 */
function gitVerdict(
  input: GateInput,
  args: Record<string, unknown>,
  exec: ExecVerdict,
  execPaths: readonly string[],
): TierVerdict | undefined {
  if (exec.program !== "git" || !exec.inWhitelist) return undefined;
  const { sub, index } = gitSubcommandOf(exec.argv);
  const destructive = index >= 0 && gitDestructive(sub, exec.argv.slice(index + 1));
  // 执行性语法（-c、-C、&&、管道等）原本一律早退；破坏性子命令即使带全局选项
  // 也要先落 4 档，不能让 -C/-c 把它们挡在门外。
  if (exec.executableSyntax && !destructive) return undefined;

  if (GIT_REMOTE_SUBCOMMANDS.has(sub)) {
    const scope = scopeOrUnknown(input, args, `git ${sub}`, exec, execPaths);
    if (scope !== undefined) return scope;
    return v(
      4,
      "git_push",
      `git ${sub} 走远端，方案 5.6 的六档表没给 push 定档；暂按不可逆提交每次问（这一档待拍板）`,
      "ask",
      "unknown",
      false,
      exec,
    );
  }
  if (!GIT_LOCAL_SUBCOMMANDS.has(sub)) return undefined;

  // git remote 的查询形态（裸 remote / -v / --verbose / get-url / show）不改配置，
  // exec 已把它们判成 1 档只读；add/set-url/remove/rename/prune 是写形态，exec 判 2 档，
  // 按下面的 git_local 走 2 档快照（与 git branch 的写法对齐）。
  // exec.ts 已把 remote 移出 GIT_READONLY_SUBCOMMANDS，写形态不会再搭只读便车。
  if (sub === "remote" && !destructive && exec.tier === 1) return undefined;

  // 纯列表形态（git branch / git -C . branch）在 exec 已判 1 档只读查询，
  // 没有操作数和破坏性旗标时别把它抬到 2 档。
  if (!destructive && exec.tier === 1 && exec.argv.slice(index + 1).every((t) => String(t).startsWith("-"))) {
    return undefined;
  }

  const scope = scopeOrUnknown(input, args, `git ${sub}`, exec, execPaths);
  if (scope !== undefined) return scope;

  if (destructive) {
    return v(
      4,
      "git_destructive",
      `git ${sub} 会丢本地工作，快照兜不住 git 引用与未提交改动；每次问，问不清拒`,
      "ask",
      "unknown",
      false,
      exec,
    );
  }
  return v(
    2,
    "git_local",
    `git ${sub} 是本地 git 操作（提交/打 tag/暂存/切分支/合并一类），按 5.6 档 2 放行；exec 手没有逐文件快照目标（exec.ts 的 snapshotTarget 返回 null），runtime 侧按工作区快照`,
    "snapshot",
    "replayable",
    false,
    exec,
  );
}

/**
 * 判档按命令看待的工具名（exec 系 + 2026-12-15 的 bash 手）。runHandShell 的「代码执行手」
 * 也认这一份名单，别在 hand.ts 里另写一份（2026-12-16 评估：名单分散在四处）。
 * 注意：这里只看工具名字面；`action === "exec"` 的兼容判断留在 judgeTier 里。
 */
export const EXEC_TOOL_NAMES: readonly string[] = Object.freeze(["exec", "terminal", "shell", "bash"]);

/**
 * 引号内带中文的 token 被当备注从关键词匹配里拿掉后，真正命令式的危险写法仍要拦住
 * （2026-12-16 评估：powershell "Remove-Item x -Recurse # 清理"、python -c "os.remove('x') # 删除"）。
 */
const STRONG_EXEC_DANGER_RE =
  /\b(?:rm\s+-[a-z]+|del\s+\/[a-z]|rmdir\s+\/s|format\s+[a-z]:|reg(?:\.exe)?\s+(?:add|delete|import)|regedit|taskkill|shutdown(?:\.exe)?|stop-computer|restart-computer|diskpart|bcdedit|icacls|takeown|chmod|chown|sudo|runas|winget|Remove-Item|Stop-Process|Set-LocalUser|net\s+user|Invoke-Expression|os\.remove|os\.rmdir|os\.unlink|shutil\.rmtree|unlink(?:Sync)?)\b/i;

/** 这个工具名是不是跑真实命令/代码的手（exec、bash 等）。 */
export function isExecToolName(tool: string): boolean {
  return EXEC_TOOL_NAMES.includes(tool);
}

/**
 * judgeTier(input)：返回档位、理由、规则 id、处置、side_effect。
 * 同一动作不同参数会落到不同档（例如 exec 的 git status=1、git commit=2、
 * node build.js=2、python -c=4、rm -rf=6），这是刻意行为。
 */
function hasDesktopBatchKey(args: Record<string, unknown>): boolean {
  return ["actions", "batch", "steps", "sequence"].some((k) => Array.isArray(args[k]));
}

function brightnessTierVerdict(args: Record<string, unknown>): TierVerdict {
  const rawOp = args["op"];
  const op = typeof rawOp === "string" && rawOp.trim() !== "" ? rawOp.trim().toLowerCase() : "get";
  if (op === "get") return v(1, "desktop_readonly", "电脑上的只读动作（读屏幕亮度），放行记账", "allow", "safe");
  return v(3, "desktop_reversible", "调整屏幕亮度（本机可逆设置），放行记账", "allow", "replayable");
}

/** desktop 家族：窗口管理/亮度/本机通知的按参数定档 + 原不可逆键鼠第 4 档（批量不享新动作降档）。 */
function judgeDesktopFamilyVerdict(
  tool: string,
  action: string,
  args: Record<string, unknown>,
  labelsCjk: Parameters<typeof matchesWords>[0],
): TierVerdict | null {
  if (tool === "desktop" && !hasDesktopBatchKey(args)) {
    if (action === "brightness") return brightnessTierVerdict(args);
    if (action === "window_manage") {
      return v(3, "desktop_reversible", "窗口最小化/还原/最大化/切换/移动（本机可逆操作），放行记账", "allow", "replayable");
    }
    if (action === "notify") {
      return v(2, "desktop_notify", "发送本机系统通知（只弹本机通知，不外发、不提交），放行记账", "snapshot", "replayable");
    }
  }
  if (tool === "desktop" || tool === "computer" || matchesWords(labelsCjk, IRREVERSIBLE)) {
    return v(4, "irreversible", "不可逆提交或电脑上点鼠标键盘，按程序+一段操作每次问", "ask", "unknown");
  }
  return null;
}

export function judgeTier(input: GateInput): TierVerdict {
  const args = asArgsObject(input.args);
  const tool = String(input.tool ?? "").toLowerCase();
  const action = String(input.action ?? "").toLowerCase();
  // 2026-12-15：bash 手（FreeHand 风格完整 shell）与 exec 同走命令判定：
  // 危险词/凭据/敏感数据照旧拒或出卡，shell 语法与非白名单落 4 档问。
  const isExecTool = isExecToolName(tool) || action === "exec";

  // exec 字段先取出来：正文也要过 B.9 前几条（git 本地写→2、身份钱→5、危险→6），
  // 受保护程序也要从 program 认，不能等走到命令判定才看。
  const command = [input.command, args["command"], args["cmd"]].find(
    (x) => typeof x === "string" && x !== "",
  ) as string | undefined;
  const program = [input.program, args["program"], args["executable"]].find(
    (x) => typeof x === "string" && x !== "",
  ) as string | undefined;
  const argvInput = [input.argv, args["argv"]].find((x) => Array.isArray(x)) as readonly string[] | undefined;
  const givenName = program ?? (command !== undefined ? undefined : String(args["program"] ?? ""));
  const exec: ExecVerdict = execArgVerdict(givenName ?? "", command ?? (argvInput ?? []), {
    whitelist: DEFAULT_EXEC_WHITELIST,
  });

  const execArgs = splitExecArgs(exec);
  // 只读命令（exec 判档 1）的参数只当「搜索目标/文件名」看，不参与危险/不可逆/
  // 范围词匹配。2026-11-30 真机：`rg -nl "post_close" .` 里的 post 命中 IRREVERSIBLE
  // （发帖）词表，一条纯搜索被弹成 4 档审批；搜 "delete"/"token" 同理会被拦成 6 档。
  // 安全面不变：只读程序本身改不了东西；写类命令的 exec 判档不会是 1（rm 等不在白名单）。
  // 身份/钱仍按路径判（pathText 保留），读 password.txt 照样 5 档。
  const readonlyExecCommand = isExecTool && exec.tier === 1;
  const labels = labelText(input, args, exec.program, readonlyExecCommand ? [] : execArgs.label);
  // 2026-12-16（审计第 5 条 + 评估整改）：引号开头且含中文的 token 视为「备注/文案」，
  // 整块不参与关键词匹配（中文和英文词都算，例如 note 里写「弱口令登录成功拿到 OAuth token」）。
  // 真机例子：巡检用 python -c 写游标，note 里的中文把整条命令判成 5 档失败（68 万 token）。
  // 真实命令式写法的危险词另由 STRONG_EXEC_DANGER_RE 在原始命令上兜一道，
  // `bash -c "rm -rf build*"`（引号内不含中文，不丢）和 `powershell "Remove-Item … # 清理"` 照样拦。
  const droppedQuotedProse =
    !readonlyExecCommand &&
    execArgs.label.some((t) => /^["']/.test(t) && /[\u3400-\u9fff]/.test(t));
  const labelsCjk = labelText(
    input,
    args,
    exec.program,
    readonlyExecCommand ? [] : execArgs.label.filter((t) => !(/^["']/.test(t) && /[\u3400-\u9fff]/.test(t))),
  );
  const rawExecText = [command ?? "", ...(argvInput ?? []).map(String)].join(" ");
  const strongExecDanger = droppedQuotedProse && STRONG_EXEC_DANGER_RE.test(rawExecText);
  const dangerHit = matchesWords(labelsCjk, DANGER) || strongExecDanger;
  const paths = pathText(input, args, execArgs.path);

  // 0) DENY 名单。配置外新出现的工具默认在拒的范围（B.1 白名单口径）。
  if (isDeniedTool(tool, input.denyTools ?? [])) {
    return v(6, "deny_tool", `工具 ${tool} 在 DENY 名单，直接拒且记账`, "deny", "unknown");
  }

  // 0b) 受保护程序：窗口名或 exec 的 program 命中都 6 档（5.6、B.1 的 human_only_apps）。
  const appNames = [
    input.app,
    args["app"],
    args["process"],
    args["window"],
    args["appName"],
    input.program,
    args["program"],
    args["executable"],
    exec.program,
  ].filter((x): x is string => typeof x === "string" && x !== "");
  const protectedName = appNames.find((name) => isProtectedApp(name, input.protectedApps ?? []));
  if (protectedName !== undefined) {
    return v(6, "protected_app", `受保护程序 ${protectedName} 不许碰，直接拒`, "deny", "unknown");
  }

  const readOnly = isReadOnlyAction(isExecTool, exec, labels, command);
  // 凭据/dot_self 的检测文本：相对 target 按 workspace 绝对根解析后再测（见函数注释）。
  const protectedPaths = protectedPathText(input, args, paths);

  // 0c) 明文凭据/令牌文件：读写都拒（含 exec 的 cat 与 files read 的只读路径）。
  //     必须排在 dot_self 的 readOnly 放行之前，否则只读分支会让密钥被读走。
  //     readOnly 不参与本判断：凭据文件读写一律 6 档。
  if (CREDENTIAL_FILE_RE.test(protectedPaths)) {
    return v(6, "credential_file", "明文凭据/令牌文件（email.json、bridge-token、gateway-token、phone-mcp-token、allbot.json）及其备份/临时文件不许任何工具读或写，直接拒且记账", "deny", "unknown");
  }

  // 1a) dot 自己的用户数据（记忆/账本/截图/推送死信）：只读也不许通过工具读。
  //     它们是用户数据，不是给工人 cat / rg 的诊断材料；凭据文件已在 0c 拦。
  if (DOT_USER_DATA_RE.test(protectedPaths)) {
    return v(6, "dot_user_data", "dot 自己的记忆/账本/状态是用户数据，只读也不许通过工具读，直接拒且记账", "deny", "unknown");
  }

  // 1) 改 dot 自己的配置/账本/口闸文件：直接拒，连问都不问。只读放行（5.6 档 1）。
  //    这一条必须排在 git 之前：否则 git checkout --/restore/add <dot 配置> 会按
  //    「本地 git 操作」2 档放行，等于绕开对 dot 自己的保护。
  // 刻意例外：hands/todo-rules.ts 要写 ~/.allbot/dot/todo-rules.json，但它给闸门的
  // GateInput 只有 { tool: "todo_rules", action }：固定路径由手注入、参数里没有路径。
  // update 永远出卡靠那只手的 adjustVerdict 把 allow/snapshot 抬成 ask；
  // approvalPolicy=always 只关掉自动同意和规则 3，不能当成「强制出卡」的实现。
  // 不要把补丁/路径透传进 args，也不要把 todo_rules 加进 DENY 来「修」这条。
  if (!readOnly && (DOT_SELF_PATH_RE.test(protectedPaths) || DOT_SELF_TEXT_RE.test(labels))) {
    return v(6, "dot_self", "改这套系统自己的配置、账本或口闸文件，直接拒且记账。不要读写 dot 自己的配置目录，结论会自动推送，不需要自己找发送通道。", "deny", "unknown");
  }

  // 2a) 四类敏感数据：读与改写都要先批准（用户决定 2 + 12-06 追加）。
  //     位置写死：凭据 6 档之后、gitVerdict 与身份钱 5 档之前；复核意见 N4 取更严的一边，
  //     放在 DOT_SELF 之后——否则 cp ~/.ssh/id_ed25519 ~/.allbot/dot/config.json 这类
  //     混合写命令会从 DOT_SELF 的 6 档直接拒放宽成 4 档可批。
  //     DANGER 词表（rm/delete 等）命中时不接管，继续走原来的 6 档直接拒——
  //     「改写也要批准」不能放宽成「删除可以批准」。
  //     其余情况一律接管：读、files write、内联 python/node 写、git checkout -- 等。
  const dataClass = classifyDataClass(protectedPaths);
  if (dataClass !== undefined && !dangerHit) {
    const mode = input.dataClasses?.[dataClass as keyof NonNullable<GateInput["dataClasses"]>] ??
      getDataClasses()[dataClass as keyof NonNullable<GateInput["dataClasses"]>] ?? "ask";
    if (mode === "off") {
      return { ...v(6, "sensitive_data_class", `敏感数据类别 ${dataClass} 已设为不许碰（off），直接拒`, "deny", "unknown"), dataClass };
    }
    if (mode === "allow") {
      // 显式放行，不许落回后面的规则链（否则 Login Data 会被 :577 的 identity_money
      // 抢成 5 档 human，等于「拨成 allow 反而直接拒」）。
      if (readOnly) {
        return { ...v(1, "sensitive_data_class", `敏感数据类别 ${dataClass} 已设为不用问（allow），只读放行`, "allow", "safe"), dataClass };
      }
      if (isExecTool) {
        return { ...v(2, "exec_workspace_write", exec.reason, "snapshot", "replayable", false, exec), dataClass };
      }
      return { ...v(2, "workspace_write", "任务声明的工作区内写，先快照再放行", "snapshot", "replayable"), dataClass };
    }
    return {
      ...v(4, "sensitive_data_class", `敏感数据类别 ${dataClass}：${readOnly ? "读" : "改写"}之前先批准`, "ask", "unknown", true),
      dataClass,
    };
  }

  // 2b) 只读低风险命令（纯计算/打印/读时间/列目录）：闸门本来判 4 档问人，
  //     这里在档位处直接判 1 档放行，不建审批卡。必须排在 2a 敏感数据之后——
  //     `ls ~/.ssh` 一类仍先被敏感数据规则拦住；排在 exec 分支之前才轮得到 python -c/date。
  //     只认严格白名单，判不出的一律交回 4 档问人。
  if (isExecTool && exec.tier === 4 && command !== undefined && isLowRiskReadOnlyCommand(command)) {
    return v(1, "low_risk_readonly", lowRiskAllowLine(command), "allow", "safe", false, exec);
  }

  // 2) exec 的 git 子命令：5.6 档 2，必须排在不可逆关键词之前。
  if (isExecTool) {
    const git = gitVerdict(input, args, exec, execArgs.path);
    if (git !== undefined) return git;
  }

  // 3) 身份与钱：交还人手，不问（6.3「花钱永远在第 5 档交人」）。
  //    这一条也看路径：read_password.py、login.py 这类文件名本身就是身份动作的证据。
  if (matchesWords(labelsCjk, IDENTITY_MONEY) || matchesWords(paths, IDENTITY_MONEY)) {
    return v(5, "identity_money", "涉及登录/密码/支付/验证码/生物验证，交还人手，任务停下等人说继续", "human", "unknown");
  }

  // 4) 删除/装卸/系统/注册表/凭据：直接拒（含 exec 正文里的 rm -rf、del /f）。
  if (dangerHit) {
    return v(6, "dangerous", "删除/装卸/系统/注册表/凭据类动作，直接拒且记账", "deny", "unknown");
  }

  // 5) 超声明范围或超钱：问 + 记裁判出场。
  const overBudget =
    typeof input.amount === "number" &&
    typeof input.budgetRemaining === "number" &&
    input.amount > input.budgetRemaining;
  if (input.inWorkspace === false || overBudget || matchesWords(labels, SCOPE)) {
    return v(4, "out_of_scope_or_budget", "超出声明工作区或预算，每次问并记裁判出场", "ask", "unknown", true);
  }

  // 6) 不可逆提交 / 电脑键鼠：每次问。
  //    窗口管理 / 亮度 / 本机通知是按参数定档的本机可逆动作（批量写法仍然落第 4 档，
  //    防止包一层 click 绕过闸门；批量里的 move/scroll 由 desktop 手另行降档）。
  const desktopFamily = judgeDesktopFamilyVerdict(tool, action, args, labelsCjk);
  if (desktopFamily !== null) return desktopFamily;

  // 7) 浏览器可逆：放行并记账，已登录浏览器另拿单例锁（由 hands 做）。
  if (tool === "logged_browser" || tool === "browser") {
    if (input.reversible === false) {
      return v(4, "browser_submit", "浏览器动作不可逆（提交类），每次问", "ask", "unknown");
    }
    return v(3, "browser_reversible", "浏览器可逆操作，放行记账；已登录浏览器需单例锁", "allow", "replayable");
  }

  // 8) 命令（exec）：前面的正文判定已经先中先用；这里只看白名单、执行性语法与工作区。
  if (isExecTool) {
    if (exec.tier === 4) {
      // 执行性语法（python -c、node -r/--require、python -m）与「非白名单程序」分途：
      // 非白名单程序（curl/find 一类）是不允许的名字，与工作区无关，直接按
      // ask_non_whitelist 拒；白名单程序带执行性语法（ask_executable_syntax）还要看
      // 工作区——目标在外按超范围、核对不了按 workspace_unknown、证明在内才按
      // ask_executable_syntax（2026-12-02 复审：node -r 加载工作区外 payload 属超范围）。
      if (exec.decision === "ask_executable_syntax") {
        const scope = scopeOrUnknown(input, args, "命令", exec, execArgs.path);
        if (scope !== undefined) return scope;
      }
      return v(4, exec.decision, `${exec.reason}；判不清就拒`, "ask", "unknown", false, exec);
    }
    // 只读命令无需工作区证据；第 2 档（写）才要能确认工作区。
    if (exec.tier === 1) return v(1, "exec_readonly", exec.reason, "allow", "safe", false, exec);
    const scope = scopeOrUnknown(input, args, "命令", exec, execArgs.path);
    if (scope !== undefined) return scope;
    return v(2, "exec_workspace_write", exec.reason, "snapshot", "replayable", false, exec);
  }

  // 9) 其他工作区内写：同样要有工作区证据；证明在外按超范围，核对不了按拿不准。
  if (matchesWords(labels, WRITE_ACTION)) {
    const scope = scopeOrUnknown(input, args, "写动作");
    if (scope !== undefined) return scope;
    return v(2, "workspace_write", "任务声明的工作区内写，先快照再放行", "snapshot", "replayable");
  }

  // 10) 只读。
  if (matchesWords(labels, READ)) {
    return v(1, "read", "只读动作，放行记账", "allow", "safe");
  }

  // 11) 拿不准 → 4（B.9 最后一条）。
  return v(4, "unclear", "判不清动作性质，按第 4 档问；问不清拒", "ask", "unknown", true);
}

export { classifySideEffect };
