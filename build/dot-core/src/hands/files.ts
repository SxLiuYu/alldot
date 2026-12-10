/**
 * src/hands/files.ts —— 本地文件手：在**任务声明的工作区**里建目录 / 写文本 / 列目录。
 *
 * 为什么单独做一只（2026-11-25 用户指出）：桌面建文件夹这种事，cmd 与 PowerShell 都能做，
 * 电脑手（Windows-MCP）却只会点、打字、按键，没有建文件夹的动作——所以「在桌面建文件夹」
 * 这类最普通的活，工人一直判「干不了」。
 *
 * 但**不给工人开 shell**：一条命令会改哪些文件执行前不可知，第 2 档就拍不了快照、回退不了；
 * 路径里塞 `&`、`;`、`|` 还能拐去跑别的命令。所以这里只给三个动作（list / mkdir / write），
 * 复用练习文件夹那套已经验证过的路径围栏（相对路径、不许绝对路径、不许 `..`、沿途不许符号链接），
 * 闸门判档与记账仍然走 src/hands/hand.ts 的七步壳：写动作照旧「先快照再放行」。
 *
 * 与练习手的唯一区别是**根从哪来**：
 *   practice → config.json 的 practice.root（一个固定的练习文件夹）
 *   files    → 任务声明的 declared（workspace / root / workdir / dir 之一）
 *              没声明时，看任务原话里有没有明确点名（桌面 / 文档 / 下载 / 图片 / 现成的绝对路径）；
 *              点名了就用它，**没点名或点名不止一处就拒绝**，绝不默认到桌面。
 *
 * 2026-11-25 真机补正：原来「没声明就拒」，结果「在桌面建个文件夹」这种最普通的活
 * 一律失败（账本里那条 task_386c… 就是这个），而用户下任务时不会去填 declared 字段。
 * 现在改成只认原话里说得出口的地点——这不是猜路径：说话人自己点了名，且落点仍然过闸门
 * 出请示卡、账本里写明「工作区来自任务原话」。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TaskRow } from "../ledger/index.ts";
import {
  PRACTICE_MAX_LIST_ENTRIES,
  PRACTICE_MAX_WRITE_BYTES,
  PracticeError,
  listDir,
  makeDir,
  resolvePracticePath,
  writeTextFile,
  type ListResult,
  type MkdirResult,
  type WriteResult,
} from "./practice.ts";
import { HAND_TEXT_LIMIT, renderList, runHandShell, type HandDeps, type HandOutcome, type HandRequest, type HandRunOverrides, type HandSpec } from "./hand.ts";
import type { GateInput } from "../gate/types.ts";
import { getDataClasses } from "../gate/types.ts";

export const FILES_TOOL_NAME = "files";

export const FILES_ACTIONS = ["list", "mkdir", "write", "read"] as const;
export type FilesAction = (typeof FILES_ACTIONS)[number];

/** 动作别名：模型常写 create_folder / mkdir_recursive 这类，统一归一。 */
const ACTION_ALIASES: Readonly<Record<string, FilesAction>> = Object.freeze({
  list: "list",
  ls: "list",
  dir: "list",
  read_dir: "list",
  mkdir: "mkdir",
  mkdirs: "mkdir",
  make_dir: "mkdir",
  create_dir: "mkdir",
  create_folder: "mkdir",
  new_folder: "mkdir",
  write: "write",
  write_file: "write",
  create_file: "write",
  save: "write",
  read: "read",
  cat: "read",
  view: "read",
  show: "read",
  read_file: "read",
  get_file: "read",
});

export function normalizeFilesAction(action: unknown): FilesAction | null {
  if (typeof action !== "string") return null;
  const key = action.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return ACTION_ALIASES[key] ?? null;
}

export const FILES_ACTION_HELP = "action 只支持 list / mkdir / write / read";

/** declared 里认作工作区的键（declaredWorkspaceOf 与闸的 declaredWorkspaceOfValue 共用，别维护两份）。 */
const DECLARED_WORKSPACE_KEYS = ["workspace", "root", "workdir", "dir"] as const;

