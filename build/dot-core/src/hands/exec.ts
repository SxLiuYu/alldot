/**
 * src/hands/exec.ts —— 命令手：在工作区里跑一条命令（跑测试、跑构建、看 git 状态）。
 *
 * 为什么要这只手（2026-11-27 实测）：工人能改代码却**没法验证代码**——工具表里只有
 * files / desktop / browser / wechat / feishu，没有跑命令的手。派一个「写完跑 node --test」
 * 的任务，模型只能去点桌面开终端，出请示卡，16 步全耗在 desktop 上，最后卡住。
 * 「charlie 能优化所有项目」的最后一公里就是这只手。
 *
 * 三条约束（都很硬，别放宽）：
 * 1. **不带 shell**。命令按空白/引号拆成 argv，直接 spawn 可执行文件；`&`、`|`、`>`、`$(...)`
 *    这些在 cmd/bash 里才有效的东西，这里只是普通参数，没有注入面。
 * 2. **工作区里跑**。cwd 必须是任务声明工作区内的相对路径，解析后还要再核对前缀一次，
 *    防止 `..` 跳出去。
 * 3. **程序要走闸门**。judge 对 tool="exec" 已经有一整套：git status 一档、node build.js 二档、
 *    python -c 四档、rm -rf 六档。这里只负责把事实填进 GateInput，不自己判档。
 *    另外 act 里再兜一次白名单：批过之后也不许跑名单外的程序。
 *
 * 不拍快照：一条命令会改哪些文件执行前不可知（同 src/hands/builtin.ts 对内置 exec 的口径），
 * 二档的 exec 直接跑，账本里照常记 step 与结果。
 */

import { spawn } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { TaskRow } from "../ledger/index.ts";
import { DEFAULT_EXEC_WHITELIST, normalizeProgramName } from "../gate/policy.ts";
import { getDataClasses } from "../gate/types.ts";
import {
  type HandActResult,
  type HandDeps,
  type HandOutcome,
  type HandRequest,
  type HandRunOverrides,
  type HandSpec,
  runHandShell,
} from "./shell.ts";
import { PracticeError } from "./practice.ts";
import { checkDeclaredWorkspace, declaredWorkspaceOf } from "./files.ts";
import { guardChildStreams } from "../runtime/child-streams.ts";

/**
 * 明文凭据目标（手层最后一道，闸门 judge.ts 已有同一条规则）：
 * 内置 cat/head/tail/grep/rg/sed/wc 走 resolveIn，spawn 路径在 act 里逐个参数查。
 */
