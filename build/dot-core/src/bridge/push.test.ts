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
  shortTaskId,
  startPushLoop,
  type PushEvent,
  type PushSend,
} from "./push.ts";
import { formatProgressText } from "./message-format.ts";
import type { OutboxEvent } from "../outbox/types.ts";
import { appendEvent, createApproval, createMilestone, migrate, updateMilestone } from "../ledger/index.ts";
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

/** 通用时序测试用的事件：notice 仍走 sender（审批卡/paused 已改走出口，不能再用来测退避）。 */
function ev(i: number): PushEvent {
  return { key: `notice:test_${i}`, kind: "notice", text: `停住了 ${i}` };
}

/** 2026-12-15：结果正文不再前置 8 位短号；断言旧文案时直接取正文，并确认没有旧前缀。 */
function untagResult(text: string | undefined, taskId: string): string {
  const t = text ?? "";
  assert.equal(t.startsWith(`#${shortTaskId(taskId)}\n`), false, `结果不再带短号前缀：${t}`);
  return t;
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

test("pickPushEvents：配了公网入口就在审批推文里给同意/拒绝两条签名链接（2026-12-09）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "建日程", state: "awaiting_approval" });
    const { approval } = createApproval(t.db, {
      task_id: taskId,
      tier: 4,
      detail: "test 审批",
      title: "建日程需要批准：报送大讨论成果材料",
      subject_key: "push-link-test",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });

    const withLink = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, {
      base: "https://relay.example.com/dot/",
      secret: "bridge-token-abc",
    });
    const hit = withLink.find((e) => e.key === `approval:${approval.id}`);
    assert.ok(hit, "待批单要进候选");
    assert.match(hit.text, /点一下就批/);
    const agree = /同意 (\S+)/.exec(hit.text)?.[1] ?? "";
    const reject = /拒绝 (\S+)/.exec(hit.text)?.[1] ?? "";
    assert.ok(agree.startsWith(`https://relay.example.com/dot/a/${approval.id}?`), agree);
    assert.ok(reject.startsWith(`https://relay.example.com/dot/a/${approval.id}?`), reject);
    // 两条链接的决定必须真的不同：一个是同意、一个是拒绝。
    assert.match(agree, /d=agree/);
    assert.match(reject, /d=reject/);
    // 推文里不许出现桥 token 本身。
    assert.equal(hit.text.includes("bridge-token-abc"), false, "签名不等于把 token 写进推文");

    // 没配入口就还是老样子：告诉人去界面批，不给假按钮。
    const noLink = pickPushEvents(t.path, FIXED_NOW);
    const plain = noLink.find((e) => e.key === `approval:${approval.id}`);
    assert.ok(plain);
    assert.match(plain.text, /你同意我就去办，办完告诉你/);
    assert.equal(plain.text.includes("/a/"), false);

    // 配了入口但没有密钥（桥 token 没配）也不给链接。
    const noSecret = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, {
      base: "https://relay.example.com/dot",
      secret: null,
    });
    assert.equal((noSecret.find((e) => e.key === `approval:${approval.id}`)?.text ?? "").includes("/a/"), false);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：审批过半（或剩 ≤ 2 小时）还没批，补发一条提醒 approval_reminder:<id>（P0.2）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "建日程", state: "awaiting_approval" });
    const { approval } = createApproval(t.db, {
      task_id: taskId,
      tier: 4,
      detail: "test 审批",
      title: "建日程需要批准：报送材料",
      subject_key: "push-reminder-test",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });
    const link = { base: "https://relay.example.com/dot", secret: "bridge-token-abc" };
    const fresh = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, link);
    assert.equal(fresh.some((e) => e.key === `approval_reminder:${approval.id}`), false, "刚创建不提醒");
    assert.ok(fresh.some((e) => e.key === `approval:${approval.id}`), "首次推送照旧");

    const later = new Date(FIXED_NOW.getTime() + 12 * 3600_000 + 60_000);
    const due = pickPushEvents(t.path, later, undefined, undefined, link);
    const reminder = due.find((e) => e.key === `approval_reminder:${approval.id}`);
    assert.ok(reminder, "过半要补提醒");
    assert.match(reminder.text ?? "", /提醒/);
    assert.match(reminder.text ?? "", /点一下就批/);
    assert.ok(reminder.card, "提醒也带审批卡片");

    // 首推还没发过（isSent 说没发）就不提醒，避免同轮发两张。
    const notSent = pickPushEvents(t.path, later, undefined, undefined, link, { isSent: () => false });
    assert.equal(notSent.some((e) => e.key === `approval_reminder:${approval.id}`), false);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：审批事件带 interactive 卡片，按钮 value 里有 approvalId 和 decision（2026-12-09）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "建日程", state: "awaiting_approval" });
    const { approval } = createApproval(t.db, {
      task_id: taskId,
      tier: 2,
      detail: "test 审批",
      title: "建日程需要批准：报送材料",
      subject_key: "push-card-test",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });

    const out = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, {
      base: "https://relay.example.com/dot",
      secret: "bridge-token-abc",
    });
    const hit = out.find((e) => e.key === `approval:${approval.id}`);
    assert.ok(hit, "待批单要进候选");
    assert.ok(hit.card, "审批事件必须带卡片");
    const json = JSON.stringify(hit.card);
    // 标题写清事由，不露内部档位
    assert.match(json, /想请你点头/);
    assert.match(json, /报送材料/);
    assert.equal(/第 \d+ 档/.test(json), false, `卡片不许露档位：${json.slice(0, 300)}`);
    // 两个按钮的 value 各带 approvalId + decision
    assert.ok(json.includes(`"approvalId":"${approval.id}"`), `卡片要带批单号：${json.slice(0, 300)}`);
    assert.ok(json.includes('"decision":"agree"'), "同意按钮带 decision=agree");
    assert.ok(json.includes('"decision":"reject"'), "拒绝按钮带 decision=reject");
    // 卡片也要带 8 位任务短号：应用机器人只发卡、不发上面的 text（2026-12-14）。
    const shortTag = `#${taskId.slice(5, 13)}`;
    assert.ok(json.includes(shortTag), `卡片要带任务短号 ${shortTag}：${json.slice(0, 300)}`);
    // text 通道（webhook 兜底）同样用新文案
    assert.match(hit.text, /想请你点头：建日程需要批准：报送材料/);

    // result/progress 事件不带卡片，非审批推送保持文本
    const done = createTask(t.db, { intent: "普通任务", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    const out2 = pickPushEvents(t.path, FIXED_NOW);
    for (const e of out2.filter((x) => x.kind !== "approval")) {
      assert.equal(e.card, undefined, `${e.key} 不该带卡片`);
    }
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：自我优化提案卡正文是「想改什么/为什么/风险」，不再把标题当正文重复两遍（2026-12-11）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 自我优化提案（selfimprove/index.ts 的 persistProposal）：kind=question、task_id=null，
    // detail_json 里带 why/proposedChange/risk，标题是「自我优化提案：…」。
    const { approval } = createApproval(t.db, {
      task_id: null,
      kind: "question",
      tier: 3,
      title: "自我优化提案：email 步骤的重试策略提示词（环节名：email）",
      detail: {
        proposal_id: "prop_1",
        kind: "prompt",
        target: "email 步骤的重试策略提示词",
        why: "邮件重试三次都用同一句提示词，失败后不换路子。",
        evidence: "task_9 三次重试",
        proposedChange: "把 email 步骤的重试提示词改成「换一种取信方式再试」",
        risk: "改提示词可能让正常路径变啰嗦",
        expectedGain: "重试成功率上去",
      },
      subject_key: "self_proposal:prop_1",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });
    // 普通工具审批（detail 不带 why/proposedChange）对照：走原路一个字不动。
    const taskId = createTask(t.db, { intent: "建日程", state: "awaiting_approval" });
    const { approval: plain } = createApproval(t.db, {
      task_id: taskId,
      tier: 2,
      detail: "test 审批",
      title: "建日程需要批准：报送材料",
      subject_key: "push-plain-vs-proposal",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `approval:${approval.id}`);
    assert.ok(hit, "提案单要进候选");
    // 标题保持现有，正文是三行素材。
    assert.match(hit.text, /想请你点头：自我优化提案：email 步骤的重试策略提示词/);
    assert.match(hit.text, /想改什么：把 email 步骤的重试提示词改成「换一种取信方式再试」/);
    assert.match(hit.text, /为什么：邮件重试三次都用同一句提示词，失败后不换路子。/);
    assert.match(hit.text, /风险：改提示词可能让正常路径变啰嗦/);
    // 标题不许当正文重复第二遍。
    const body = hit.text.split("\n").slice(1).join("\n");
    assert.equal(body.includes("自我优化提案：email"), false, `标题重复进正文了：${body}`);
    // 卡片同样三行，按钮照旧。
    const cardJson = JSON.stringify(hit.card);
    assert.ok(cardJson.includes("想改什么"), cardJson.slice(0, 400));
    assert.ok(cardJson.includes("为什么：邮件重试三次都用同一句提示词"));
    assert.ok(cardJson.includes("风险：改提示词可能让正常路径变啰嗦"));
    assert.ok(cardJson.includes(`"approvalId":"${approval.id}"`));
    assert.ok(cardJson.includes('"decision":"agree"'));

    // 普通工具审批卡原路不动：正文没有提案三行。
    const plainHit = out.find((e) => e.key === `approval:${plain.id}`);
    assert.ok(plainHit);
    assert.equal(/想改什么|为什么：|风险：/.test(plainHit.text), false, `普通卡不该带提案三行：${plainHit.text}`);
    assert.match(plainHit.text, /想请你点头：建日程需要批准：报送材料/);
  } finally {
    t.cleanup();
  }
});

