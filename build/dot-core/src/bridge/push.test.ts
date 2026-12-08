/**
 * push.ts 的测试：飞书返回什么算成功、账本打不开时不许崩，
 * 以及 startPushLoop 的退避/死信时序。
 *
 * 时序测试注入假时钟与事件选择器，把事件放在启动登记之后才出现，
 * 这样测的是真正的「失败重试」路径，又不用等真实 15 秒。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createFeishuWebhookSender,
  pickPushEvents,
  startPushLoop,
  type PushEvent,
  type PushSend,
} from "./push.ts";
import { appendEvent, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";

/** 假时钟：startPushLoop 只能通过注入的 now() 感知时间。 */
function fakeClock(startIso = "2026-12-02T00:00:00.000Z"): { now: () => Date; advance: (ms: number) => void } {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    advance: (ms) => {
      t += ms;
    },
  };
}

/** 给测试用的事件选择器：start 后通过 set() 放事件，模拟运行中新出现的待推事项。 */
function eventSource(): { pick: () => PushEvent[]; set: (events: PushEvent[]) => void } {
  let events: PushEvent[] = [];
  return {
    pick: () => events.slice(),
    set: (next) => {
      events = next;
    },
  };
}

function ev(i: number): PushEvent {
  return { key: `approval:apv_test_${i}`, kind: "approval", text: `要你批一下 ${i}` };
}

function lines(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
}

/** 启动 tick(false) 是微任务；测试用 tickMs=10，等略超一轮即可。 */
const oneTick = () => new Promise((r) => setTimeout(r, 30));

function teardown(dir: string, stop: () => void): void {
  stop();
  rmSync(dir, { recursive: true, force: true });
}

test("飞书 webhook：code=0 算成功", async () => {
  const calls: string[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push(`${url}|${String(init.body)}`);
    return new Response('{"code":0,"msg":"success"}', { status: 200 });
  }) as unknown as typeof fetch;
  const send = createFeishuWebhookSender("https://example.com/hook", fake);
  const r = await send("要你批一下");
  assert.equal(r.ok, true);
  assert.match(calls[0] ?? "", /msg_type/);
});

test("飞书 webhook：非 0 code 与网络错都算失败，并把原因带出来", async () => {
  const bad = (async () =>
    new Response('{"code":19021,"msg":"sign match fail"}', { status: 200 })) as unknown as typeof fetch;
  const r1 = await createFeishuWebhookSender("https://example.com/hook", bad)("x");
  assert.equal(r1.ok, false);
  assert.match(r1.detail, /19021/);

  const boom = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  const r2 = await createFeishuWebhookSender("https://example.com/hook", boom)("x");
  assert.equal(r2.ok, false);
  assert.match(r2.detail, /ECONNREFUSED/);
});

test("pickPushEvents：账本不存在时返回空数组，不抛", () => {
  const out = pickPushEvents("C:/tmp/definitely-not-here/ledger.db", new Date());
  assert.deepEqual(out, []);
});

/** 固定 now = 2026-12-03T12:00:00Z，窗口 15 分钟。 */
const FIXED_NOW = new Date("2026-12-03T12:00:00.000Z");
const isoAgo = (ms: number): string => new Date(FIXED_NOW.getTime() - ms).toISOString();

function setTimestamps(db: ReturnType<typeof makeTempDb>["db"], id: string, created: string, updated: string): void {
  db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(created, updated, id);
}

