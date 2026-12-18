/**
 * src/gate/low-risk.ts —— 只读、低风险命令的放行策略（2026-12-18 审批卡治理）。
 *
 * 闸门把 `python -c ...` 一律判 4 档（任意代码执行）是安全底线，不能放宽 judgeTier；
 * 但像 `python -c "import datetime; print(datetime.datetime.now())"` 这种纯计算/打印、
 * 不碰文件不联网不执行子进程的命令，每次弹审批卡只是噪音。这里在**手壳的审批策略层**
 * 做严格白名单：只有「单个 python/python3/py -c 内联代码、无 shell 元字符、只 import
 * 安全模块、不含写入/文件/网络/执行/反射字样」才放行，判不出的一律返回 false（继续问人）。
 *
 * 浏览器提交类、handle_dialog、写动作、危险命令都不走这条：它们由闸门先判成
 * deny/human/ask 其它规则，策略层只对 `ask_executable_syntax` 的只读内联代码生效。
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

/** 引号外存在 shell 元字符（管道/重定向/命令替换/多命令/换行）就不算低风险单命令。 */
function hasUnquotedShellMeta(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] as string;
    if (quote !== null) {
      if (c === "\\" && quote === '"') {
        i += 1; // 双引号里的转义字符跳过
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "`" || c === "$" || c === "|" || c === "&" || c === ";" || c === "<" || c === ">" || c === "\n" || c === "\r") {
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
  if (src === "" || src.length > 4000) return false;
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
export function isLowRiskReadOnlyCommand(command: string): boolean {
  const cmd = String(command ?? "").trim();
  if (cmd === "" || hasUnquotedShellMeta(cmd)) return false;
  const argv = splitQuoted(cmd);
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