test("startPushLoop：审批卡只进出口提交处，sender 一次都不调（2026-12-09 卡片口径改）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-card-"));
  const src = eventSource();
  let senderCalls = 0;
  const sender: PushSend = async () => {
    senderCalls += 1;
    return { ok: true, detail: "已发" };
  };
  const submitted: OutboxEvent[] = [];
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    pickEvents: src.pick,
    submitEvent: (event) => submitted.push(event),
  });
  try {
    src.set([
      { key: "approval:apv_c1", kind: "approval", text: "要你批一下", card: { header: { title: { content: "卡" } } } },
    ]);
    await oneTick();
    assert.equal(senderCalls, 0, "审批卡不许再直接交给 sender");
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.kind, "approval");
    assert.equal(submitted[0]?.key, "approval:apv_c1");
    assert.equal(submitted[0]?.text, "要你批一下");
  } finally {
    teardown(dir, stop);
  }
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
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: "完成" } });
    }
    const old = createTask(t.db, { intent: "昨天建今天完成", state: "done" });
    setTimestamps(t.db, old, isoAgo(24 * 3600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: old, type: "worker_conclusion", payload: { text: "完成" } });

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
    appendEvent(t.db, { task_id: parent, type: "worker_conclusion", payload: { text: "完成" } });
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
    // 说人话（2026-12-11）：完成推送就是正文，不再拼「做完了：意图」标题和「结论：」前缀；
    // 2026-12-14：连【charlie】前缀也去掉。
    assert.match(untagResult(out[0]?.text, done), /^最新是 auction_2026-12-07\.json/);
    assert.equal(out[0]?.text.includes("做完了"), false, "完成推送不带「做完了：」");
    assert.equal(out[0]?.text.includes("结论："), false, "完成推送不带「结论：」");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：来源通道按 source_ref.channel 归一，坏 JSON/缺失/认不出都回退飞书", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const cases: Array<{ name: string; sourceRef: string | null; expected: string }> = [
      { name: "坏 JSON 回退 source", sourceRef: "{not-json", expected: "feishu" },
      { name: "source_ref 缺失", sourceRef: null, expected: "feishu" },
      { name: "channel 认不出", sourceRef: '{"channel":"weird"}', expected: "feishu" },
      { name: "xiaozhi", sourceRef: '{"channel":"xiaozhi"}', expected: "voice" },
      { name: "opensky", sourceRef: '{"channel":"opensky"}', expected: "voice" },
      { name: "dsbot", sourceRef: '{"channel":"dsbot"}', expected: "feishu" },
    ];
    const ids: string[] = [];
    for (const [i, c] of cases.entries()) {
      const id = createTask(t.db, { intent: `通道测试${i}`, state: "done", source: "dsbot" });
      t.db.prepare("UPDATE tasks SET source_ref = ? WHERE id = ?").run(c.sourceRef, id);
      setTimestamps(t.db, id, isoAgo(600_000), isoAgo(300_000));
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: "办好了" } });
      ids.push(id);
    }
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.length, cases.length, `每条任务推一条：${JSON.stringify(out.map((e) => e.key))}`);
    for (const [i, c] of cases.entries()) {
      const hit = out.find((e) => e.key === `result:${ids[i]}`);
      assert.ok(hit, `${c.name} 要进候选`);
      assert.equal(hit?.channel, c.expected, c.name);
    }
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：多条结论挑交付物那条，催写应答段（自辩）不作结论（2026-12-09 真机）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "读邮箱列邮件清单", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    // 第一轮收工：交付物 v1（后来被补全的版本取代）。
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "清单 v1（29 封）：1. 邮件A 2. 邮件B" } });
    // 第二轮：交付检查打回两次（worker_pushback_no_write）后收工，结论是「为什么不写文件」的自辩。
    appendEvent(t.db, {
      task_id: done,
      type: "worker_pushback_no_write",
      payload: { step: 5, pushback: 1, limit: 2, real_actions: 9, preview: "做完了" },
    });
    appendEvent(t.db, {
      task_id: done,
      type: "worker_pushback_no_write",
      payload: { step: 6, pushback: 2, limit: 2, real_actions: 9, preview: "交付物不是文件" },
    });
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "这里不能执行写入，任务明确禁止写文件。请放行。" } });
    // 第三轮收工：补全后的交付物 v2（最新版）。
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "清单 v2（最新 30 封）：1. 邮件A 2. 邮件B 3. 邮件C" } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${done}`);
    assert.ok(hit, "完成的任务要进候选");
    assert.match(hit.text, /清单 v2（最新 30 封）/, "要推最新那条交付物");
    assert.equal(/请放行/.test(hit.text), false, "催写应答段（自辩）不该被当结论推");
    assert.equal(/清单 v1/.test(hit.text), false, "旧一轮的交付物被新一轮取代");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：结论全是催写应答段时退回最长的一条（信息最密）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "纯问答任务", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    // 两条结论前面都跟着催写打回（都被守门误伤），只剩自辩可选：取最长的那条。
    appendEvent(t.db, {
      task_id: done,
      type: "worker_pushback_no_write",
      payload: { step: 3, pushback: 1, limit: 2, real_actions: 2, preview: "做完了" },
    });
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "短自辩：不写文件。" } });
    appendEvent(t.db, {
      task_id: done,
      type: "worker_pushback_no_write",
      payload: { step: 5, pushback: 2, limit: 2, real_actions: 2, preview: "又做完了" },
    });
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "长自辩：原任务写明直接回复不写文件，理由一二三，写文件反而违反指令，所以按原约束收工。" },
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${done}`);
    assert.ok(hit);
    assert.match(hit.text, /长自辩/, "全是应答段时取最长（信息最密）的一条");
    assert.equal(/短自辩/.test(hit.text), false);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：结果正文完整推送；超 300 字不省略，超单条长度时分段且首尾都在", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const short = createTask(t.db, { intent: "归档", state: "done" });
    setTimestamps(t.db, short, isoAgo(600_000), isoAgo(300_000));
    const shortText = "已存到 12月待办-20261211.md";
    appendEvent(t.db, { task_id: short, type: "worker_conclusion", payload: { text: shortText } });

    const mid = createTask(t.db, { intent: "整理本月清单", state: "done" });
    setTimestamps(t.db, mid, isoAgo(600_000), isoAgo(300_000));
    const midText =
      "我把企微历史消息（30 天）、公司邮箱、飞书日历都翻了一遍，整理成本月清单，存到 12月待办-20261211.md。" +
      "今天必须处理的三件事：一、找张三确认合同（今天下班前）；二、给李四回邮件并附上报价单；三、把周报提交到系统里。";
    appendEvent(t.db, { task_id: mid, type: "worker_conclusion", payload: { text: midText } });

    // 约 700 字，复现本次被 PUSH_BODY=300 截断的清单形态：最后一条和截止时间必须完整出现。
    const over = createTask(t.db, { intent: "列清单", state: "done" });
    setTimestamps(t.db, over, isoAgo(600_000), isoAgo(300_000));
    const item = (n: number): string => `${String(n).padStart(2, "0")}. 邮件标题｜发件人${String(n).padStart(2, "0")}\n`;
    const long = ("已读完，清单如下。\n" + Array.from({ length: 30 }, (_, k) => item(k + 1)).join("") + "30. 述职材料截止时间：今天 18:00。").trim();
    appendEvent(t.db, { task_id: over, type: "worker_conclusion", payload: { text: long } });

    // 真正超过单条分段长度时必须拆成多条；去掉每条序号包装后应能逐字拼回正文。
    const massive = createTask(t.db, { intent: "列超长清单", state: "done" });
    setTimestamps(t.db, massive, isoAgo(600_000), isoAgo(300_000));
    const massiveText = ("已读完，完整清单如下。\n" + Array.from({ length: 200 }, (_, k) => item(k + 1)).join("") + "最后一行：全部结束。").trim();
    appendEvent(t.db, { task_id: massive, type: "worker_conclusion", payload: { text: massiveText } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const bodyOf = (id: string): string => {
      const hit = out.find((e) => e.key === `result:${id}`);
      assert.ok(hit, `任务 ${id} 要进候选`);
      return untagResult(hit.text, id);
    };

    assert.equal(bodyOf(short), shortText, "短结论全文照发");
    assert.equal(bodyOf(mid), midText, "中等清单全文照发，不掐句数");
    assert.ok(long.length > 300, `回归样例必须超过旧的 300 字限制：${long.length}`);
    assert.equal(bodyOf(over), long, "超过 300 字仍须逐字完整，不许补省略号");
    assert.match(bodyOf(over), /述职材料截止时间：今天 18:00。$/);
    assert.equal(bodyOf(over).endsWith("…"), false);

    const parts = out.filter((e) => e.key.startsWith(`result:${massive}:part:`));
    assert.ok(parts.length > 1, `超过单条长度要分多条，实际 ${parts.length}`);
    assert.deepEqual(parts.map((e) => e.key), parts.map((_, i) => `result:${massive}:part:${i + 1}`));
    const rebuilt = parts.map((e) => untagResult(e.text, massive)).join("");
    assert.equal(rebuilt, massiveText, "分段只能改消息包装，不能删任何正文");
    assert.equal(parts.some((e) => /（\d+\/\d+ 段）/.test(e.text)), false, "不再带分段前缀");
    assert.match(parts[parts.length - 1]?.text ?? "", /最后一行：全部结束。$/);
    assert.equal(parts.some((e) => e.text.includes("…")), false, "分段后不许用省略号代替内容");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：结果去掉短号和分段前缀；Markdown 表格转成纯文本条目", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "查邮箱", state: "done" });
    setTimestamps(t.db, id, isoAgo(600_000), isoAgo(300_000));
    const text = "结果如下：\n| 邮箱 | 邮件 | 要点 |\n| --- | --- | --- |\n| Gmail | A | 未读 |\n| QQ | B | 安全 |\n看完就这些。";
    appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text } });
    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${id}`);
    assert.ok(hit);
    assert.equal(hit.text.includes("#"), false, "不再带短号");
    assert.equal(hit.text.includes("|"), false, "表格竖线不再露出来");
    assert.ok(hit.text.includes("· Gmail：A：未读"));
    assert.ok(hit.text.includes("· QQ：B：安全"));
    assert.ok(hit.text.includes("看完就这些。"));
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
    assert.match(untagResult(out[0]?.text, bad), /^没做成：跑一遍体检/);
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
    appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: "完成" } });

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
  // 启动 tick(false) 在 startPushLoop 返回前就同步跑完，notice 事件会在登记阶段落 seen；
  // 所以事件要在启动后才放出来，测的才是真正的 announce/重试路径。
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
    assert.equal(calls, 0, "启动只登记，不许发送");
    src.set([ev(1)]);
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
    assert.match(dead[0] ?? "", /"key":"notice:test_1"/);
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

test("startPushLoop：markApprovalSent 登记的审批卡不再重复推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-mark-sent-"));
  const src = eventSource();
  let calls = 0;
  const sender: PushSend = async () => {
    calls += 1;
    return { ok: true, detail: "已发" };
  };
  const stop = startPushLoop({
    ledgerPath: join(dir, "unused.db"),
    sender,
    seenPath: join(dir, "state", "push-seen.jsonl"),
    pollSec: 1,
    tickMs: 10,
    log: () => {},
    pickEvents: src.pick,
  });
  try {
    const event: PushEvent = { key: "approval:apv_marked", kind: "approval", text: "要你批一下" };
    stop.markApprovalSent(event.key);
    src.set([event]);
    await oneTick();
    assert.equal(calls, 0, "重发成功的卡已被登记，推送循环不该再推");
  } finally {
    teardown(dir, stop);
  }
});

// ── G2：长任务进度推送 ────────────────────────────────────────────────────
const TEN_MIN = 600_000;
const bucketOf = (d: Date): number => Math.floor(d.getTime() / TEN_MIN);

/** 合成一步：文案只从 steps 表数 seq / status。「已跑多久」按最早一条 step 的 started_at 算，
 *  所以 startedAt 默认放在 6 分钟前（和「跑超 5 分钟」的门槛同侧）。 */
function addStep(
  db: ReturnType<typeof makeTempDb>["db"],
  taskId: string,
  seq: number,
  status: string,
  startedAt = isoAgo(6 * 60_000),
): void {
  db.prepare(
    `INSERT INTO steps (id, task_id, seq, plan_version, run_epoch, kind, subject_key, side_effect, status, started_at)
     VALUES (?, ?, ?, 1, 0, 'tool', ?, 'safe', ?, ?)`,
  ).run(`step_${taskId}_${seq}`, taskId, seq, `subj_${taskId}_${seq}`, status, startedAt);
}

/** 合成一条花费，走 spend_ledger；sumSpend 从这张表汇总。 */
function addSpend(db: ReturnType<typeof makeTempDb>["db"], taskId: string, input: number, output: number): void {
  db.prepare(
    `INSERT INTO spend_ledger (id, task_id, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(`spend_${taskId}_${input}_${output}`, taskId, input, output, isoAgo(60_000));
}

