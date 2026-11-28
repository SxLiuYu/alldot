/** 受控命令执行适配器：只执行已经由闸门放行的验收/开发命令。 */

import { spawn } from "node:child_process";
import type { AdapterRequest, AdapterResult, ExecutionAdapter } from "./execution.ts";

export class ProcessExecutionAdapter implements ExecutionAdapter {
  readonly name = "exec";

  async execute(request: AdapterRequest): Promise<AdapterResult> {
    const command = typeof request.args.command === "string" ? request.args.command : "";
    if (command.trim() === "") return { ok: false, text: "exec 缺少 command", error: "missing_command" };
    const cwd = request.workspace ?? undefined;
    return await new Promise<AdapterResult>((resolvePromise) => {
      const child = spawn(command, {
        cwd,
        shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
        env: process.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8").slice(0, 2_000_000); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8").slice(0, 2_000_000); });
      child.on("error", (error) => resolvePromise({ ok: false, text: error.message, error: error.message, data: { stdout, stderr } }));
      child.on("close", (code, signal) => {
        const ok = code === 0;
        resolvePromise({
          ok,
          text: `exit=${String(code)}${signal ? ` signal=${signal}` : ""}\n${stdout}${stderr}`.slice(0, 8000),
          error: ok ? null : `exit=${String(code)} signal=${String(signal)}`,
          data: { code, signal, stdout, stderr },
        });
      });
    });
  }
}
