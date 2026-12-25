import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeKillGroup, stop, superviseWithShutdown } from "./stack-ctl.mjs";

const CTL = join(process.cwd(), "build", "tools", "stack-ctl.mjs");
const COMPONENT = join(process.cwd(), "build", "tools", "fixtures", "stack-component.mjs");
const TREE_PARENT = join(process.cwd(), "build", "tools", "fixtures", "stack-tree-parent.mjs");
const TREE_CHILD = join(process.cwd(), "build", "tools", "fixtures", "stack-tree-child.mjs");

function waitFor(ms) { return new Promise((r) => setTimeout(r, ms)); }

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

function run(args) {
  return spawnSync(process.execPath, [CTL, ...args], { encoding: "utf8", timeout: 30_000 });
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("stack-ctl：统一拉起、探活、停止且不留子进程", async () => {
  const dir = mkdtempSync(join(tmpdir(), "charlie-stack-test-"));
  const ports = [await freePort(), await freePort()];
  const configPath = join(dir, "stack.json");
  const config = {
    runtimeDir: join(dir, "runtime"),
    startTimeoutMs: 5000,
    intervalMs: 250,
    components: {
      gateway: { command: process.execPath, args: [COMPONENT, "--name", "gateway", "--port", String(ports[0])], healthUrl: `http://127.0.0.1:${ports[0]}/health` },
      bridge: { command: process.execPath, args: [COMPONENT, "--name", "bridge", "--port", String(ports[1])], healthUrl: `http://127.0.0.1:${ports[1]}/health` },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  try {
    const started = run(["start", "--config", configPath, "--json"]);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    let status = null;
    for (let i = 0; i < 50; i += 1) {
      const result = run(["status", "--config", configPath, "--json"]);
      status = JSON.parse(result.stdout.trim());
      if (status.ok) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.ok, true, JSON.stringify(status));
    const pids = status.components.map((c) => c.pid).filter(Boolean);
    assert.equal(pids.length, 2);

    const stopped = run(["stop", "--config", configPath, "--json"]);
    assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
    for (const pid of pids) {
      for (let i = 0; i < 30 && alive(pid); i += 1) await new Promise((r) => setTimeout(r, 100));
      assert.equal(alive(pid), false, `子进程 ${pid} 残留`);
    }
    const after = run(["status", "--config", configPath, "--json"]);
    assert.equal(after.status, 1);
    assert.equal(JSON.parse(after.stdout.trim()).ok, false);
  } finally {
    run(["stop", "--config", configPath, "--json"]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("describeKillGroup：win32 走 taskkill /T，POSIX 走进程组信号", () => {
  assert.deepEqual(describeKillGroup(1234, "SIGKILL", "win32"), {
    command: "taskkill", args: ["/PID", "1234", "/T", "/F"],
  });
  const posix = describeKillGroup(1234, "SIGTERM", "linux");
  assert.equal(posix.command, "process.kill");
  assert.deepEqual(posix.args, [-1234, "SIGTERM"]);
  assert.deepEqual(posix.fallbackArgs, [1234, "SIGTERM"]);
  assert.equal(describeKillGroup(null, "SIGKILL"), null);
});

test("stop()：supervisor 与组件都走 killGroup", async () => {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), "charlie-stop-inject-"));
  const supervisor = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const component = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  try {
    writeFileSync(join(dir, "stack.pid"), String(supervisor.pid));
    writeFileSync(join(dir, "stack.json"), JSON.stringify({
      schema: 1, components: [{ name: "svc", pid: component.pid }],
    }));
    const code = await stop({ runtimeDir: dir, components: {} }, true, {
      onKill: (action, pid) => {
        calls.push({ action, pid });
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      },
    });
    assert.equal(code, 0);
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0].pid, supervisor.pid);
    assert.equal(calls[1].pid, component.pid);
    for (const call of calls) {
      if (process.platform === "win32") {
        assert.equal(call.action.command, "taskkill");
        assert.deepEqual(call.action.args, ["/PID", String(call.pid), "/T", "/F"]);
      } else {
        assert.equal(call.action.command, "process.kill");
        assert.equal(call.action.args[0], -call.pid);
      }
    }
    if (process.platform !== "win32") {
      assert.equal(calls[0].action.signal, "SIGTERM");
      assert.equal(calls[1].action.signal, "SIGKILL");
    }
  } finally {
    for (const child of [supervisor, component]) {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervise：shutdown 经 killGroup 停止在跑的组件", async () => {
  // 直接调用 supervise 暴露的 shutdown，避免 Windows 下 child.kill("SIGTERM")
  // 变成 TerminateProcess、绕过 process.once 信号钩子。
  const dir = mkdtempSync(join(tmpdir(), "charlie-supervise-shutdown-"));
  const configPath = join(dir, "stack.json");
  const config = {
    runtimeDir: join(dir, "runtime"),
    intervalMs: 200,
    components: {
      svc: { command: process.execPath, args: [TREE_PARENT, "--pids-file", join(dir, "pids.txt"), "--child", TREE_CHILD] },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = [];
  let shutdownFn = null;
  const supervisorPromise = superviseWithShutdown(configPath, {
    onKill: (action, pid) => { calls.push({ action, pid }); try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } },
    onShutdown: (fn) => { shutdownFn = fn; },
  });
  try {
    const pidsFile = join(dir, "pids.txt");
    for (let i = 0; i < 50 && !shutdownFn; i += 1) await waitFor(100);
    assert.ok(shutdownFn, "supervise 未暴露 shutdown");
    for (let i = 0; i < 50; i += 1) {
      try { if (readFileSync(pidsFile, "utf8").includes("parent=")) break; } catch { /* not yet */ }
      await waitFor(100);
    }
    assert.ok(readFileSync(pidsFile, "utf8").includes("parent="), "组件未启动");
    shutdownFn("SIGTERM");
    await supervisorPromise;
    const call = calls.find((c) => c.action.signal === "SIGTERM" || c.action.command === "taskkill");
    assert.ok(call, `shutdown 未触发 killGroup：${JSON.stringify(calls)}`);
    if (process.platform === "win32") assert.equal(call.action.command, "taskkill");
    else assert.equal(call.action.signal, "SIGTERM");
  } finally {
    if (shutdownFn) shutdownFn("SIGTERM");
    await supervisorPromise.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop()：死 PID 不调用底层执行器", async () => {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), "charlie-stop-dead-"));
  const deadPid = 2_147_483_647;
  try {
    writeFileSync(join(dir, "stack.pid"), String(deadPid));
    writeFileSync(join(dir, "stack.json"), JSON.stringify({
      schema: 1, components: [{ name: "svc", pid: deadPid }],
    }));
    const code = await stop({ runtimeDir: dir, components: {} }, true, {
      onKill: (action, pid) => calls.push({ action, pid }),
    });
    assert.equal(code, 0);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stack-ctl：Windows 停止杀掉父进程及其子进程（真实进程树）", { skip: process.platform !== "win32" && "仅 Windows" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "charlie-stack-tree-"));
  const pidsFile = join(dir, "pids.txt");
  const configPath = join(dir, "stack.json");
  const config = {
    runtimeDir: join(dir, "runtime"),
    startTimeoutMs: 10_000,
    intervalMs: 250,
    components: {
      svc: { command: process.execPath, args: [TREE_PARENT, "--pids-file", pidsFile, "--child", TREE_CHILD] },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  let pids = null;
  try {
    const started = run(["start", "--config", configPath, "--json"]);
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const supervisorPid = JSON.parse(started.stdout.trim()).supervisorPid;
    for (let i = 0; i < 50 && !pids; i += 1) {
      try {
        const text = readFileSync(pidsFile, "utf8");
        const found = Object.fromEntries([...text.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
        if (found.parent && found.child) pids = found;
      } catch { /* not written yet */ }
      if (!pids) await waitFor(100);
    }
    assert.ok(pids, "父子进程未启动");
    // 单独杀 supervisor，模拟它已退出而组件仍存活的场景；此时只有组件循环能清理进程树。
    try { process.kill(supervisorPid, "SIGKILL"); } catch { /* gone */ }
    for (let i = 0; i < 30 && alive(supervisorPid); i += 1) await waitFor(100);
    assert.equal(alive(supervisorPid), false, "supervisor 未退出");
    assert.equal(alive(pids.parent), true, "组件父进程应仍在运行");
    assert.equal(alive(pids.child), true, "组件子进程应仍在运行");

    const stopped = run(["stop", "--config", configPath, "--json"]);
    assert.equal(stopped.status, 0, stopped.stderr || stopped.stdout);
    for (const pid of [pids.parent, pids.child]) {
      for (let i = 0; i < 30 && alive(pid); i += 1) await waitFor(100);
      assert.equal(alive(pid), false, `进程 ${pid} 残留`);
    }
  } finally {
    if (pids) {
      for (const pid of [pids.parent, pids.child]) {
        if (alive(pid)) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      }
    }
    run(["stop", "--config", configPath, "--json"]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("supervise：健康超时经 killGroup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "charlie-supervise-inject-"));
  const configPath = join(dir, "stack.json");
  const port = await freePort();
  const config = {
    runtimeDir: join(dir, "runtime"),
    startTimeoutMs: 300,
    intervalMs: 200,
    components: {
      svc: {
        command: process.execPath,
        args: [TREE_PARENT, "--pids-file", join(dir, "pids.txt"), "--child", TREE_CHILD],
        healthUrl: `http://127.0.0.1:${port}/health`,
      },
    },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2));
  const calls = [];
  let shutdownFn = null;
  const supervisorPromise = superviseWithShutdown(configPath, {
    onKill: (action, pid) => {
      calls.push({ action, pid });
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    },
    onShutdown: (fn) => { shutdownFn = fn; },
  });
  try {
    // healthUrl 指向无监听端口，startTimeoutMs=300ms 后应触发健康超时。
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && calls.length === 0) await waitFor(100);
    assert.ok(calls.length >= 1, "健康超时未触发 killGroup");
    assert.equal(calls[0].action.command, process.platform === "win32" ? "taskkill" : "process.kill");
    if (process.platform !== "win32") assert.equal(calls[0].action.signal, "SIGKILL");
  } finally {
    if (shutdownFn) shutdownFn("SIGTERM");
    await supervisorPromise.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
