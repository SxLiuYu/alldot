/**
 * src/hands/bash.ts —— FreeHand 风格的 bash 手：在工作区里用 `bash -lc` 执行一条完整 shell 命令。
 *
 * 2026-12-15 用户要求：「直接把 freehand 的提示词和 bash 给 charlie，让他自己制造工具」。
 * 与 exec 手的分工：
 * - exec 是不带 shell 的白名单命令手（只读/跑测试，改东西会出卡）；
 * - bash 是完整的 shell（支持管道、重定向、&&、脚本、python/node/自己写的工具），
 *   超时杀整个进程组，输出按 FreeHand 口径保留首尾 / 中间截断。
 *
 * 安全边界不靠这只手自己判：仍然走 runHandShell 的七步（身份→任务→闸门→审批→
 * 写前记账→动手→记结果），judgeTier 把 bash 当 exec 类命令判档（危险词/凭据/
 * 工作区外/敏感数据照旧拦或出卡）；手层再兜一次明文凭据路径拒绝。
 *
 * 与 FreeHand 的差异（如实写在这里）：
 * - 没有可编辑的 transcript 文件，提示词里的「编辑上下文」改成了「重要中间结果写进工作区文件」；
 * - 输出写临时文件，超过 4MB 时只保留首尾各 2MB 并标明完整输出路径（同 FreeHand）；
 * - Windows 上优先用 Git Bash（C:\Program Files\Git\...），避免 spawn 到 WSL 的 bash 桩。
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { commandOf, execContextOf, type ExecContext } from "./exec.ts";
import { guardChildStreams } from "../runtime/child-streams.ts";

import { BASH_TOOL_NAME } from "./tool-names.ts";
export { BASH_TOOL_NAME };

export const BASH_TOOL_DESCRIPTION =
  "在工作区里用 `bash -lc` 执行一条完整的 shell 命令（支持管道、重定向、&&、变量、脚本）。" +
  "返回合并后的 stdout+stderr 和退出码；timeout_s 秒后杀掉整个进程组（默认 120 秒，允许 1~86400）。" +
  "需要写脚本、造工具、跑 python/node、改项目代码时可以直接用；要跑长任务就 `nohup 命令 > 日志 2>&1 &` 后台起，过会儿读日志。" +
  "危险/不可逆/涉凭据的动作仍会被闸门拦下或出请示卡。";

export const BASH_TOOL_PARAMETERS = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "要执行的 bash 命令（整条 shell 命令，例如 `mkdir -p tools && cat > tools/x.py <<'EOF' ... EOF && python tools/x.py`）。",
    },
    timeout_s: {
      type: "integer",
      description: "超时秒数，1~86400，默认 120；超时会杀掉整个进程组。",
    },
    why: {
      type: "string",
      description: "这条命令干什么，一句中文（审批卡展示用；会改东西的命令建议填）。",
    },
    cwd: { type: "string", description: "工作区内的相对路径，默认 `.`。" },
  },
  required: ["command"],
} as const;

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 86_400;
/** FreeHand 的 tool_output_max_chars 默认 40000；壳的 HAND_TEXT_LIMIT 还会再钳到 20000。 */
const MAX_OUTPUT_CHARS = 40_000;
const MAX_FILE_BYTES = 4_000_000;
const KEEP_HALF_BYTES = 2_000_000;

/**
 * 手层最后一道：明文凭据与 dot 用户数据不许通过 bash 读/改（闸门 0c/1a 已有同规则，
 * 但 shell 文本不像 exec 那样按 argv 拆，这里按整条命令再扫一遍）。
 */
const CREDENTIAL_COMMAND_RE =
  /\.allbot\/(?:dot\/(?:bridge-token|gateway-token|email\.json|memory\.jsonl)|allbot\.json)|\.allbot\/dot\/(?:ledger|snapshots)\//i;