test("pickPushEvents：运行 6 分钟的顶层任务产出 progress，文案含步数和 token", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "整理季度报表", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    addStep(t.db, id, 2, "succeeded");
    addStep(t.db, id, 3, "started");
    addSpend(t.db, id, 1200, 300);

    const out = pickPushEvents(t.path, FIXED_NOW);
    const p = out.find((e) => e.kind === "progress");
    assert.ok(p, "运行 6 分钟的任务要产出 progress");
    assert.equal(p.key, `progress:${id}:${bucketOf(FIXED_NOW)}`);
    assert.match(p.text, /整理季度报表/);
    // D6：分母去掉，改「已落账 N 步」+「最近一步：<状态>」。
    assert.match(p.text, /已做 3 步/);
    assert.match(p.text, /最近一步：进行中/);
    assert.equal(/第 \d+\/\d+ 步/.test(p.text), false, "不再出现 x/y 步");
    assert.match(p.text, /花了 1500 token/);
    assert.match(p.text, /已跑 6 分钟/);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：progress 的 key 按 10 分钟桶去重，同一桶相同、跨桶不同", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "长时间任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(11 * 60_000), isoAgo(60_000));

    const keyOf = (at: Date): string | undefined =>
      pickPushEvents(t.path, at).find((e) => e.kind === "progress")?.key;

    const k1 = keyOf(FIXED_NOW);
    const kSame = keyOf(new Date(FIXED_NOW.getTime() + 60_000));
    const kNext = keyOf(new Date(FIXED_NOW.getTime() + TEN_MIN));
    assert.equal(k1, `progress:${id}:${bucketOf(FIXED_NOW)}`);
    assert.equal(kSame, k1, "同一 10 分钟桶内 key 不变");
    assert.equal(kNext, `progress:${id}:${bucketOf(FIXED_NOW) + 1}`);
    assert.notEqual(kNext, k1, "跨桶 key 必须不同");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：done/failed/cancelled 终态任务不产出 progress", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    for (const state of ["done", "failed", "cancelled"] as const) {
      const id = createTask(t.db, { intent: `终态-${state}`, state });
      setTimestamps(t.db, id, isoAgo(20 * 60_000), isoAgo(300_000));
    }
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.kind === "progress").length, 0, "终态任务不该报进度");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：子任务不产出 progress，顶层父任务照常产出", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层长任务", state: "running" });
    setTimestamps(t.db, parent, isoAgo(8 * 60_000), isoAgo(60_000));
    const child = createTask(t.db, { intent: "子任务", state: "running", source: "delegate" });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, child);
    setTimestamps(t.db, child, isoAgo(8 * 60_000), isoAgo(60_000));

    const out = pickPushEvents(t.path, FIXED_NOW).filter((e) => e.kind === "progress");
    assert.deepEqual(out.map((e) => e.key), [`progress:${parent}:${bucketOf(FIXED_NOW)}`]);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：跑不满 5 分钟不产出 progress", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "刚启动", state: "running" });
    setTimestamps(t.db, id, isoAgo(4 * 60_000), isoAgo(10_000));
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.kind === "progress").length, 0);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：还没落一步的长任务不显示步数字样、不出现 /0，只报 token 和时长（复核 N1）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "刚起手的任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addSpend(t.db, id, 900, 100);

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p, "跑超 5 分钟、还没落步的任务照报进度");
    assert.equal(p.text.includes("/0"), false, `0 步任务不该出现 /0：${p.text}`);
    assert.equal(/第 \d+\/\d+ 步/.test(p.text), false, `不该出现「第 x/y 步」：${p.text}`);
    assert.equal(/步/.test(p.text), false, `0 步任务不该出现步数字样：${p.text}`);
    assert.match(p.text, /花了 1000 token/);
    assert.match(p.text, /已跑 6 分钟/);
  } finally {
    t.cleanup();
  }
});

// ── 主动任务默认不推「还在办」进度（2026-12-25）：主动监控只推结论不推进度。
//    真机反馈「交易时段行情监控」跑着还在推「还在办：…已跑 N 分钟」；
//    proactive 来源默认静默进度，显式写 [push:progress] 才开。 ─────────────────

test("pickPushEvents：proactive 任务跑超 5 分钟也不推 progress（只推结论，不推「还在办」）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, {
      intent: "交易时段 A 股行情监控",
      state: "running",
      source: "proactive",
    });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    addSpend(t.db, id, 16000, 0);
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.kind === "progress").length, 0, "主动任务默认不报进度");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：proactive 任务显式写 [push:progress] 才照原规则推 progress", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, {
      intent: "交易时段 A 股行情监控 [push:progress]",
      state: "running",
      source: "proactive",
    });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "started");
    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p, "显式 [push:progress] 要开进度");
    assert.equal(p.key, `progress:${id}:${bucketOf(FIXED_NOW)}`);
    assert.match(p.text, /还在办：/);
    assert.match(p.text, /已跑 6 分钟/, "仍受 5 分钟门槛与 10 分钟桶约束");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：非 proactive 任务（默认 / feishu）无标记仍照常推 progress", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const plain = createTask(t.db, { intent: "整理季度报表", state: "running" });
    setTimestamps(t.db, plain, isoAgo(6 * 60_000), isoAgo(60_000));
    const feishu = createTask(t.db, { intent: "飞书来的长任务", state: "running", source: "feishu" });
    setTimestamps(t.db, feishu, isoAgo(6 * 60_000), isoAgo(60_000));
    const keys = pickPushEvents(t.path, FIXED_NOW)
      .filter((e) => e.kind === "progress")
      .map((e) => e.key)
      .sort();
    assert.deepEqual(
      keys,
      [`progress:${plain}:${bucketOf(FIXED_NOW)}`, `progress:${feishu}:${bucketOf(FIXED_NOW)}`].sort(),
    );
  } finally {
    t.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D6 / AC5：进度口径 = 已落账 N 步 + 最近一步（中文状态）+ 里程碑 k/n（clamp）。
// ────────────────────────────────────────────────────────────────────────────

test("D6：最近一步只报中文状态、不露内部工具名，也不印英文状态词", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "查邮箱并汇总", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    addStep(t.db, id, 2, "failed");
    t.db.prepare("UPDATE steps SET tool = ? WHERE id = ?").run("query_email", `step_${id}_2`);

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p);
    assert.match(p.text, /已做 2 步/);
    assert.match(p.text, /最近一步：失败/);
    assert.equal(p.text.includes("query_email"), false, `进度不许露工具名：${p.text}`);
    assert.equal(
      /succeeded|failed|interrupted|skipped|rolled_back|pending|started/.test(p.text),
      false,
      `不许印英文状态：${p.text}`,
    );
  } finally {
    t.cleanup();
  }
});

test("D6：有进度段时追加「第 k/n 段：标题」，k = 已完成 + 1", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "三段式长任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    const m1 = createMilestone(t.db, { task_id: id, seq: 1, title: "收集", done_when: "收集完" });
    createMilestone(t.db, { task_id: id, seq: 2, title: "整理", done_when: "整理完" });
    createMilestone(t.db, { task_id: id, seq: 3, title: "交付", done_when: "交付完" });
    updateMilestone(t.db, m1.id, { state: "done" });

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p);
    assert.match(p.text, /第 2\/3 段：整理/);
  } finally {
    t.cleanup();
  }
});

test("D6：里程碑全部完成时 k 被 clamp 到 n", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "全部收尾的长任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    const m1 = createMilestone(t.db, { task_id: id, seq: 1, title: "收集", done_when: "ok" });
    const m2 = createMilestone(t.db, { task_id: id, seq: 2, title: "整理", done_when: "ok" });
    updateMilestone(t.db, m1.id, { state: "done" });
    updateMilestone(t.db, m2.id, { state: "done" });

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p);
    assert.match(p.text, /第 2\/2 段：整理/);
    assert.equal(/第 3\/2 段/.test(p.text), false, "不能出现 k > n");
  } finally {
    t.cleanup();
  }
});

test("D6：skipped 的里程碑不算完成（k 不跳过它）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "有跳过的长任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "succeeded");
    const m1 = createMilestone(t.db, { task_id: id, seq: 1, title: "第一步", done_when: "ok" });
    const m2 = createMilestone(t.db, { task_id: id, seq: 2, title: "第二步", done_when: "ok" });
    createMilestone(t.db, { task_id: id, seq: 3, title: "第三步", done_when: "ok" });
    updateMilestone(t.db, m1.id, { state: "done" });
    updateMilestone(t.db, m2.id, { state: "skipped" });

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p);
    assert.match(p.text, /第 2\/3 段：第二步/, "跳过的不算完成，k 停在第二步");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：「已跑」从第一条 step 的 started_at 算，排队久才开跑不报排队时长（复核 N2）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 排队 2 小时才开跑，7 分钟前落了第一步
    const id = createTask(t.db, { intent: "排队很久的任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(120 * 60_000), isoAgo(60_000));
    addStep(t.db, id, 1, "started", isoAgo(7 * 60_000));

    const p = pickPushEvents(t.path, FIXED_NOW).find((e) => e.kind === "progress");
    assert.ok(p);
    assert.match(p.text, /已跑 7 分钟/);
    assert.equal(p.text.includes("120"), false, `不该按 created_at 报排队时长：${p.text}`);

    // 同样排队 2 小时，但 2 分钟前才开跑：门槛也从开跑算，不推
    const t2 = makeTempDb();
    try {
      migrate(t2.db);
      const id2 = createTask(t2.db, { intent: "刚开跑", state: "running" });
      setTimestamps(t2.db, id2, isoAgo(120 * 60_000), isoAgo(60_000));
      addStep(t2.db, id2, 1, "started", isoAgo(2 * 60_000));
      assert.deepEqual(
        pickPushEvents(t2.path, FIXED_NOW).filter((e) => e.kind === "progress"),
        [],
        "开跑才 2 分钟，不到 5 分钟门槛，不推",
      );
    } finally {
      t2.cleanup();
    }
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：等人批的 running 任务不推「还在跑」，审批推文照发", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "等批的长任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(8 * 60_000), isoAgo(60_000));
    createApproval(t.db, {
      task_id: id,
      tier: 4,
      detail: "test 审批",
      title: "要动文件",
      subject_key: "progress-await-test",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.kind === "progress").length, 0, "等人批就不是「还在跑」");
    assert.equal(out.filter((e) => e.kind === "approval").length, 1, "审批推文照发");
  } finally {
    t.cleanup();
  }
});

