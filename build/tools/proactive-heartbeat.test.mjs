/**
 * build/tools/proactive-heartbeat.test.mjs —— 工单 08：心跳自检 CLI 验收。
 *
 * 只往临时目录写，不碰真实 ~/.allbot/dot；用 --print 不连桥。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { main } from "./proactive-heartbeat.mjs";

const NOW = new Date("2026-12-18T12:00:00.000Z");

function runCli(argv, deps = {}) {
  const logs = [];
  const errors = [];
  const consoleObj = {
    log: (...args) => logs.push(args.join(" ")),
    error: (...args) => errors.push(args.join(" ")),
  };
  const processObj = { exitCode: 0 };
  return { consoleObj, processObj, logs, errors, run: () => main(argv, {
    consoleObj, processObj, now: deps.now ?? (() => NOW), homeDir: deps.homeDir, cwd: deps.cwd,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  }) };
}

test("心跳自检 CLI：触发器超期 → --print 输出一次通知并落状态；再跑不重复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-hb-cli-"));
  try {
    const dotDir = join(dir, "dot");
    mkdirSync(join(dotDir, "state"), { recursive: true });
    writeFileSync(join(dotDir, "triggers.json"), JSON.stringify([
      {
        id: "trg_ai",
        name: "AI 领域巡检",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 30 },
        taskTemplate: "巡检",
        cooldownSec: 3600,
        created_at: "2026-12-01T00:00:00.000Z",
        lastFired: new Date(NOW.getTime() - 5 * 3600_000).toISOString(),
      },
    ]), "utf8");
    writeFileSync(
      join(dotDir, "state", "dot-core.heartbeat"),
      JSON.stringify({ pid: 1, at: NOW.toISOString() }),
      "utf8",
    );

    const first = runCli(["--dir", dotDir, "--print"]);
    const r1 = await first.run();
    assert.equal(first.processObj.exitCode, 0, first.errors.join("\n"));
    assert.equal(r1.shouldNotify, true);
    assert.match(first.logs.join("\n"), /AI 领域巡检/);
    assert.match(first.logs.join("\n"), /没触发/);

    const second = runCli(["--dir", dotDir, "--print"]);
    const r2 = await second.run();
    assert.equal(second.processObj.exitCode, 0);
    assert.equal(r2.shouldNotify, false);
    assert.equal(second.logs.length, 0, "同一异常不重复输出");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("心跳自检 CLI：正常时静默；网关停摆时走默认桥地址发 {text} 通知", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-hb-cli-bridge-"));
  try {
    const dotDir = join(dir, "dot");
    mkdirSync(join(dotDir, "state"), { recursive: true });
    writeFileSync(join(dotDir, "triggers.json"), "[]", "utf8");
    writeFileSync(join(dotDir, "bridge-token"), "tok-123", "utf8");
    writeFileSync(
      join(dotDir, "state", "dot-core.heartbeat"),
      JSON.stringify({ pid: 1, at: NOW.toISOString() }),
      "utf8",
    );

    const healthy = runCli(["--dir", dotDir, "--json"]);
    const h = await healthy.run();
    assert.equal(healthy.processObj.exitCode, 0);
    assert.equal(h.shouldNotify, false);
    assert.equal(healthy.errors.length, 0);

    // 心跳停摆超过默认 900 秒 → 应 POST /notify {text}
    writeFileSync(
      join(dotDir, "state", "dot-core.heartbeat"),
      JSON.stringify({ pid: 1, at: new Date(NOW.getTime() - 3600_000).toISOString() }),
      "utf8",
    );
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, sent: true }) };
    };
    const stale = runCli(["--dir", dotDir, "--json", "--bridge-url", "http://127.0.0.1:18799"], { fetchImpl: fakeFetch });
    const s = await stale.run();
    assert.equal(stale.processObj.exitCode, 0, stale.errors.join("\n"));
    assert.equal(s.shouldNotify, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:18799/notify");
    assert.match(calls[0].body.text, /网关/);
    assert.equal(calls[0].init.headers.Authorization, "Bearer tok-123");
    assert.equal(calls[0].init.headers["x-dot-bridge-token"], "tok-123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("心跳自检 CLI：桥连不上退出码 1 且不落状态，下次可重试", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-hb-cli-fail-"));
  try {
    const dotDir = join(dir, "dot");
    mkdirSync(join(dotDir, "state"), { recursive: true });
    writeFileSync(join(dotDir, "triggers.json"), "[]", "utf8");
    writeFileSync(join(dotDir, "bridge-token"), "tok", "utf8");
    writeFileSync(
      join(dotDir, "state", "dot-core.heartbeat"),
      JSON.stringify({ pid: 1, at: new Date(NOW.getTime() - 3600_000).toISOString() }),
      "utf8",
    );
    const failingFetch = async () => { throw new Error("ECONNREFUSED"); };
    const cli = runCli(["--dir", dotDir, "--json"], { fetchImpl: failingFetch });
    const r = await cli.run();
    assert.equal(cli.processObj.exitCode, 1);
    assert.equal(r.sent, false);
    assert.match(r.error ?? "", /连不上/);

    // 同一时刻再跑：还是应该尝试（状态没落盘，不是被去重压住）
    const retry = runCli(["--dir", dotDir, "--json"], { fetchImpl: failingFetch });
    const r2 = await retry.run();
    assert.equal(r2.shouldNotify, true, "上轮没发出去，这轮仍应尝试");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("心跳自检 CLI：参数错误退出码 2", async () => {
  const bad = runCli(["--nope"]);
  await bad.run();
  assert.equal(bad.processObj.exitCode, 2);
  assert.match(bad.errors.join("\n"), /未知参数/);
});