test("pickPushEvents：21 个新任务 + 1 个昨天建今天完成的老任务，老任务必须在候选里", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    for (let i = 0; i < 21; i++) {
      const id = createTask(t.db, { intent: `新任务${i}`, state: "done" });
      setTimestamps(t.db, id, isoAgo(600_000 - i * 1_000), isoAgo(600_000 - i * 1_000));
    }
    const old = createTask(t.db, { intent: "昨天建今天完成", state: "done" });
    setTimestamps(t.db, old, isoAgo(24 * 3600_000), isoAgo(300_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    const results = out.filter((e) => e.kind === "result").map((e) => e.key);
    assert.equal(results.length, 22, `窗口内 22 个终态任务都要在候选里，实际 ${results.length}`);
    assert.ok(results.includes(`result:${old}`), `昨天建今天完成的任务丢了：${JSON.stringify(results)}`);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：父任务 + 21 个 delegate 子任务后父任务完成，父任务必须在候选里", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "父任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(2 * 3600_000), isoAgo(300_000));
    for (let i = 0; i < 21; i++) {
      const child = createTask(t.db, { intent: `子任务${i}`, state: "queued", source: "delegate" });
      // 子任务建在父任务之后、今天完成之前，旧写法按 created_at DESC 取 20 条会把父任务挤掉。
      setTimestamps(t.db, child, isoAgo(120_000 - i * 1_000), isoAgo(120_000 - i * 1_000));
    }

    const out = pickPushEvents(t.path, FIXED_NOW);
    const results = out.filter((e) => e.kind === "result").map((e) => e.key);
    assert.ok(results.includes(`result:${parent}`), `父任务完成的结果丢了：${JSON.stringify(results)}`);
    assert.equal(results.length, 1, "子任务未终态，不该出现在 result 候选里");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：取消不推、子任务不推、完成的结论跟正文一起推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "查一下昨天的归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "最新是 auction_2026-12-07.json" },
    });

    const cancelled = createTask(t.db, { intent: "被叫停的任务", state: "cancelled" });
    setTimestamps(t.db, cancelled, isoAgo(60_000), isoAgo(40_000));

    const parent = createTask(t.db, { intent: "父任务还在跑", state: "running" });
    const child = createTask(t.db, { intent: "子任务", state: "done", source: "delegate" });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, child);
    setTimestamps(t.db, child, isoAgo(30_000), isoAgo(20_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.deepEqual(
      out.map((e) => e.key),
      [`result:${done}`],
      `只该推那条完成的任务：${JSON.stringify(out.map((e) => e.key))}`,
    );
    assert.match(out[0]?.text ?? "", /^【alldot】做完了：查一下昨天的归档/);
    assert.match(out[0]?.text ?? "", /结论：最新是 auction_2026-12-07\.json/);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：失败任务带原因，取消的子任务一条都不冒出来", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const bad = createTask(t.db, {
      intent: "跑一遍体检",
      state: "failed",
      state_reason: "工作区不存在",
    });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    const parent = createTask(t.db, { intent: "父任务", state: "running" });
    const child = createTask(t.db, { intent: "子任务", state: "cancelled", source: "delegate" });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, child);
    setTimestamps(t.db, child, isoAgo(30_000), isoAgo(20_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.deepEqual(out.map((e) => e.key), [`result:${bad}`]);
    assert.match(out[0]?.text ?? "", /^【alldot】没做成：跑一遍体检/);
    assert.match(out[0]?.text ?? "", /原因：工作区不存在/);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：刚 done 的 30 秒内不推，等 90 秒稳住再推（防里程碑 done→queued 误报）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "多里程碑任务", state: "done" });
    setTimestamps(t.db, id, isoAgo(60_000), isoAgo(30_000));

    assert.deepEqual(pickPushEvents(t.path, FIXED_NOW), [], "30 秒前的 done 还在闪，不推");

    // 同一个任务 95 秒前更新、现在仍是 done（没被 requeue 回去），这时才推
    setTimestamps(t.db, id, isoAgo(60_000), isoAgo(95_000));
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.deepEqual(out.map((e) => e.key), [`result:${id}`]);
  } finally {
    t.cleanup();
  }
});

test("startPushLoop：启动只登记不发；同一 key 失败后不会每个 tick 都调用 sender", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-backoff-"));
  const clock = fakeClock();
  const src = eventSource();
  const seenPath = join(dir, "state", "push-seen.jsonl");
  let calls = 0;
  const sender: PushSend = async () => {
    calls++;
    return { ok: false, detail: "暂时发不出去" };
  };
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath,
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    now: clock.now,
    pickEvents: src.pick,
  });
  try {
    src.set([ev(1)]); // 启动时没这个事件，只有运行中才出现
    await new Promise((r) => setTimeout(r, 0)); // 启动 tick(false) 只登记，不该发
    assert.equal(calls, 0, "启动只登记，不许发送");

    await oneTick();
    assert.equal(calls, 1, "第一次轮询只发一次");
    assert.equal(lines(seenPath).length, 0, "失败不写 seen");

    await oneTick();
    assert.equal(calls, 1, "退避期内不许重试");
  } finally {
    teardown(dir, stop);
  }
});

test("startPushLoop：退避到期才重试，间隔按 15s/30s/60s/120s/300s 递增", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-delays-"));
  const clock = fakeClock();
  const src = eventSource();
  const attemptsAt: number[] = [];
  const sender: PushSend = async () => {
    attemptsAt.push(clock.now().getTime());
    return { ok: false, detail: "依然失败" };
  };
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    now: clock.now,
    pickEvents: src.pick,
    maxAttempts: 10,
    deadLetterPath: join(dir, "state", "dead.jsonl"),
  });
  try {
    src.set([ev(1)]);
    await oneTick();
    assert.equal(attemptsAt.length, 1);

    clock.advance(14_000);
    await oneTick();
    assert.equal(attemptsAt.length, 1, "差 1 秒不到 15s，不许重试");

    clock.advance(1_000); // 15s 到
    await oneTick();
    assert.equal(attemptsAt.length, 2, "15s 后才重试");
    assert.equal(attemptsAt[1] - attemptsAt[0], 15_000);

    clock.advance(29_000);
    await oneTick();
    assert.equal(attemptsAt.length, 2, "第二次失败要等 30s");
    clock.advance(1_000);
    await oneTick();
    assert.equal(attemptsAt.length, 3, "30s 到才重试");
    assert.equal(attemptsAt[2] - attemptsAt[1], 30_000);

    clock.advance(59_000);
    await oneTick();
    assert.equal(attemptsAt.length, 3, "第三次失败要等 60s");
    clock.advance(1_000);
    await oneTick();
    assert.equal(attemptsAt.length, 4, "60s 到才重试");
    assert.equal(attemptsAt[3] - attemptsAt[2], 60_000);
  } finally {
    teardown(dir, stop);
  }
});

