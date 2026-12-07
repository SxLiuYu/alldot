/**
 * src/gate/exec.ts —— 命令判定（方案 6.3 / B.9）。
 *
 * 核心口径（B.9 原文）：「程序名在白名单但参数含执行性语法（-c、--eval、
 * -Command、管道、重定向、&&、反引号等）→ 4 问，问不清拒（白名单程序名
 * 不等于安全：python -c 就是任意执行）」。
 * 解析不是安全边界（R10），判不清一律 4 档并带 refuseIfUnclear=true。
 */

import { DEFAULT_EXEC_WHITELIST, normalizeProgramName } from "./policy.ts";
import type { ExecVerdict } from "./types.ts";

/** 由调用方覆盖白名单时的入参。 */
export interface ExecOptions {
  whitelist?: readonly string[];
  /** 默认名单见 policy.DEFAULT_EXEC_WHITELIST。 */
  defaultWhitelist?: readonly string[];
}

/** 单纯用名字查白名单，供 judgeTier 复用。 */
export function isWhitelistedProgram(program: string, options: ExecOptions = {}): boolean {
  const list = options.whitelist ?? options.defaultWhitelist ?? DEFAULT_EXEC_WHITELIST;
  const norm = normalizeProgramName(program);
  return norm !== "" && list.some((item) => normalizeProgramName(item) === norm);
}

/**
 * 极简命令行分词：只用于识别程序名与参数形态，不用于执行。
 * 引号内的空白不拆；shell 元字符（|、&&、;、反引号、重定向）在扫描时记录，
 * 不尝试解释其语义——判不清就 4 档。
 */