/** 从任务的 declared_json 里读工作区（与 src/context/anchor.ts 认同一批键）。 */
export function declaredWorkspaceOf(task: TaskRow): string | null {
  const raw = task.declared_json;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  for (const key of DECLARED_WORKSPACE_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const paths = obj["paths"];
  if (Array.isArray(paths)) {
    const first = paths.find((p) => typeof p === "string" && p.trim() !== "");
    if (typeof first === "string") return first.trim();
  }
  return null;
}

interface FilesContext {
  root: string;
  /** 给人看的根（正文里用原样的绝对路径，不缩写）。 */
  label: string;
  /** 根从哪来：任务声明，还是原话里点名的位置。 */
  source: "declared" | "intent";
}

/** 任务原话里能点名的几个常见文件夹（只认这几个，别的都不猜）。 */
const INTENT_FOLDERS: ReadonlyArray<{ re: RegExp; name: string; label: string }> = Object.freeze([
  { re: /桌面|desktop/i, name: "Desktop", label: "桌面" },
  { re: /文档|documents?/i, name: "Documents", label: "文档" },
  { re: /下载|downloads?/i, name: "Downloads", label: "下载" },
  { re: /图片|pictures?/i, name: "Pictures", label: "图片" },
]);

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 根内的绝对路径折算成相对；根外的原样返回，交给路径围栏去拒。
 * 为什么要有这一层：模型经常把「桌面上那个文件夹」写成 `C:\Users\user\Desktop\x`，
 * 而围栏只收相对路径——不折算就会报 bad_path，看起来像手坏了。
 */
function relPath(root: string, raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return raw;
  if (!isAbsolute(raw)) return raw;
  const rel = relative(root, resolve(raw));
  if (rel === "") return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return raw;
  return rel.split(sep).join("/");
}

/**
 * 从任务原话里认工作区。认不出、或者同时点了两个地方，一律返回 null（由调用方拒绝）。
 * 写动作仍然要过闸门、出请示卡——这里只是把「往哪儿做」从原话里读出来，不是放宽权限。
 */
export function workspaceFromIntent(intent: string): { root: string; label: string } | null {
  const text = typeof intent === "string" ? intent : "";

  // 1) 原话里有绝对路径：本身是存在的目录就用它，是文件就用它所在目录。
  const candidates: string[] = [];
  const winAbs = text.match(/[A-Za-z]:[\\/][^\s，。；、,;:'"<>|*?\n]*/);
  if (winAbs !== null) candidates.push(winAbs[0]);
  for (const match of text.matchAll(/(?:^|[\s，。；、])((?:\/[^\s，。；、,;:'"<>|*?\n]+)+)/g)) {
    if (match[1] !== undefined) candidates.push(match[1]);
  }
  for (const candidate of candidates) {
    const p = candidate.replace(/[\\/]+$/, "");
    if (p === "") continue;
    if (isDir(p)) return { root: p, label: p };
    const parent = dirname(p);
    if (parent !== p && isDir(parent)) return { root: parent, label: parent };
  }

  // 2) 中文/常见叫法：只认唯一命中。
  const hits = INTENT_FOLDERS.filter((f) => f.re.test(text));
  if (hits.length === 1) {
    const dir = join(homedir(), hits[0].name);
    // 地点由用户原话明确给出；目录暂不存在也保留识别结果，后续执行会给出
    // 文件系统错误，而不是把「桌面」误报成无法理解的地点。
    return { root: dir, label: hits[0].label };
  }
  return null;
}

// ────────────────────────────────────────────────────────────────────────────
// 建任务层的 workspace 闸（2026-12-07）
//
// 只对「一看就要动 exec/files 手」的任务生效，不对所有 createTask 一刀切：
// 账本 147 条 done 里有 22 条没写 workspace，其中练习手（走 config.practice.root）、
// 浏览器手、飞书/微信调用都成功收工——它们不需要 declared.workspace。
// 真正硬依赖工作区的只有 exec（exec.ts 的 declaredWorkspaceOf）和 files 手。
// 判「往哪儿做」必须复用 workspaceFromIntent（靠 isDir() 兜底，URL 里的 `s:` 不会
// 被当成盘符），不要在调用方用朴素正则重写一遍。
// ────────────────────────────────────────────────────────────────────────────

/** 走别的手、不需要 declared.workspace 的任务（练习手固定根、浏览器/飞书/微信/只读调研）。 */
const OTHER_HAND_INTENT_RE = /练习|practice|浏览器|网页|网址|飞书|微信|日程|日历|邮件|只读|调研|delegate/i;

/** 无歧义：出现这些动词就是要动 exec/files 手（删除/安装/编译/执行这类没有别的日常含义）。 */
const EXEC_FILES_INTENT_RE = /删除|删掉|执行|运行|安装|卸载|编译|命令|终端|脚本|解压|压缩|打包/;

/**
 * 兼类词：移到/复制/整理/统计这些词在日程、笔记、开销等任务里也天天出现。
 * 只有连同明确的文件类宾语一起出现才算 exec/files 意图，否则「判不清一律放行」。
 * 2026-12-08 复核 B1 + 第 2 轮 B5：改前「把明天的会议移到后天」「把这个想法复制到
 * 笔记里」「帮我统计一下这周的开销」被误拒；第 2 轮加的路径段分支又把「A/B 测试」
 * 「男/女 比例」「和/或」当路径。这里只留三类硬证据：文件类词、盘符、文件扩展名。
 * `把 notes/a.md 移到 archive/` 靠扩展名照样拦；斜杠短语不再算路径线索。
 */
const AMBIGUOUS_FILE_VERB_RE = /移到|移动|改名|重命名|整理|复制|拷贝|统计|盘点|列出|列一下/;
const FILE_OBJECT_RE = new RegExp(
  [
    "文件", "文件夹", "目录", "路径", "磁盘", "硬盘",
    "[A-Za-z]:[\\\\/]",
    "\\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonl|md|txt|py|log|csv|xlsx?|docx?|pdf|png|jpe?g|gif|zip|gz|tgz|ya?ml|sh|bat|ps1|html?|css|rb|go|rs|java|cpp|h|db|sqlite|bak)\\b",
  ].join("|"),
  "i",
);

/**
 * 匹配文件宾语前先剥掉 URL 和日期（第 2 轮 nonBlocking）：
 * `https://example.com` 里的 `s:/` 会被当盘符，`2026/12/09` 会被当路径段，
 * 两句都是日常说法。剥掉后再走 FILE_OBJECT_RE，真文件路径不受影响。
 */
function fileObjectEvidence(text: string): string {
  return text
    .replace(/https?:\/\/[^\s，。；、,;:'"<>|]+/gi, " ")
    .replace(/\b\d{4}\/\d{1,2}(?:\/\d{1,2})?\b/g, " ");
}

/** 从 declared 对象（非 TaskRow）里读工作区，键与 declaredWorkspaceOf 认的一致。 */
function declaredWorkspaceOfValue(declared: unknown): string | null {
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) return null;
  const obj = declared as Record<string, unknown>;
  for (const key of DECLARED_WORKSPACE_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const paths = obj["paths"];
  if (Array.isArray(paths)) {
    const first = paths.find((p) => typeof p === "string" && p.trim() !== "");
    if (typeof first === "string") return first.trim();
  }
  return null;
}

/**
 * 建任务前的 workspace 闸：返回拒绝话术（说清要补什么），放行返回 null。
 * 放行条件（任一）：declared 里有工作区；原话里能认出地点（workspaceFromIntent）；
 * 活走的是别的手；原话里没有 exec/files 的动作动词（判不清一律放行）。
 * 兼类词（移到/复制/统计…）必须同时带文件类宾语/路径线索才算文件活。
 */
export function workspaceGateRefusal(intent: string, declared: unknown): string | null {
  if (declaredWorkspaceOfValue(declared) !== null) return null;
  const text = typeof intent === "string" ? intent : "";
  if (workspaceFromIntent(text) !== null) return null;
  if (OTHER_HAND_INTENT_RE.test(text)) return null;
  const evidence = fileObjectEvidence(text);
  if (!EXEC_FILES_INTENT_RE.test(text) && !(AMBIGUOUS_FILE_VERB_RE.test(text) && FILE_OBJECT_RE.test(evidence))) return null;
  return (
    "这个任务要做文件/命令类的活，但没说往哪个文件夹做：任务声明里没有 workspace / root / workdir / dir，" +
    "原话里也没点名桌面 / 文档 / 下载 / 图片或一个现成的路径。" +
    "补一个具体目录再派（declared.workspace，或把路径写进原话），否则工人到手上只会报 workspace_missing。"
  );
}

/**
 * 根目录白名单：files 手只许在这些目录下干活。
 * 防止任务声明 C:\Windows\System32 这种危险路径当工作区。
 * 允许：桌面 / 文档 / 下载 / 图片 / 练习夹 / D 盘项目目录 / tmp。
 */
/**
 * 明文凭据/dot 自己子树：手层最后一道防线（闸门 judge.ts 已有同一条规则）。
 *
 * 契约 8 要求自动解析出的 workspace 下仍拦凭据：declared workspace 指向
 * C:/Users/user/.allbot/dot 时，checkRootAllowed 的 c:\users 前缀会放行整棵树，
 * 闸门若只看到相对 target 也可能漏掉。这里在根和解析后的目标上都查一遍。
 */
const HAND_CREDENTIAL_RE = /\.allbot\/(?:dot\/(?:bridge-token|gateway-token|email\.json)|allbot\.json)(?=$|[\s/"'._~-]|\d)/i;
const DOT_TREE_RE = /(?:^|[\\/])\.allbot(?:[\\/]|$)/i;
// 取更严的一边：普通工作区里 list .allbot/dot 目录本身（或它下面任意层）也拒，
// 不只拦令牌文件名——列目录会泄露 bridge-token 这类凭据文件的存在（A4）。
const DOT_CREDENTIAL_DIR_RE = /(?:^|[\\/])\.allbot[\\/]dot(?:[\\/]|$)/i;

function credentialRefusal(action: FilesAction, root: string, rawPath: string | undefined): string | null {
  const normRoot = root.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
  if (DOT_TREE_RE.test(normRoot)) {
    return `不许通过 files 读改 dot 自己的凭据/配置目录（工作区 ${root}）。请换一个普通文件夹，或让用户在对话里补文件。`;
  }
  // list 也查目标路径：列到 dot 凭据子目录时照样拦。列工作区根时 rawPath 可能为空，
  // resolvePracticePath(root, ".") 解析到根，不会命中令牌文件名，行为不变。
  let target: string;
  try {
    target = resolvePracticePath(root, rawPath ?? ".", { allowRoot: true }).abs;
  } catch {
    return null; // 越界路径交给路径围栏原样拒，不在这里改错误码
  }
  const normTarget = target.toLowerCase().replace(/\\/g, "/");
  if (HAND_CREDENTIAL_RE.test(normTarget)) {
    return `明文凭据/令牌文件不许通过 files 读写：${rawPath ?? ""}。请让用户在对话里提供内容，别读这个文件。`;
  }
  if (DOT_CREDENTIAL_DIR_RE.test(normTarget)) {
    return `不许通过 files 读改或列出 dot 凭据目录：${rawPath ?? ""}。请换一个普通文件夹，或让用户在对话里提供内容。`;
  }
  return null;
}

/** 导出给 local-worker：explore 兜底工作区注入前也要过同一道白名单（与 files 手同口径）。 */
export function checkRootAllowed(root: string): string | null {
  const resolvedRoot = resolve(root);
  const tmpRoot = resolve(tmpdir());
  const fromTmp = relative(tmpRoot, resolvedRoot);
  if (fromTmp === "" || (!fromTmp.startsWith("..") && !isAbsolute(fromTmp))) return null;
  const r = root.toLowerCase().replace(/\//g, "\\");
  const allowed = [
    "c:\\users",
    "c:\\temp",
    "d:\\",
    "e:\\",
  ];
  // 明确禁止的系统目录
  const denied = [
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata",
    "c:\\$recycle.bin",
    "c:\\system volume information",
  ];
  for (const d of denied) {
    if (r.startsWith(d)) {
      return `工作区根目录不允许系统路径：${root}。可选：桌面 / 文档 / 下载 / 图片 / 练习夹 / D 盘项目目录。`;
    }
  }
  for (const a of allowed) {
    if (r.startsWith(a)) return null;
  }
  return `工作区根目录不在白名单内：${root}。可选：桌面 / 文档 / 下载 / 图片 / 练习夹 / D 盘项目目录。`;
}

function gateInputFor(action: FilesAction, req: HandRequest, root: string): GateInput {
  return {
    tool: FILES_TOOL_NAME,
    action,
    args: { path: req.path ?? null, action },
    target: typeof req.path === "string" && req.path !== "" ? req.path : ".",
    workspace: root,
    inWorkspace: true, // 路径围栏已经把范围锁死了，走到这里的都在根内
    dataClasses: getDataClasses(),
  };
}

/** 多里程碑任务里 watch-cursor.json 的写回只能在最后一个里程碑做（2026-12-10 审查：
 *  真机 task_2b4874b8 在里程碑 2/5 就写了游标，终态拿已推进的游标比对成【无新增】，
 *  真实新增全漏推）。单里程碑/无里程碑任务不拦；查不出里程碑也不拦，别把正常写打死。 */
function cursorWriteRefusal(deps: HandDeps, task: TaskRow, action: string, req: HandRequest): string | null {
  if (action !== "write") return null;
  const p = String(req.path ?? "").replace(/\\/g, "/");
  if (!/(?:^|\/)watch-cursor\.json$/i.test(p)) return null;
  const current = task.milestone_id;
  if (current === null || current === undefined || current === "") return null;
  try {
    const max = deps.db.prepare("SELECT MAX(seq) AS m FROM milestones WHERE task_id = ?").get(task.id) as
      | { m: number | null }
      | undefined;
    const cur = deps.db.prepare("SELECT seq FROM milestones WHERE id = ?").get(current) as
      | { seq: number | null }
      | undefined;
    if (cur?.seq == null || max?.m == null || cur.seq >= max.m) return null;
    return (
      `游标写回（watch-cursor.json）只能在最后一个里程碑做，现在是第 ${cur.seq}/${max.m} 个里程碑：` +
      "先把本轮全部新增汇总成终态结论，游标留到最后一个里程碑、且作为最后一个工具调用再写。" +
      "中途写游标会让后面拿已推进的游标把真实新增判成「无新增」，推送就全漏了。"
    );
  } catch {
    return null;
  }
}

const filesSpec: HandSpec<FilesContext> = {
  toolName: FILES_TOOL_NAME,
  normalize: (req) => normalizeFilesAction(req.action),
  badActionText: FILES_ACTION_HELP,

  prepare(deps: HandDeps, task: TaskRow, action: string, req: HandRequest) {
    // 游标写回只许在最后一个里程碑做（2026-12-10 审查）。
    const cursorRefusal = cursorWriteRefusal(deps, task, action, req);
    if (cursorRefusal !== null) return { ok: false as const, code: "bad_action" as const, text: cursorRefusal };
    const declared = declaredWorkspaceOf(task);
    if (declared !== null) {
      const root = resolve(declared);
      const check = checkRootAllowed(root);
      if (check !== null) return { ok: false as const, code: "workspace_missing" as const, text: check };
      return { ok: true as const, ctx: { root, label: root, source: "declared" as const } };
    }
    const inferred = workspaceFromIntent(task.intent ?? "");
    if (inferred !== null) {
      const root = resolve(inferred.root);
      // intent 推断的工作区也要过白名单，不能只拦 declared
      const check = checkRootAllowed(root);
      if (check !== null) return { ok: false as const, code: "workspace_missing" as const, text: check };
      return { ok: true as const, ctx: { root, label: root, source: "intent" as const } };
    }
    return {
      ok: false as const,
      code: "workspace_missing" as const,
      text:
        "这个任务没说往哪个文件夹做（任务声明里没有 workspace / root / workdir / dir），" +
        "原话里也没点名桌面 / 文档 / 下载 / 图片或一个现成的路径。" +
        "要让这只手干活，要么把工作区写进任务声明，要么在话里说清往哪儿做；手不猜、也不默认到桌面。",
    };
  },

  gateInput(action, req, ctx) {
    return gateInputFor(action as FilesAction, req, ctx.root);
  },

  subjectParams(action, req) {
    return {
      action,
      path: req.path ?? null,
      overwrite: req.overwrite === true,
      // 内容哈希进幂等键（2026-12-10 审查：崩溃恢复按 subject_key 去重把同路径的
      // 纠正写当成「同一步已成功」跳过，真机 task_2b4874b8 的保守游标就是这么丢的）。
      // 只进哈希不进原文，键长不变、不泄内容；不同内容=不同步骤，照常执行。
      content_sha256:
        typeof req.content === "string" && req.content !== ""
          ? createHash("sha256").update(req.content, "utf8").digest("hex")
          : null,
    };
  },

  validate(action, req, ctx) {
    // 手层最后一道：凭据/dot 自己子树在动手之前就拒，闸门漏了也读不走（契约 8）。
    const credential = credentialRefusal(action as FilesAction, ctx.root, req.path);
    if (credential !== null) return { code: "bad_action" as const, text: credential };
    if (action === "list") return null;
    const p = relPath(ctx.root, req.path);
    if (typeof p !== "string" || p.trim() === "" || p === ".") {
      return {
        code: "bad_action" as const,
        text: `${action} 要写一个具体路径，不能拿工作区根（${ctx.root}）本身当目标。` +
          "对根拍照等于把整棵树复制一份——2026-11-25 就是这么把 C 盘吃到只剩 10 MB 的。",
      };
    }
    return null;
  },

  snapshotTarget(action, req, ctx) {
    if (action === "list") return null;
    const target = resolvePracticePath(ctx.root, relPath(ctx.root, req.path) ?? ".", { allowRoot: true });
    // 再兜一道：绝不对工作区根整棵拍照。
    if (resolve(target.abs) === resolve(ctx.root)) return null;
    return { abs: target.abs, label: target.rel };
  },

  act(action, req, ctx) {
    const path = relPath(ctx.root, req.path);
    if (action === "list") {
      const listed = listDir(ctx.root, path);
      return { data: listed, summary: renderList(listed) };
    }
    if (action === "mkdir") {
      if (typeof path !== "string" || path.trim() === "") {
        throw new PracticeError(
          "bad_path",
          'mkdir 需要 path（要建的文件夹名）。例：{"action":"mkdir","path":"dot-验收文件夹"}。别重发不带 path 的调用。',
        );
      }
      const made = makeDir(ctx.root, path);
      return {
        data: made,
        summary:
          made.created.length === 0
            ? `文件夹已存在：${made.path}`
            : `建好文件夹：${made.path}（新建 ${made.created.length} 级：${made.created.join(" / ")}）`,
      };
    }
    if (action === "read") {
      if (typeof path !== "string" || path.trim() === "") {
        throw new PracticeError(
          "bad_path",
          'read 需要 path（要读的文件名）。例：{"action":"read","path":"app/config.py"}。',
        );
      }
      const resolved = resolvePracticePath(ctx.root, path, { allowRoot: false });
      let content: string;
      try {
        content = readFileSync(resolved.abs, "utf8");
      } catch {
        throw new PracticeError("not_found", `文件不存在：${resolved.rel}`);
      }
      // 超长文件截断，避免把模型上下文撑爆。
      // 2026-11-27 加 offset：原来截断就完了，没有「接着读」的办法，工人只好改用
      // exec 跑 `tail -n +900` 一段段啃 routes.ts（真机上一条任务因此读了 70 多步）。
      // 顺手修掉一个更隐蔽的：窗口原来写 8000，可 hand 层的正文上限是 HAND_TEXT_LIMIT(4000)，
      // 于是每次都被二次截断、连「截断」那句尾巴都掉，模型以为文件就这么长。
      const MAX_READ = HAND_TEXT_LIMIT - 600; // 给头尾留位置
      const rawOffset = Number((req.params ?? {})["offset"] ?? 0);
      const asked = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
      // offset 越界不报错（模型算错很常见），退到最后一屏。
      const offset = asked >= content.length ? Math.max(0, content.length - MAX_READ) : asked;
      const window = content.slice(offset, offset + MAX_READ);
      const next = offset + window.length;
      const rest = next < content.length;
      const gap = offset === 0 ? "" : `，从第 ${offset} 字符起`;
      return {
        data: { path: resolved.rel, bytes: Buffer.byteLength(content), truncated: rest, offset, next },
        // 「接着读用 offset=…」必须放在第一行：正文超长时 hand 层截的是尾巴。
        summary: rest
          ? `文件：${resolved.rel}（共 ${content.length} 字符${gap}，这次给到第 ${next} 字符；还没完，接着读用 offset=${next}）\n---\n${window}\n---`
          : `文件：${resolved.rel}（共 ${content.length} 字符${gap}）\n---\n${window}\n---${offset > 0 ? "（已到文件末尾）" : ""}`,
      };
    }
    if (typeof path !== "string" || path.trim() === "") {
      throw new PracticeError(
        "bad_path",
        'write 需要 path（写到哪个文件）。例：{"action":"write","path":"说明.txt","content":"..."}。别重发不带 path 的调用。',
      );
    }
    const written = writeTextFile(ctx.root, path, req.content ?? "", { overwrite: req.overwrite === true });
    return {
      data: written,
      summary: `写入完成：${written.path}（${written.bytes} 字节，${written.created ? "新建" : "覆盖"}）`,
    };
  },

  errorCode(err) {
    return err instanceof PracticeError ? err.code : "unexpected";
  },

  approvalCard(action, req, ctx, task, verdict) {
    return {
      args: { action, path: req.path ?? null, workspace: ctx.root },
      title: `工作区文件动作需要批准：${action}${req.path ? ` ${req.path}` : ""}`,
      detail: {
        question: `允许这一步吗：${verdict.reason}`,
        options: ["同意", "拒绝"],
        detail: `${task.intent}\n工作区：${ctx.root}${ctx.source === "intent" ? "（来自任务原话）" : ""}\n工具：${FILES_TOOL_NAME}/${action}\n路径：${req.path ?? "(根目录)"}`,
      },
    };
  },

  stepArgs(action, req, ctx, extra) {
    return {
      action,
      path: relPath(ctx.root, req.path) ?? null,
      overwrite: req.overwrite === true,
      workspace: ctx.root,
      workspace_source: ctx.source,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      snapshot: extra.verdict.handling === "snapshot" ? "planned" : "not_required",
    };
  },

  resultArtifact(action, _req, ctx, extra) {
    return {
      ok: true,
      action,
      workspace: ctx.root,
      data: extra.data,
      snapshot:
        extra.snapshotRef !== null
          ? "created"
          : extra.verdict.handling === "snapshot"
            ? "unavailable"
            : "not_required",
      approval_id: extra.approvalId,
    };
  },
};

/** 跑一次工作区文件动作。taskId 必须显式给或由会话身份给出（与练习手一致）。 */
export async function runFilesHand(
  deps: HandDeps,
  req: HandRequest,
  overrides?: HandRunOverrides,
): Promise<HandOutcome> {
  return runHandShell(deps, req, filesSpec, overrides);
}

export type { ListResult, MkdirResult, WriteResult };
export { PRACTICE_MAX_LIST_ENTRIES, PRACTICE_MAX_WRITE_BYTES };
