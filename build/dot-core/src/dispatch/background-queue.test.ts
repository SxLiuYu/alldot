/**
 * src/dispatch/background-queue.test.ts —— 启动队列的验收。
 * 全部用计数闭包，不碰真实模型/账本。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { StartQueue, DEFAULT_START_LIMIT, DEFAULT_MAX_WAITING } from "./background-queue.ts";

test("默认 3 并行：前 3 个 started，第 4 个 queued 且位置从 1 起", () => {
  const started: string[] = [];
  const q = new StartQueue();
  const mk = (id: string) => () => { started.push(id); };
  for (let i = 1; i <= 3; i += 1) {
    assert.deepEqual(q.submit(mk(`r${i}`), `r${i}`), { status: "started", position: 0 });
  }
  assert.deepEqual(q.submit(mk("r4"), "r4"), { status: "queued", position: 1 });
  assert.deepEqual(q.submit(mk("r5"), "r5"), { status: "queued", position: 2 });
  assert.equal(q.active(), 3);
  assert.equal(q.waiting(), 2);
  assert.deepEqual(started, ["r1", "r2", "r3"]);
});

test("第 13 个 submitted 才是 full（3 个在跑 + 8 个位）", () => {
  const q = new StartQueue();
  assert.equal(DEFAULT_START_LIMIT, 3);
  assert.equal(DEFAULT_MAX_WAITING, 8);
  const noop = () => {};
  for (let i = 1; i <= 3; i += 1) assert.equal(q.submit(noop, `r${i}`).status, "started");
  for (let i = 4; i <= 11; i += 1) {
    const r = q.submit(noop, `r${i}`);
    assert.equal(r.status, "queued");
    assert.equal(r.position, i - 3);
  }
  assert.equal(q.waiting(), 8);
  assert.deepEqual(q.submit(noop, "r12"), { status: "full", position: 0 });
  assert.deepEqual(q.submit(noop, "r13"), { status: "full", position: 0 });
  assert.equal(q.waiting(), 8, "full 不该挤掉等待位");
});

test("canAccept()：有在跑槽或等待位时为 true，两者都满为 false，releaseAll 后恢复 true", () => {
  const q = new StartQueue();
  const noop = () => {};
  assert.equal(q.canAccept(), true, "空队列可接纳");
  for (let i = 1; i <= 3; i += 1) q.submit(noop, `r${i}`);
  assert.equal(q.canAccept(), true, "在跑未满时 true");
  for (let i = 4; i <= 11; i += 1) q.submit(noop, `r${i}`);
  assert.equal(q.canAccept(), false, "3 个在跑 + 8 个等待都满时 false");
  q.releaseAll();
  assert.equal(q.canAccept(), true, "releaseAll 后 limit 视为无限");
});

test("canAccept()：running=limit 但等待位未满仍为 true", () => {
  const q = new StartQueue(1, 2, {});
  const noop = () => {};
  q.submit(noop, "r1");
  assert.equal(q.canAccept(), true, "在跑满 1 个但等待位空着");
  q.submit(noop, "r2");
  assert.equal(q.canAccept(), true, "等待位 1/2 仍可接纳");
  q.submit(noop, "r3");
  assert.equal(q.canAccept(), false, "等待位 2/2 满了");
});

test("done() 按 FIFO 启动队首，可以连续启动多个", () => {
  const started: string[] = [];
  const q = new StartQueue();
  const mk = (id: string) => () => { started.push(id); };
  for (let i = 1; i <= 3; i += 1) q.submit(mk(`r${i}`), `r${i}`);
  for (let i = 4; i <= 8; i += 1) q.submit(mk(`r${i}`), `r${i}`);

  q.done();
  assert.deepEqual(started, ["r1", "r2", "r3", "r4"]);
  assert.equal(q.active(), 3);
  assert.equal(q.waiting(), 4);

  q.done(); q.done(); q.done();
  assert.deepEqual(started, ["r1", "r2", "r3", "r4", "r5", "r6", "r7"]);
  assert.equal(q.waiting(), 1);
  assert.equal(q.active(), 3);
});

test("releaseAll() 把所有等待项按 FIFO 全部启动，之后 submit 一律立即启动", () => {
  const started: string[] = [];
  const q = new StartQueue();
  const mk = (id: string) => () => { started.push(id); };
  for (let i = 1; i <= 3; i += 1) q.submit(mk(`r${i}`), `r${i}`);
  for (let i = 4; i <= 11; i += 1) q.submit(mk(`r${i}`), `r${i}`);
  q.releaseAll();
  assert.deepEqual(started, Array.from({ length: 11 }, (_, i) => `r${i + 1}`));
  assert.equal(q.waiting(), 0);
  assert.equal(q.active(), 11);
  assert.equal(q.submit(mk("r12"), "r12").status, "started", "limit 视为无限");
  assert.equal(q.active(), 12);
});

test("start() 同步抛错不卡队列：错误交给 onError，后续继续启动", () => {
  const errors: unknown[] = [];
  const started: string[] = [];
  const q = new StartQueue(1, 8, { onError: (err) => errors.push(err) });
  q.submit(() => { throw new Error("boom-first"); }, "bad");
  q.submit(() => { started.push("r2"); }, "r2");
  assert.deepEqual(q.submit(() => { started.push("r3"); }, "r3"), { status: "queued", position: 1 });

  assert.equal(errors.length, 1);
  assert.match((errors[0] as Error).message, /boom-first/);
  assert.equal(q.active(), 1, "抛错的 start 不该白占槽");
  assert.equal(q.waiting(), 1);
  assert.deepEqual(started, ["r2"]);

  q.done("r2");
  assert.deepEqual(started, ["r2", "r3"], "抛错没把队列卡死，r3 正常补槽启动");
  assert.equal(q.waiting(), 0);
});

test("带 key 的 done 幂等：同一任务终态落地与父轮询删除都调，只补一次槽", () => {
  const started: string[] = [];
  const q = new StartQueue(1, 8);
  q.submit(() => { started.push("r1"); }, "r1");
  q.submit(() => { started.push("r2"); }, "r2");
  q.done("r1");
  q.done("r1");
  assert.deepEqual(started, ["r1", "r2"], "第二次 done 不应再启动别的");
  assert.equal(q.active(), 1);
});

test("cancel() 能摘掉排队项，不影响已在跑的任务", () => {
  const started: string[] = [];
  const q = new StartQueue(1, 8);
  q.submit(() => { started.push("r1"); }, "r1");
  q.submit(() => { started.push("r2"); }, "r2");
  q.submit(() => { started.push("r3"); }, "r3");
  assert.equal(q.cancel("r2"), true);
  assert.equal(q.cancel("r2"), false);
  q.done("r1");
  assert.deepEqual(started, ["r1", "r3"]);
  assert.equal(q.pendingKeys().length, 0);
});
