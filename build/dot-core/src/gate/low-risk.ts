/**
 * src/gate/low-risk.ts —— 只读、低风险命令的放行策略（2026-12-18 审批卡治理）。
 *
 * 闸门把 `python -c ...`、非白名单程序（如 date）一律判 4 档是安全底线，不能放宽 judgeTier；
 * 但像 `python -c "import datetime; print(datetime.datetime.now())"`、`echo hi`、`date`、`pwd`
 * 这种纯计算/打印、不碰文件不联网不执行子进程的命令，每次弹审批卡只是噪音。这里在**手壳的
 * 审批策略层**做严格白名单：只认下面这几类无副作用形态，判不出的一律返回 false（继续问人）。
 *
 * 绝不放过：写入/重定向/管道/命令替换/多命令/换行、删文件、网络请求、执行外部脚本。
 * 浏览器提交类、handle_dialog、写动作、危险命令都不走这条：它们由闸门先判成
 * deny/human/ask 其它规则，策略层只对 4 档 ask 生效。
 */

import { normalizeProgramName } from "./policy.ts";

/** 允许出现在只读内联代码里的模块（纯计算/时间/格式化，无文件/网络/进程面）。 */
const SAFE_PY_MODULES = new Set([
  "datetime",
  "time",
  "math",
  "json",
  "calendar",
  "decimal",
  "statistics",
  "re",
  "string",
  "collections",
  "itertools",
  "functools",
  "operator",
  "unicodedata",
  "textwrap",
  "zoneinfo",
]);

const PYTHON_PROGRAMS = new Set(["python", "python3", "py"]);

/** 只读、无副作用、参数不收路径也不会写东西的简单命令。 */
const SAFE_COMMANDS = new Set(["echo", "printf", "date", "pwd", "whoami", "uname", "ls"]);

const MAX_COMMAND_CHARS = 4000;

/**
 * 引号外存在 shell 元字符，或双引号里存在会展开的 $ / 反引号（命令替换），就不算低风险单命令。
 * 单引号里的内容 shell 不展开，放行；引号没闭合判不清按不安全处理。
 */
function hasUnquotedShellMeta(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] as string;
    if (quote !== null) {
      if (c === "\\" && quote === '"') {
        i += 1; // 双引号里的转义字符跳过
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      // 双引号里 $(...) / `${...}` / 反引号仍会被 shell 展开执行。
      if (quote === '"' && (c === "$" || c === "`")) return true;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (
      c === "`" ||
      c === "$" ||
      c === "|" ||
      c === "&" ||
      c === ";" ||
      c === "<" ||
      c === ">" ||
      c === "(" ||
      c === ")" ||
      c === "\n" ||
      c === "\r"
    ) {
      return true;
    }
  }
  // 引号没闭合：判不清，按不安全处理。
  return quote !== null;
}