const CREDENTIAL_TARGET_RE = /\.allbot\/(?:dot\/(?:bridge-token|gateway-token|email\.json)|allbot\.json)(?=$|[\s/"'._~-]|\d)/i;
/** .allbot 整棵树都不该当工作区：根就在这里时拒绝动手（契约 8）。 */
const CREDENTIAL_ROOT_RE = /(?:^|[\\/])\.allbot(?:[\\/]|$)/i;

function isCredentialTarget(abs: string): boolean {
  return CREDENTIAL_TARGET_RE.test(abs.replace(/\\/g, "/"));
}

/**
 * 命令参数里可能有多个路径（cat a b、grep 模式 文件…），逐个按 cwd 解析后查凭据。
 * 不看 argv[0]：程序名由白名单管；只查看起来像路径或带 .allbot 段的 token。
 */
function refuseCredentialArgs(args: readonly string[], cwd: string): void {
  for (const raw of args) {
    const token = String(raw ?? "");
    if (token === "") continue;
    const norm = token.replace(/\\/g, "/").toLowerCase();
    if (!norm.includes(".allbot/") && !/[/\\]/.test(norm) && !/^[a-z]:/i.test(norm) && !/^~/.test(norm)) continue;
    const abs = isAbsolute(token) ? resolve(token) : resolve(cwd, token);
    if (isCredentialTarget(abs) || isCredentialTarget(norm)) {
      throw new PracticeError("credential_file", `明文凭据/令牌文件不许通过命令读改：${token}。请让用户在对话里提供内容，别读这个文件。`);
    }
  }
}

/**
 * Windows 上没有独立 exe 的 unix 只读命令，内置实现（2026-11-30 真机）：
 * `spawn pwd ENOENT` / `spawn ls ENOENT` / `spawn head ENOENT`——模型按 bash 习惯
 * 用这些命令，实际是 Git Bash 的内置命令，Windows PATH 里没有。工人只能看到
 * 「程序跑不起来」，白白多花几步。这里直接实现这几条最常用的只读命令。
 * 不作为时返回 null，走正常 spawn。
 */
function builtinReadonlyCommand(
  program: string,
  args: readonly string[],
  cwd: string,
  cwdRel: string,
): HandActResult | null {
  const norm = normalizeProgramName(program);
  // 路径必须在工作区内（与 spawn 同一口径），且不许指向明文凭据。
  const resolveIn = (p: string): string => {
    const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
    const root = resolve(cwd);
    if (abs !== root && !abs.startsWith(root + sep)) {
      throw new PracticeError("outside_root", `路径在工作区外：${p}`);
    }
    if (isCredentialTarget(abs)) {
      throw new PracticeError("credential_file", `明文凭据/令牌文件不许通过命令读改：${p}。请让用户在对话里提供内容，别读这个文件。`);
    }
    return abs;
  };
  const numFlag = (): { n: number; byBytes: boolean } => {
    const ni = args.findIndex((a) => a === "-n" || a === "--lines");
    const ci = args.findIndex((a) => a === "-c" || a === "--bytes");
    // head -c N 看前 N 字节（真机用过 `head -c 400 data_archive/...`）；
    // 早先这里只认 -n，把 -c 当普通 flag 忽略、按默认 10 行返回，模型拿到静默错的结果。
    const i = ci >= 0 ? ci : ni;
    const raw = i >= 0 ? Number(args[i + 1]) : NaN;
    return {
      n: Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 10,
      byBytes: ci >= 0,
    };
  };

  if (norm === "pwd") {
    return { data: { cmd: "pwd", cwd: cwdRel, exit_code: 0, stdout: cwdRel }, summary: `$ pwd（在 ${cwdRel}）\n${cwdRel}` };
  }
  if (norm === "ls") {
    const target = args.find((a) => !a.startsWith("-")) ?? ".";
    const abs = resolveIn(target);
    const entries = readdirSync(abs, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    const text = entries.join("\n") || "(空目录)";
    return { data: { cmd: `ls ${target}`, cwd: cwdRel, exit_code: 0, stdout: text }, summary: `$ ls ${target}\n${text}` };
  }
  if (norm === "head" || norm === "tail") {
    const { n, byBytes } = numFlag();
    // 通配符展开后可能一次给多个文件（`head -n 5 docs/*.md`）：按文件分段给，
    // 不能只取最后一个——那样模型看到的是「静默只给一份」，它分不清是文件太少还是工具坏了。
    const files = args.filter((a) => !a.startsWith("-") && !/^\d+$/.test(a));
    if (files.length === 0) throw new PracticeError("bad_action", `${program} 要带文件路径`);
    const sections = files.map((file) => {
      const abs = resolveIn(file);
      let body: string;
      if (byBytes) {
        // Buffer 按字节截，但边界落在多字节字符中间时 toString 会吐 U+FFFD。
        // 用 fatal 解码试探，逐字节收敛到完整字符边界（模型读中文时不看到乱码）。
        const buf = readFileSync(abs);
        const dec = new TextDecoder("utf-8", { fatal: true });
        body = "";
        if (norm === "head") {
          let end = Math.min(n, buf.length);
          while (end > 0) {
            try { body = dec.decode(buf.subarray(0, end)); break; } catch { end -= 1; }
          }
        } else {
          let start = Math.max(0, buf.length - n);
          while (start < buf.length) {
            try { body = dec.decode(buf.subarray(start)); break; } catch { start += 1; }
          }
        }
      } else {
        const lines = readFileSync(abs, "utf8").split(/\r?\n/);
        // 文件末尾的换行会 split 出一个空元素：tail 取最后 N 行时会只拿到这个空串。
        if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
        const picked = norm === "head" ? lines.slice(0, n) : lines.slice(Math.max(0, lines.length - n));
        body = picked.join("\n");
      }
      return { file, body };
    });
    const label = byBytes ? "前/后 N 字节" : "前/后 N 行";
    const text =
      sections.length === 1
        ? (sections[0] as { body: string }).body
        : sections.map((s) => `==> ${s.file} <==\n${s.body}`).join("\n\n");
    return {
      data: { cmd: `${program} ${files.join(" ")}`, cwd: cwdRel, exit_code: 0, stdout: text },
      summary: `$ ${program} ${files.join(" ")}（${label}）\n${text}`,
    };
  }
  if (norm === "cat") {
    // cat 也是 Git Bash 内置命令，Windows PATH 里没有独立 exe（真机 spawn cat ENOENT）。
    const files = args.filter((a) => !a.startsWith("-"));
    if (files.length === 0) throw new PracticeError("bad_action", "cat 要带文件路径");
    const parts = files.map((f) => {
      const abs = resolveIn(f);
      return readFileSync(abs, "utf8");
    });
    const text = parts.join("\n");
    const clipped = text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出太长，只留前 ${MAX_OUTPUT_CHARS} 字符）` : text;
    return { data: { cmd: `cat ${files.join(" ")}`, cwd: cwdRel, exit_code: 0, stdout: clipped }, summary: `$ cat ${files.join(" ")}\n${clipped || "(空文件)"}` };
  }
  if (norm === "grep") {
    // grep 同理（真机 spawn grep ENOENT）。只实现最常用形态：
    // grep [-n] [-F] [-e] 模式 文件 [文件…]，大小写敏感、按行匹配。
    const showLineNo = args.includes("-n");
    const literal = args.includes("-F");
    let pattern = "";
    let fileArgs: string[] = [];
    const eIdx = args.findIndex((a) => a === "-e");
    if (eIdx >= 0) {
      pattern = args[eIdx + 1] ?? "";
      fileArgs = args.filter((a, i) => i !== eIdx && i !== eIdx + 1 && !a.startsWith("-"));
    } else {
      const positional = args.filter((a) => !a.startsWith("-"));
      pattern = positional[0] ?? "";
      fileArgs = positional.slice(1);
    }
    if (pattern === "" || fileArgs.length === 0) {
      throw new PracticeError("bad_action", "grep 要用 `grep [-n] 模式 文件` 的形式");
    }
    // grep 默认是 BRE：`\|` 是「或」、`\(` 是分组。转成 JS 正则的等价写法，
    // 否则 `grep -n "^def \|^func "` 会被当成字面量，永远匹配不到（2026-11-30 真机）。
    let re: RegExp | null = null;
    if (!literal) {
      const jsPattern = pattern
        .replace(/\\\|/g, "|")
        .replace(/\\\(/g, "(")
        .replace(/\\\)/g, ")")
        .replace(/\\\{/g, "{")
        .replace(/\\\}/g, "}");
      try {
        re = new RegExp(jsPattern);
      } catch {
        throw new PracticeError("bad_action", `grep 的模式不是合法正则：${pattern}。要按字面找请加 -F`);
      }
    }
    const hits: string[] = [];
    for (const f of fileArgs) {
      const abs = resolveIn(f);
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] as string;
        const match = re === null ? line.includes(pattern) : re.test(line);
        if (match) hits.push(showLineNo ? `${i + 1}:${line}` : line);
      }
    }
    const text = hits.join("\n");
    const clipped = text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出太长，只留前 ${MAX_OUTPUT_CHARS} 字符）` : text;
    return {
      data: { cmd: `grep ${args.join(" ")}`, cwd: cwdRel, exit_code: hits.length > 0 ? 0 : 1, stdout: clipped },
      summary: `$ grep ${args.join(" ")}\n${clipped || "（没找到匹配）"}`,
    };
  }
  /**
   * rg（ripgrep）在 Windows 上不是系统自带程序，CI runner 的 PATH 里也没有
   * （2026-11-30：GitHub Actions 上 6 条测试 spawn rg ENOENT，本地装了才绿）。
   * 这里实现只读搜索的最常用形态，行为对齐 rg -n：
   *   rg [-n] [-F] [-e PAT] [-g GLOB] 模式 [文件/目录…]
   * 递归目录、 glob 过滤、没匹配 exit 1。不作为时返回 null 走 spawn。
   */
  if (norm === "rg") {
    // rg 特有的输出选项（-N/--no-heading）不走内置：本地 PATH 有 rg 时真跑，
    // CI 无 rg 时 spawn ENOENT，两条路都给出测试期望的语义，且不会挂在 stdin。
    if (args.some((a) => a === "-N" || a === "--no-heading")) return null;
    const showLineNo = true;
    const literal = args.includes("-F") || args.includes("--fixed-strings");
    const skipNext = new Set<number>();
    let pattern = "";
    const globs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (skipNext.has(i)) continue;
      const a = args[i] as string;
      if (a === "-g" || a === "--glob" || a === "-e" || a === "--regexp") {
        const v = args[i + 1] ?? "";
        if (a === "-g" || a === "--glob") globs.push(v);
        else pattern = v;
        skipNext.add(i + 1);
        continue;
      }
      if (a.startsWith("-")) continue;
      if (pattern === "") { pattern = a; continue; }
      break;
    }
    const files = args.filter((a, i) => !skipNext.has(i) && !a.startsWith("-") && a !== pattern);
    if (pattern === "") throw new PracticeError("bad_action", "rg 要用 `rg 模式 文件/目录` 的形式");
    let re: RegExp | null = null;
    if (!literal) {
      try { re = new RegExp(pattern); }
      catch { throw new PracticeError("bad_action", `rg 的模式不是合法正则：${pattern}。要按字面找请加 -F`); }
    }
    const globRes = globs.map((g) => {
      // rg 的 -g '*.py' 是「只匹配后缀」的最常用形态；转成正则。
      const escaped = g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return new RegExp(`^${escaped}$`);
    });
    // 展开路径：文件直接收；目录递归收（跳过 node_modules/.git 等）。
    const targets: string[] = [];
    const collect = (p: string): void => {
      const abs = resolveIn(p);
      let st;
      try { st = statSync(abs); } catch { return; }
      if (st.isFile()) { targets.push(p); return; }
      const walkDir = (dir: string, relBase: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue;
          const full = resolve(dir, e.name);
          const rel = relBase === "" ? e.name : `${relBase}/${e.name}`;
          if (e.isDirectory()) walkDir(full, rel);
          else if (e.isFile()) targets.push(rel);
        }
      };
      if (st.isDirectory()) walkDir(abs, p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, ""));
    };
    for (const f of files.length > 0 ? files : ["."]) collect(f);
    const hits: string[] = [];
    for (const rel of targets) {
      const abs = resolveIn(rel);
      if (globRes.length > 0 && !globRes.some((r) => r.test(rel) || r.test(rel.split("/").pop() ?? ""))) continue;
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] as string;
        const match = re === null ? line.includes(pattern) : re.test(line);
        if (!match) continue;
        const multi = targets.length > 1;
        hits.push(`${multi ? `${rel}:` : ""}${showLineNo ? `${i + 1}:` : ""}${line}`);
      }
    }
    const text = hits.join("\n");
    const clipped = text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…（输出太长，只留前 ${MAX_OUTPUT_CHARS} 字符）` : text;
    if (hits.length === 0) {
      return {
        data: { cmd: `rg ${args.join(" ")}`, cwd: cwdRel, exit_code: 1, stdout: "" },
        summary: `$ rg ${args.join(" ")}\n（没找到匹配：rg ${args.join(" ")}）\n没找到匹配不等于命令出错：换个关键词或换个思路。`,
      };
    }
    return {
      data: { cmd: `rg ${args.join(" ")}`, cwd: cwdRel, exit_code: 0, stdout: clipped },
      summary: `$ rg ${args.join(" ")}\n${clipped}`,
    };
  }
  if (norm === "sed") {
    // 只支持读取形态：`sed -n 'N,Mp' 文件` / `sed -n 'Np' 文件`，
    // 也支持分号多段 `sed -n '1,30p;200,300p' 文件`（模型读大文件的常用写法，
    // 2026-12-01 真机因不支持白耗两步）。
    // 写形态（-i、s///）在这里直接拒——白名单放它只为了读取行范围。
    if (!args.includes("-n")) {
      throw new PracticeError("bad_action", "sed 只支持读取行范围：`sed -n '100,150p' 文件`；改文件请用 files 的 write");
    }
    const script = args.find((a) => !a.startsWith("-")) ?? "";
    const file = args.filter((a) => !a.startsWith("-"))[1];
    if (file === undefined) throw new PracticeError("bad_action", "sed 要带文件路径");
    const rangeRe = /^(\d+)(?:,(\d+))?p$/;
    const parts = script.split(";");
    if (parts.length === 0 || parts.some((p) => !rangeRe.test(p))) {
      throw new PracticeError("bad_action", `sed 只认「打印第 N 行/第 N 到 M 行」，多段用分号隔开：${script}。例：sed -n '100,150p' 文件 或 sed -n '1,30p;200,300p' 文件`);
    }
    const abs = resolveIn(file);
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const chunks: string[] = [];
    const labels: string[] = [];
    for (const part of parts) {
      const range = rangeRe.exec(part)!;
      const from = Number(range[1]);
      const to = range[2] !== undefined ? Number(range[2]) : from;
      if (!(from > 0) || to < from) {
        throw new PracticeError("bad_action", `sed 行范围不对：${part}（起始行要大于 0，结束行不小于起始行）`);
      }
      chunks.push(lines.slice(Math.max(0, from - 1), Math.max(0, to)).join("\n"));
      labels.push(`${from}-${to}`);
    }
    const text =
      chunks.length === 1
        ? (chunks[0] as string)
        : chunks.map((c, i) => `# 第 ${labels[i]} 行\n${c}`).join("\n");
    return {
      data: { cmd: `sed -n '${script}' ${file}`, cwd: cwdRel, exit_code: 0, stdout: text },
      summary: `$ sed -n '${script}' ${file}（第 ${labels.join("、")} 行）\n${text || "(这个范围没有内容)"}`,
    };
  }
  if (norm === "wc") {
    // 多文件也要认（`wc -l docs/*.md` 展开后是一串文件）：逐个给行数再给合计。
    const files = args.filter((a) => !a.startsWith("-"));
    if (files.length === 0) throw new PracticeError("bad_action", "wc 要带文件路径");
    const rows = files.map((file) => {
      const abs = resolveIn(file);
      const content = readFileSync(abs, "utf8");
      const lineCount = content === "" ? 0 : content.split(/\r?\n/).length - (content.endsWith("\n") ? 1 : 0);
      return { file, lineCount };
    });
    const total = rows.reduce((sum, r) => sum + r.lineCount, 0);
    const text =
      rows.length === 1
        ? `${(rows[0] as { lineCount: number }).lineCount} ${(rows[0] as { file: string }).file}`
        : `${rows.map((r) => `${r.lineCount} ${r.file}`).join("\n")}\n${total} 合计`;
    return { data: { cmd: `wc -l ${files.join(" ")}`, cwd: cwdRel, exit_code: 0, stdout: text }, summary: `$ wc -l ${files.join(" ")}\n${text}` };
  }
  return null;
}

