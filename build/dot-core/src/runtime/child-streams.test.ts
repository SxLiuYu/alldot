/**
 * src/runtime/child-streams.test.ts —— 子进程管道流错误的兜底。
 *
 * 2026-12-20 真机：网关三次自己退出，最后一步都是 exec 手跑整仓 rg --files，
 * 输出超 4MB 被 child.kill()；Windows 上子进程被杀后读端管道可能发
 * ECONNRESET / EPIPE 的 'error' 事件，没挂监听就是 uncaughtException → 网关退出。
 * 这里直接对 EventEmitter 发 'error'，钉住 guardChildStreams 必须接住三种流。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";

import { guardChildStreams } from "./child-streams.ts";

test("guardChildStreams：管道读端/写端报 ECONNRESET/EPIPE 不成为未捕获异常", () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const seen: string[] = [];
    guardChildStreams({ stdin, stdout, stderr }, (name) => {
      seen.push(name);
    });
    const econnreset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    // 没挂 'error' 监听时 emit('error') 会同步抛出（进程级就是 uncaughtException）。
    assert.doesNotThrow(() => {
      stdout.emit("error", econnreset);
      stderr.emit("error", epipe);
      stdin.emit("error", epipe);
    });
    assert.deepEqual(seen, ["stdout", "stderr", "stdin"]);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assert.equal(uncaught.length, 0);
});

test("guardChildStreams：没有 pipe 流（stdio 走文件描述符）时不报错", () => {
  assert.doesNotThrow(() => {
    guardChildStreams({ stdin: null, stdout: null, stderr: null });
  });
  assert.doesNotThrow(() => {
    guardChildStreams({});
  });
});

test("guardChildStreams：真实子进程在收集上限处被 kill，流错误不成为未捕获异常", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown): void => {
    uncaught.push(err);
  };
  process.on("uncaughtException", onUncaught);
  try {
    // 子进程持续往 stdout/stderr 写大块数据；父进程按 exec.ts 的口径超上限就 kill。
    const child = spawn(
      process.execPath,
      ["-e", "const b=Buffer.alloc(1024*1024,120); for(;;){ process.stdout.write(b); process.stderr.write(b); }"],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    guardChildStreams(child);
    let bytes = 0;
    let killed = false;
    const MAX = 4 * 1024 * 1024;
    const onData = (chunk: Buffer): void => {
      bytes += chunk.length;
      if (bytes > MAX && !killed) {
        killed = true;
        child.kill();
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    await new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    // 给管道 'error' 事件留一个 tick，确认没有变成 uncaughtException。
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(killed, true, "应在上限处 kill 子进程");
  } finally {
    process.off("uncaughtException", onUncaught);
  }
  assert.equal(uncaught.length, 0, `不得有未捕获异常：${String(uncaught[0])}`);
});