export function tokenizeCommand(command: string): { tokens: string[]; markers: string[] } {
  const markers: string[] = [];
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let pendingDollar = false;

  const push = (): void => {
    if (cur !== "") {
      tokens.push(cur);
      cur = "";
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const c = command[i] as string;

    if (pendingDollar) {
      pendingDollar = false;
      if (c === "(" || c === "{") {
        markers.push(c === "(" ? "$()" : "${}");
        // 括号内容一并收进当前 token，避免把里面的程序名当命令名。
        cur += "$" + c;
        continue;
      }
      cur += "$" + c;
      continue;
    }
    if (c === "$") {
      pendingDollar = true;
      continue;
    }

    if (quote !== null) {
      if (c === quote) {
        quote = null;
      } else {
        if (c === "`") markers.push("backtick");
        cur += c;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      cur += c;
      continue;
    }
    if (c === "`") {
      markers.push("backtick");
      cur += c;
      continue;
    }
    if (c === "|") {
      markers.push(command[i + 1] === "|" ? "||" : "|");
      if (command[i + 1] === "|") i += 1;
      push();
      continue;
    }
    if (c === "&") {
      if (command[i + 1] === "&") {
        markers.push("&&");
        i += 1;
      } else {
        markers.push("&");
      }
      push();
      continue;
    }
    if (c === ";") {
      markers.push(";");
      push();
      continue;
    }
    if (c === ">" || c === "<") {
      markers.push(c === ">" ? ">" : "<");
      if (command[i + 1] === c || (c === ">" && command[i + 1] === "|")) i += 1;
      push();
      continue;
    }
    if (c === "\n" || c === "\r") {
      markers.push("newline");
      push();
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    cur += c;
  }
  push();
  return { tokens, markers };
}

/** 只读程序/子命令：B.9「只读 → 1」。 */
const READONLY_PROGRAMS = new Set(["cat", "ls", "rg", "grep", "find", "pwd", "echo", "head", "tail", "wc"]);
// git remote 不进只读集合：remote add/set-url/remove 是写操作，查询形态
// （remote -v / --verbose / get-url / show）在 gitVerdict 里按只读放行。
const GIT_READONLY_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "ls-files", "branch", "rev-parse"]);

/**
 * git 真子命令的位置：跳过程序名与全局选项及其取值（-C path、-c name=value、
 * --git-dir[=| ]、--work-tree、--namespace、--exec-path、--no-pager、--bare）。
 * judge 与 exec 共用这一处，保证同一条命令解析出同一个子命令。
 * 找不到（只有全局选项、或全是 flag）时 sub=""、index=-1。
 */
export function gitSubcommandOf(argv: readonly string[]): { sub: string; index: number } {
  /** 需要吃掉下一个 token 的全局选项（含 --opt=value 形态时不再吃值）。 */
  const takesValue = new Set(["--git-dir", "--work-tree", "--namespace", "--exec-path"]);
  // argv 可能带程序名（["git","status"]），也可能不带（execArgVerdict 从命令行
  // 字符串解析时 argv[0] 已经是子命令）。两种形态都要能解析。
  let i = argv.length > 0 && String(argv[0] ?? "").toLowerCase() === "git" ? 1 : 0;
  while (i < argv.length) {
    const token = String(argv[i] ?? "");
    if (token === "") {
      i += 1;
      continue;
    }
    if (!token.startsWith("-")) return { sub: token.toLowerCase(), index: i };
    // 带值的全局选项：-C <path> / -c <name=value> / --git-dir=<path> 等。
    // 短选项允许紧贴写法（-Cpath、-cfoo=bar）；长选项只允许 = 或下一个 token。
    if (token === "-C" || token === "-c") {
      i += 2;
      continue;
    }
    if (/^-[Cc].+/.test(token)) {
      i += 1;
      continue;
    }
    const bare = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (takesValue.has(bare)) {
      i += token.includes("=") ? 1 : 2;
      continue;
    }
    // 其余全局 flag（--no-pager、--bare 等）与未知 flag 都不吃值；
    // 真子命令不带前导 -，继续往后找。
    i += 1;
  }
  return { sub: "", index: -1 };
}
/**
 * 参数怎么写都执行不了代码的只读程序（rg 的 --pre 例外，见 rgPreFlag；find 例外，
 * 它的 -exec 能跑任意命令，所以不进这份名单，维持原判定路径）。
 * 2026-11-30 真机 dogfooding：`rg -n -C 10 "智能审批" page.html` 的 -C 被当成
 * python -C 一类的执行性参数弹成 4 档卡——这些程序的普通旗标没有执行面，不该问。
 */
const READONLY_STRICT_PROGRAMS = new Set(["cat", "ls", "rg", "grep", "pwd", "echo", "head", "tail", "wc", "sed"]);

/** 参数形态判定：-c / --eval / -e / -Command 等等于任意执行。 */
export function executableArgMarkers(argv: readonly string[], program?: string): string[] {
  const out: string[] = [];
  // 程序感知（2026-12-02 复审）：-r/--require/--import/--loader/--experimental-loader
  // 能在启动时加载并执行任意代码（node -r ./payload.js app.js 即任意执行，已实测）；
  // python -m <module> 按模块名执行包内代码。这些必须同 python -c 一样判 4 档。
  // 作用域限定：-r 只给 node 系、-m 只给 python 系，否则 git commit -m / tsc -m /
  // ls -r / grep -r 这类普通旗标会被误伤成 4 档。
  const norm = program !== undefined ? normalizeProgramName(program) : "";
  const nodeLike = norm === "node" || norm === "nodejs" || norm === "deno" || norm === "bun";
  const pythonLike = norm === "python" || norm === "python3";
  for (const raw of argv) {
    const v = String(raw ?? "");
    // 去掉引号和前导横线，抓住 python -c、-e、node --eval、pwsh -Command 这些写法。
    const bare = v.replace(/^["']|["']$/g, "").replace(/^[-/]+/, "").toLowerCase();
    if (/^(c|command|eval|e|exec|execute|p|profile)$/.test(bare)) {
      // 保留调用方写法（-c / -Command / --eval），请示卡原文照用。
      const clean = v.replace(/^["']|["']$/g, "");
      out.push(clean.startsWith("--") ? `--${clean.slice(2)}` : clean.startsWith("-") ? clean : `-${clean}`);
      continue;
    }
    // 短旗标限定作用域：-r 只给 node/deno/bun（require 加载代码），-m 只给 python（模块执行）。
    if (/^r$/.test(bare) && nodeLike) {
      out.push(v);
      continue;
    }
    if (/^m$/.test(bare) && pythonLike) {
      out.push(v);
      continue;
    }
    // 长形式：--eval/--command/--exec/--execute/--inline/--script 全局；
    // --require/--import/--loader/--experimental-loader 也全局（都能加载并执行任意代码）。
    // 注意别加 --print：eslint --print-config 这类只读用法会被误伤成 4 档（实测）。
    if (/^-+(eval|command|exec|execute|inline|script|require|import|loader|experimental-loader)/.test(v.toLowerCase())) {
      out.push(v);
    }
    // node 系测试运行器：--test / --test-only / --test-name-pattern / --test-reporter /
    // --experimental-test-* 会加载并执行测试文件里的任意代码，等同执行面。
    // 2026-12-04 回归：gateInput 补了 workspace 后，node --test 原先靠「工作区未知」
    // 被 scopeOrUnknown 抬到 4 档，现在工作区能确认就掉回 2 档放行；这里显式判 4 档。
    if (nodeLike && /^-+(test|test-only|test-name-pattern|test-reporter|experimental-test)/.test(v.toLowerCase())) {
      out.push(v);
    }
    // data: URL 识别限定在 node 系内：node 能直接执行 `node data:text/javascript,...`。
    if (nodeLike && /^data:/i.test(v)) {
      out.push(v);
    }
  }
  return [...new Set(out)];
}

/**
 * execArgVerdict(program, args)：参数可以是 argv 数组，也可以是整条命令行。
 * 调用方传进来的第二个参数可能为数组或字符串；工具用途内部再包一层对象。
 */
export function execArgVerdict(
  programInput: string,
  args: readonly string[] | string | unknown = [],
  options: ExecOptions = {},
): ExecVerdict {
  let command = "";
  let argv: string[] = [];
  let program = String(programInput ?? "").trim();

  if (typeof args === "string") {
    command = args;
  } else if (Array.isArray(args)) {
    argv = args.map((x) => String(x));
  } else if (args !== null && typeof args === "object") {
    const obj = args as Record<string, unknown>;
    if (typeof obj["command"] === "string") command = obj["command"];
    if (Array.isArray(obj["argv"])) argv = (obj["argv"] as unknown[]).map((x) => String(x));
    if (typeof obj["args"] === "string") argv.push(obj["args"]);
  }

  let shellMarkers: string[] = [];
  if (command !== "") {
    const parsed = tokenizeCommand(command);
    shellMarkers = parsed.markers;
    if (program === "" && parsed.tokens.length > 0) program = parsed.tokens[0] as string;
    argv = [...argv, ...parsed.tokens.slice(program === (parsed.tokens[0] as string) && program !== "" ? 1 : 0)];
  }
  const norm = normalizeProgramName(program);
  const execMarkers = executableArgMarkers(argv, norm);

  const inWhitelist = isWhitelistedProgram(program, options);
  // rg 的 --pre / --pre-glob 会真的起一个预处理进程，等于任意执行；其余旗标改不了这一点。
  const rgPreFlag = norm === "rg" && argv.some((a) => /^--pre(-glob)?\b/.test(String(a)));
  const gitConfigInjection = norm === "git" && argv.some((a) => /^-c$/.test(String(a)) || /^-c.+/.test(String(a)));
  const gitSubInfo = norm === "git" ? gitSubcommandOf(argv) : { sub: "", index: -1 };
  const gitSub = gitSubInfo.sub;
  const gitReadonly = gitSub !== "" && GIT_READONLY_SUBCOMMANDS.has(gitSub);
  // git remote 的查询形态（裸 remote、-v/--verbose、get-url、show）只读；写形态
  // （add/set-url/remove/rename/prune）由 judge 的 gitVerdict 按 2 档 git_local 处理。
  const gitRemoteTail = argv.slice(gitSubInfo.index + 1).map((a) => String(a ?? "").toLowerCase());
  const gitRemoteQuery =
    gitSub === "remote" &&
    gitSubInfo.index >= 0 &&
    (gitRemoteTail.every((t) => t === "" || t === "-v" || t === "--verbose") ||
      ((gitRemoteTail[0] === "get-url" || gitRemoteTail[0] === "show") &&
        gitRemoteTail.slice(1).filter((t) => t !== "").length === 1));
  // 只读程序 + 整条命令没有 shell 级管道/重定向/命令替换 → 参数旗标不构成执行面，1 档。
  // -c 能注入 core.fsmonitor 等外部命令（即任意执行），必须从只读快路径里排除。
  const readonlyFastPath =
    !rgPreFlag &&
    !gitConfigInjection &&
    shellMarkers.length === 0 &&
    inWhitelist &&
    (READONLY_STRICT_PROGRAMS.has(norm) || gitReadonly || gitRemoteQuery);
  const markers = [...shellMarkers, ...execMarkers];
  const executableSyntax = rgPreFlag || (!readonlyFastPath && markers.length > 0);
  const refuseIfUnclear = executableSyntax || !inWhitelist;

  if (readonlyFastPath) {
    return {
      program: norm,
      inWhitelist,
      executableSyntax: false,
      markers: [...new Set(markers)],
      tier: 1,
      decision: "allow_readonly",
      reason: `程序 ${norm} 是只读查询类且命令无管道/重定向/命令替换，参数旗标不构成执行面，放行并记账`,
      refuseIfUnclear: false,
      argv,
    };
  }

  let tier: 1 | 2 | 4 = 4;
  let decision: ExecVerdict["decision"] = "ask_non_whitelist";
  let reason = "";

  if (executableSyntax) {
    tier = 4;
    decision = "ask_executable_syntax";
    reason = `命令含执行性语法（${markers.join(", ")}），白名单程序名也不等于安全，问不清就拒`;
  } else if (!inWhitelist) {
    tier = 4;
    decision = "ask_non_whitelist";
    reason = `程序 ${norm || "(空)"} 不在命令白名单，每次问`;
  } else if (
    READONLY_PROGRAMS.has(norm) ||
    gitReadonly ||
    gitRemoteQuery ||
    argv.some((a) => a === "-h" || a === "--help" || a === "--version" || a === "-v")
  ) {
    tier = 1;
    decision = "allow_readonly";
    reason = `程序 ${norm} 在白名单且为只读查询（帮助/版本/git status 一类），放行并记账`;
  } else {
    tier = 2;
    decision = "allow_workspace_write";
    reason = `程序 ${norm} 在白名单且参数无执行性语法，按工作区内写放行（命令改动面事前不可知，只记账不快照）`;
  }

  return {
    program: norm,
    inWhitelist,
    executableSyntax,
    markers: [...new Set(markers)],
    tier,
    decision,
    reason,
    refuseIfUnclear,
    argv,
  };
}