import { EXEC_TOOL_NAME } from "./tool-names.ts";
export { EXEC_TOOL_NAME };

export const EXEC_TOOL_DESCRIPTION =
  "在工作区里跑一条命令（跑测试、跑构建、看 git 状态、读代码）。不带 shell：不要用重定向、&&；" +
  "管道只支持看头尾/数行/看行段（`某命令 | head -n 50`、`| tail -n 50`、`| wc -l`、`| sed -n '1,120p'`），其它后处理（sort/uniq/xargs）请拆开跑。" +
  "可执行程序必须在白名单里（git/node/npm/npx/pnpm/yarn/tsc/eslint/prettier/rg/ls/cat/head/tail/pwd/echo/grep/wc/sed/python）。" +
  "看代码的常用写法（都能直接用）：`cat 文件` 看全文、`rg 关键词 目录` 搜索、`sed -n '100,150p' 文件` 看指定行段、" +
  "大文件一次看多段用 `sed -n '1,30p;200,300p' 文件`（分号隔开）、" +
  "`head -n 50 文件`/`tail -n 50 文件` 看头尾、`wc -l 文件` 数行。这些只读命令直接跑；会改东西的命令要人批。" +
  "会改东西的命令调用时必须在 `why` 里用一句中文写清「这条命令干什么」——审批卡给用户看的事由第一行就是这句，" +
  "别让用户面对一行原命令猜。" +
  "通配符会替你展开：`rg 关键词 backend/*.py`、`cat docs/*.md` 都能用（引号里的模式不展开，`rg -g '*.py'` 照旧传给 rg）。";

