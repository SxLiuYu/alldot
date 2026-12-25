#!/usr/bin/env node
/** 独立执行器 / ZCode 适配进程；由 stack-ctl 管理，也可内嵌使用。 */

import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { migrate, openLedger } from "../dot-core/src/ledger/index.ts";
import { ApprovalService } from "../dot-core/src/runtime/approval-service.ts";
import { GovernedExecutor } from "../dot-core/src/runtime/execution.ts";
import {
  ProcessExecutionAdapter,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_EXEC_MAX_OUTPUT_BYTES,
} from "../dot-core/src/runtime/process-adapter.ts";
import { LocalFileAdapter } from "../dot-core/src/runtime/fake-adapters.ts";
import { ZCodeBridge } from "../dot-core/src/agents/zcode/bridge.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

export function arg(argv, name, fallback = null) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

/** 执行超时与输出上限：命令行覆盖环境变量，非法值回退到适配器默认值。 */
export function parseExecLimits(argv, env = process.env) {
  const timeout = Number(arg(argv, "--timeout-ms", env.CHARLIE_EXEC_TIMEOUT_MS ?? String(DEFAULT_EXEC_TIMEOUT_MS)));
  const maxOutput = Number(arg(argv, "--max-output-bytes", env.CHARLIE_EXEC_MAX_OUTPUT_BYTES ?? String(DEFAULT_EXEC_MAX_OUTPUT_BYTES)));
  return {
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_EXEC_TIMEOUT_MS,
    maxOutputBytes: Number.isFinite(maxOutput) && maxOutput > 0 ? maxOutput : DEFAULT_EXEC_MAX_OUTPUT_BYTES,
  };
}

/**
 * 缺 token 是配置错误，不再当作「免鉴权」放行。
 * 只在 executor / all 角色的 /execute handler 消费（下面 token 校验那段）。
 * zcode-adapter 角色不建这个 httpServer，走 ZCodeBridge 自己的 per-run Bearer，
 * 所以它的启动参数里传 --token 是无效的装饰（2026-12-01 审查）。
 */
export function resolveToken(argv, env = process.env) {
  return arg(argv, "--token", env.CHARLIE_RUNTIME_TOKEN ?? "");
}

export async function startRuntime(argv = process.argv.slice(2), env = process.env) {
  const role = arg(argv, "--role", "all");
  const port = Number(arg(argv, "--port", role === "executor" ? 18800 : 18801));
  const dbPath = resolve(arg(argv, "--db", join(env.ALLBOT_HOME || join(env.HOME || env.USERPROFILE || ".", ".allbot"), "dot", "ledger", "dot.db")));
  const snapshotsRoot = resolve(arg(argv, "--snapshots", join(dirname(dbPath), "..", "snapshots")));
  const runtimeDir = resolve(arg(argv, "--runtime-dir", join(env.TMPDIR || env.TEMP || ".", "charlie-runtime-component")));
  const token = resolveToken(argv, env);
  const limits = parseExecLimits(argv, env);
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(snapshotsRoot, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });

  const db = openLedger(dbPath);
  migrate(db);
  const approvals = new ApprovalService(db);
  const executor = new GovernedExecutor(db, { snapshotsRoot, approvalService: approvals, workerId: `runtime-${role}` });
  executor.registerAdapter(new ProcessExecutionAdapter(limits));
  executor.registerAdapter(new LocalFileAdapter(), ["read"]);

  let httpServer = null;
  let bridge = null;
  if (role === "executor" || role === "all") {
    httpServer = createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, role, dbPath }));
        return;
      }
      if (req.method !== "POST" || req.url !== "/execute") {
        res.writeHead(404, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: "not_found" }));
        return;
      }
      // fail-closed：没配 token 就别开 /execute；/health 仍可用于探活。
      if (!token) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "token_not_configured" }));
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      try {
        const call = JSON.parse(raw || "{}");
        const result = await executor.execute(call);
        res.writeHead(result.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      }
    });
    await new Promise((resolvePromise) => httpServer.listen(role === "all" ? Number(arg(argv, "--executor-port", 18800)) : port, "127.0.0.1", resolvePromise));
  }

  if (role === "zcode-adapter" || role === "all") {
    bridge = new ZCodeBridge({ db, executor, port: role === "all" ? Number(arg(argv, "--zcode-port", 18801)) : port });
    await bridge.start();
  }

  console.log(`runtime-component role=${role} db=${dbPath} ready`);
  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    if (bridge) await bridge.close();
    if (httpServer) await new Promise((resolvePromise) => httpServer.close(() => resolvePromise()));
    db.close();
    process.exit(0);
  }
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startRuntime();
}
