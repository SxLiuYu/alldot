/**
 * src/bridge/wake-controller.test.ts —— 唤醒监听控制器 + /api/voice/wake/* 路由（ZAI-6）验收。
 * 全部注入假子进程（EventEmitter + PassThrough），绝不碰真 python / 真麦 / 真模型。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWakeController, handleWakeHttp } from "./wake-controller.ts";
import { createBridgeService } from "./server.ts";

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  killCalls = 0;
  stdinText = "";
  autoCloseOnStdinEnd: boolean;
  constructor(opts: { autoCloseOnStdinEnd?: boolean } = {}) {
    super();
    this.autoCloseOnStdinEnd = opts.autoCloseOnStdinEnd !== false;
    this.stdin.on("data", (d) => { this.stdinText += String(d); });
    this.stdin.on("finish", () => {
      if (this.autoCloseOnStdinEnd) this.crash(0);
    });
  }
  emitLine(obj: unknown): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }
  crash(code: number | null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit("close", code, null);
  }
  kill(): boolean {
    this.killCalls += 1;
    this.killed = true;
    this.exitCode = -1;
    this.emit("close", -1, "SIGKILL");
    return true;
  }
}

interface SpawnLog {
  cmd: string;
  args: readonly string[];
  child: FakeChild;
}

function fakeSpawner(opts: { autoCloseOnStdinEnd?: boolean } = {}) {
  const spawns: SpawnLog[] = [];
  const spawnImpl = ((cmd: string, args: readonly string[]) => {
    const child = new FakeChild(opts);
    spawns.push({ cmd, args, child });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { spawns, spawnImpl };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function tmpDotDir(): string {
  return mkdtempSync(join(tmpdir(), "dot-wake-"));
}

test("默认配置：关闭、未运行、不自动 spawn；默认 helper 路径指向 tools/wake-listener.py", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  const st = c.getStatus();
  assert.equal(st.enabled, false);
  assert.equal(st.running, false);
  assert.equal(st.bargeInEnabled, true);
  assert.equal(st.state, "listening");
  assert.equal(st.error, null);
  assert.equal(st.seq, 0);
  assert.equal(spawns.length, 0, "构造时默认不 spawn");

  // 显式打开后看 spawn 参数形状
  await c.setConfig({ enabled: true });
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0]!.args.length, 2);
  assert.equal(spawns[0]!.args[0], "-I");
  assert.match(String(spawns[0]!.args[1]).replace(/\\/g, "/"), /tools\/wake-listener\.py$/);
  assert.match(spawns[0]!.cmd, /python/i);
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("构造读到上次 enabled:true 也不自动抢麦；status 读回配置", async () => {
  const dir = tmpDotDir();
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "state", "voice-wake.json"), JSON.stringify({ enabled: true, bargeInEnabled: false }), "utf8");
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  const st = c.getStatus();
  assert.equal(st.enabled, true);
  assert.equal(st.bargeInEnabled, false);
  assert.equal(st.running, false);
  assert.equal(spawns.length, 0);
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("setConfig 持久化到 <dotDir>/state/voice-wake.json；重开实例读回", async () => {
  const dir = tmpDotDir();
  const { spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  await c.setConfig({ enabled: true, bargeInEnabled: false });
  await c.stop();
  const saved = JSON.parse(readFileSync(join(dir, "state", "voice-wake.json"), "utf8")) as Record<string, unknown>;
  assert.equal(saved.enabled, true);
  assert.equal(saved.bargeInEnabled, false);

  const c2 = createWakeController({ dotDir: dir, spawnImpl });
  assert.equal(c2.getStatus().enabled, true);
  assert.equal(c2.getStatus().bargeInEnabled, false);
  assert.equal(c2.getStatus().running, false);
  await c2.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("stdout 转写喂给状态机：wake → command；事件有界且 since 过滤", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  const st = await c.setConfig({ enabled: true });
  assert.equal(st.running, true);
  const child = spawns[0]!.child;
  child.emitLine({ type: "ready" });
  child.emitLine({ type: "transcript", text: "你好查理", at: 1 });
  await sleep(10);
  assert.equal(c.getStatus().lastTranscript, "你好查理");
  assert.equal(c.getStatus().state, "awaiting_command");
  const r1 = c.getEvents(0);
  assert.deepEqual(r1.events.map((e) => e.type), ["wake"]);
  assert.equal(r1.seq, 1);
  assert.equal(r1.state, "awaiting_command");
  assert.equal(r1.running, true);

  child.emitLine({ type: "transcript", text: "现在几点", at: 2 });
  await sleep(10);
  const r2 = c.getEvents(1);
  assert.deepEqual(r2.events.map((e) => e.type), ["command"]);
  assert.equal(r2.events[0]?.text, "现在几点");
  assert.equal(r2.seq, 2);
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("notifyTts('start') 后说打断词 → bargein；普通说话不打断；notifyTts('end') 回 listening", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  await c.setConfig({ enabled: true });
  const child = spawns[0]!.child;
  child.emitLine({ type: "ready" });
  c.notifyTts("start");
  assert.equal(c.getStatus().state, "speaking");
  child.emitLine({ type: "transcript", text: "今天天气不错" });
  await sleep(10);
  assert.deepEqual(c.getEvents(0).events, []);
  assert.equal(c.getStatus().state, "speaking");
  child.emitLine({ type: "transcript", text: "停一下" });
  await sleep(10);
  const r = c.getEvents(0);
  assert.deepEqual(r.events.map((e) => e.type), ["bargein"]);
  assert.equal(c.getStatus().state, "awaiting_command");
  c.notifyTts("end");
  assert.equal(c.getStatus().state, "awaiting_command", "打断后迟到的 end 不冲掉等待指令窗口");
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("type:error 与 stderr 记进 status.error，不外抛", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  await c.setConfig({ enabled: true });
  const child = spawns[0]!.child;
  child.stderr.write("some diagnostic");
  child.emitLine({ type: "error", error: "model_missing" });
  await sleep(10);
  assert.match(c.getStatus().error ?? "", /model_missing/);
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("setConfig({enabled:false}) 向 stdin 写 stop、结束 stdin、等 close 后 running=false；超时则 kill", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl, stopTimeoutMs: 30 });
  await c.setConfig({ enabled: true });
  const child = spawns[0]!.child;
  const st = await c.setConfig({ enabled: false });
  assert.match(child.stdinText, /\{"cmd":"stop"\}/);
  assert.equal(st.enabled, false);
  assert.equal(st.running, false);
  assert.equal(child.killCalls, 0, "正常 close 不应 kill");

  // 不响应 stop 的子进程：超时后 kill
  const dir2 = tmpDotDir();
  const sp2 = fakeSpawner({ autoCloseOnStdinEnd: false });
  const c2 = createWakeController({ dotDir: dir2, spawnImpl: sp2.spawnImpl, stopTimeoutMs: 30 });
  await c2.setConfig({ enabled: true });
  const st2 = await c2.setConfig({ enabled: false });
  assert.equal(st2.running, false);
  assert.equal(sp2.spawns[0]!.child.killCalls, 1, "超时后应 kill 子进程");
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
});

test("子进程意外退出：最多自动重启 2 次后放弃，不无限 fork", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl, restartDelaysMs: [5, 15] });
  await c.setConfig({ enabled: true });
  assert.equal(spawns.length, 1);
  spawns[0]!.child.crash(1);
  await sleep(30);
  assert.equal(spawns.length, 2, "第一次退避后重启");
  spawns[1]!.child.crash(1);
  await sleep(50);
  assert.equal(spawns.length, 3, "第二次退避后重启");
  spawns[2]!.child.crash(1);
  await sleep(80);
  assert.equal(spawns.length, 3, "两次重启失败后放弃");
  const st = c.getStatus();
  assert.equal(st.running, false);
  assert.match(st.error ?? "", /exit|退出|exited/i);

  // 用户显式再开一次：重新计数并可再拉起
  await c.setConfig({ enabled: true });
  assert.equal(spawns.length, 4);
  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("spawn 同步抛错：setConfig 不炸、记 error、可 stop 收尾", async () => {
  const dir = tmpDotDir();
  let calls = 0;
  const spawnImpl = (() => {
    calls += 1;
    throw new Error("ENOENT python");
  }) as unknown as typeof import("node:child_process").spawn;
  const c = createWakeController({ dotDir: dir, spawnImpl, restartDelaysMs: [5, 10] });
  const st = await c.setConfig({ enabled: true });
  assert.equal(calls, 1);
  assert.equal(st.running, false);
  assert.match(st.error ?? "", /ENOENT/);
  await c.stop();
  await sleep(20);
  const after = calls;
  await sleep(30);
  assert.equal(calls, after, "stop 后不再重启");
  rmSync(dir, { recursive: true, force: true });
});

test("handleWakeHttp：status/config/events/404 与布尔校验", async () => {
  const dir = tmpDotDir();
  const { spawnImpl } = fakeSpawner();
  const c = createWakeController({ dotDir: dir, spawnImpl });
  const q = new URLSearchParams();

  const r1 = await handleWakeHttp({ method: "GET", sub: "/status", query: q, body: null, controller: c });
  assert.equal(r1.status, 200);
  assert.equal((r1.body as Record<string, unknown>).enabled, false);
  assert.equal((r1.body as Record<string, unknown>).running, false);

  const r2 = await handleWakeHttp({ method: "POST", sub: "/config", query: q, body: { enabled: "yes" }, controller: c });
  assert.equal(r2.status, 400);

  const r3 = await handleWakeHttp({ method: "POST", sub: "/config", query: q, body: { enabled: true }, controller: c });
  assert.equal(r3.status, 200);
  assert.equal((r3.body as Record<string, unknown>).ok, true);
  const st = (r3.body as { status: Record<string, unknown> }).status;
  assert.equal(st.enabled, true);
  assert.equal(st.running, true);

  const r4 = await handleWakeHttp({ method: "GET", sub: "/events", query: new URLSearchParams("since=0"), body: null, controller: c });
  assert.equal(r4.status, 200);
  const body4 = r4.body as { events: unknown[]; status: Record<string, unknown> };
  assert.ok(Array.isArray(body4.events));
  assert.equal(body4.status.enabled, true);

  const r5 = await handleWakeHttp({ method: "GET", sub: "/nope", query: q, body: null, controller: c });
  assert.equal(r5.status, 404);
  assert.deepEqual(r5.body, { ok: false, error: "not_found" });

  const r6 = await handleWakeHttp({ method: "PUT", sub: "/status", query: q, body: null, controller: c });
  assert.equal(r6.status, 405);
  const r7 = await handleWakeHttp({ method: "GET", sub: "/config", query: q, body: null, controller: c });
  assert.equal(r7.status, 405);

  await c.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("真实 HTTP 服务 /api/voice/wake/*：状态、开关、事件、打断、鉴权", async () => {
  const dir = tmpDotDir();
  const { spawns, spawnImpl } = fakeSpawner();
  const controller = createWakeController({ dotDir: dir, spawnImpl });
  const TOKEN = "wake-http-token-0123456789";
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: dir },
    token: TOKEN,
    gatewayToken: "gw-token",
    upstreamBaseUrl: "http://127.0.0.1:9",
    probeTimeoutMs: 200,
    wakeController: controller,
  });
  const { port } = await service.start();
  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: `Bearer ${TOKEN}` };
  try {
    // 未鉴权 401
    const unauth = await fetch(`${base}/api/voice/wake/status`);
    assert.equal(unauth.status, 401);

    const s1 = await fetch(`${base}/api/voice/wake/status`, { headers: auth });
    assert.equal(s1.status, 200);
    const b1 = (await s1.json()) as Record<string, unknown>;
    assert.equal(b1.enabled, false);
    assert.equal(b1.running, false);

    const bad = await fetch(`${base}/api/voice/wake/config`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: "true" }),
    });
    assert.equal(bad.status, 400);

    const on = await fetch(`${base}/api/voice/wake/config`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(on.status, 200);
    const onBody = (await on.json()) as { ok: boolean; status: Record<string, unknown> };
    assert.equal(onBody.ok, true);
    assert.equal(onBody.status.enabled, true);
    assert.equal(onBody.status.running, true);
    assert.equal(spawns.length, 1);

    const child = spawns[0]!.child;
    child.emitLine({ type: "ready" });
    child.emitLine({ type: "transcript", text: "你好查理" });
    await sleep(20);
    const ev1 = await fetch(`${base}/api/voice/wake/events?since=0`, { headers: auth });
    assert.equal(ev1.status, 200);
    const ev1Body = (await ev1.json()) as { events: Array<Record<string, unknown>>; status: Record<string, unknown> };
    assert.deepEqual(ev1Body.events.map((e) => e.type), ["wake"]);
    assert.equal(ev1Body.status.state, "awaiting_command");
    const seqAfterWake = Number(ev1Body.status.seq);

    controller.notifyTts("start");
    child.emitLine({ type: "transcript", text: "停一下" });
    await sleep(20);
    const ev2 = await fetch(`${base}/api/voice/wake/events?since=${seqAfterWake}`, { headers: auth });
    const ev2Body = (await ev2.json()) as { events: Array<Record<string, unknown>> };
    assert.deepEqual(ev2Body.events.map((e) => e.type), ["bargein"]);

    const off = await fetch(`${base}/api/voice/wake/config`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(off.status, 200);
    const offBody = (await off.json()) as { status: Record<string, unknown> };
    assert.equal(offBody.status.enabled, false);
    assert.equal(offBody.status.running, false);
    assert.match(child.stdinText, /\{"cmd":"stop"\}/);

    const wrongMethod = await fetch(`${base}/api/voice/wake/status`, { method: "POST", headers: auth });
    assert.equal(wrongMethod.status, 405);
  } finally {
    await service.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