export const EXEC_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["run"], description: "固定 run，可以省略。" },
    cmd: {
      type: "string",
      description: "要跑的命令，例如 `node --test` 或 `git status --short`。不要带管道/重定向。",
    },
    why: {
      type: "string",
      description: "这条命令干什么，一句中文（例如「装依赖，准备跑测试」）。会改东西的命令必填：审批卡事由第一行就是这句，命令原文只作核对。",
    },
    cwd: { type: "string", description: "工作区内的相对路径，默认 `.`。" },
    timeout_ms: { type: "number", description: "超时毫秒，默认 120000，最多 300000。" },
  },
  required: ["cmd"],
} as const;

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
// 命令输出给模型看的上限（2026-11-30 从 6000 提到 24000）：
// 6000 字符只够约 3000 汉字，读一个 8500 字符的源码文件会被截掉后半段——
// 模型看不到全貌就会反复用不同命令再读，白白烧步数（第七轮 45 次 exec 里很大一部分是来回读）。
// 24K 字符约 6K tokens，相对 131072 的上下文窗口是安全余量。
const MAX_OUTPUT_CHARS = 24_000;

export interface ExecContext {
  /** 工作区绝对路径。 */
  root: string;
  /** 实际 cwd（绝对）。 */
  cwd: string;
  cwdRel: string;
}

/** 把命令拆成 argv：支持双引号与单引号包住的参数，其余按空白切。 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of cmd.trim()) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

/**
 * 只检测**引号外**的 shell 元字符（2026-11-30 真机）：
 * grep/rg 的正则几乎都用 `|` 表示「或」，`grep -n "^def \|^    def"`、
 * `rg "a|b" .`、`python -c "a;b"` 里的符号都是字面参数，不是 shell 语法。
 * 旧的正则检测把这类命令一律拒掉（第八轮 15 次 skipped 全是这个），
 * 模型只好换个写法再撞一次。
 */
function hasShellSyntaxOutsideQuotes(cmd: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const c = cmd[i] as string;
    if (quote !== null) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "$" && cmd[i + 1] === "(") return true;
    if ("|&;<>`$".includes(c)) return true;
  }
  return false;
}

/**
 * 模型最常写的「取头尾/数行」管道：`<cmd> | head -n N` / `tail -n N` / `wc -l`。
 * 2026-11-30 真机：一条任务里 10 步栽在这类管道上（`rg x . | head -20`），
 * 每次都被当 shell 语法拒，模型再换个写法撞一次。head/tail/wc 是纯后处理，
 * 不需要 shell——这里解析出左侧命令，act 执行完自己截取。
 * 左侧再含任何 shell 语法、或右侧不是 -n N 形态，一律返回 null（照旧拒）。
 */
type PipeOp = "head" | "tail" | "wc" | "sed";
interface PipeSpec {
  op: PipeOp;
  n: number;
  /** sed -n 'A,Bp' 的行范围（1 基、含端点）；只有 op=sed 时用。 */
  from?: number;
  to?: number;
}

