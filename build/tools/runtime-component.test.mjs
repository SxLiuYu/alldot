import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseExecLimits, resolveToken } from "./runtime-component.mjs";
import { DEFAULT_EXEC_TIMEOUT_MS, DEFAULT_EXEC_MAX_OUTPUT_BYTES } from "../dot-core/src/runtime/process-adapter.ts";

const COMPONENT = join(dirname(fileURLToPath(import.meta.url)), "runtime-component.mjs");

function freePort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

test("parseExecLimits：命令行覆盖环境变量，非法值回退默认", () => {
  assert.deepEqual(parseExecLimits([], {}), {
    timeoutMs: DEFAULT_EXEC_TIMEOUT_MS, maxOutputBytes: DEFAULT_EXEC_MAX_OUTPUT_BYTES,
  });
  assert.deepEqual(
    parseExecLimits(["--timeout-ms", "500", "--max-output-bytes", "1024"], { CHARLIE_EXEC_TIMEOUT_MS: "900", CHARLIE_EXEC_MAX_OUTPUT_BYTES: "2048" }),
    { timeoutMs: 500, maxOutputBytes: 1024 },
  );
  assert.deepEqual(
    parseExecLimits([], { CHARLIE_EXEC_TIMEOUT_MS: "abc", CHARLIE_EXEC_MAX_OUTPUT_BYTES: "0" }),
    { timeoutMs: DEFAULT_EXEC_TIMEOUT_MS, maxOutputBytes: DEFAULT_EXEC_MAX_OUTPUT_BYTES },
  );
});

test("resolveToken：--token 优先于环境变量，缺省为空串", () => {
  assert.equal(resolveToken([], {}), "");
  assert.equal(resolveToken([], { CHARLIE_RUNTIME_TOKEN: "env-token" }), "env-token");
  assert.equal(resolveToken(["--token", "cli-token"], { CHARLIE_RUNTIME_TOKEN: "env-token" }), "cli-token");
});

async function startComponent(env, extraArgs = []) {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "runtime-component-test-"));
  const child = spawn(process.execPath, [
    COMPONENT, "--role", "executor", "--port", String(port),
    "--db", join(dir, "dot.db"), "--snapshots", join(dir, "snapshots"), ...extraArgs,
  ], { env: { ...process.env, HOME: dir, USERPROFILE: dir, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", (c) => { output += c.toString(); });
  child.stderr?.on("data", (c) => { output += c.toString(); });
  return { port, dir, child, getOutput: () => output };
}

async function waitHealth(port, proc, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.status === 200) return res;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`health 超时，进程输出：${proc.getOutput().slice(-800)}`);
}

async function stop(child, dir) {
  if (child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once("exit", r));
  }
  rmSync(dir, { recursive: true, force: true });
}

test("runtime-component：/health 免鉴权，缺 token 时 /execute 返回 token_not_configured", async () => {
  const started = await startComponent({ CHARLIE_RUNTIME_TOKEN: "" });
  const { port, dir, child } = started;
  try {
    const health = await waitHealth(port, started);
    assert.equal((await health.json()).ok, true);
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, error: "token_not_configured" });
  } finally {
    await stop(child, dir);
  }
});

test("runtime-component：配 token 后错误 token 401，正确 token 放行（业务层可能拒绝）", async () => {
  const started = await startComponent({}, ["--token", "test-token-xyz"]);
  const { port, dir, child } = started;
  try {
    await waitHealth(port, started);
    const wrong = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: "{}",
    });
    assert.equal(wrong.status, 401);
    assert.deepEqual(await wrong.json(), { ok: false, error: "unauthorized" });
    const right = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token-xyz" }, body: "{}",
    });
    // 空任务体在业务层报错（4xx），但鉴权层已放行，不是 401/503。
    assert.ok(right.status !== 401 && right.status !== 503, `status=${right.status}`);
  } finally {
    await stop(child, dir);
  }
});
