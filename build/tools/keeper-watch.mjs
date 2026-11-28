#!/usr/bin/env node
/** 常驻 keeper：定时跑便携/既有 keeper，并通过 /health 暴露最近一轮状态。 */

import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEEPER = join(HERE, "keeper-portable.mjs");
const argv = process.argv.slice(2);
function option(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}
const port = Number(option("--port", 18802));
const intervalMs = Math.max(1000, Number(option("--interval-ms", 300_000)));
const separator = argv.indexOf("--");
const keeperArgs = separator >= 0 ? argv.slice(separator + 1) : argv.filter((x, i) => i > argv.indexOf("--port") + 1 && i > argv.indexOf("--interval-ms") + 1);
let running = false;
let lastRunAt = null;
let lastOk = false;
let lastOverall = null;
let runs = 0;

function runOnce() {
  if (running) return;
  running = true;
  const result = spawnSync(process.execPath, [KEEPER, ...keeperArgs], { encoding: "utf8", timeout: 120_000 });
  running = false;
  lastRunAt = new Date().toISOString();
  lastOk = result.status === 0;
  runs += 1;
  const jsonIndex = keeperArgs.indexOf("-JsonOut");
  if (jsonIndex >= 0 && keeperArgs[jsonIndex + 1]) {
    try {
      const out = JSON.parse(readFileSync(resolve(keeperArgs[jsonIndex + 1]), "utf8"));
      lastOverall = out.overall ?? null;
    } catch { /* 保留上一轮 overall */ }
  }
}

runOnce();
const timer = setInterval(runOnce, intervalMs);
const server = createServer((req, res) => {
  if (req.url !== "/health") { res.writeHead(404); res.end(); return; }
  const ready = lastRunAt !== null;
  res.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: ready, running, runs, lastRunAt, lastOk, overall: lastOverall }));
});
server.listen(port, "127.0.0.1");
function shutdown() { clearInterval(timer); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 1000).unref(); }
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