/** 按空白拆 argv，支持单/双引号（引号内空白不拆、引号不留在 token 里）。 */
function splitQuoted(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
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

function importRoots(code: string): string[] | null {
  const roots: string[] = [];
  const re = /\b(?:import|from)\s+([^;\n]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const stmt = (match[1] ?? "").trim();
    if (stmt === "") return null;
    if (match[0].startsWith("from")) {
      const mod = (stmt.split(/\s+/)[0] ?? "").trim();
      if (mod === "") return null;
      roots.push(mod.split(".")[0] ?? mod);
    } else {
      for (const part of stmt.split(",")) {
        const mod = (part.trim().split(/\s+/)[0] ?? "").trim();
        if (mod === "") return null;
        roots.push(mod.split(".")[0] ?? mod);
      }
    }
  }
  // 有 import 字样却没被上面的模式吃掉（例如动态写法），判不清。
  if (/\bimport\b/.test(code) && roots.length === 0) return null;
  return roots;
}

const DANGEROUS_CODE_RE = new RegExp(
  [
    // dunder / 动态反射 / 加载执行
    "__",
    String.raw`\b(?:open|eval|exec|compile|input|breakpoint|help|getattr|setattr|delattr|globals|locals|vars|dir|memoryview|bytearray)\b`,
    // 文件与目录写入/删除
    String.raw`\b(?:write|writelines|remove|unlink|rmdir|mkdir|makedirs|rename|replace|chmod|chown|touch|symlink|link)\b`,
    // 子进程/信号/网络/序列化落盘
    String.raw`\b(?:system|popen|spawn|spawnv|spawnl|fork|execv|execve|kill|terminate|dump|load|read_text|write_text|read_bytes|write_bytes|socket|connect|urlopen|request|putenv|setenv|chdir|exit|quit)\b`,
  ].join("|"),
  "i",
);

/** 代码是否属于严格只读白名单（纯计算/打印/读时间）。false 一律交回审批。 */
export function isSafeInlinePython(code: string): boolean {
  const src = code.trim();
  if (src === "" || src.length > MAX_COMMAND_CHARS) return false;
  if (/\b(?:lambda|class|global|nonlocal|del|async|await|yield|raise|with)\b/.test(src)) return false;
  const roots = importRoots(src);
  if (roots === null) return false;
  for (const root of roots) {
    if (!SAFE_PY_MODULES.has(root)) return false;
  }
  if (DANGEROUS_CODE_RE.test(src)) return false;
  return true;
}

/** 整条命令是否是严格只读低风险的 `python -c <纯计算代码>`。 */
function isSafeInlinePythonCommand(argv: readonly string[]): boolean {
  if (argv.length < 3) return false;
  const program = normalizeProgramName(argv[0] ?? "");
  if (!PYTHON_PROGRAMS.has(program)) return false;
  let i = 1;
  if (program === "py" && /^-\d+(?:\.\d+)?$/.test(argv[i] ?? "")) i += 1;
  if (argv[i] !== "-c") return false;
  const code = argv[i + 1];
  if (code === undefined) return false;
  // 不允许在代码后再带脚本/参数：形状必须完整认得出。
  if (i + 2 < argv.length) return false;
  return isSafeInlinePython(code);
}

/** date 只放行显示时间：无参 / 格式串（+...）/ 只读旗标；改系统时间（-s、位置参数）一律拒。 */
function dateArgsSafe(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  let needsValue = false;
  for (const raw of args) {
    const arg = String(raw ?? "");
    if (needsValue) {
      needsValue = false;
      if (arg === "") return false;
      continue;
    }
    if (arg.startsWith("+")) continue;
    if (arg === "-s" || arg.startsWith("-s") || arg.startsWith("--set")) return false;
    if (arg === "-f" || arg.startsWith("--file")) return false;
    if (arg === "-d" || arg === "--date") {
      needsValue = true;
      continue;
    }
    if (arg.startsWith("--date=") || /^-d.+/.test(arg)) continue;
    if (/^-(?:u|R|I.*)$/.test(arg) || /^--(?:utc|rfc-email|rfc-2822|iso-8601)(?:=.*)?$/.test(arg)) continue;
    return false;
  }
  return !needsValue;
}

function isSafeSimpleCommand(program: string, args: readonly string[]): boolean {
  if (!SAFE_COMMANDS.has(program)) return false;
  if (program === "echo" || program === "printf") return true;
  if (program === "date") return dateArgsSafe(args);
  if (program === "pwd") {
    return args.every((a) => ["-L", "-P", "--logical", "--physical"].includes(String(a)));
  }
  if (program === "whoami") return args.length === 0;
  if (program === "uname") {
    return args.every((a) => /^-[a-zA-Z]+$/.test(String(a)) || /^--[a-z-]+$/.test(String(a)));
  }
  if (program === "ls") {
    // ls 只读；shell 元字符/命令替换已在 hasUnquotedShellMeta 里挡掉。
    // 只认旗标与路径/通配符参数，不接受会改变行为的 --color=always 之外的写法。
    return args.every((a) => {
      const token = String(a ?? "");
      if (token === "") return false;
      if (token.startsWith("--color=")) return true;
      if (token.startsWith("-")) return /^-[a-zA-Z@#0-9]+$/.test(token);
      return true;
    });
  }
  return false;
}

/**
 * 复合只读 shell（2026-12-25）：`ls ... | head; echo ---; ls ...` 这类整条由
 * 只读程序拼起来、没有写操作的命令，逐段判只读后放行；读文件内容的程序
 * （cat/sed/rg 等）不进这份名单，维持原判 4 档。
 */
const SHELL_PIPE_PROGRAMS = new Set(["ls", "echo", "head", "tail", "wc", "pwd", "printf"]);
/** 只认重定向到 /dev/null、NUL 和 fd 复制（2>&1）。 */
const SHELL_REDIRECT_RE = /\d*>\s*(?:\/dev\/null|nul)\b|\d*>&\d+/gi;

/** 分隔符长度（1 或 2）；不是分隔符 0；单独 `&`（后台运行）返回 -1。 */
function shellSeparatorLength(command: string, i: number): number {
  const c = command[i] as string;
  if (c === "\n" || c === "\r" || c === ";") return 1;
  if (c === "|") return command[i + 1] === "|" ? 2 : 1;
  if (c === "&") return command[i + 1] === "&" ? 2 : -1;
  return 0;
}

/** 按引号外的 ; && || | 换行拆段；命令替换/反引号/后台运行返回 null。 */
function splitShellSegments(command: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] as string;
    if (quote === null && (c === '"' || c === "'")) {
      quote = c;
      continue;
    }
    if (quote !== null) {
      if (c === quote) quote = null;
      else cur += c;
      continue;
    }
    const sep = shellSeparatorLength(command, i);
    if (sep < 0) return null;
    if (sep > 0) {
      out.push(cur);
      cur = "";
      i += sep - 1;
      continue;
    }
    cur += c;
  }
  if (quote !== null) return null;
  out.push(cur);
  return out;
}