test("startPushLoop：progress 走真 pickPushEvents，同桶只推一次、跨桶换 key 再推（复核 N8 补口）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-progress-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:00:00.000Z");
  const sent: string[] = [];
  const sender: PushSend = async (text) => {
    sent.push(text);
    return { ok: true, detail: "已发" };
  };
  const seenPath = join(dir, "state", "push-seen.jsonl");
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "长任务", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    const stop = startPushLoop({
      ledgerPath: t.path,
      sender,
      seenPath,
      pollSec: 1,
      tickMs: 10,
      log: () => {},
      now: clock.now,
      // progress 只进出口，不走 fake sender；用注入口断言事件内容。
      submitEvent: (e) => { sent.push(e.text); },
    });
    try {
      // 启动那一下只登记不发：当前桶的 key 落进 seen
      await oneTick();
      assert.equal(sent.length, 0, "启动只登记，不许发送");

      clock.advance(TEN_MIN); // 换桶 → 新 key
      await oneTick();
      assert.equal(sent.length, 1, "跨桶后发一条");
      assert.match(sent[0] ?? "", /^还在办：长任务/);
      assert.equal(sent[0]?.includes("#"), false, "进度文案不再带短号");
      assert.equal(lines(seenPath).length, 1, "progress key 落进 seen");

      await oneTick();
      await oneTick();
      assert.equal(sent.length, 1, "同一个桶只推一次");

      clock.advance(TEN_MIN);
      await oneTick();
      assert.equal(sent.length, 2, "再跨桶再推一条（key 换桶号）");
    } finally {
      stop();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pickPushEvents：source_ref.trigger 存在时进度标题用触发器名，taskTemplate 全文不漏进首行", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const template = "交易时段 A 股行情监控。先看当前北京时间：只在工作日 9:30-15:00 推送，周末与法定节假日休市不推。";
    const id = createTask(t.db, { intent: template, state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    t.db.prepare("UPDATE tasks SET source_ref = ? WHERE id = ?").run(
      JSON.stringify({ trigger: "交易时段行情监控", via: "proactive" }),
      id,
    );
    const out = pickPushEvents(t.path, FIXED_NOW);
    const prog = out.find((e) => e.kind === "progress");
    assert.ok(prog, "running 任务有进度事件");
    assert.ok(prog!.text.startsWith("还在办：交易时段行情监控"), `首行应为触发器名：${prog!.text}`);
    assert.equal(prog!.text.includes("先看当前北京时间"), false, "taskTemplate 全文不能漏进首行");
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：source_ref 坏 JSON 回落任务意图，进度标题仍用 intent", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "整理季度报表", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    t.db.prepare("UPDATE tasks SET source_ref = ? WHERE id = ?").run("{坏 JSON", id);
    const out = pickPushEvents(t.path, FIXED_NOW);
    const prog = out.find((e) => e.kind === "progress");
    assert.ok(prog, "running 任务有进度事件");
    assert.ok(prog!.text.startsWith("还在办：整理季度报表"), `坏 JSON 应回落 intent：${prog!.text}`);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：顶层 paused 推一次原因，子任务 paused 不推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const paused = createTask(t.db, {
      intent: "等确认",
      state: "paused",
      state_reason: "等你确认目标文件夹",
    });
    setTimestamps(t.db, paused, isoAgo(600_000), isoAgo(95_000));
    const parent = createTask(t.db, { intent: "父任务还在跑", state: "running" });
    const child = createTask(t.db, {
      intent: "子任务暂停",
      state: "paused",
      state_reason: "子任务原因",
      source: "delegate",
    });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, child);
    setTimestamps(t.db, child, isoAgo(30_000), isoAgo(20_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.deepEqual(out.map((e) => e.key), [`paused:${paused}:${isoAgo(95_000)}`]);
    assert.equal(out[0]?.kind, "paused");
    assert.equal(
      out[0]?.text,
      `#${shortTaskId(paused)} 停住了：等你确认目标文件夹。回 #${shortTaskId(paused)} 看详情`,
    );
  } finally {
    t.cleanup();
  }
});

test("paused 推送：稳定期内不推；过了稳定期推一次，后续轮次靠 seen 去重", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-paused-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:00:00.000Z");
  const sent: string[] = [];
  const submitted: OutboxEvent[] = [];
  const sender: PushSend = async () => {
    assert.fail("paused 只走出口，不许直发 sender");
  };
  try {
    migrate(t.db);
    const stop = startPushLoop({
      ledgerPath: t.path,
      sender,
      seenPath: join(dir, "state", "push-seen.jsonl"),
      pollSec: 1,
      tickMs: 10,
      log: () => {},
      now: clock.now,
      submitEvent: (e) => {
        submitted.push(e);
        sent.push(e.text);
      },
    });
    try {
      await oneTick(); // 启动登记时还没有暂停任务
      const paused = createTask(t.db, {
        intent: "等确认",
        state: "paused",
        state_reason: "等你确认目标文件夹",
      });
      setTimestamps(t.db, paused, isoAgo(600_000), isoAgo(30_000));
      assert.deepEqual(pickPushEvents(t.path, clock.now()), [], "刚暂停 30 秒还在稳定期，不推");

      setTimestamps(t.db, paused, isoAgo(600_000), isoAgo(95_000));
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(sent.length, 1, "过了稳定期推一次");
      assert.equal(submitted[0]?.kind, "paused");
      assert.match(sent[0] ?? "", new RegExp(`^#${shortTaskId(paused)} 停住了：`));
      await oneTick();
      await oneTick();
      assert.equal(sent.length, 1, "暂停原因跨轮只推一次");
    } finally {
      stop();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 巡检静默（2026-12-10）：[push:silent] 空轮不推、有新增推、失败推 ─────────

test("pickPushEvents：[push:silent] 空轮（结论「本轮无新增」）不推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "企微+邮箱工作巡检 [push:silent]", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "【无新增】企微、邮箱都没有新东西" },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(
      out.filter((e) => e.key === `result:${done}`).length,
      0,
      `空轮不该推：${JSON.stringify(out.map((e) => e.key))}`,
    );
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：[push:silent] 有新增照推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "企微+邮箱工作巡检 [push:silent]", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "【有新增】企微 1 条：审计材料｜范久霜｜催办演示环境｜要动" },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${done}`);
    assert.ok(hit, `有新增必须推：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(hit.text, /催办演示环境/);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：[push:silent] 失败永远推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const failed = createTask(t.db, { intent: "企微+邮箱工作巡检 [push:silent]", state: "failed" });
    setTimestamps(t.db, failed, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: failed,
      type: "worker_conclusion",
      payload: { text: "【无新增】" },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${failed}`);
    assert.ok(hit, `失败必须推：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(hit.text, /没做成/);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：终态结论缩水成【无新增】，前序结论有新增清单时照推清单那条（2026-12-10 审查兜底）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "企微+邮箱工作巡检 [push:silent]", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "【有新增】企微 1 条：审计材料｜范久霜｜催办演示环境｜要动" },
    });
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: { text: "【无新增】企业微信最新消息 11:27，未超过游标 11:30" },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${done}`);
    assert.ok(hit, `前序结论有新增，终态不许按空轮静默：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(hit.text, /范久霜/);
    assert.equal(/【无新增】/.test(hit.text), false, "缩水的终态结论不该顶掉新增清单");
  } finally {
    t.cleanup();
  }
});

// ── D5d：父任务已终态时补推子任务结论 ──────────────────────────────────────
/** 造一条 delegate 子任务：parent_id 指向父任务，时间戳由调用方给。 */
function addChild(
  db: ReturnType<typeof makeTempDb>["db"],
  parentId: string,
  intent: string,
  state: "done" | "failed" | "running" | "queued" | "awaiting_approval" | "paused" | "cancelled",
  createdAgoMs: number,
  updatedAgoMs: number,
): string {
  const child = createTask(db, { intent, state, source: "delegate" });
  db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parentId, child);
  setTimestamps(db, child, isoAgo(createdAgoMs), isoAgo(updatedAgoMs));
  return child;
}

const ROLLUP_TEST_BUCKET_MS = 5 * 60_000;
/** 11:55 完成的子任务：桶尾 12:00 + 2s 之后才发，12:05:03 已关闭。 */
const ROLLUP_NOW = new Date(FIXED_NOW.getTime() + ROLLUP_TEST_BUCKET_MS + 3_000);
const rollupKeys = (out: PushEvent[]): string[] =>
  out.filter((e) => e.key.startsWith("rollup:")).map((e) => e.key);
function rollupKeyFor(parentId: string, updatedAgoMs = 300_000): string {
  return `rollup:${parentId}:${Math.floor(Date.parse(isoAgo(updatedAgoMs)) / ROLLUP_TEST_BUCKET_MS)}`;
}
function markEventsSent(sent: Set<string>, events: PushEvent[]): void {
  for (const e of events) {
    sent.add(e.key);
    for (const marker of e.rollupMarkers ?? []) sent.add(marker);
  }
}