function parsePipelineShorthand(cmd: string): { left: string; pipe: PipeSpec } | null {
  const m = /^(.*?)\s+?\|\s*(head|tail|wc|sed)(.*)$/.exec(cmd);
  if (m === null) return null;
  const left = (m[1] ?? "").trim();
  const op = m[2] as PipeOp;
  const rest = (m[3] ?? "").trim();
  // 用引号感知的判断：left 里的 `rg "a|b"` 那个 | 是正则的「或」，不是管道。
  if (left === "" || hasShellSyntaxOutsideQuotes(left)) return null;
  let n = 10;
  if (rest !== "") {
    const nm = /^(?:-n\s*|-)(\d+)$/.exec(rest);
    if (nm !== null) {
      n = Number(nm[1]);
    } else if (op === "wc" && /^-[lwcm]$/.test(rest)) {
      return { left, pipe: { op, n: 0 } };
    } else if (op === "sed") {
      // 只认读取形态 `sed -n 'A,Bp'` / `sed -n 'Np'`；写用法（-i/s/...）在 act 里另拒。
      const sm = /^-n\s+['"]?(\d+)(?:,(\d+))?p['"]?$/.exec(rest);
      if (sm === null) return null;
      const from = Number(sm[1]);
      const to = sm[2] === undefined ? from : Number(sm[2]);
      if (!(from > 0) || !(to >= from)) return null;
      return { left, pipe: { op, n: to - from + 1, from, to } };
    } else {
      return null;
    }
  }
  return { left, pipe: { op, n: Number.isFinite(n) && n > 0 ? n : 10 } };
}

/**
 * 通配符自己展开（2026-11-30 真机）：
 * 模型按 bash 习惯写 `rg -n "daily" backend/*.py`，这里不经过 shell，
 * `*` 原样传给 rg → `IO error ... os error 123`，它只好换个写法再撞。
 * 只对只读程序、只对**引号外**、不像选项值的 token 展开，且严格限制在工作区内。
 * `-g/--glob/-e` 后面那类 token 是程序自己的模式，不展开。
 */
const GLOB_PATTERN_OPTS = new Set(["-g", "--glob", "--iglob", "--iglob-case-insensitive", "-e", "--regexp", "-f", "--file"]);
const GLOB_MAX_HITS = 200;
/** 只给这些只读程序展开通配符：它们不会因为多收几个路径而写盘。 */
const GLOB_PROGRAMS = new Set(["cat", "ls", "rg", "grep", "head", "tail", "wc", "sed"]);

interface CommandToken {
  text: string;
  quoted: boolean;
}

/** 拆 token，但保留「这个 token 原来有没有引号」——决定要不要展开通配符。 */
function tokenizeKeepingQuotes(cmd: string): CommandToken[] {
  const out: CommandToken[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let has = false;
  let quoted = false;
  for (const ch of cmd.trim()) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      quoted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has) {
        out.push({ text: cur, quoted });
        cur = "";
        has = false;
        quoted = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push({ text: cur, quoted });
  return out;
}

/** 单个路径段的正则：`*` 任意、`?` 单字，其余字面。 */
function segmentRegex(seg: string): RegExp {
  let re = "";
  for (const ch of seg) {
    if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, process.platform === "win32" ? "i" : "");
}

/**
 * 展开一个通配符模式，返回**相对 cwd** 的命中路径；展开不了（绝对路径、含 ..、不是通配符）返回 null。
 * 目录太大/命中太多都截断，不递归（模型写的都是 `backend/*.py` 这种单层）。
 */
function expandGlob(pattern: string, cwd: string): string[] | null {
  if (!/[*?]/.test(pattern)) return null;
  const norm = pattern.replace(/\\/g, "/");
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return null;
  const segs = norm.split("/").filter((s) => s !== "" && s !== ".");
  if (segs.length === 0 || segs.includes("..")) return null;

  let frontier: string[] = [""]; // 相对 cwd 的已展开前缀
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i] as string;
    const isLast = i === segs.length - 1;
    const re = /[*?]/.test(seg) ? segmentRegex(seg) : null;
    const next: string[] = [];
    for (const prefix of frontier) {
      const dirAbs = prefix === "" ? cwd : resolve(cwd, prefix);
      if (re === null) {
        next.push(prefix === "" ? seg : `${prefix}/${seg}`);
        continue;
      }
      let entries: Array<{ name: string; isDirectory: () => boolean }> = [];
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue; // 和 bash 默认一致：`*` 不匹配隐藏文件
        if (!re.test(e.name)) continue;
        if (!isLast && !e.isDirectory()) continue;
        const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
        next.push(rel);
        if (next.length >= GLOB_MAX_HITS) break;
      }
      if (next.length >= GLOB_MAX_HITS) break;
    }
    frontier = next;
    if (frontier.length === 0) return [];
  }
  // 后面还有其他参数时，目录不是有效「文件」，过滤掉（`backend/*.py` 不会命中目录）
  return frontier;
}

/**
 * 把命令里引号外的通配符 token 换成展开后的相对路径。
 * 返回 null 表示没有改动；`unmatched` 收集一个都没匹配上的模式（给模型看得懂的话）。
 */
function expandGlobsInCommand(
  cmd: string,
  cwd: string,
): { cmd: string; unmatched: string[]; hints: string[] } | { cmd: null; unmatched: string[]; hints: string[] } {
  const toks = tokenizeKeepingQuotes(cmd);
  if (toks.length < 2) return { cmd: null, unmatched: [], hints: [] };
  const program = normalizeProgramName((toks[0] as CommandToken).text);
  if (!GLOB_PROGRAMS.has(program)) return { cmd: null, unmatched: [], hints: [] };

  const out: string[] = [];
  const unmatched: string[] = [];
  const hints: string[] = [];
  let changed = false;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i] as CommandToken;
    const prev = i > 0 ? (toks[i - 1] as CommandToken).text.toLowerCase() : "";
    const looksLikeGlob =
      i > 0 &&
      !t.quoted &&
      /[*?]/.test(t.text) &&
      !t.text.startsWith("-") &&
      !t.text.startsWith("!") &&
      !GLOB_PATTERN_OPTS.has(prev);
    if (!looksLikeGlob) {
      // 带引号的 token 一律补回引号：正则 `rg 'a|b'` 里没有空格，旧逻辑只给含空格的
      // token 补引号，展开别的通配符后 `|` 裸露出来被误判 shell 语法（第十二轮实测）。
      out.push(t.quoted ? `"${t.text.replace(/"/g, '\\"')}"` : t.text);
      continue;
    }
    const hits = expandGlob(t.text, cwd);
    if (hits === null) {
      out.push(t.text);
      continue;
    }
    if (hits.length === 0) {
      unmatched.push(t.text);
      // 给模型看目录里到底有什么，省得它再猜一个后缀撞一次（第十轮 `backend/*.vbs`）。
      const slash = t.text.lastIndexOf("/");
      const dir = slash >= 0 ? t.text.slice(0, slash) : ".";
      try {
        const names = readdirSync(dir === "." ? cwd : resolve(cwd, dir), { withFileTypes: true })
          .filter((e) => e.isFile())
          .slice(0, 12)
          .map((e) => e.name);
        if (names.length > 0) hints.push(`${dir} 目录里实际有：${names.join("、")}`);
      } catch {
        // 目录本身不存在就不给建议，让 bad_action 的原话说明一切。
      }
      out.push(t.text);
      continue;
    }
    changed = true;
    for (const h of hits) out.push(/\s/.test(h) ? `"${h}"` : h);
  }
  return { cmd: changed ? out.join(" ") : null, unmatched, hints };
}