/** 单段转词：只认只读程序，剥掉允许的重定向；还有 < > 就当写操作拒。 */
function tokenizeReadOnlySegment(segment: string): string[] | null {
  if (segment.includes("`") || segment.includes("$(")) return null;
  const cleaned = segment.replace(SHELL_REDIRECT_RE, " ");
  if (cleaned.includes("<") || cleaned.includes(">")) return null;
  const tokens = splitQuoted(cleaned);
  if (tokens.length === 0) return null;
  const program = normalizeProgramName(tokens[0] ?? "");
  return SHELL_PIPE_PROGRAMS.has(program) ? tokens : null;
}

/** 整条复合 shell 是否只由只读程序组成且没有写操作。 */
export function isReadOnlyShellPipeline(command: string): boolean {
  const text = String(command ?? "").trim();
  if (text === "" || text.length > MAX_COMMAND_CHARS) return false;
  const segments = splitShellSegments(text);
  if (segments === null) return false;
  return segments.every((seg) => {
    const tokens = tokenizeReadOnlySegment(seg);
    return tokens !== null && tokens.slice(1).every((t) => !t.includes("`") && !t.includes("$("));
  });
}

function isLowRiskSingleCommand(cmd: string): boolean {
  if (hasUnquotedShellMeta(cmd)) return false;
  const argv = splitQuoted(cmd);
  if (argv.length === 0) return false;
  const program = normalizeProgramName(argv[0] ?? "");
  if (PYTHON_PROGRAMS.has(program)) return isSafeInlinePythonCommand(argv);
  return isSafeSimpleCommand(program, argv.slice(1));
}

/** 整条命令是否是严格只读低风险的纯计算/打印命令。 */
export function isLowRiskReadOnlyCommand(command: string): boolean {
  const cmd = String(command ?? "").trim();
  if (cmd === "" || cmd.length > MAX_COMMAND_CHARS) return false;
  return isReadOnlyShellPipeline(cmd) || isLowRiskSingleCommand(cmd);
}

/** 放行事实：结果消息里可以原样列一行，说明哪条命令被自动放行了。 */
export function lowRiskAllowLine(command: string): string {
  return `已自动放行：${String(command ?? "").trim().slice(0, 200)}`;
}
