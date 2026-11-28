import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CTL = join(process.cwd(), "build", "tools", "stack-ctl.mjs");
const COMPONENT = join(process.cwd(), "build", "tools", "fixtures", "stack-component.mjs");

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
  const dir = mkdtempSync(join(tmpdir(), "alldot-stack-test-"));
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