test("D5d：父终态且子晚于父完成 → 桶关闭后出一条累计 rollup；未传 opts 保持不推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const child = addChild(t.db, parent, "子任务：查接口定义", "done", 550_000, 300_000);
    appendEvent(t.db, { task_id: child, type: "worker_conclusion", payload: { text: "接口定义在 src/a.ts" } });

    // 不传 opts：与今天一致，子任务一律不推。
    assert.deepEqual(rollupKeys(pickPushEvents(t.path, ROLLUP_NOW)), [], "未传 opts 时不推子结果");

    // 桶尾 + 2 秒之前不提前发（12:00:00 还在桶尾等待期里）。
    const early = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    assert.deepEqual(rollupKeys(early), [], "桶未关闭不发");

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const hit = out.find((e) => e.key === rollupKeyFor(parent));
    assert.ok(hit, `桶关闭后要出一条累计 rollup：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(hit!.text, /^【累计】父任务 /);
    assert.match(hit!.text, /子任务汇总（完成 1\/1）/);
    assert.match(hit!.text, /接口定义在 src\/a\.ts/, "正文带子任务结论首行");
    assert.equal(hit!.channel, "feishu", "渠道沿用父任务");
    assert.equal(out.some((e) => e.key.startsWith("result:child:")), false, "不再逐条补推子任务");
  } finally {
    t.cleanup();
  }
});

test("D5d：父账本里已有该子任务的合并标记（对话里收到过通知）→ 不出 rollup", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const child = addChild(t.db, parent, "子任务：查完", "done", 550_000, 300_000);
    appendEvent(t.db, { task_id: child, type: "worker_conclusion", payload: { text: "查完了" } });
    // 收工 tail / 对话注入两处都会写这条标记，两处都算「父已经收到过」。
    appendEvent(t.db, {
      task_id: parent,
      type: "local_subagent_completed",
      payload: { child_task_id: child, status: "completed" },
    });

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    assert.deepEqual(rollupKeys(out), [], "有合并标记就不许重复推");
  } finally {
    t.cleanup();
  }
});

test("D5d：父还在跑 → 不出 rollup", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "running" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(120_000));
    const child = addChild(t.db, parent, "子任务：先做完了", "done", 550_000, 300_000);
    appendEvent(t.db, { task_id: child, type: "worker_conclusion", payload: { text: "做完了" } });

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    assert.deepEqual(rollupKeys(out), [], "父任务还在跑，子结果不推");
  } finally {
    t.cleanup();
  }
});

test("rollup：同一父 10 个子任务同桶并发完成 → 只出 1 条且含全部 10", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 10; i++) {
      // 全部落在 11:55–12:00 这个 5 分钟桶里，且都晚于父任务 updated_at。
      const id = addChild(t.db, parent, `子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论 ${i}` } });
    }
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollups = out.filter((e) => e.key.startsWith("rollup:"));
    assert.equal(rollups.length, 1, `同桶并发只出 1 条：${JSON.stringify(out.map((e) => e.key))}`);
    assert.equal(rollups[0]?.key, rollupKeyFor(parent, 200_000));
    assert.match(rollups[0]?.text ?? "", /子任务汇总（完成 10\/10）/);
    for (let i = 0; i < 10; i++) {
      assert.ok(rollups[0]?.text.includes(`子任务 ${i}`), `第 ${i} 个子任务要在汇总里`);
      assert.equal(rollups[0]?.text.split(`结论 ${i}`).length - 1, 1, `结论 ${i} 只列一次`);
    }
  } finally {
    t.cleanup();
  }
});

test("rollup：4 成 2 败 → 失败项和原因全保留，总数对得上", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 4; i++) {
      const id = addChild(t.db, parent, `成功子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `做成了 ${i}` } });
    }
    const bad1 = addChild(t.db, parent, "失败子任务甲", "failed", 600_000, 210_000);
    t.db.prepare("UPDATE tasks SET state_reason = ? WHERE id = ?").run("接口超时：重试两次仍失败", bad1);
    const bad2 = addChild(t.db, parent, "失败子任务乙", "failed", 600_000, 211_000);
    t.db.prepare("UPDATE tasks SET state_reason = ? WHERE id = ?").run("磁盘满", bad2);

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollup = out.find((e) => e.key.startsWith("rollup:"));
    assert.ok(rollup, `要出一条汇总：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(rollup!.text, /子任务汇总（完成 4\/6）/);
    assert.match(rollup!.text, /未完成：/);
    assert.match(rollup!.text, /失败子任务甲：接口超时：重试两次仍失败/);
    assert.match(rollup!.text, /失败子任务乙：磁盘满/);
    for (let i = 0; i < 4; i++) assert.ok(rollup!.text.includes(`成功子任务 ${i}`), `成功项 ${i} 不能丢`);
  } finally {
    t.cleanup();
  }
});

test("rollup：1 个排队/超时未终态不丢其他，进行中单列在下一步", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 3; i++) {
      const id = addChild(t.db, parent, `完成子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `完成 ${i}` } });
    }
    addChild(t.db, parent, "排队子任务", "queued", 600_000, 220_000);
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollup = out.find((e) => e.key.startsWith("rollup:"));
    assert.ok(rollup, `排队子任务不能挡住汇总：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(rollup!.text, /子任务汇总（完成 3\/4）/);
    for (let i = 0; i < 3; i++) assert.ok(rollup!.text.includes(`完成子任务 ${i}`));
    assert.match(rollup!.text, /还有 1 个没跑完：排队子任务（排队中）/);
    assert.equal(/未完成：\n· 无/.test(rollup!.text), true, "排队不算未完成");
  } finally {
    t.cleanup();
  }
});

test("rollup：同桶已发后又有 1 个完成 → 下一桶 1 条含累计 11", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 10; i++) {
      const id = addChild(t.db, parent, `子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论 ${i}` } });
    }
    const sent = new Set<string>();
    const opts = { childResultWhenParentDone: true, isSent: (k: string) => sent.has(k) };
    const first = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)
      .filter((e) => e.key.startsWith("rollup:"));
    assert.equal(first.length, 1);
    assert.match(first[0]!.text, /完成 10\/10/);
    markEventsSent(sent, first);

    // 同桶再挑一次：key 已在 seen，不重发。
    assert.deepEqual(
      rollupKeys(pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)),
      [],
      "同 key 不重发",
    );

    // 第 11 个子任务在下一桶（12:00–12:05）完成。
    const late = addChild(t.db, parent, "子任务 10", "done", 600_000, 0);
    setTimestamps(t.db, late, isoAgo(600_000), "2026-12-03T12:01:00.000Z");
    appendEvent(t.db, { task_id: late, type: "worker_conclusion", payload: { text: "结论 10" } });

    const second = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)
      .filter((e) => e.key.startsWith("rollup:"));
    assert.equal(second.length, 1, `下一桶出一条：${JSON.stringify(second.map((e) => e.key))}`);
    assert.equal(second[0]!.key, `rollup:${parent}:${Math.floor(Date.parse("2026-12-03T12:01:00.000Z") / ROLLUP_TEST_BUCKET_MS)}`);
    assert.match(second[0]!.text, /子任务汇总（完成 11\/11）/, "下一桶是累计快照");
    for (let i = 0; i < 11; i++) assert.ok(second[0]!.text.includes(`子任务 ${i}`), `累计缺子任务 ${i}`);
    markEventsSent(sent, second);

    // 再往后没有新终态：后续桶也不再重复发。
    const later = new Date(ROLLUP_NOW.getTime() + ROLLUP_TEST_BUCKET_MS);
    assert.deepEqual(
      rollupKeys(pickPushEvents(t.path, later, undefined, undefined, undefined, opts)),
      [],
      "没有新终态不重复出汇总",
    );
  } finally {
    t.cleanup();
  }
});

test("rollup：迟到的终态落进已发桶 → 归入当前可发桶，旧尝试不重复不覆盖", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const first = addChild(t.db, parent, "先完成", "done", 600_000, 200_000);
    appendEvent(t.db, { task_id: first, type: "worker_conclusion", payload: { text: "第一条" } });
    const sent = new Set<string>();
    const opts = { childResultWhenParentDone: true, isSent: (k: string) => sent.has(k) };
    const initial = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)
      .filter((e) => e.key.startsWith("rollup:"));
    assert.equal(initial.length, 1);
    assert.match(initial[0]!.text, /完成 1\/1/);
    markEventsSent(sent, initial);

    // 恢复/重启回填的迟到子任务，updated_at 落在已经发过的 11:55 桶里。
    const late = addChild(t.db, parent, "迟到完成", "done", 600_000, 0);
    setTimestamps(t.db, late, isoAgo(600_000), "2026-12-03T11:57:00.000Z");
    appendEvent(t.db, { task_id: late, type: "worker_conclusion", payload: { text: "第二条" } });

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)
      .filter((e) => e.key.startsWith("rollup:"));
    assert.equal(out.length, 1, `迟到子任务不能被旧桶 key 静默丢弃：${JSON.stringify(out.map((e) => e.key))}`);
    const foldedBucket = Math.floor(Date.parse("2026-12-03T11:57:00.000Z") / ROLLUP_TEST_BUCKET_MS) + 1;
    assert.equal(out[0]!.key, `rollup:${parent}:${foldedBucket}`, "旧桶恰已发过，顺延到下一个可发桶而不是复用旧 key");
    assert.match(out[0]!.text, /子任务汇总（完成 2\/2）/);
    assert.equal(out[0]!.text.split("先完成").length - 1, 1, "旧子任务不重复");
    assert.equal(out[0]!.text.split("迟到完成").length - 1, 1, "新子任务只出现一次");
    markEventsSent(sent, out);
    assert.deepEqual(
      rollupKeys(pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, opts)),
      [],
      "已发 key 不再重推",
    );
    const later = new Date(ROLLUP_NOW.getTime() + ROLLUP_TEST_BUCKET_MS);
    assert.deepEqual(
      rollupKeys(pickPushEvents(t.path, later, undefined, undefined, undefined, opts)),
      [],
      "后续桶没有新的终态也不再重推",
    );
  } finally {
    t.cleanup();
  }
});

test("rollup：startPushLoop 发出一轮累计汇总后写 seen，重启不重推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-rollup-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:00:00.000Z");
  const submitted: OutboxEvent[] = [];
  const sender: PushSend = async () => {
    assert.fail("result rollup 只进出口，不许直发 sender");
  };
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const seenPath = join(dir, "state", "push-seen.jsonl");
    const start = (): (() => void) =>
      startPushLoop({
        ledgerPath: t.path,
        sender,
        seenPath,
        pollSec: 1,
        tickMs: 10,
        log: () => {},
        now: clock.now,
        pickOptions: { childResultWhenParentDone: true },
        submitEvent: (e) => submitted.push(e),
      });
    const stop1 = start();
    try {
      await oneTick(); // 启动登记：此时还没有子任务
      for (let i = 0; i < 5; i++) {
        const id = addChild(t.db, parent, `子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
        appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论 ${i}` } });
      }
      await oneTick();
      assert.equal(submitted.length, 0, "桶尾 + 2 秒前不发");
      clock.advance(ROLLUP_TEST_BUCKET_MS + 3_000);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(submitted.length, 1, `重启前只发 1 条累计汇总：${submitted.length}`);
      assert.equal(submitted[0]?.kind, "result");
      assert.match(submitted[0]?.text ?? "", /子任务汇总（完成 5\/5）/);
      for (let i = 0; i < 5; i++) assert.ok(submitted[0]?.text.includes(`结论 ${i}`));
    } finally {
      stop1();
    }
    const seenBefore = lines(seenPath).length;
    assert.ok(seenBefore >= 2, "rollup key 与子任务合并 marker 都落 seen");

    // 模拟重启：同一份 seen / 账本 / 时钟重新起循环，不再重推。
    const stop2 = start();
    try {
      await oneTick();
      clock.advance(ROLLUP_TEST_BUCKET_MS);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(submitted.length, 1, `重启后已发 key 不重推：${submitted.length}`);
      assert.equal(lines(seenPath).length, seenBefore, "重启不再新增 seen");
    } finally {
      stop2();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollup：重启时桶已关闭但未发送 → 第一轮 announce 补发一次，随后 tick 不重发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-rollup-restart-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:05:03.000Z");
  const submitted: OutboxEvent[] = [];
  const sender: PushSend = async () => {
    assert.fail("result rollup 只进出口，不许直发 sender");
  };
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 3; i++) {
      const id = addChild(t.db, parent, `子任务 ${i}`, "done", 600_000, 200_000 + i * 1_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论 ${i}` } });
    }
    const stop = startPushLoop({
      ledgerPath: t.path,
      sender,
      seenPath: join(dir, "state", "push-seen.jsonl"),
      pollSec: 1,
      tickMs: 10,
      log: () => {},
      now: clock.now,
      pickOptions: { childResultWhenParentDone: true },
      submitEvent: (e) => submitted.push(e),
    });
    try {
      await oneTick();
      assert.equal(submitted.length, 1, `启动登记不许吞掉未发的 rollup：${submitted.length}`);
      assert.equal(submitted[0]?.kind, "result");
      assert.equal(submitted[0]?.key, rollupKeyFor(parent, 200_000));
      assert.match(submitted[0]?.text ?? "", /子任务汇总（完成 3\/3）/);
      await oneTick();
      assert.equal(submitted.length, 1, "随后 tick 不重发");
    } finally {
      stop();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rollup：长子任务结论也只出一条（不逐条、不因过长丢掉条目）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const longChild = addChild(t.db, parent, "子任务：长结论", "done", 600_000, 300_000);
    appendEvent(t.db, { task_id: longChild, type: "worker_conclusion", payload: { text: "这是一条很长的子结论。".repeat(500) } });
    const shortChild = addChild(t.db, parent, "子任务：短结论", "done", 600_000, 280_000);
    appendEvent(t.db, { task_id: shortChild, type: "worker_conclusion", payload: { text: "短结论" } });
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    }).filter((e) => e.key.startsWith("rollup:"));
    assert.equal(out.length, 1, "长结论不会拆成多条");
    assert.match(out[0]!.text, /子任务汇总（完成 2\/2）/);
    assert.match(out[0]!.text, /子任务：长结论：这是一条很长的子结论。/);
    assert.match(out[0]!.text, /子任务：短结论：短结论/);
    assert.equal(out[0]!.text.includes("这是一条很长的子结论。".repeat(4)), false, "结论按首行摘要截断");
    assert.ok(out[0]!.text.includes("…"), "过长结论补省略号");
  } finally {
    t.cleanup();
  }
});

test("rollup：待审批子任务单列在需要你决定，不阻塞汇总，审批卡照旧单发", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const ok = addChild(t.db, parent, "已完成子任务", "done", 600_000, 200_000);
    appendEvent(t.db, { task_id: ok, type: "worker_conclusion", payload: { text: "办好了" } });
    const waiting = addChild(t.db, parent, "待审批子任务", "awaiting_approval", 600_000, 210_000);
    const { approval } = createApproval(t.db, {
      task_id: waiting,
      tier: 3,
      detail: "test 审批",
      title: "要动一下文件",
      subject_key: "rollup-approval-test",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollup = out.find((e) => e.key.startsWith("rollup:"));
    assert.ok(rollup, `待审批不阻塞汇总：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(rollup!.text, /需要你决定：\n· 待审批子任务：等你审批/);
    assert.match(rollup!.text, /已完成：\n· 已完成子任务：办好了/);
    assert.match(rollup!.text, /子任务汇总（完成 1\/2）/);
    assert.ok(out.some((e) => e.key === `approval:${approval.id}`), "审批卡仍按现有单条走");
  } finally {
    t.cleanup();
  }
});

test("rollup：父任务无子任务或只有非终态子任务 → 不产出 rollup", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const lone = createTask(t.db, { intent: "没有子任务", state: "done" });
    setTimestamps(t.db, lone, isoAgo(700_000), isoAgo(600_000));
    const pendingParent = createTask(t.db, { intent: "只有排队子任务", state: "done" });
    setTimestamps(t.db, pendingParent, isoAgo(700_000), isoAgo(600_000));
    addChild(t.db, pendingParent, "还在排队", "queued", 600_000, 200_000);
    addChild(t.db, pendingParent, "还在跑", "running", 600_000, 210_000);
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    assert.deepEqual(rollupKeys(out), [], "无子任务 / 无终态子任务都不产出 rollup");
  } finally {
    t.cleanup();
  }
});

test("D5d：收工 tail 放弃后、父终态前完成的子任务（abandoned 标记）→ 触发 rollup 并含全部子任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(300_000));
    // 子任务在父任务终态写入之前就完成了：单看 updated_at 会被当成「早就收到过」。
    const rescued = addChild(t.db, parent, "子任务：放弃后自己跑完", "done", 700_000, 500_000);
    appendEvent(t.db, { task_id: rescued, type: "worker_conclusion", payload: { text: "自己跑完了" } });
    const plain = addChild(t.db, parent, "子任务：早就完成过", "done", 700_000, 500_000);
    appendEvent(t.db, { task_id: plain, type: "worker_conclusion", payload: { text: "早就完成" } });
    // 收工 tail 放弃它时落的标记（早于子任务完成时间）。
    appendEvent(t.db, {
      task_id: parent,
      type: "local_subagent_abandoned",
      payload: { child_task_id: rescued },
      ts: isoAgo(600_000),
    });

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollups = out.filter((e) => e.key.startsWith("rollup:"));
    assert.equal(rollups.length, 1, `只有 abandoned 子任务触发 rollup：${JSON.stringify(out.map((e) => e.key))}`);
    assert.match(rollups[0]!.text, /子任务汇总（完成 2\/2）/, "累计快照含父下全部子任务");
    assert.match(rollups[0]!.text, /自己跑完了/);
  } finally {
    t.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D14 消费者测试（配置通道随阶段 3 落地）
//
// 设计 §4 D14：三个推送/审批键都走 `PushLoopOptions.pickOptions` →
// `pickPushEvents` 的第 6 个可选参（`PickPushOptions`），在 `bridge/server.ts` 的
// `startPushLoop` 把 `dotCfg.notify` / `dotCfg.approvals` 传进去。
// `approvals.orphan_sweep_enabled` 的消费方是 D4 的孤儿卡检测（阶段 4 落地）。
// ────────────────────────────────────────────────────────────────────────────

/** D4：造一张已批准、任务已结束的 tool_call 卡。 */
function approvedOrphan(t: ReturnType<typeof makeTempDb>): string {
  const task = createTask(t.db, { intent: "清理临时目录", state: "failed" });
  setTimestamps(t.db, task, isoAgo(700_000), isoAgo(600_000));
  const { approval } = createApproval(t.db, {
    task_id: task,
    kind: "tool_call",
    tier: 2,
    title: "删除 C:\\temp\\old 目录",
    subject_key: `orphan:${Math.random().toString(36).slice(2, 8)}`,
    detail: { action: "delete" },
  });
  t.db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(approval.id);
  return approval.id;
}

test("D14 消费者：approvals.orphan_sweep_enabled=true → 产出孤儿卡事件（文案与 key 固定）；false → 不产出", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedOrphan(t);
    const off = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: false });
    assert.equal(off.filter((e) => e.kind === "orphan_approval").length, 0, "关时不产出");
    const on = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: true });
    const orphans = on.filter((e) => e.kind === "orphan_approval");
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]?.key, `orphan:${id}`);
    assert.ok((orphans[0]?.text ?? "").includes("任务已经结束"), `文案要说明原因：${orphans[0]?.text}`);
    assert.ok((orphans[0]?.text ?? "").includes("删除 C:\\temp\\old 目录"), `文案要带卡标题：${orphans[0]?.text}`);
    // 幂等：同一账本同一时刻再挑一次，key 不变（seen 靠它去重）。
    const again = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: true })
      .filter((e) => e.kind === "orphan_approval");
    assert.deepEqual(again.map((e) => e.key), [`orphan:${id}`]);
  } finally {
    t.cleanup();
  }
});

test("D4 上限：孤儿卡扎堆时每轮最多 3 条，溢出交给出口折叠；orphanMaxPerSweep 可收紧", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ids = Array.from({ length: 5 }, () => approvedOrphan(t));
    const events = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: true })
      .filter((e) => e.kind === "orphan_approval");
    assert.equal(events.length, 3, "默认上限 3 条");
    const shown = events.map((e) => e.key);
    assert.ok(shown.every((k) => ids.some((id) => k === `orphan:${id}`)), "推的都是真卡");
    assert.ok(events.every((e) => !e.text.includes("另有")), "逐条正文不再自带溢出说明，出口折叠时才写");
    assert.ok(!shown.includes(`orphan:${ids[4]}`) || !shown.includes(`orphan:${ids[3]}`), "至少一张被限额挡住");
    // 显式收紧到 1：只出 1 条，同样不自己写溢出说明。
    const one = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: true, orphanMaxPerSweep: 1 })
      .filter((e) => e.kind === "orphan_approval");
    assert.equal(one.length, 1);
    assert.ok(!(one[0]?.text ?? "").includes("另有"));
  } finally {
    t.cleanup();
  }
});

test("D4：没传 orphanSweepEnabled 时不产出孤儿卡事件（今天的行为）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    approvedOrphan(t);
    const events = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(events.filter((e) => e.kind === "orphan_approval").length, 0);
  } finally {
    t.cleanup();
  }
});

test("D14 消费者：notify.child_result_when_parent_done=false → 父终态后不出 rollup；true → 出", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    const child = addChild(t.db, parent, "子任务：晚于父完成", "done", 550_000, 300_000);
    appendEvent(t.db, { task_id: child, type: "worker_conclusion", payload: { text: "子结论" } });

    const off = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: false,
    });
    assert.deepEqual(rollupKeys(off), [], "配置关时不推");
    const on = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    assert.deepEqual(rollupKeys(on), [rollupKeyFor(parent)], "配置开时出一条累计汇总");
  } finally {
    t.cleanup();
  }
});

test("D14 消费者：child_result_max_per_parent=1 保留兼容但不再截断，3 个子任务仍全在汇总里", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));
    for (let i = 0; i < 3; i++) {
      const id = addChild(t.db, parent, `子任务 ${i}`, "done", 600_000, 400_000 - i * 20_000);
      appendEvent(t.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论 ${i}` } });
    }
    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
      childResultMaxPerParent: 1,
    }).filter((e) => e.key.startsWith("rollup:"));
    assert.equal(out.length, 1, "每桶仍只出一条");
    assert.match(out[0]!.text, /子任务汇总（完成 3\/3）/);
    for (let i = 0; i < 3; i++) assert.ok(out[0]!.text.includes(`子任务 ${i}`), "不再按上限截断");
  } finally {
    t.cleanup();
  }
});