/** 把命令输出按管道后处理（head/tail/wc）截一遍。 */
function trimByPipe(text: string, pipe: PipeSpec): string {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (pipe.op === "wc") return String(lines.length);
  if (pipe.op === "head") return lines.slice(0, pipe.n).join("\n");
  if (pipe.op === "sed") return lines.slice((pipe.from ?? 1) - 1, pipe.to ?? pipe.n).join("\n");
  return lines.slice(Math.max(0, lines.length - pipe.n)).join("\n");
}

/** 命令从哪个参数来：`cmd` 为主，`command` 与 `argv` 数组也认（模型各写各的）。 */
export function commandOf(req: HandRequest): string {
  const p = (req.params ?? {}) as Record<string, unknown>;
  const raw = p["cmd"] ?? p["command"];
  if (typeof raw === "string") return raw.trim();
  const argv = p["argv"];
  if (Array.isArray(argv)) return argv.map((x) => String(x)).join(" ").trim();
  return "";
}

function normalizeAction(action: unknown): string | null {
  // 只有一个动作，模型不写 action 也认（省一次来回）。
  if (action === undefined || action === null || action === "" || action === "run") return "run";
  return null;
}

function ensureExecRootAllowed(root: string): void {
  const rootAbs = resolve(root);
  if (CREDENTIAL_ROOT_RE.test(rootAbs.replace(/\\/g, "/"))) {
    throw new PracticeError("workspace_missing", "工作区指向 dot 自己的凭据/配置目录，命令手拒绝在这里跑；请换一个普通文件夹");
  }
  const rootCheck = checkDeclaredWorkspace(root);
  if (rootCheck !== null) throw new PracticeError("workspace_missing", rootCheck);
}

export function execContextOf(deps: HandDeps, task: TaskRow, req: HandRequest): ExecContext {
  const root = declaredWorkspaceOf(task);
  if (root === null) {
    throw new PracticeError("workspace_missing", "任务没声明工作区（declared.workspace）：命令不知道该在哪儿跑");
  }
  ensureExecRootAllowed(root);
  const rootAbs = resolve(root);
  const rawCwd = typeof req.params?.["cwd"] === "string" ? (req.params["cwd"] as string) : ".";
  let cwdRel = rawCwd.trim() === "" ? "." : rawCwd.trim();
  // 模型爱把「任务里给的工作区」整条填进 cwd（第十一轮两次 bad_path）。files 手早有
  // 根内绝对路径折算，这里对齐：根内的绝对路径折成相对，根外的照旧拒，围栏不放宽。
  if (isAbsolute(cwdRel) || /^[A-Za-z]:/.test(cwdRel)) {
    const rel = relative(rootAbs, resolve(cwdRel));
    if (rel === "") cwdRel = ".";
    else if (!rel.startsWith("..") && !isAbsolute(rel)) cwdRel = rel.split(sep).join("/");
    else throw new PracticeError("outside_root", `cwd 跑出工作区了：${cwdRel}`);
  }
  const cwdAbs = resolve(rootAbs, cwdRel);
  if (cwdAbs !== rootAbs && !cwdAbs.startsWith(rootAbs + sep)) {
    throw new PracticeError("outside_root", `cwd 跑出工作区了：${cwdRel}`);
  }
  return { root: rootAbs, cwd: cwdAbs, cwdRel };
}

