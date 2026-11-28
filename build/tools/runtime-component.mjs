#!/usr/bin/env node
/** 独立执行器 / ZCode 适配进程；由 stack-ctl 管理，也可内嵌使用。 */

import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { migrate, openLedger } from "../dot-core/src/ledger/index.ts";
import { ApprovalService } from "../dot-core/src/runtime/approval-service.ts";
import { GovernedExecutor } from "../dot-core/src/runtime/execution.ts";
import { ProcessExecutionAdapter } from "../dot-core/src/runtime/process-adapter.ts";
import { LocalFileAdapter } from "../dot-core/src/runtime/fake-adapters.ts";
import { ZCodeBridge } from "../dot-core/src/agents/zcode/bridge.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const role = arg("--role", "all");
const port = Number(arg("--port", role === "executor" ? 18800 : 18801));
const dbPath = resolve(arg("--db", join(process.env.ALLBOT_HOME || join(process.env.HOME || process.env.USERPROFILE || ".", ".allbot"), "dot", "ledger", "dot.db")));
const snapshotsRoot = resolve(arg("--snapshots", join(dirname(dbPath), "..", "snapshots")));
const runtimeDir = resolve(arg("--runtime-dir", join(process.env.TMPDIR || process.env.TEMP || ".", "alldot-runtime-component")));
const token = arg("--token", process.env.ALLDOT_RUNTIME_TOKEN || "");
mkdirSync(dirname(dbPath), { recursive: true });
mkdirSync(snapshotsRoot, { recursive: true });
mkdirSync(runtimeDir, { recursive: true });

const db = openLedger(dbPath);
migrate(db);
const approvals = new ApprovalService(db);
const executor = new GovernedExecutor(db, { snapshotsRoot, approvalService: approvals, workerId: `runtime-${role}` });
executor.registerAdapter(new ProcessExecutionAdapter());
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
    if (token && req.headers.authorization !== `Bearer ${token}`) {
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
  await new Promise((resolvePromise) => httpServer.listen(role === "all" ? Number(arg("--executor-port", 18800)) : port, "127.0.0.1", resolvePromise));
}

if (role === "zcode-adapter" || role === "all") {
  bridge = new ZCodeBridge({ db, executor, port: role === "all" ? Number(arg("--zcode-port", 18801)) : port });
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