// ── 2026-12-14：去掉【charlie】前缀，失败推送写真实原因 ───────────────────────

test("推送文案：审批/结果/进度/孤儿卡都不带【charlie】前缀", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const waiting = createTask(t.db, { intent: "等批的任务", state: "awaiting_approval" });
    createApproval(t.db, {
      task_id: waiting,
      tier: 2,
      detail: "test 审批",
      title: "要动文件",
      subject_key: "no-tag-approval",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });
    const done = createTask(t.db, { intent: "归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "已归档" } });
    const failed = createTask(t.db, { intent: "体检", state: "failed", state_reason: "磁盘满" });
    setTimestamps(t.db, failed, isoAgo(600_000), isoAgo(300_000));
    const running = createTask(t.db, { intent: "长任务", state: "running" });
    setTimestamps(t.db, running, isoAgo(6 * 60_000), isoAgo(60_000));
    addStep(t.db, running, 1, "succeeded");
    approvedOrphan(t);

    const out = pickPushEvents(t.path, FIXED_NOW, undefined, undefined, undefined, { orphanSweepEnabled: true });
    const kinds = out.map((e) => e.kind);
    for (const kind of ["approval", "result", "progress", "orphan_approval"] as const) {
      assert.ok(kinds.includes(kind), `要覆盖 ${kind} 文案：${JSON.stringify(kinds)}`);
    }
    for (const e of out) {
      assert.equal(e.text.includes("【charlie】"), false, `${e.key} 不该带前缀：${e.text}`);
    }
  } finally {
    t.cleanup();
  }
});

test("失败推送：state_reason 和工人结论同时存在时只推 state_reason", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const bad = createTask(t.db, {
      intent: "打扫目录",
      state: "failed",
      state_reason: "没权限访问 D:/locked",
    });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: bad,
      type: "worker_conclusion",
      payload: { text: "没打扫成，目录锁着打不开，重试也没用" },
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.match(untagResult(hit.text, bad), /^没做成：打扫目录/);
    assert.match(hit.text, /原因：没权限访问 <路径>/);
    assert.equal(hit.text.includes("没打扫成"), false, `工人自辩不该顶掉真实原因：${hit.text}`);
  } finally {
    t.cleanup();
  }
});

test("失败推送：结论是正常确认话（非自辩）时直接推正文，不套「没做成」帽子（2026-12-14 15:16 真机）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 真机形状：旧版结算把零步骤回复型判 failed，state_reason 是 no_steps 模板，
    // 工人结论却是正常的口径确认话。推送不能把「没做成：」扣在这句话头上。
    const intent = "5.245的推送群，我还在优化我的告警系统，可以先忽略。然后舆情监测这种没有要求我做就不用提醒我。党支部的需要提醒我";
    const bad = createTask(t.db, {
      intent,
      state: "failed",
      state_reason: `${intent}：一步都没做（no_steps，声明的 workspace C:\\练习）。建议重派`,
    });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    const conclusion =
      "好的，记下了，后续按这个口径处理：\n\n- 5.245 的推送群：你还在优化告警系统，相关消息先忽略，不提醒。\n- 舆情监测：没有明确要求你做的，不主动提醒。\n- 党支部相关事项：需要提醒你。";
    appendEvent(t.db, { task_id: bad, type: "worker_conclusion", payload: { text: conclusion } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.equal(untagResult(hit.text, bad), conclusion, `正文逐字等于工人确认话：${hit.text}`);
    assert.equal(hit.text.includes("没做成"), false, `不能套失败帽子：${hit.text}`);
    assert.equal(hit.text.includes("原因："), false, `不能拼原因行：${hit.text}`);
  } finally {
    t.cleanup();
  }
});

test("失败推送：结论是自辩/认错话时仍走「没做成」口径（回归保护）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const bad = createTask(t.db, {
      intent: "做晨报",
      state: "failed",
      state_reason: "还没做成，现在不能可靠地发晨报",
    });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: bad,
      type: "worker_conclusion",
      payload: { text: "还没做成，现在不能可靠地发晨报，请重新派一次" },
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hit = out.find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.match(untagResult(hit.text, bad), /^没做成：做晨报/);
    assert.ok(hit.text.includes("原因："), `自辩仍走原因口径：${hit.text}`);
  } finally {
    t.cleanup();
  }
});

test("失败推送：state_reason 带任务原文时，原文在整条文案里只出现一次", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const intent = "整理 5.245 推送群告警口径";
    const short = createTask(t.db, {
      intent,
      state: "failed",
      state_reason: `${intent}：一步都没做（no_steps）。建议重派`,
    });
    setTimestamps(t.db, short, isoAgo(600_000), isoAgo(300_000));

    // settle 的 clipText 截到 80 字；长原文也要剥掉，不能只剥标题里的 60 字版本。
    const longIntent = "长原文".repeat(30);
    const long = createTask(t.db, {
      intent: longIntent,
      state: "failed",
      state_reason: `${longIntent.slice(0, 80)}…：一步都没做（no_steps）`,
    });
    setTimestamps(t.db, long, isoAgo(600_000), isoAgo(290_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    const hitShort = out.find((e) => e.key === `result:${short}`);
    assert.ok(hitShort);
    assert.ok(hitShort.text.includes("原因：一步都没做（no_steps）。建议重派"), hitShort.text);
    assert.equal(hitShort.text.split(intent).length - 1, 1, `原文只能出现一次：${hitShort.text}`);

    const hitLong = out.find((e) => e.key === `result:${long}`);
    assert.ok(hitLong);
    assert.ok(hitLong.text.includes("原因：一步都没做（no_steps）"), hitLong.text);
    assert.equal(hitLong.text.split("长原文".repeat(20)).length - 1, 1, `60 字前缀不该在原因里再报一遍：${hitLong.text}`);
    assert.equal(hitLong.text.includes("…："), false, `截断标记不该留在原因里：${hitLong.text}`);

    // 剥完只剩空：不能留一个后面什么都没跟的「原因：」。
    const onlyIntent = createTask(t.db, { intent: "只剩原文", state: "failed", state_reason: "只剩原文：" });
    setTimestamps(t.db, onlyIntent, isoAgo(600_000), isoAgo(280_000));
    // 原文开头但没有冒号：不是 settle 写出来的形状，整句原样用，不硬剥。
    const noColon = createTask(t.db, { intent: "发邮件", state: "failed", state_reason: "发邮件给张三失败" });
    setTimestamps(t.db, noColon, isoAgo(600_000), isoAgo(270_000));
    // 原因超过 260 字：按 CONCLUSION 截断并补省略号。
    const truncated = createTask(t.db, { intent: "长原因", state: "failed", state_reason: "原因很长".repeat(100) });
    setTimestamps(t.db, truncated, isoAgo(600_000), isoAgo(260_000));

    const out2 = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(untagResult(out2.find((e) => e.key === `result:${onlyIntent}`)?.text, onlyIntent), "没做成：只剩原文");
    assert.equal(untagResult(out2.find((e) => e.key === `result:${noColon}`)?.text, noColon), "没做成：发邮件\n原因：发邮件给张三失败");
    assert.equal(
      untagResult(out2.find((e) => e.key === `result:${truncated}`)?.text, truncated),
      `没做成：长原因\n原因：${"原因很长".repeat(65)}…`,
    );
  } finally {
    t.cleanup();
  }
});

test("失败推送：state_reason 为空时不拿工人结论当原因，只给结构化未知原因", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const empty = createTask(t.db, { intent: "空原因", state: "failed", state_reason: null });
    setTimestamps(t.db, empty, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: empty, type: "worker_conclusion", payload: { text: "工人兜底结论" } });
    const blank = createTask(t.db, { intent: "全空白原因", state: "failed", state_reason: "   " });
    setTimestamps(t.db, blank, isoAgo(600_000), isoAgo(290_000));
    appendEvent(t.db, { task_id: blank, type: "worker_conclusion", payload: { text: "空白也走兜底" } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    for (const id of [empty, blank]) {
      const hit = out.find((e) => e.key === `result:${id}`);
      assert.ok(hit);
      assert.match(hit.text, /原因：原因不明$/);
      assert.equal(hit.text.includes("工人兜底结论") || hit.text.includes("空白也走兜底"), false, hit.text);
    }
  } finally {
    t.cleanup();
  }
});