const execSpec: HandSpec<ExecContext> = {
  toolName: EXEC_TOOL_NAME,
  normalize: (req) => normalizeAction(req.action),
  badActionText: "exec 只支持 action=run",

  prepare(_deps, task, _action, req) {
    // 管道降级（2026-11-30）：在 validate/gateInput 之前把 `cmd | head -n N`
    // 改写成 cmd，并把截取方式记在 params.__pipe 上。改写后闸门看到的是左命令，
    // 判档更准（不至于被管道吓成 4 档），act 执行完自己截取。
    const originalCmd = commandOf(req);
    const pipe = parsePipelineShorthand(originalCmd);
    if (pipe !== null && req.params !== undefined && typeof req.params === "object") {
      const params = req.params as Record<string, unknown>;
      params["cmd"] = pipe.left;
      params["__pipe"] = { ...pipe.pipe, original: originalCmd };
    }
    try {
      const ctx = execContextOf(_deps, task, req);
      // 通配符展开：`rg -n "daily" backend/*.py` 这类写法在无 shell 环境里是死路。
      // 只读程序 + 引号外 token 才展开，展开结果仍是工作区内相对路径。
      const globbed = expandGlobsInCommand(commandOf(req), ctx.cwd);
      if (req.params !== undefined && typeof req.params === "object") {
        const params = req.params as Record<string, unknown>;
        if (globbed.cmd !== null) params["cmd"] = globbed.cmd;
        if (globbed.unmatched.length > 0) params["__glob_unmatched"] = globbed.unmatched;
        if (globbed.hints.length > 0) params["__glob_hints"] = globbed.hints;
      }
      return { ok: true, ctx };
    } catch (err) {
      if (err instanceof PracticeError) return { ok: false, code: err.code === "workspace_missing" ? "workspace_missing" : "failed", text: err.message };
      throw err;
    }
  },

  validate(_action, req) {
    const cmd = commandOf(req);
    if (cmd === "") return { code: "bad_action", text: "exec 需要 cmd（要跑的命令），例如 {\"cmd\":\"node --test\"}" };
    const unmatched = (req.params as Record<string, unknown> | undefined)?.["__glob_unmatched"];
    if (Array.isArray(unmatched) && unmatched.length > 0) {
    const pats = unmatched.map((p) => String(p)).join("、");
    const hintsRaw = (req.params as Record<string, unknown> | undefined)?.["__glob_hints"];
    const hints = Array.isArray(hintsRaw) ? hintsRaw.map((h) => String(h)) : [];
    return {
      code: "bad_action",
      text:
        `通配符 ${pats} 在工作区里一个文件都没匹配到。这里不经过 shell，通配符是我们自己展开的：` +
        `先 \`ls 目录\` 看真实文件名，或者把模式写宽一点（例如 \`backend/*.py\` 换成 \`backend\` + rg 的 -g '*.py'）。` +
        (hints.length > 0 ? `\n${hints.join("\n")}` : ""),
    };
    }
    if (hasShellSyntaxOutsideQuotes(cmd)) {
      // 光说「不行」模型会换个写法再撞一次。真机上它想的是 `cat x | head`、`rg y | wc -l`。
      // 所以直接给替代写法：一次只跑一条，要看头尾/数行就单独跑。
      // 引号内的 `|`、`;`（正则与 -c 代码）不算 shell 语法，上面那个函数已经放过。
      return {
        code: "bad_action",
        text:
          `这条命令里带了 shell 语法（| & ; < > \` $）：这里不经过 shell，管道/重定向/&& 都不生效，一次只跑一条命令。` +
          `替代写法：看开头用 \`head -n 50 文件\`，看结尾用 \`tail -n 50 文件\`，数行用 \`wc -l 文件\`，` +
          `筛行用 \`rg 模式 文件\` 或 \`grep 模式 文件\`——把管道拆成几条分开跑。`,
      };
    }
    const argv = splitCommand(cmd);
    const program = normalizeProgramName(argv[0] ?? "");
    if (!DEFAULT_EXEC_WHITELIST.includes(program)) {
      return {
        code: "bad_action",
        text: `「${program || cmd}」不在允许的命令名单里。能用的是：${DEFAULT_EXEC_WHITELIST.join(" / ")}。`,
      };
    }
    return null;
  },

  gateInput(action, req, ctx) {
    const cmd = commandOf(req);
    return {
      tool: EXEC_TOOL_NAME,
      action,
      args: { command: cmd, cwd: ctx.cwdRel },
      target: ctx.cwdRel,
      // 补传解析后的绝对根 + 命令里像路径的参数：judge.ts 的凭据检测与
      // scopeOrUnknown 此前看不到工作区证据，写命令恒落 workspace_unknown。
      workspace: ctx.root,
      reversible: false, // 由 judge 按命令本身再细分档
      dataClasses: getDataClasses(),
    };
  },

  subjectParams(_action, req, ctx) {
    return { cmd: commandOf(req), cwd: ctx.cwdRel };
  },

  snapshotTarget() {
    // 一条命令会改哪些文件执行前不可知：不拍快照（同内置 exec 的口径）。
    return null;
  },

  stepArgs(action, req, ctx, extra) {
    // 账本说真话：exec 改动面事前不可知，逐文件快照拍不了（snapshotTarget() 返回 null）；
    // 2026-12-16 起第 2 档改为在手壳里给整个任务工作区拍整目录快照（见 hand.ts），
    // 所以 snapshot 记 workspace（工作区快照），不再是 unavailable_exec。
    const cmd = commandOf(req);
    return {
      action,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      cmd,
      cwd: ctx.cwdRel,
      snapshot: extra.verdict.handling === "snapshot" ? "workspace" : "not_required",
    };
  },

  act(_action, req, ctx): Promise<HandActResult> {
    const cmd = commandOf(req);
    // prepare 里识别出的管道后处理（`cmd | head -n N`）。
    const pipeInfo = (() => {
      const p = req.params as Record<string, unknown> | undefined;
      const raw = p?.["__pipe"];
      if (raw !== null && typeof raw === "object") {
        const r = raw as { op?: string; n?: number; from?: number; to?: number; original?: string };
        if ((r.op === "head" || r.op === "tail" || r.op === "wc" || r.op === "sed") && typeof r.n === "number") {
          return {
            op: r.op as PipeOp,
            n: r.n,
            from: typeof r.from === "number" ? r.from : undefined,
            to: typeof r.to === "number" ? r.to : undefined,
            original: typeof r.original === "string" ? r.original : cmd,
          };
        }
      }
      return null;
    })();
    const argv = splitCommand(cmd);
    const program = argv[0] as string;
    const args = argv.slice(1);
    // 手层最后一道：闸门漏掉时也不让 spawn 读到明文凭据（契约 8）。
    // 内置路径已在 resolveIn 里查过，这里覆盖走 spawn 的 node/python/curl 等。
    try {
      refuseCredentialArgs(args, ctx.cwd);
    } catch (err) {
      return Promise.reject(err);
    }
    // Windows 上没有独立 exe 的只读命令（pwd/ls/head/tail/wc）走内置实现：
    // 直接 spawn 会 ENOENT，模型只看到「程序跑不起来」。
    try {
      const builtin = builtinReadonlyCommand(program, args, ctx.cwd, ctx.cwdRel);
      if (builtin !== null) {
        if (pipeInfo === null) return Promise.resolve(builtin);
        const builtinData =
          builtin.data !== null && typeof builtin.data === "object"
            ? (builtin.data as Record<string, unknown>)
            : {};
        const trimmed = trimByPipe(String(builtinData["stdout"] ?? ""), pipeInfo);
        return Promise.resolve({
          data: { ...builtinData, cmd: pipeInfo.original, stdout: trimmed },
          summary: `$ ${pipeInfo.original}（自动执行 ${cmd} 后截取）\n${trimmed || "(没有输出)"}`,
        });
      }
    } catch (err) {
      return Promise.reject(err instanceof PracticeError ? err : new PracticeError("unexpected", (err as Error).message));
    }
    const rawTimeout = Number(req.params?.["timeout_ms"]);
    const timeout = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(1_000, Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_TIMEOUT_MS),
    );

    return new Promise<HandActResult>((resolvePromise, rejectPromise) => {
      // 用 spawn 而不是 execFile：Windows 上 execFile 的 stdio ["ignore",…] 不生效
      // （2026-11-29 真机：rg 无路径 + 管道 stdin 挂满 120 秒被超时中止；同样的
      // 参数换 spawn + stdin ignore 后 46ms 正常退出）。
      const child = spawn(program, args, {
        cwd: ctx.cwd,
        windowsHide: true,
        // stdin 直接关掉：rg / cat 这类程序发现 stdin 非 TTY 且没给路径时会改读
        // stdin，管道 stdin 就永远等不到 EOF。关掉后这类命令立即以空输入结束；
        // 要搜文件就写明路径。
        stdio: ["ignore", "pipe", "pipe"],
        // 环境里带上 UTF-8，免得中文输出在 Windows 上乱码
        env: { ...process.env, PYTHONIOENCODING: "utf-8", LANG: "en_US.UTF-8" },
      });
      // 2026-12-20：输出超 4MB 后 child.kill()，Windows 上管道读端可能发
      // ECONNRESET/EPIPE 的 'error' 事件；没监听就是 uncaughtException → 网关退出。
      guardChildStreams(child);
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let killedForBuffer = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeout);

      const finish = (exitCode: number | null, failed: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const merged = [stdout, stderr].filter((s) => s !== "").join("\n").trim();
        const clipped =
          merged.length > MAX_OUTPUT_CHARS
            ? `${merged.slice(0, MAX_OUTPUT_CHARS)}\n…（输出太长，只留前 ${MAX_OUTPUT_CHARS} 字符）`
            : merged;
        // 「没找到」不是失败（2026-11-30 真机）：rg/grep 没匹配时退出码 1、没有输出，
        // 这是正常结果。原来按 command_failed 报，模型以为工具坏了，反复换搜索词重试
        // （一条任务里 12 次 exec 失败有 9 次是这种）。
        const searchTool = ["rg", "grep"].includes(normalizeProgramName(program));
        if (failed && searchTool && exitCode === 1 && stderr.trim() === "") {
          const empty = `（没找到匹配：${cmd}）`;
          resolvePromise({
            data: { cmd, cwd: ctx.cwdRel, exit_code: 1, stdout: "" },
            summary: `$ ${cmd}（在 ${ctx.cwdRel}）\n${empty}\n没找到匹配不等于命令出错：这个文件/目录里确实没有这部分内容，换个关键词或换个思路。`,
          });
          return;
        }
        if (failed) {
          const code = timedOut ? "timeout" : killedForBuffer ? "output_too_large" : "command_failed";
          const detail = timedOut
            ? `命令超过 ${timeout} 毫秒没结束，已中止：${cmd}`
            : killedForBuffer
              ? `命令输出超过 4 MB，已中止防止撑爆内存：${cmd}\n把范围缩小（看行段用 sed -n 'A,Bp'，搜索加 -g 过滤）再跑。`
              : `命令退出码 ${exitCode ?? "非零"}：${cmd}\n${clipped || "(没有输出)"}`;
          rejectPromise(new PracticeError(code, detail));
          return;
        }
        resolvePromise({
          data: { cmd: pipeInfo === null ? cmd : pipeInfo.original, cwd: ctx.cwdRel, exit_code: 0, stdout: pipeInfo === null ? clipped : trimByPipe(clipped, pipeInfo) },
          summary:
            pipeInfo === null
              ? `$ ${cmd}（在 ${ctx.cwdRel}）\n${clipped || "(没有输出)"}`
              : `$ ${pipeInfo.original}（自动执行 ${cmd} 后截取）\n${trimByPipe(clipped, pipeInfo) || "(没有输出)"}`,
        });
      };

      // 累积上限：超过 MAX_BUFFER_BYTES 就中止，且**不再往字符串里加**。
      // 2026-12-01 真机：cat 一个超大输出时单个 chunk 就有几百 MB，
      // 旧逻辑先 `stdout += chunk` 再判断，累加那一下就把 Node 的字符串撑爆
      // （`Cannot create a string longer than 0x1fffffe8 characters`），
      // 报成 unexpected 而不是可读的「输出太大」。先判再加就躲开了。
      const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
      const collect = (which: "stdout" | "stderr", chunk: Buffer | string) => {
        const size = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
        const current = which === "stdout" ? stdout : stderr;
        if (current.length + size > MAX_BUFFER_BYTES) {
          killedForBuffer = true;
          child.kill();
          return;
        }
        if (which === "stdout") stdout += chunk;
        else stderr += chunk;
      };
      child.stdout?.on("data", (chunk) => collect("stdout", chunk));
      child.stderr?.on("data", (chunk) => collect("stderr", chunk));
      child.on("error", (error) => {
        // ENOENT：白名单校验过了但机器上没有这个程序
        settled = true;
        clearTimeout(timer);
        rejectPromise(new PracticeError("command_failed", `程序跑不起来（${error.message}）：${cmd}`));
      });
      child.on("close", (code) => {
        finish(code, timedOut || killedForBuffer || code !== 0);
      });
    });
  },

  errorCode(err) {
    return err instanceof PracticeError ? err.code : "unexpected";
  },

  approvalCard(action, req, _ctx, task) {
    const cmd = commandOf(req);
    const raw = (req.params ?? {}) as Record<string, unknown>;
    const why = typeof raw["why"] === "string" ? raw["why"].trim() : "";
    // 事由第一行说人话（工人调用里带的 why；没带就退回任务意图），
    // 命令原文放后面截 200 字做核对（2026-12-09 用户：贴原命令看不懂）。
    const human = why !== "" ? why : `任务：${String(task.intent ?? "").replace(/\s+/g, " ").trim()}`;
    const cmdShow = cmd.length > 200 ? `${cmd.slice(0, 200)}…` : cmd;
    return {
      args: { action, cmd },
      title: `跑命令：${human.slice(0, 60)}`,
      detail: {
        question: `${human}\n命令：${cmdShow}`,
        options: ["同意", "拒绝"],
        detail: `任务：${task.intent}\n命令：${cmd}\n这条命令可能会改文件，执行前没法逐条快照。`,
      },
    };
  },
};

export async function runExecHand(
  deps: HandDeps,
  req: HandRequest,
  overrides?: HandRunOverrides,
): Promise<HandOutcome> {
  return runHandShell(deps, req, execSpec, overrides);
}
