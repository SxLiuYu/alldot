#!/usr/bin/env node
/** 常驻 keeper：定时跑便携/既有 keeper，并通过 /health 暴露最近一轮状态。 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEEPER = process.env.CHARLIE_KEEPER_BIN || join(HERE, "keeper-portable.mjs");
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
let activeChild = null;
let lastRunAt = null;
let lastOk = false;
let lastOverall = null;
let runs = 0;

function runOnce() {
  if (running) return;
  running = true;
  const child = spawn(process.execPath, [KEEPER, ...keeperArgs], { stdio: "ignore" });
  activeChild = child;
  let finished = false;
  // 保留原 spawnSync 的 120s 超时，防止 keeper 卡死时巡检永不结束。
  const killTimer = setTimeout(() => child.kill(), 120_000);
  const finish = (ok) => {
    if (finished) return;
    finished = true;
    clearTimeout(killTimer);
    if (activeChild === child) activeChild = null;
    running = false;
    lastRunAt = new Date().toISOString();
    lastOk = ok;
    runs += 1;
    const jsonIndex = keeperArgs.indexOf("-JsonOut");
    if (jsonIndex >= 0 && keeperArgs[jsonIndex + 1]) {
      try {
        const out = JSON.parse(readFileSync(resolve(keeperArgs[jsonIndex + 1]), "utf8"));
        lastOverall = out.overall ?? null;
      } catch { /* 保留上一轮 overall */ }
    }
  };
  child.once("error", () => finish(false));
  child.once("close", (code) => finish(code === 0));
}

const timer = setInterval(runOnce, intervalMs);
const server = createServer((req, res) => {
  if (req.url === "/__shutdown" && process.env.CHARLIE_WATCH_TEST === "1") {
    res.writeHead(200); res.end("ok");
    shutdown();
    return;
  }
  if (req.url !== "/health") { res.writeHead(404); res.end(); return; }
  const ready = lastRunAt !== null;
  // 服务在监听即健康；首次巡检在途也返回 200，状态由 body 如实反映。
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: ready, running, runs, lastRunAt, lastOk, overall: lastOverall }));
});
server.listen(port, "127.0.0.1", () => {
  // 健康服务先就绪，再触发首次巡检；巡检异步执行，不阻塞 /health。
  runOnce();
});
function shutdown() {
  clearInterval(timer);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    server.close(() => process.exit(0));
  };
  if (activeChild) {
    // 在途巡检先终止并等待退出，避免留下孤儿子进程。
    activeChild.once("close", finish);
    activeChild.kill();
  } else {
    finish();
  }
  setTimeout(() => process.exit(0), 1000).unref();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