test("startPushLoop：不同 key 的退避互不影响", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-keys-"));
  const clock = fakeClock();
  const src = eventSource();
  const attempted: string[] = [];
  const sender: PushSend = async (text) => {
    attempted.push(text);
    return { ok: false, detail: "失败" };
  };
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    now: clock.now,
    pickEvents: src.pick,
    deadLetterPath: join(dir, "state", "dead.jsonl"),
  });
  try {
    src.set([ev(1), ev(2)]);
    await oneTick();
    assert.equal(attempted.length, 2, "两个不同 key 第一轮各发一次");
    assert.notEqual(attempted[0], attempted[1]);

    await oneTick();
    assert.equal(attempted.length, 2, "两个 key 都在退避窗口内");

    clock.advance(15_000);
    await oneTick();
    assert.equal(attempted.length, 4, "15s 后两个 key 都各自重试一次");
  } finally {
    teardown(dir, stop);
  }
});

test("startPushLoop：达到上限写死信、加入 seen、停止重试，且只记一次放弃", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-dead-"));
  const clock = fakeClock();
  const src = eventSource();
  let calls = 0;
  const sender: PushSend = async () => {
    calls++;
    return { ok: false, detail: "彻底失败" };
  };
  const logs: string[] = [];
  const seenPath = join(dir, "state", "push-seen.jsonl");
  const deadPath = join(dir, "state", "push-dead-letter.jsonl");
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath,
    pollSec: 1,
    tickMs: 10,
    log: (line) => logs.push(line),
    now: clock.now,
    pickEvents: src.pick,
    // 使用默认 maxAttempts=5 与默认 deadLetterPath。
  });
  try {
    src.set([ev(1)]);
    // 五次尝试，间隔 15s/30s/60s/120s（第五次前面那次）；第五次失败即放弃。
    for (const delay of [0, 15_000, 30_000, 60_000, 120_000]) {
      clock.advance(delay);
      await oneTick();
    }
    assert.equal(calls, 5, "共尝试 5 次");
    assert.ok(existsSync(deadPath), "写了死信文件");
    const dead = lines(deadPath);
    assert.equal(dead.length, 1, "只写一条死信");
    assert.match(dead[0] ?? "", /"key":"approval:apv_test_1"/);
    assert.match(dead[0] ?? "", /"attempts":5/);
    assert.equal(lines(seenPath).length, 1, "加入 seen");
    assert.equal(logs.filter((l) => l.includes("放弃推送")).length, 1, "只记一次放弃推送");

    clock.advance(600_000); // 远超退避窗口
    await oneTick();
    assert.equal(calls, 5, "放弃后不再调用 sender");
    assert.equal(lines(deadPath).length, 1);
  } finally {
    teardown(dir, stop);
  }
});

test("startPushLoop：sender 慢于 tick 时，同一 key 在 in-flight 期间只发一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-inflight-"));
  const src = eventSource();
  let calls = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sender: PushSend = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 120)); // 慢 sender
    await gate; // 测试放行前保持 in-flight
    return { ok: true, detail: "已发" };
  };
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    pollSec: 1,
    tickMs: 30,
    log: () => {},
    pickEvents: src.pick,
  });
  try {
    await new Promise((r) => setTimeout(r, 0)); // 等启动 tick(false) 登记完
    src.set([ev(1)]);
    await new Promise((r) => setTimeout(r, 120)); // 期间约 4 个 tick，sender 尚未返回
    assert.equal(calls, 1, `sender 慢于 tick 时同一 key 只发一次，实际 ${calls} 次`);
    release();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(calls, 1, "成功写完 seen 后不再重推");
  } finally {
    release();
    teardown(dir, stop);
  }
});

test("startPushLoop：成功写 seen、不写死信", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-ok-"));
  const src = eventSource();
  let calls = 0;
  const sender: PushSend = async () => {
    calls++;
    return { ok: true, detail: "已发" };
  };
  const seenPath = join(dir, "state", "push-seen.jsonl");
  const deadPath = join(dir, "state", "push-dead-letter.jsonl");
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath,
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    pickEvents: src.pick,
  });
  try {
    src.set([ev(1)]);
    await oneTick();
    assert.equal(calls, 1, "成功一次");
    assert.equal(lines(seenPath).length, 1, "成功写 seen");
    await oneTick();
    assert.equal(calls, 1, "成功后不再重推");
    assert.equal(existsSync(deadPath), false, "成功不写死信");
  } finally {
    teardown(dir, stop);
  }
});
