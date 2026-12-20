/**
 * src/runtime/child-streams.ts —— 子进程管道流错误的兜底。
 *
 * 2026-12-20 真机：网关三次自己退出，最后一步都是 exec 手跑整仓
 * `rg --files --hidden --no-ignore .`，输出超 4MB 被 child.kill()。
 * Windows 上子进程被杀后，读端管道可能发 ECONNRESET / EPIPE 的 'error' 事件；
 * Node 对流上的 'error' 没有监听就会变成 uncaughtException，网关的
 * uncaughtException 处理器直接 process.exit(1)。
 *
 * 所以每个 spawn(..., stdio: [...pipe...]) 之后都要挂上这里的监听。
 * 只记录、不吞掉业务失败：进程退出/超时仍由 close 与各自的 timer 收尾。
 */

import type { ChildProcess } from "node:child_process";

type StreamLike = {
  on?: (event: string, listener: (error: Error) => void) => unknown;
} | null;

export interface ChildStreamsLike {
  stdin?: StreamLike;
  stdout?: StreamLike;
  stderr?: StreamLike;
}

export type ChildStreamName = "stdin" | "stdout" | "stderr";

/**
 * 给子进程的 stdin/stdout/stderr 挂 'error' 监听，避免 kill 后的
 * ECONNRESET/EPIPE 变成未捕获异常。没有 pipe 的流（null/undefined）跳过。
 */
export function guardChildStreams(
  child: ChildStreamsLike | ChildProcess,
  onError?: (name: ChildStreamName, error: Error) => void,
): void {
  const streams = child as ChildStreamsLike;
  for (const name of ["stdin", "stdout", "stderr"] as const) {
    const stream = streams[name];
    if (stream === null || stream === undefined || typeof stream.on !== "function") continue;
    stream.on("error", (error: Error) => {
      try {
        onError?.(name, error);
      } catch {
        /* 记录失败也不能再抛出去 */
      }
    });
  }
}