test("子任务失败汇总：state_reason 优先、剥任务原文、空值只给未知原因不拿工人结论兜底", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "顶层任务", state: "done" });
    setTimestamps(t.db, parent, isoAgo(700_000), isoAgo(600_000));

    const c1 = addChild(t.db, parent, "子任务甲", "failed", 550_000, 300_000);
    t.db.prepare("UPDATE tasks SET state_reason = ? WHERE id = ?").run("接口超时：重试两次仍失败", c1);
    appendEvent(t.db, { task_id: c1, type: "worker_conclusion", payload: { text: "好的，收到" } });

    const c2Intent = "子任务乙：查接口";
    const c2 = addChild(t.db, parent, c2Intent, "failed", 550_000, 280_000);
    t.db.prepare("UPDATE tasks SET state_reason = ? WHERE id = ?").run(`${c2Intent}：一步都没做（no_steps）`, c2);

    const c3 = addChild(t.db, parent, "子任务丙", "failed", 550_000, 260_000);
    appendEvent(t.db, { task_id: c3, type: "worker_conclusion", payload: { text: "子任务兜底结论" } });

    const c4 = addChild(t.db, parent, "子任务丁", "done", 550_000, 240_000);
    appendEvent(t.db, { task_id: c4, type: "worker_conclusion", payload: { text: "子任务做完了" } });

    const out = pickPushEvents(t.path, ROLLUP_NOW, undefined, undefined, undefined, {
      childResultWhenParentDone: true,
    });
    const rollups = out.filter((e) => e.key.startsWith("rollup:"));
    assert.equal(rollups.length, 1, `4 个子任务汇成 1 条：${JSON.stringify(out.map((e) => e.key))}`);
    const text = rollups[0]!.text;
    assert.match(text, /子任务汇总（完成 1\/4）/);
    assert.match(text, /子任务甲：接口超时：重试两次仍失败/);
    assert.equal(text.includes("好的，收到"), false, `子任务工人结论不该顶掉真实原因：${text}`);
    assert.match(text, /子任务乙：查接口：一步都没做（no_steps）/);
    assert.equal(text.split(c2Intent).length - 1, 1, `子任务原文只出现一次：${text}`);
    assert.match(text, /子任务丙：原因不明/);
    assert.equal(text.includes("子任务兜底结论"), false, `子任务工人结论不能当原因：${text}`);
    assert.match(text, /子任务丁：子任务做完了/);
  } finally {
    t.cleanup();
  }
});

test("文案回归：做完的任务和审批卡除去掉前缀外与改动前一致", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "查归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "最新是 x.json" } });

    const waiting = createTask(t.db, { intent: "建日程", state: "awaiting_approval" });
    const { approval } = createApproval(t.db, {
      task_id: waiting,
      tier: 2,
      detail: "test 审批",
      title: "建日程需要批准：报送材料",
      subject_key: "unchanged-approval",
      now: FIXED_NOW,
      ttlMs: 24 * 3600_000,
    });

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(untagResult(out.find((e) => e.key === `result:${done}`)?.text, done), "最新是 x.json");
    assert.equal(
      out.find((e) => e.key === `approval:${approval.id}`)?.text,
      `想请你点头：建日程需要批准：报送材料 #${shortTaskId(waiting)}\n你同意我就去办，办完告诉你。`,
    );
  } finally {
    t.cleanup();
  }
});

// ── 2026-12-14：零步骤 done 只推工人的回话 ────────────────────────────────

test("零步骤 done 有结论：正文逐字等于工人回话，不带标题、原因和任务原话", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const intent = "以后每周五把周报整理好了再发我";
    const done = createTask(t.db, {
      intent,
      state: "done",
      state_reason: `${intent}：一步都没做（no_steps）`,
    });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    const conclusion = "好的，记下了";
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: conclusion } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.deepEqual(out.map((e) => e.key), [`result:${done}`]);
    assert.equal(untagResult(out[0]?.text, done), conclusion);
    assert.equal(out[0]?.text.includes("做完了"), false);
    assert.equal(out[0]?.text.includes("原因"), false);
    assert.equal(out[0]?.text.includes(intent), false);
  } finally {
    t.cleanup();
  }
});

test("零步骤 done 没结论：不产生推送事件", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const intent = "以后每周五把周报整理好了再发我";
    const done = createTask(t.db, {
      intent,
      state: "done",
      state_reason: `${intent}：一步都没做（no_steps）`,
    });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));

    assert.deepEqual(pickPushEvents(t.path, FIXED_NOW), []);
  } finally {
    t.cleanup();
  }
});

test("有步骤的 done 和 failed 文案逐字不变", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const doneWithConclusion = createTask(t.db, { intent: "带步骤的完成", state: "done" });
    setTimestamps(t.db, doneWithConclusion, isoAgo(600_000), isoAgo(300_000));
    addStep(t.db, doneWithConclusion, 1, "succeeded");
    appendEvent(t.db, {
      task_id: doneWithConclusion,
      type: "worker_conclusion",
      payload: { text: "步骤任务的结论" },
    });

    const doneNoConclusion = createTask(t.db, {
      intent: "带步骤但没结论",
      state: "done",
      state_reason: "工人没写结论",
    });
    setTimestamps(t.db, doneNoConclusion, isoAgo(600_000), isoAgo(290_000));
    addStep(t.db, doneNoConclusion, 1, "succeeded");

    const failed = createTask(t.db, {
      intent: "会失败的带步骤任务",
      state: "failed",
      state_reason: "工作区不存在",
    });
    setTimestamps(t.db, failed, isoAgo(600_000), isoAgo(280_000));
    addStep(t.db, failed, 1, "failed");

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(untagResult(out.find((e) => e.key === `result:${doneWithConclusion}`)?.text, doneWithConclusion), "步骤任务的结论");
    assert.equal(
      untagResult(out.find((e) => e.key === `result:${doneNoConclusion}`)?.text, doneNoConclusion),
      "做完了：带步骤但没结论\n原因：工人没写结论",
    );
    assert.equal(
      untagResult(out.find((e) => e.key === `result:${failed}`)?.text, failed),
      "没做成：会失败的带步骤任务\n原因：工作区不存在",
    );
  } finally {
    t.cleanup();
  }
});

// ── 跑偏裁判结论进结果推送（2026-12-16）────────────────────────────────────
/** 造一条 drift_verdict：字段照 src/drift/index.ts 的 recordDriftVerdict 落库形状。 */
function addDrift(
  db: ReturnType<typeof makeTempDb>["db"],
  taskId: string,
  verdict: "on_track" | "off_track" | "unclear",
  why: string,
): void {
  appendEvent(db, {
    task_id: taskId,
    type: "drift_verdict",
    payload: {
      task_id: taskId,
      milestone_id: `ms_${taskId}`,
      verdict,
      why,
      suggest: "",
      called_model: true,
      truncated: false,
      dropped_steps: 0,
      reason_recorded: verdict === "off_track",
    },
  });
}

test("结果推送：done 任务最新 drift_verdict 是 off_track → 正文带复核提示和理由（2026-12-16）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "整理归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    const conclusion = "归档完成，共 12 份";
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: conclusion } });
    addDrift(t.db, done, "off_track", "步骤方向明显偏离任务意图，收尾在整理无关目录");

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${done}`);
    assert.ok(hit, "done 任务照常进候选");
    assert.match(hit.text, /需要复核/);
    assert.match(hit.text, /off_track/);
    assert.match(hit.text, /步骤方向明显偏离任务意图/);
    assert.ok(hit.text.includes(conclusion), `原正文照常带上：${hit.text}`);
  } finally {
    t.cleanup();
  }
});

test("结果推送：最新 drift_verdict 是 on_track（更早一条是 off_track）→ 不带复核提示", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "整理归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    const conclusion = "归档完成，共 12 份";
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: conclusion } });
    addDrift(t.db, done, "off_track", "早先判跑偏的理由");
    addDrift(t.db, done, "on_track", "");

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${done}`);
    assert.ok(hit);
    assert.equal(hit.text.includes("需要复核"), false, `只看最新一条：${hit.text}`);
    assert.equal(untagResult(hit.text, done), conclusion, "正文逐字不变");
  } finally {
    t.cleanup();
  }
});

test("结果推送：drift_verdict 是 unclear 或没有事件 → 正文完全不变", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const unclear = createTask(t.db, { intent: "查归档", state: "done" });
    setTimestamps(t.db, unclear, isoAgo(600_000), isoAgo(300_000));
    const conclusion = "归档在 x.json";
    appendEvent(t.db, { task_id: unclear, type: "worker_conclusion", payload: { text: conclusion } });
    addDrift(t.db, unclear, "unclear", "原料不够");
    const none = createTask(t.db, { intent: "查归档", state: "done" });
    setTimestamps(t.db, none, isoAgo(600_000), isoAgo(290_000));
    appendEvent(t.db, { task_id: none, type: "worker_conclusion", payload: { text: conclusion } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    for (const id of [unclear, none]) {
      const hit = out.find((e) => e.key === `result:${id}`);
      assert.ok(hit, `任务 ${id} 要进候选`);
      assert.equal(hit.text.includes("需要复核"), false, `${id} 不该带复核提示：${hit.text}`);
      assert.equal(untagResult(hit.text, id), conclusion, "正文逐字不变");
    }
  } finally {
    t.cleanup();
  }
});

test("结果推送：failed 任务即使 drift_verdict 是 off_track → 不带复核提示", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const bad = createTask(t.db, { intent: "跑一遍体检", state: "failed", state_reason: "工作区不存在" });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    addDrift(t.db, bad, "off_track", "跑偏理由不该套到失败任务上");

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.match(hit.text, /没做成/);
    assert.match(hit.text, /原因：工作区不存在/);
    assert.equal(hit.text.includes("需要复核"), false, `失败任务不套跑偏提示：${hit.text}`);
  } finally {
    t.cleanup();
  }
});

