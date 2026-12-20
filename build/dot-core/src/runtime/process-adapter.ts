/** 受控命令执行适配器：只执行已经由闸门放行的验收/开发命令。 */

import { spawn, spawnSync } from "node:child_process";
import type { AdapterRequest, AdapterResult, ExecutionAdapter } from "./execution.ts";
import { guardChildStreams } from "./child-streams.ts";

export const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
export const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface ProcessExecutionAdapterOptions {
  /** 单次执行超时（毫秒）。 */
  timeoutMs?: number;
  /** 累计 stdout+stderr 上限（字节）。 */
  maxOutputBytes?: number;
}

/** 只接受有限正数；非法值返回 null，由调用方回退到上一级配置。 */
function finitePositive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Windows 下 cmd 启动的命令要连子进程一起杀，否则残留占端口。 */
function killTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    // 同步杀（2026-12-10）：fire-and-forget 的 taskkill 还没跑完 execute 就 resolve，
    // 杀失败时泄漏的子进程还会把 node --test 的事件循环钉死（全量测试整轮卡死的根因）。
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      return;
    } catch { /* taskkill 起不来，落到下面兜底 */ }
  }
  try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
}

export class ProcessExecutionAdapter implements ExecutionAdapter {
  readonly name = "exec";
  private readonly options: ProcessExecutionAdapterOptions;

  constructor(options: ProcessExecutionAdapterOptions = {}) {
    this.options = options;
  }

  async execute(request: AdapterRequest): Promise<AdapterResult> {
    const command = typeof request.args.command === "string" ? request.args.command : "";
    if (command.trim() === "") return { ok: false, text: "exec 缺少 command", error: "missing_command" };
    const cwd = request.workspace ?? undefined;
    // 实例配置本身也必须合法，否则退回默认值；它同时是请求值的上限。
    const configuredTimeout = finitePositive(this.options.timeoutMs) ?? DEFAULT_EXEC_TIMEOUT_MS;
    const configuredMaxOutput = finitePositive(this.options.maxOutputBytes) ?? DEFAULT_EXEC_MAX_OUTPUT_BYTES;
    // 请求可以调小，但不能把上限抬高到实例配置之上；非法值（含字符串）一律回退。
    const requestedTimeout = finitePositive(request.timeoutMs);
    const requestedMaxOutput = finitePositive(request.maxOutputBytes);
    const timeoutMs = requestedTimeout === null
      ? configuredTimeout
      : Math.min(requestedTimeout, configuredTimeout);
    const maxOutputBytes = requestedMaxOutput === null
      ? configuredMaxOutput
      : Math.min(requestedMaxOutput, configuredMaxOutput);
    return await new Promise<AdapterResult>((resolvePromise) => {
      const child = spawn(command, {
        cwd,
        shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
        env: process.env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      // 超时/输出超限 killTree 后管道读端可能发 ECONNRESET/EPIPE；没监听会变成未捕获异常（2026-12-20）。
      guardChildStreams(child);
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const settle = (result: AdapterResult) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        // 子进程可能没死透（杀失败/杀慢了）：放开事件循环引用，别让残留子进程
        // 把 node --test 钉住出不去（2026-12-10 全量测试卡死的根因）。
        try { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); } catch { /* gone */ }
        resolvePromise(result);
      };
      const stop = (reason: "timeout" | "output_too_large") => {
        if (settled) return;
        killTree(child);
        settle({
          ok: false,
          text: reason === "timeout" ? `exec 超时（${timeoutMs}ms），已终止` : `exec 输出超过 ${maxOutputBytes} 字节，已终止`,
          error: reason,
          data: { reason_code: reason, code: null, signal: null, stdout, stderr, bytes },
        });
      };

      timer = setTimeout(() => stop("timeout"), Math.max(1, timeoutMs));

      const collect = (which: "stdout" | "stderr", chunk: Buffer) => {
        if (settled) return;
        const remaining = maxOutputBytes - bytes;
        const take = Math.max(0, Math.min(chunk.length, remaining));
        if (take > 0) {
          const piece = chunk.subarray(0, take).toString("utf8");
          if (which === "stdout") stdout += piece; else stderr += piece;
          bytes += take;
        }
        if (bytes >= maxOutputBytes) stop("output_too_large");
      };
      child.stdout?.on("data", (chunk: Buffer) => collect("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => collect("stderr", chunk));
      child.on("error", (error) => settle({ ok: false, text: error.message, error: error.message, data: { stdout, stderr } }));
      child.on("close", (code, signal) => {
        const ok = code === 0;
        settle({
          ok,
          text: `exit=${String(code)}${signal ? ` signal=${signal}` : ""}\n${stdout}${stderr}`.slice(0, 8000),
          error: ok ? null : `exit=${String(code)} signal=${String(signal)}`,
          data: { code, signal, stdout, stderr, bytes },
        });
      });
    });
  }
}
