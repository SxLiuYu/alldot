import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOOLS = join(process.cwd(), "build", "tools");
const WATCH = join(TOOLS, "keeper-watch.mjs");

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

function makeFakeKeeper(dir) {
  const script = join(dir, "fake-keeper.mjs");
  writeFileSync(script, [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'const argv = process.argv.slice(2);',
    'const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };',
    'const out = arg("-JsonOut", "");',
    'const marker = process.env.FAKE_KEEPER_MARKER;',
    'if (marker) appendFileSync(marker, `start ${process.pid} ${Date.now()}\\n`);',
    'await new Promise((r) => setTimeout(r, Number(process.env.FAKE_KEEPER_DELAY || 2000)));',
    'if (out) writeFileSync(out, JSON.stringify({ overall: "green" }));',
    'if (marker) appendFileSync(marker, `end ${process.pid} ${Date.now()}\\n`);',
  ].join("\n"));
  return script;
}

function startWatch(port, fake, env) {
  const interval = env.CHARLIE_WATCH_INTERVAL || "60000";
  return spawn(process.execPath, [WATCH, "--port", String(port), "--interval-ms", interval, "--", "-JsonOut", join(env.FAKE_DIR, "out.json")], {
    env: { ...process.env, CHARLIE_WATCH_TEST: "1", CHARLIE_KEEPER_BIN: fake, ...env },
    stdio: "ignore",
  });
}

async function health(port) {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  return { status: res.status, body: await res.json() };
}

async function waitFor(fn, timeoutMs, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

function alive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
}

test("keeper-watch：首次巡检不阻塞 /health，running 如实上报，结束后更新 lastOk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-watch-test-"));
  const port = await freePort();
  const fake = makeFakeKeeper(dir);
  const marker = join(dir, "marker.log");
  const out = join(dir, "out.json");
  const watch = startWatch(port, fake, { FAKE_DIR: dir, FAKE_KEEPER_MARKER: marker, FAKE_KEEPER_DELAY: "2500" });
  try {
    const first = await waitFor(async () => {
      try { return await health(port); } catch { return null; }
    }, 5000);
    assert.ok(first, "健康端点应在巡检期间就绪");
    assert.equal(first.status, 200, "首次巡检期间 /health 应返回 200 而非 503");
    assert.equal(first.body.running, true, "巡检中 running 应为 true");
    assert.equal(first.body.runs, 0, "首次巡检尚未结束，runs 应为 0");
    assert.equal(first.body.lastRunAt, null, "首次巡检尚未结束，lastRunAt 应为空");

    const done = await waitFor(async () => {
      const h = await health(port);
      return h.body.runs === 1 && h.body.running === false ? h : null;
    }, 6000);
    assert.ok(done, "巡检应在合理时间内结束");
    assert.equal(done.body.lastOk, true, "成功退出应更新 lastOk=true");
    assert.equal(done.body.overall, "green", "应读取 JsonOut 的 overall");
    assert.ok(done.body.lastRunAt, "结束后应记录 lastRunAt");
  } finally {
    watch.kill();
    await new Promise((r) => watch.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeper-watch：巡检期间重复触发不产生并发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-watch-test-"));
  const port = await freePort();
  const fake = makeFakeKeeper(dir);
  const marker = join(dir, "marker.log");
  const out = join(dir, "out.json");
  // 巡检 5 秒，interval 最小 1 秒；期间多次触发都不应叠加。
  const watch = startWatch(port, fake, { FAKE_DIR: dir, FAKE_KEEPER_MARKER: marker, FAKE_KEEPER_DELAY: "5000", CHARLIE_WATCH_INTERVAL: "1000" });
  try {
    const first = await waitFor(async () => {
      try { return await health(port); } catch { return null; }
    }, 5000);
    assert.ok(first);
    assert.equal(first.body.running, true);
    await new Promise((r) => setTimeout(r, 4000));
    const lines = existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\n") : [];
    const starts = lines.filter((l) => l.startsWith("start "));
    assert.equal(starts.length, 1, `4 秒内应只有 1 次巡检启动，实际 ${starts.length}`);
    const mid = await health(port);
    assert.equal(mid.body.runs, 0, "巡检仍在跑，runs 不应增加");
  } finally {
    watch.kill();
    await new Promise((r) => watch.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeper-watch：shutdown 终止在途巡检子进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-watch-test-"));
  const port = await freePort();
  const fake = makeFakeKeeper(dir);
  const marker = join(dir, "marker.log");
  const out = join(dir, "out.json");
  const watch = startWatch(port, fake, { FAKE_DIR: dir, FAKE_KEEPER_MARKER: marker, FAKE_KEEPER_DELAY: "10000" });
  try {
    await waitFor(async () => {
      try { return (await health(port)).body.running ? true : null; } catch { return null; }
    }, 5000);
    const lines = await waitFor(() => {
      if (!existsSync(marker)) return null;
      const content = readFileSync(marker, "utf8").trim();
      return content ? content.split("\n") : null;
    }, 5000);
    assert.ok(lines, "在途巡检应已写入 marker");
    const start = lines.find((l) => l.startsWith("start "));
    assert.ok(start, "在途巡检应已启动");
    const childPid = start.split(" ")[1];
    assert.equal(alive(childPid), true, "子进程应存活");

    // Windows 上 kill("SIGTERM") 不会触发 Node 的 SIGTERM handler，用测试端点触发同一 shutdown 逻辑。
    await fetch(`http://127.0.0.1:${port}/__shutdown`);
    await new Promise((r) => watch.once("exit", r));

    // 等一小段时间让子进程退出被观察。
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(alive(childPid), false, "shutdown 后在途子进程应被终止");
  } finally {
    if (watch.exitCode === null) watch.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