test("结果推送：复核提示的理由截到约 120 字，不把整段理由搬上推送", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "整理归档", state: "done" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "归档完成" } });
    addDrift(t.db, done, "off_track", "偏".repeat(200));

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${done}`);
    assert.ok(hit);
    assert.ok(hit.text.includes("偏".repeat(120)), "前 120 字保留");
    assert.equal(hit.text.includes("偏".repeat(121)), false, "超过 120 字的部分不带上来");
  } finally {
    t.cleanup();
  }
});

// ── 2026-12-18：失败原因结构化与脱敏 ───────────────────────────────────────

test("失败推送：模型池 404 JSON、工作区路径、环境变量名、内部 id 不出现在失败消息里", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const stateReason =
      '模型调用失败：模型池回了 404：{"error":{"code":"model_not_found","message":"模型已在网关中关闭"}}' +
      "；工作区 C:\\Users\\1\\AppData\\Local\\Temp\\dot-case\\run" +
      "；环境变量 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE；任务 task_e3e051ed66d7227bee47cd6e";
    const bad = createTask(t.db, { intent: "同步日历", state: "failed", state_reason: stateReason });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: bad, type: "worker_conclusion", payload: { text: "收到。" } });

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.match(untagResult(hit.text, bad), /^没做成：同步日历/);
    assert.match(hit.text, /原因：模型不可用：模型池回了 404/);
    for (const leak of [
      "{\"error\"",
      "model_not_found",
      "C:\\Users",
      "AppData",
      "dot-case",
      "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
      "task_e3e051ed66d7227bee47cd6e",
      "原因：收到",
    ]) {
      assert.equal(hit.text.includes(leak), false, `失败消息泄露 ${leak}：${hit.text}`);
    }
  } finally {
    t.cleanup();
  }
});

test("失败推送：429 归模型网关限流，工具被拒 / 步数用尽 / 被中断各有结构化原因", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const rate = createTask(t.db, {
      intent: "拉行情",
      state: "failed",
      state_reason: '模型调用失败：模型池回了 429：{"error":{"code":"rate_limit_exceeded"}}',
    });
    setTimestamps(t.db, rate, isoAgo(600_000), isoAgo(300_000));
    const denied = createTask(t.db, {
      intent: "写报告",
      state: "failed",
      state_reason: "这一步做不了（denied）：工具被拒",
    });
    setTimestamps(t.db, denied, isoAgo(600_000), isoAgo(290_000));
    const steps = createTask(t.db, { intent: "整理清单", state: "failed", state_reason: "到 40 步还没收工" });
    setTimestamps(t.db, steps, isoAgo(600_000), isoAgo(280_000));
    const stopped = createTask(t.db, {
      intent: "巡检",
      state: "failed",
      state_reason: "工人（task_e3e051ed66d7227bee47cd6e）已被调度器取消",
    });
    setTimestamps(t.db, stopped, isoAgo(600_000), isoAgo(270_000));

    const out = pickPushEvents(t.path, FIXED_NOW);
    const textOf = (id: string): string => untagResult(out.find((e) => e.key === `result:${id}`)?.text, id);
    assert.match(textOf(rate), /原因：模型网关限流：模型池回了 429/);
    assert.equal(textOf(rate).includes("rate_limit_exceeded"), false, textOf(rate));
    assert.match(textOf(denied), /原因：工具被拒：/);
    assert.match(textOf(steps), /原因：步数用尽：到 40 步还没收工/);
    assert.match(textOf(stopped), /原因：被中断：/);
    assert.equal(textOf(stopped).includes("task_e3e051ed66d7227bee47cd6e"), false, textOf(stopped));
  } finally {
    t.cleanup();
  }
});

test("失败推送：「原因：收到。」「原因：好，那就不动。」不再出现；短确认话不戴「没做成」帽子", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ping = createTask(t.db, {
      intent: "ping（直接回一句收到即可）",
      state: "failed",
      state_reason: "收到。",
    });
    setTimestamps(t.db, ping, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: ping, type: "worker_conclusion", payload: { text: "收到。" } });

    const notMine = createTask(t.db, {
      intent: "不是我的活。",
      state: "failed",
      state_reason: "好，那就不动。",
    });
    setTimestamps(t.db, notMine, isoAgo(600_000), isoAgo(290_000));
    appendEvent(t.db, { task_id: notMine, type: "worker_conclusion", payload: { text: "好，那就不动。" } });

    const noted = createTask(t.db, {
      intent: "记住这个口径",
      state: "failed",
      state_reason: "好的，记下了",
    });
    setTimestamps(t.db, noted, isoAgo(600_000), isoAgo(280_000));
    appendEvent(t.db, { task_id: noted, type: "worker_conclusion", payload: { text: "好的，记下了" } });

    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(untagResult(out.find((e) => e.key === `result:${ping}`)?.text, ping), "收到。");
    assert.equal(untagResult(out.find((e) => e.key === `result:${notMine}`)?.text, notMine), "好，那就不动。");
    assert.equal(untagResult(out.find((e) => e.key === `result:${noted}`)?.text, noted), "好的，记下了");
    for (const e of out) {
      assert.equal(e.text.includes("没做成"), false, `正常确认话不该戴失败帽子：${e.text}`);
      assert.equal(e.text.includes("原因：收到"), false, `不能把确认话当原因：${e.text}`);
      assert.equal(e.text.includes("原因：好，那就不动"), false, `不能把确认话当原因：${e.text}`);
    }

    // state_reason 自己是确认话且没有正常结论时，原因也只写未知，不把确认话抄成原因。
    const bare = createTask(t.db, { intent: "ping（直接回一句收到即可）", state: "failed", state_reason: "收到。" });
    setTimestamps(t.db, bare, isoAgo(600_000), isoAgo(270_000));
    const bareOut = pickPushEvents(t.path, FIXED_NOW);
    const bareText = untagResult(bareOut.find((e) => e.key === `result:${bare}`)?.text, bare);
    assert.match(bareText, /^没做成：ping/);
    assert.match(bareText, /原因：原因不明$/);
    assert.equal(bareText.includes("原因：收到"), false, bareText);
  } finally {
    t.cleanup();
  }
});

test("失败推送：较长的正常确认话仍直接推正文，不套失败帽子（扩现有口径）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const conclusion = "好的，记下了，后续按这个口径处理：\n- 5.245 推送群先忽略\n- 舆情监测不主动提醒";
    const bad = createTask(t.db, {
      intent: "记一下提醒口径",
      state: "failed",
      state_reason: "一步都没做（no_steps）",
    });
    setTimestamps(t.db, bad, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: bad, type: "worker_conclusion", payload: { text: conclusion } });

    const hit = pickPushEvents(t.path, FIXED_NOW).find((e) => e.key === `result:${bad}`);
    assert.ok(hit);
    assert.equal(untagResult(hit.text, bad), conclusion);
    assert.equal(hit.text.includes("没做成"), false, hit.text);
    assert.equal(hit.text.includes("原因："), false, hit.text);
  } finally {
    t.cleanup();
  }
});


// ── 不推送结论（2026-12-18 上线首跑暴露）：恢复的行情/盘前触发器在非时段零步骤回一句
//    「不推送」，旧代码仍把它当结果推到飞书（2 条噪音）；proactive 来源的这类结论判静默。

test("pickPushEvents：proactive 的「非交易时段，不推送」零步骤结论不推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "交易时段 A 股行情监控", state: "done", source: "proactive" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "非交易时段，不推送" } });
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(
      out.filter((e) => e.key === `result:${done}`).length,
      0,
      `非交易时段的静默结论不该推：${JSON.stringify(out.map((e) => e.key))}`,
    );
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：proactive 的「窗口已过…就不推送了」解释也不推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "盘前外围行情", state: "done", source: "proactive" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, {
      task_id: done,
      type: "worker_conclusion",
      payload: {
        text:
          "现在是周五晚上 21:14，已经过了盘前和早间的时间窗口，所以今天这次盘前外围行情就不推送了。" +
          "按照设定，这条只在交易日盘前或早间发一次，下个交易日早间再发。",
      },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.key === `result:${done}`).length, 0, JSON.stringify(out.map((e) => e.key)));
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：proactive 的【不推送】标记不推，但带取不到/失败仍推", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const quiet = createTask(t.db, { intent: "早晚用药提醒", state: "done", source: "proactive" });
    setTimestamps(t.db, quiet, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: quiet, type: "worker_conclusion", payload: { text: "【不推送】非提醒时段" } });
    const broken = createTask(t.db, { intent: "交易时段 A 股行情监控", state: "done", source: "proactive" });
    setTimestamps(t.db, broken, isoAgo(590_000), isoAgo(290_000));
    appendEvent(t.db, {
      task_id: broken,
      type: "worker_conclusion",
      payload: { text: "【不推送】但行情取不到，接口返回超时" },
    });
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.equal(out.filter((e) => e.key === `result:${quiet}`).length, 0);
    assert.ok(out.find((e) => e.key === `result:${broken}`), `取不到/失败必须推：${JSON.stringify(out.map((e) => e.key))}`);
  } finally {
    t.cleanup();
  }
});

test("pickPushEvents：非 proactive 任务说「不推送」仍照常推（不误伤用户问答）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const done = createTask(t.db, { intent: "确认推送设置", state: "done", source: "dispatch-cli" });
    setTimestamps(t.db, done, isoAgo(600_000), isoAgo(300_000));
    appendEvent(t.db, { task_id: done, type: "worker_conclusion", payload: { text: "好的，以后这类不推送。" } });
    const out = pickPushEvents(t.path, FIXED_NOW);
    assert.ok(out.find((e) => e.key === `result:${done}`), `用户任务的结果该照常推：${JSON.stringify(out.map((e) => e.key))}`);
  } finally {
    t.cleanup();
  }
});

// ── 工单 03：主 agent 代言（progress/result 只进出口、原话对号、失败人话） ──

test("工单03：progress 只进出口不直发 sender，文案复用 message-format 唯一拼装处", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-outbox-progress-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:00:00.000Z");
  const submitted: OutboxEvent[] = [];
  let senderCalls = 0;
  const sender: PushSend = async () => {
    senderCalls += 1;
    return { ok: true, detail: "已发" };
  };
  try {
    migrate(t.db);
    const id = createTask(t.db, { intent: "整理季度报表", state: "running" });
    setTimestamps(t.db, id, isoAgo(6 * 60_000), isoAgo(60_000));
    const stop = startPushLoop({
      ledgerPath: t.path,
      sender,
      seenPath: join(dir, "state", "push-seen.jsonl"),
      pollSec: 1,
      tickMs: 10,
      log: () => {},
      now: clock.now,
      submitEvent: (e) => { submitted.push(e); },
    });
    try {
      await oneTick(); // 启动只登记
      clock.advance(TEN_MIN);
      await oneTick();
      assert.equal(senderCalls, 0, "进度不许直发 sender");
      assert.equal(submitted.length, 1);
      assert.equal(submitted[0]?.kind, "progress");
      assert.equal(submitted[0]?.taskId, id);
      const expected = formatProgressText({
        intent: "整理季度报表",
        steps: [],
        milestones: [],
        spent: 0,
        minutes: 16,
      });
      assert.equal(submitted[0]?.text, expected, "文本逐字等于 message-format 的输出，push 不再自己拼");
    } finally {
      stop();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("工单03：result 进出口带 userQuote，两个任务各带各的用户原话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-push-outbox-result-"));
  const t = makeTempDb();
  const clock = fakeClock("2026-12-03T12:00:00.000Z");
  const submitted: OutboxEvent[] = [];
  const sender: PushSend = async () => {
    assert.fail("result 不许直发 sender");
  };
  try {
    migrate(t.db);
    const stop = startPushLoop({
      ledgerPath: t.path,
      sender,
      seenPath: join(dir, "state", "push-seen.jsonl"),
      pollSec: 1,
      tickMs: 10,
      log: () => {},
      now: clock.now,
      submitEvent: (e) => { submitted.push(e); },
    });
    try {
      await oneTick(); // 启动登记；任务在其后才出现，避免被登记吞掉
      const first = createTask(t.db, { intent: "把上周的报销单整理成表格", state: "done" });
      setTimestamps(t.db, first, isoAgo(600_000), isoAgo(300_000));
      appendEvent(t.db, { task_id: first, type: "worker_conclusion", payload: { text: "第一份结果" } });
      const second = createTask(t.db, { intent: "给客户回一封确认邮件", state: "done" });
      setTimestamps(t.db, second, isoAgo(600_000), isoAgo(300_000));
      appendEvent(t.db, { task_id: second, type: "worker_conclusion", payload: { text: "第二份结果" } });
      await oneTick();
      assert.equal(submitted.length, 2);
      for (const e of submitted) {
        assert.equal(e.kind, "result");
        assert.match(e.userQuote ?? "", /^关于「.{1,30}」：$/, "出口收到的引用以用户原话开头");
      }
      assert.equal(new Set(submitted.map((e) => e.userQuote)).size, 2, "并发两条结果各带各的引用");
    } finally {
      stop();
    }
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("工单03：失败任务进出口一条人话兜底，不带错误 JSON / task_id / 工作区路径", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = createTask(t.db, {
      intent: "备份项目资料",
      state: "failed",
      state_reason: '{"error":{"code":500,"message":"boom"}} 在 C:/Users/1/Documents/研究/dot 下 task_backup_123 失败',
    });
    setTimestamps(t.db, id, isoAgo(600_000), isoAgo(300_000));
    const events = pickPushEvents(t.path, FIXED_NOW).filter((e) => e.kind === "result" && e.taskId === id);
    assert.equal(events.length, 1, "失败必出一条结果");
    const ev = events[0]!;
    assert.match(ev.userQuote ?? "", /^关于「备份项目资料」：$/);
    assert.match(ev.text, /没做成|没办成|失败/, "是人话兜底，不是空消息");
    assert.equal(ev.text.includes(id), false, "不出现 task_id");
    assert.equal(/"error"\s*:/.test(ev.text), false, "不出现原始错误 JSON");
    assert.equal(/[A-Za-z]:[\\/]/.test(ev.text), false, "不出现工作区路径");
    assert.equal(ev.text.includes("没有步骤"), false, "不把内部判定词原样给用户");
  } finally {
    t.cleanup();
  }
});