function bashShell(): string {
  const override = process.env["DOT_BASH_BIN"];
  if (override !== undefined && override.trim() !== "") return override.trim();
  if (process.platform === "win32") {
    // 候选路径从环境变量拼，不写死本机绝对路径（CONTRIBUTING 第 42 条）；DOT_BASH_BIN 可覆盖。
    const roots = [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"]].filter(
      (r): r is string => r !== undefined && r.trim() !== "",
    );
    for (const root of roots) {
      for (const candidate of [join(root, "Git", "bin", "bash.exe"), join(root, "Git", "usr", "bin", "bash.exe")]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return "bash";
}

function parseTimeout(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_TIMEOUT_S;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new PracticeError("bad_action", `timeout_s 必须是秒数，收到 ${JSON.stringify(raw).slice(0, 80)}`);
  if (!Number.isInteger(n) || n < 1 || n > MAX_TIMEOUT_S) {
    throw new PracticeError("bad_action", `timeout_s 必须是 1~${MAX_TIMEOUT_S} 的整数秒，收到 ${String(raw).slice(0, 80)}`);
  }
  return n;
}

/** 同 FreeHand：保留首尾、中间截掉，并指出完整输出文件。 */
function truncateMiddle(text: string, limit: number, fullPath: string | null): string {
  if (limit <= 0 || text.length <= limit) return text;
  const head = Math.floor(limit / 2);
  const tail = limit - head;
  const removed = text.length - head - tail;
  const where = fullPath !== null ? `; full output: ${fullPath}` : "";
  return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(-tail)}`;
}

function killProcessGroup(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, stdio: "ignore" });
    } catch {
      // 下面再兜一次 child.kill
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // 已经退出
    }
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // 已经退出
    }
  }
}

function readBashOutput(outfile: string): string {
  const size = statSync(outfile).size;
  if (size <= MAX_FILE_BYTES) return readFileSync(outfile, "utf8");
  const fd = openSync(outfile, "r");
  try {
    const head = Buffer.alloc(KEEP_HALF_BYTES);
    const headRead = readSync(fd, head, 0, head.length, 0);
    const tail = Buffer.alloc(KEEP_HALF_BYTES);
    const tailStart = Math.max(0, size - KEEP_HALF_BYTES);
    const tailRead = readSync(fd, tail, 0, tail.length, tailStart);
    const omitted = size - headRead - tailRead;
    return (
      head.subarray(0, headRead).toString("utf8") +
      `\n…[${omitted} bytes omitted here; full output: ${outfile}]…\n` +
      tail.subarray(0, tailRead).toString("utf8")
    );
  } finally {
    closeSync(fd);
  }
}

function trimTrailingNewlines(text: string): string {
  return text.replace(/\n+$/g, "");
}

function ensureWorkspaceDir(cwd: string, cwdRel: string): void {
  try {
    mkdirSync(cwd, { recursive: true });
  } catch (err) {
    throw new PracticeError("failed", `建不了工作区目录（${cwdRel}）：${(err as Error).message}`);
  }
}

const bashSpec: HandSpec<ExecContext> = {
  toolName: BASH_TOOL_NAME,
  normalize: (req) => {
    if (req.action === undefined || req.action === null || req.action === "" || req.action === "run" || req.action === "bash") {
      return "run";
    }
    return null;
  },
  badActionText: "bash 只支持 action=run（可以直接不传 action）",

  prepare(_deps, task, _action, req) {
    try {
      const ctx = execContextOf(_deps, task, req);
      ensureWorkspaceDir(ctx.cwd, ctx.cwdRel);
      return { ok: true, ctx };
    } catch (err) {
      if (err instanceof PracticeError) return { ok: false, code: err.code === "workspace_missing" ? "workspace_missing" : "failed", text: err.message };
      throw err;
    }
  },

  validate(action, req) {
    const cmd = commandOf(req);
    if (cmd === "") return { code: "bad_action", text: "bash 需要 command（要执行的 shell 命令）" };
    if (CREDENTIAL_COMMAND_RE.test(cmd.replace(/\\/g, "/"))) {
      return {
        code: "bad_action",
        text: "命令里涉及 dot 的明文凭据/令牌或用户数据（.allbot/dot 下的 bridge-token、gateway-token、email.json、memory.jsonl、ledger、allbot.json）：bash 不许读写这些文件。",
      };
    }
    try {
      parseTimeout((req.params ?? {})["timeout_s"]);
    } catch (err) {
      return { code: "bad_action", text: (err as Error).message };
    }
    return null;
  },

  gateInput(action, req, ctx) {
    const cmd = commandOf(req);
    return {
      tool: BASH_TOOL_NAME,
      action,
      command: cmd,
      args: { command: cmd, cwd: ctx.cwdRel },
      target: ctx.cwdRel,
      workspace: ctx.root,
      reversible: false,
      dataClasses: getDataClasses(),
    };
  },

  subjectParams(_action, req, ctx) {
    return { command: commandOf(req), cwd: ctx.cwdRel };
  },

  snapshotTarget() {
    return null;
  },

  stepArgs(action, req, ctx, extra) {
    return {
      action,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      command: commandOf(req),
      cwd: ctx.cwdRel,
      timeout_s: parseTimeout((req.params ?? {})["timeout_s"]),
      // 2026-12-16 起第 2 档由手壳给整个工作区拍整目录快照（见 hand.ts），记 workspace。
      snapshot: extra.verdict.handling === "snapshot" ? "workspace" : "not_required",
    };
  },

  act(_action, req, ctx): Promise<HandActResult> {
    const cmd = commandOf(req);
    let timeout: number;
    try {
      timeout = parseTimeout((req.params ?? {})["timeout_s"]);
    } catch (err) {
      return Promise.reject(err);
    }
    const shell = bashShell();
    const outfile = join(tmpdir(), `dot-bash-${process.pid}-${randomUUID()}.log`);
    const fd = openSync(outfile, "w");
    writeSync(fd, `$ ${cmd}\n`);
    const started = Date.now();
    return new Promise<HandActResult>((resolvePromise, rejectPromise) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(shell, ["-lc", cmd], {
          cwd: ctx.cwd,
          windowsHide: true,
          stdio: ["ignore", fd, fd],
          detached: process.platform !== "win32",
          env: { ...process.env, PYTHONIOENCODING: "utf-8", LANG: "en_US.UTF-8", DOT_BASH: "1" },
        });
      } catch (err) {
        closeSync(fd);
        try { unlinkSync(outfile); } catch { /* ignore */ }
        rejectPromise(new PracticeError("command_failed", `bash 起不来（${(err as Error).message}）：${cmd}`));
        return;
      }
      closeSync(fd);
      // stdio 走文件描述符，但子进程对象仍可能带管道流（超时杀进程组后发 ECONNRESET/EPIPE）；
      // 挂上监听，别让流错误变成未捕获异常（2026-12-20）。
      guardChildStreams(child);
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child);
      }, timeout * 1000);

      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { unlinkSync(outfile); } catch { /* ignore */ }
        rejectPromise(new PracticeError("command_failed", `bash 跑不起来（${error.message}）：${cmd}`));
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const dur = (Date.now() - started) / 1000;
        let raw: string;
        let size: number;
        try {
          raw = readBashOutput(outfile);
          size = statSync(outfile).size;
        } catch (err) {
          try { unlinkSync(outfile); } catch { /* ignore */ }
          rejectPromise(new PracticeError("unexpected", `读 bash 输出失败：${(err as Error).message}`));
          return;
        }
        const prefix = `$ ${cmd}\n`;
        if (raw.startsWith(prefix)) raw = raw.slice(prefix.length);
        const shown = truncateMiddle(raw, MAX_OUTPUT_CHARS, size > MAX_FILE_BYTES ? outfile : null);
        if (size <= MAX_FILE_BYTES) {
          try { unlinkSync(outfile); } catch { /* ignore */ }
        }
        const tail = timedOut
          ? `[killed after ${timeout}s timeout]`
          : `[exit ${code ?? -1}, ${dur.toFixed(1)}s]`;
        const summary = `${trimTrailingNewlines(shown)}\n${tail}`.trim();
        resolvePromise({
          data: {
            cmd,
            cwd: ctx.cwdRel,
            exit_code: code ?? -1,
            killed: timedOut,
            duration_s: Number(dur.toFixed(1)),
            stdout: shown,
          },
          summary,
        });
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
    const human = why !== "" ? why : `任务：${String(task.intent ?? "").replace(/\s+/g, " ").trim()}`;
    const cmdShow = cmd.length > 200 ? `${cmd.slice(0, 200)}…` : cmd;
    return {
      args: { action, command: cmd },
      title: `跑 bash：${human.slice(0, 60)}`,
      detail: {
        question: `${human}\n命令：${cmdShow}`,
        options: ["同意", "拒绝"],
        detail: `任务：${task.intent}\n命令：${cmd}\n这条命令用 bash -lc 执行，可能改文件或装东西，执行前没法逐条快照。`,
      },
    };
  },
};

export async function runBashHand(
  deps: HandDeps,
  req: HandRequest,
  overrides?: HandRunOverrides,
): Promise<HandOutcome> {
  return runHandShell(deps, req, bashSpec, overrides);
}
