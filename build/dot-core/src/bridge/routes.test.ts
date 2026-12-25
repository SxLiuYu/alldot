/**
 * src/bridge/routes.test.ts —— 18789 接收侧 `/dot/bridge/v1/*` 的验收（真起 http 服务）。
 *
 * 这一侧是大脑：写账本只走 ledger 公开函数。测试逐条核对
 * 建任务、状态卡原文、审批条件更新与幂等、取消、盘紧拦截、桥 token 两层。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendEvent,
  createApproval,
  createTask,
  getApproval,
  getTask,
  listApprovals,
  listMilestones,
  migrate,
  openLedger,
  putArtifact,
  readTaskView,
  setTaskState,
  renderProgressCard,
  verifyChain,
  type LedgerDb,
} from "../ledger/index.ts";
import { planTask } from "../plan/index.ts";
import { createReplyService, type ReplyFn } from "../reply/index.ts";
import { ModelPoolError, type ModelComplete } from "../dispatch/local-worker.ts";
import { judgeTier } from "../gate/judge.ts";
import { getDataClasses, setDataClasses } from "../gate/types.ts";
import { MemoryStore } from "../memory/index.ts";
import {
  BRIDGE_ROUTE_BASE,
  createBridgeRouteHandler,
  createBridgeService,
  mapAnswerToDecision,
  registerBridgeRoutes,
  type BridgeRouteDeps,
} from "./index.ts";
import { BRIDGE_V2_BASE, BRIDGE_V2_ENDPOINTS, createExtendedBridgeRouteHandler } from "./routes.ts";
import { configureOutboxHost, disposeOutboxHost } from "./outbox-host.ts";

const TOKEN = "route-test-token-0123456789";

interface Harness {
  db: LedgerDb;
  dbPath: string;
  dir: string;
  taskId: string;
  approvalId: string;
  keepPath: string;
  url: string;
  cleanup: () => Promise<void>;
}

async function startHarness(
  opts: {
    token?: string | null;
    diskFreeMb?: number;
    requireToken?: boolean;
    notify?: (payload: { approval_id: string }) => Promise<{ status: number; body: unknown }>;
    /** /settings 读写的那份 config.json；不给就用 ~/.allbot/dot/config.json（测试别碰它）。 */
    configPath?: string;
    /** /memory 读写的 memory.jsonl；不给就用 ~/.allbot/dot/memory.jsonl（测试别碰它）。 */
    memoryPath?: string;
    /** /profile 读写的 profile.json；不给就用 ~/.allbot/dot/profile.json（测试别碰它）。 */
    profilePath?: string;
    /** 审批落定后的回调（自我优化流水线的入口）；测试里拿来核对有没有被叫、叫了几次。 */
    onApprovalDecided?: BridgeRouteDeps["onApprovalDecided"];
    /** 只回答通道的大脑实现；不给则 /reply 应回 503 reply_not_wired。 */
    reply?: BridgeRouteDeps["reply"];
    /** 拿到 harness 的 db 后现造的只回答实现（要真写账本的用例用它）。 */
    replyFactory?: (db: LedgerDb) => BridgeRouteDeps["reply"];
    /** 仅测试用：替换部署实现，验证 /deploy 的崩溃边界。 */
    deployFn?: BridgeRouteDeps["deployFn"];
    /** 固定时钟：成本汇总按窗口过滤，测试要把 now 钉住。 */
    now?: () => Date;
    /** /triggers 读写的 triggers.json；不给就用 ~/.allbot/dot/triggers.json（测试别碰它）。 */
    triggersPath?: string;
    /** dot 数据目录（goals / system-events / 记忆扩展读写它）；默认用临时目录，绝不碰真实 dotDir。 */
    dotDir?: string;
  } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-bridge-routes-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  const task = createTask(db, {
    intent: "把桌面截图按月份归档",
    declared: { scope: ["C:/Users/user/Desktop/截图"] },
    source: "dsbot",
    state: "awaiting_approval",
  });
  const { approval } = createApproval(db, {
    task_id: task.id,
    tier: 4,
    title: "要动桌面上的文件",
    detail: { question: "同意吗", options: ["同意", "拒绝"] },
    subject_key: "subj-routes-test",
  });
  const keepPath = join(dir, "keep.json");
  if (opts.diskFreeMb !== undefined) {
    writeFileSync(
      join(dir, "keep.json"),
      JSON.stringify({ disk: { free_mb: opts.diskFreeMb, state: "green" } }),
      "utf8",
    );
  }

  const deps: BridgeRouteDeps = {
    db,
    token: opts.token === undefined ? TOKEN : opts.token,
    requireToken: opts.requireToken,
    keepPath,
    minFreeMb: 800,
    notify: opts.notify,
    ...(opts.configPath === undefined ? {} : { configPath: opts.configPath }),
    ...(opts.memoryPath === undefined ? {} : { memoryPath: opts.memoryPath }),
    ...(opts.profilePath === undefined ? {} : { profilePath: opts.profilePath }),
    ...(opts.onApprovalDecided === undefined ? {} : { onApprovalDecided: opts.onApprovalDecided }),
    ...(opts.reply === undefined ? {} : { reply: opts.reply }),
    ...(opts.replyFactory === undefined ? {} : { reply: opts.replyFactory(db) }),
    ...(opts.deployFn === undefined ? {} : { deployFn: opts.deployFn }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
    ...(opts.triggersPath === undefined ? {} : { triggersPath: opts.triggersPath }),
    dotDir: opts.dotDir ?? dir,
    // TING-6：测试用内联桩（不在 bridge/ 测试里 import proactive，避免边界模块边）；真实 handler 由 system-events.test.ts 与 index.ts 注入覆盖。
    systemEventsHttp: async ({ method }) =>
      method === "GET"
        ? { status: 200, body: { ok: true, events: [], latest: null, updatedAt: null } }
        : { status: 405, body: { ok: false, error: "method_not_allowed" } },
  };
  const coreHandler = createBridgeRouteHandler(deps);
  const extHandler = createExtendedBridgeRouteHandler(deps);
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (await extHandler(req, res)) return true;
    return coreHandler(req, res);
  };
  const server: Server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not_mine" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");

  return {
    db,
    dbPath,
    dir,
    taskId: task.id,
    approvalId: approval.id,
    keepPath,
    url: `http://127.0.0.1:${addr.port}`,
    cleanup: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch {
        // 已关就算了。
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  h: Harness,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${h.url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
}

/** 阶段 C：造一张 agenda 暂停任务 + v1 提案；state 为 none 时也能显式 retry_create。 */
function makeAgendaRetryTask(
  h: Harness,
  opts: { executionState?: "none" | "uncertain"; calendarId?: string; status?: "draft" | "needs_review" } = {},
): { taskId: string; proposalId: string; artifactHash: string; matterKey: string } {
  const executionState = opts.executionState ?? "none";
  const calendarId = opts.calendarId ?? "cal_v1";
  const task = createTask(h.db, {
    intent: "处理周会邮件", source: "proactive", state: "paused",
    declared: { kind: "agenda", source_event_id: "sev_retry" },
  });
  h.db.prepare("INSERT INTO agenda_sources (id, trigger_id, source_key, content_hash, kind, status, task_id, body_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "sev_retry", "trg_retry", "email:INBOX:retry", "hash_retry", "email", "dispatched", task.id, "body_retry", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z",
  );
  const proposalId = `spp_retry_${task.id}`;
  const oldProposal = {
    id: proposalId, sourceEventId: "sev_retry", matterId: "m_retry", action: "create",
    summary: "项目周会", calendarId, start: "2026-12-03T06:00:00.000Z",
    end: "2026-12-03T06:30:00.000Z", description: "charlie:source=sev_retry", reason: "时间合法且无冲突",
  };
  const artifactHash = putArtifact(h.db, JSON.stringify(oldProposal)).hash;
  const matterKey = `m_retry_${task.id}`;
  h.db.prepare(`INSERT INTO agenda_proposals (id, source_id, task_id, matter_key, status, artifact_hash, calendar_id, execution_state, last_error, version, start_minute, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    proposalId, "sev_retry", task.id, matterKey, opts.status ?? "draft", artifactHash, calendarId,
    executionState, "", 1, "2026-12-03T06:00", "2026-12-02T00:00:00Z", "2026-12-02T00:00:00Z",
  );
  h.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
    kind: "agenda", source_event_id: "sev_retry", proposal_id: proposalId,
  }), task.id);
  return { taskId: task.id, proposalId, artifactHash, matterKey };
}

test("桥 token：没给 401；deps 里 token 为 null 时 503；非本路由 404", async () => {
  const h = await startHarness();
  try {
    const noToken = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, {}, null);
    assert.equal(noToken.status, 401);

    const wrong = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, {}, "wrong");
    assert.equal(wrong.status, 401);

    const ok = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, {});
    assert.equal(ok.status, 200);

    const elsewhere = await call(h, "GET", "/dot/bridge/other/status", undefined);
    assert.equal(elsewhere.status, 404);
  } finally {
    await h.cleanup();
  }

  const h2 = await startHarness({ token: null });
  try {
    const locked = await call(h2, "POST", `${BRIDGE_ROUTE_BASE}/status`, {}, "anything");
    assert.equal(locked.status, 503);
    assert.equal(locked.json.error, "bridge_token_missing");
  } finally {
    await h2.cleanup();
  }
});

test("建任务 → 状态卡原文 → 审批条件更新与幂等 → 取消", async () => {
  const h = await startHarness();
  try {
    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, {
      intent: "把下载目录里 12 月的发票挑出来",
      declared: { scope: ["C:/Users/user/Downloads"] },
      profile: "balanced",
      budget_tokens: 100000,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.ok, true);
    const newTaskId = created.json.task_id as string;
    assert.ok(newTaskId.startsWith("task_"));
    assert.equal(created.json.task.intent, "把下载目录里 12 月的发票挑出来");
    assert.equal(created.json.task.state, "queued");
    const row = getTask(h.db, newTaskId);
    assert.ok(row !== null);
    assert.equal(row.source, "dsbot");

    const status = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, { task_id: newTaskId });
    assert.equal(status.status, 200);
    const expectedCard = renderProgressCard(readTaskView(h.db, newTaskId));
    assert.equal(status.json.card, expectedCard, "status 必须回账本模板卡原文");
    assert.equal(status.json.task.id, newTaskId);
    assert.ok(Array.isArray(status.json.cards));
    assert.ok(status.json.cards.includes(expectedCard));

    const listAll = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, {});
    assert.equal(listAll.status, 200);
    assert.ok(Array.isArray(listAll.json.approvals));
    assert.ok(listAll.json.approvals.some((a: { id: string }) => a.id === h.approvalId));

    const missing = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, { task_id: "task_nope" });
    assert.equal(missing.status, 404);

    const decided = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      answer: "同意",
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.json.changed, true);
    assert.equal(getApproval(h.db, h.approvalId)?.status, "approved");
    assert.equal(getApproval(h.db, h.approvalId)?.decided_by, "dsbot");

    const again = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      answer: "拒绝",
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.changed, false);
    assert.match(again.json.message, /幂等/);
    assert.equal(getApproval(h.db, h.approvalId)?.status, "approved", "已决过的单不许被第二次答复改写");

    const unknownAnswer = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      answer: "随便吧",
    });
    assert.equal(unknownAnswer.status, 400);
    assert.equal(unknownAnswer.json.error, "answer_unrecognized");

    const cancel = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${newTaskId}/cancel`, { reason: "用户不要了" });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.json.ok, true);
    assert.equal(getTask(h.db, newTaskId)?.state, "cancelled");
    assert.equal(getTask(h.db, newTaskId)?.state_reason, "用户不要了");

    const cancelAgain = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${newTaskId}/cancel`, {});
    assert.equal(cancelAgain.status, 409);
    assert.equal(cancelAgain.json.error, "not_cancellable");

    const notFound = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/task_nope/cancel`, {});
    assert.equal(notFound.status, 404);

    const chain = verifyChain(h.db);
    assert.equal(chain.ok, true, `写完后哈希链必须完好；${JSON.stringify(chain)}`);
  } finally {
    await h.cleanup();
  }
});

test("盘紧：keep.json 剩 300MB → 建任务 409 且一条 tasks 都不多", async () => {
  const h = await startHarness({ diskFreeMb: 300 });
  try {
    const before = (h.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "这单应该被拒" });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "admission_paused");
    assert.match(res.json.message, /盘紧/);
    const after = (h.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;
    assert.equal(after, before);
  } finally {
    await h.cleanup();
  }
});

test("/self-improve：只读状态接口返回 total/byType/recent，POST 被拒", async () => {
  const h = await startHarness();
  try {
    const got = await call(h, "GET", "/dot/bridge/v1/self-improve");
    assert.equal(got.status, 200);
    assert.equal(got.json.ok, true);
    assert.equal(typeof got.json.status.total, "number");
    assert.ok(got.json.status.byType && typeof got.json.status.byType === "object");
    assert.ok(Array.isArray(got.json.status.recent));
    assert.ok(got.json.status.recent.length <= 10, "最近提案最多 10 条");

    const post = await call(h, "POST", "/dot/bridge/v1/self-improve", {});
    assert.equal(post.status, 405);
  } finally {
    await h.cleanup();
  }
});

test("健康检查与参数校验", async () => {
  const h = await startHarness();
  try {
    const health = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.ok(health.json.open_tasks >= 1);

    const noIntent = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { declared: {} });
    assert.equal(noIntent.status, 400);
    assert.equal(noIntent.json.error, "bad_intent");

    const badProfile = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "x", profile: "turbo" });
    assert.equal(badProfile.status, 400);
    assert.equal(badProfile.json.error, "bad_profile");

    // 中文按 GBK 发过来时服务端只会看到 U+FFFD；这种任务进账本谁也读不懂（真机留下过两条）。
    const garbled = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "在 D:/tmp 建文件 �� ok" });
    assert.equal(garbled.status, 400);
    assert.equal(garbled.json.error, "bad_encoding");

    assert.equal(mapAnswerToDecision("同意"), "approved");
    assert.equal(mapAnswerToDecision("1"), "approved");
    assert.equal(mapAnswerToDecision("拒绝"), "rejected");
    assert.equal(mapAnswerToDecision("2"), "rejected");
    assert.equal(mapAnswerToDecision("再想想"), null);
  } finally {
    await h.cleanup();
  }
});

test("POST /tasks：source=delegate 直接 400 bad_source；不传 source 仍落 dsbot", async () => {
  const h = await startHarness();
  try {
    const rejected = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, {
      intent: "外部伪装成后台子任务",
      source: "delegate",
      parent_id: "some_parent",
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.json.error, "bad_source");

    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "普通外部任务" });
    assert.equal(created.status, 201);
    const row = getTask(h.db, created.json.task_id as string);
    assert.equal(row?.source, "dsbot");
  } finally {
    await h.cleanup();
  }
});

test("registerBridgeRoutes：前缀挂载、auth=gateway、handler 是函数", () => {
  const calls: Array<Record<string, unknown>> = [];
  const api = {
    registerHttpRoute: (params: Record<string, unknown>) => {
      calls.push(params);
    },
  };
  const db = { fake: true } as unknown as LedgerDb;
  registerBridgeRoutes(api as never, { db, token: TOKEN });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.path, BRIDGE_ROUTE_BASE);
  assert.equal(calls[1]?.path, BRIDGE_V2_BASE);
  for (const registered of calls) {
    assert.equal(registered.match, "prefix");
    assert.equal(registered.auth, "gateway");
    assert.equal(typeof registered.handler, "function");
  }
  assert.equal(calls[0]?.handler, calls[1]?.handler, "v1/v2 共用同一 handler 与鉴权层");
});

test("v2 端点表：完整清单只定义在 BRIDGE_V2_ENDPOINTS", () => {
  const expected: Record<string, string> = {
    health: "/dot/bridge/v2/health",
    status: "/dot/bridge/v2/status",
    tasks: "/dot/bridge/v2/tasks",
    task: "/dot/bridge/v2/tasks/:id",
    taskCancel: "/dot/bridge/v2/tasks/:id/cancel",
    taskResume: "/dot/bridge/v2/tasks/:id/resume",
    taskReplan: "/dot/bridge/v2/tasks/:id/replan",
    approvalDecide: "/dot/bridge/v2/approvals/:id/decide",
    reply: "/dot/bridge/v2/reply",
    messages: "/dot/bridge/v2/messages",
    iosAction: "/dot/bridge/v2/ios/action",
    phoneResults: "/dot/bridge/v2/phone/results",
    phoneResultsAck: "/dot/bridge/v2/phone/results/ack",
    notify: "/dot/bridge/v2/notify",
    outboxEvents: "/dot/bridge/v2/outbox/events",
    settings: "/dot/bridge/v2/settings",
    profile: "/dot/bridge/v2/profile",
    dataClasses: "/dot/bridge/v2/data-classes",
    permissions: "/dot/bridge/v2/permissions",
    permissionsSentinel: "/dot/bridge/v2/permissions/sentinel",
    triggers: "/dot/bridge/v2/triggers",
    triggerState: "/dot/bridge/v2/triggers/:id/state",
    triggerItem: "/dot/bridge/v2/triggers/:id",
    models: "/dot/bridge/v2/models",
    modelsRollback: "/dot/bridge/v2/models/rollback",
    memory: "/dot/bridge/v2/memory",
    memoryExport: "/dot/bridge/v2/memory/export",
    memoryPrivacy: "/dot/bridge/v2/memory/privacy",
    memoryPreferenceProfile: "/dot/bridge/v2/memory/preference-profile",
    memoryPreferenceProfileDelete: "/dot/bridge/v2/memory/preference-profile/delete",
    memoryItem: "/dot/bridge/v2/memory/:id",
    goals: "/dot/bridge/v2/goals",
    goalsUpdate: "/dot/bridge/v2/goals/update",
    goalsReport: "/dot/bridge/v2/goals/report",
    systemEvents: "/dot/bridge/v2/system/events",
    costSummary: "/dot/bridge/v2/cost/summary",
    selfImprove: "/dot/bridge/v2/self-improve",
    patches: "/dot/bridge/v2/patches",
    deploy: "/dot/bridge/v2/deploy",
    feedback: "/dot/bridge/v2/feedback",
  };
  assert.deepEqual({ ...BRIDGE_V2_ENDPOINTS }, expected);
  assert.equal(Object.values(BRIDGE_V2_ENDPOINTS).length, new Set(Object.values(BRIDGE_V2_ENDPOINTS)).size);
  for (const value of Object.values(BRIDGE_V2_ENDPOINTS)) {
    assert.ok(value.startsWith(`${BRIDGE_V2_BASE}/`));
  }
});

test("v2 薄映射：status/tasks/tasks/:id/decide/reply 与 v1 语义一致，鉴权同一层", async () => {
  const fakeReply: ReplyFn = async (input) => ({
    ok: true,
    reply: `回：${input.intent}`,
    model: "fake-v2",
    usage: { input_tokens: 1, output_tokens: 1 },
    spend_id: "spend_v2",
    event_seq: 1,
    elapsed_ms: 1,
    truncated: false,
  });
  const h = await startHarness({ reply: fakeReply });
  try {
    const noToken = await call(h, "GET", BRIDGE_V2_ENDPOINTS.status, undefined, null);
    assert.equal(noToken.status, 401);
    const wrong = await call(h, "GET", BRIDGE_V2_ENDPOINTS.status, undefined, "wrong");
    assert.equal(wrong.status, 401);
    const xHeader = await fetch(`${h.url}${BRIDGE_V2_ENDPOINTS.status}`, {
      headers: { "x-dot-bridge-token": TOKEN },
    });
    assert.equal(xHeader.status, 200);

    const status = await call(h, "GET", BRIDGE_V2_ENDPOINTS.status);
    assert.equal(status.status, 200);
    assert.ok(Array.isArray(status.json.tasks));

    const created = await call(h, "POST", BRIDGE_V2_ENDPOINTS.tasks, { intent: "v2 建任务" });
    assert.equal(created.status, 201);
    const taskId = String(created.json.task_id);
    const one = await call(h, "GET", `${BRIDGE_V2_BASE}/tasks/${encodeURIComponent(taskId)}`);
    assert.equal(one.status, 200);
    assert.equal(one.json.task.id, taskId);

    const decided = await call(h, "POST", `${BRIDGE_V2_BASE}/approvals/${encodeURIComponent(h.approvalId)}/decide`, {
      decision: "approved",
    });
    assert.equal(decided.status, 200);
    assert.equal(getApproval(h.db, h.approvalId)?.status, "approved");

    const replied = await call(h, "POST", BRIDGE_V2_ENDPOINTS.reply, { intent: "你好" });
    assert.equal(replied.status, 200);
    assert.equal(replied.json.reply, "回：你好");

    const cancel = await call(h, "POST", `${BRIDGE_V2_BASE}/tasks/${encodeURIComponent(taskId)}/cancel`, {
      reason: "v2 取消",
    });
    assert.equal(cancel.status, 200);
    assert.equal(getTask(h.db, taskId)?.state, "cancelled");

    const unknown = await call(h, "GET", `${BRIDGE_V2_BASE}/nope`);
    assert.equal(unknown.status, 404);
  } finally {
    await h.cleanup();
  }
});

test("POST v2 /outbox/events：202 提交事件；400 点名字段；鉴权沿用", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const outboxKey = Symbol.for("dot-core.outbox");
  const globals = globalThis as unknown as Record<symbol, unknown>;
  const previous = globals[outboxKey];
  globals[outboxKey] = {
    instance: {
      submit: (event: unknown) => {
        seen.push(event as Record<string, unknown>);
      },
      flush: () => {},
      dispose: () => {},
    },
  };
  configureOutboxHost({ seenPath: join(tmpdir(), `dot-v2-outbox-${Date.now()}.json`) });
  const h = await startHarness();
  try {
    const noToken = await call(
      h,
      "POST",
      BRIDGE_V2_ENDPOINTS.outboxEvents,
      { kind: "notice", chatId: "c1", text: "hi" },
      null,
    );
    assert.equal(noToken.status, 401);
    assert.equal(seen.length, 0, "没鉴权不能提交事件");

    const ok = await call(h, "POST", BRIDGE_V2_ENDPOINTS.outboxEvents, {
      kind: "progress", chatId: "c1", text: "开始", taskId: "task_v2",
    });
    assert.equal(ok.status, 202);
    assert.deepEqual(ok.json, { accepted: true });
    assert.deepEqual(seen, [{ kind: "progress", chatId: "c1", text: "开始", taskId: "task_v2" }]);

    const bad = await call(h, "POST", BRIDGE_V2_ENDPOINTS.outboxEvents, {
      kind: "progress", chatId: "", text: "  ",
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.fields, ["chatId", "text"]);
    assert.equal(seen.length, 1, "校验失败不能提交");

    const badKind = await call(h, "POST", BRIDGE_V2_ENDPOINTS.outboxEvents, {
      kind: "bogus", chatId: "c1", text: "x",
    });
    assert.equal(badKind.status, 400);
    assert.deepEqual(badKind.json.fields, ["kind"]);

    const get = await call(h, "GET", BRIDGE_V2_ENDPOINTS.outboxEvents);
    assert.equal(get.status, 405);
  } finally {
    await h.cleanup();
    disposeOutboxHost();
    globals[outboxKey] = previous;
  }
});

test("v1 冻结：被动查询与建任务行为不变", async () => {
  const h = await startHarness();
  try {
    const health = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.name, "dot-core-bridge-routes");

    const status = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/status`, { task_id: h.taskId });
    assert.equal(status.status, 200);
    assert.equal(status.json.task.id, h.taskId);

    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "v1 仍可建任务" });
    assert.equal(created.status, 201);
    assert.equal(getTask(h.db, created.json.task_id)?.source, "dsbot");

    const bad = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, {});
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "bad_intent");
  } finally {
    await h.cleanup();
  }
});

test("建任务走的是账本公开函数：事件链、状态读模型都能对上", async () => {
  const h = await startHarness();
  try {
    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "验证写入口" });
    assert.equal(created.status, 201);
    const id = created.json.task_id as string;

    const events = h.db
      .prepare("SELECT type, task_id FROM events WHERE task_id = ? ORDER BY seq ASC")
      .all(id) as Array<{ type: string; task_id: string }>;
    assert.deepEqual(
      events.map((e) => e.type),
      ["task_created"],
    );

    const view = readTaskView(h.db, id);
    assert.equal(view.taskId, id);
    assert.equal(view.state, "queued");
    assert.equal(view.stateLabel, "待启动");
  } finally {
    await h.cleanup();
  }
});


test("x-dot-bridge-token 单独也能过（网关 token 占 Authorization）", async () => {
  const h = await startHarness();
  try {
    const res = await fetch(`${h.url}${BRIDGE_ROUTE_BASE}/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-dot-bridge-token": TOKEN },
      body: "{}",
    });
    assert.equal(res.status, 200);
  } finally {
    await h.cleanup();
  }
});

test("restated 原样落库（B.8 tasks.restated）", async () => {
  const h = await startHarness();
  try {
    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, {
      intent: "整理截图",
      restated: "把桌面上「截图」里的图按月份分到子文件夹",
      source_ref: { bot: "总管", chat: "c1" },
    });
    assert.equal(created.status, 201);
    const row = getTask(h.db, created.json.task_id as string);
    assert.equal(row?.restated, "把桌面上「截图」里的图按月份分到子文件夹");
    assert.deepEqual(JSON.parse(row?.source_ref ?? "null"), { bot: "总管", chat: "c1" });
  } finally {
    await h.cleanup();
  }
});

test("通知入口：v1 主动推送 410 不再发，v2 仍交给桥转发且只发一次", async () => {
  const seen: string[] = [];
  const h = await startHarness({
    notify: async (payload) => {
      seen.push(payload.approval_id);
      return { status: 200, body: { ok: true, sent: true, approval_id: payload.approval_id } };
    },
  });
  try {
    const retired = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/notify`, { approval_id: h.approvalId });
    assert.equal(retired.status, 410);
    assert.equal(retired.json.error, "v1_push_retired");
    assert.deepEqual(seen, [], "v1 一次都不能触发发送");

    const retiredGet = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/notify`);
    assert.equal(retiredGet.status, 410);

    const res = await call(h, "POST", BRIDGE_V2_ENDPOINTS.notify, { approval_id: h.approvalId });
    assert.equal(res.status, 200);
    assert.equal(res.json.sent, true);
    assert.deepEqual(seen, [h.approvalId], "只有 v2 发了一次");

    const missing = await call(h, "POST", BRIDGE_V2_ENDPOINTS.notify, { approval_id: "apv_nope" });
    assert.equal(missing.status, 404);

    const bad = await call(h, "POST", BRIDGE_V2_ENDPOINTS.notify, {});
    assert.equal(bad.status, 400);
    assert.deepEqual(seen, [h.approvalId], "坏请求不能多发");
  } finally {
    await h.cleanup();
  }
});


test("replan 入口（你改了主意）：只给 why 只记重排点；给里程碑就换掉没做完的那几条", async () => {
  const h = await startHarness();
  try {
    planTask(h.db, {
      taskId: h.taskId,
      goal: "把桌面截图按月份归档",
      milestones: [
        { title: "列清单", done_when: "拿到所有文件名" },
        { title: "搬文件", done_when: "文件都进了对应目录" },
      ],
      why: "先列再搬（marker=none）",
    });

    const noWhy = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/replan`, {});
    assert.equal(noWhy.status, 400);
    assert.equal(noWhy.json.error, "bad_why");

    const onlyWhy = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/replan`, { why: "改成按周归档" });
    assert.equal(onlyWhy.status, 200);
    assert.equal(onlyWhy.json.plan_version, 2);
    assert.deepEqual(onlyWhy.json.milestones, []);
    assert.deepEqual(onlyWhy.json.skipped, []);
    assert.equal(listMilestones(h.db, h.taskId).length, 2, "只给 why 不动里程碑");

    const replaced = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/replan`, {
      why: "加一步先备份",
      milestones: [
        { title: "先备份", done_when: "备份文件存在" },
        { title: "搬文件", done_when: "文件都进了对应目录" },
      ],
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.json.plan_version, 3);
    assert.equal(replaced.json.milestones.length, 2);
    assert.equal(replaced.json.skipped.length, 2, "原来没做完的两条要标 skipped");
    const current = getTask(h.db, h.taskId);
    assert.equal(current?.milestone_id, replaced.json.milestones[0].id, "指针要指向新清单第一条");

    const badList = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/replan`, {
      why: "少字段",
      milestones: [{ title: "只有标题" }],
    });
    assert.equal(badList.status, 400);
    assert.equal(badList.json.error, "bad_milestones");
  } finally {
    await h.cleanup();
  }
});

test("端到端：桥 8799 → 18789 接收侧，Authorization 走网关 token、x 头走桥 token", async () => {
  const h = await startHarness();
  const service = createBridgeService({
    port: 0,
    token: TOKEN,
    gatewayToken: "gw-token-for-test",
    pathOptions: { dotDir: join(h.dir, "bridge-dot") },
    upstreamBaseUrl: h.url,
  });
  try {
    const { url } = await service.start();
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "brain_task", arguments: { intent: "端到端建任务", restated: "端到端复述" } },
      }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, any>;
    assert.equal(json.result.isError, undefined, JSON.stringify(json));
    assert.ok(json.result.content[0].text.includes("已受理：端到端建任务"));
    const created = h.db
      .prepare("SELECT id, intent, restated FROM tasks WHERE intent = ?")
      .get("端到端建任务") as { id: string; intent: string; restated: string } | undefined;
    assert.ok(created !== undefined, "任务应该真的落在账本里");
    assert.equal(created?.restated, "端到端复述");
    assert.ok(json.result.content[0].text.includes("【任务 "), "返回值应带账本模板卡");
  } finally {
    await service.stop();
    await h.cleanup();
  }
});

test("用户反馈：good/bad 写一条 user_feedback，不改任务状态；坏输入 400/404", async () => {
  const h = await startHarness({});
  try {
    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks`, { intent: "反馈接口测试" });
    assert.equal(created.status, 201);
    const taskId = String(created.json.task_id);

    const bad = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/feedback`, { task_id: taskId, verdict: "嗯" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "bad_verdict");

    const noTask = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/feedback`, { task_id: "task_nope", verdict: "bad" });
    assert.equal(noTask.status, 404);

    const okRes = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/feedback`, {
      task_id: taskId,
      verdict: "bad",
      note: "它把文件建到练习夹去了，我要的是桌面",
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.ok, true);
    assert.equal(typeof okRes.json.event_seq, "number");

    const row = h.db
      .prepare("SELECT type, task_id, payload_json FROM events WHERE type = 'user_feedback' ORDER BY seq DESC LIMIT 1")
      .get() as { type: string; task_id: string; payload_json: string };
    assert.equal(row.task_id, taskId);
    const payload = JSON.parse(row.payload_json) as { verdict: string; note: string };
    assert.equal(payload.verdict, "bad");
    assert.match(payload.note, /桌面/);

    // 反馈不改任务状态：还是 queued
    assert.equal(getTask(h.db, taskId)?.state, "queued");

    const chain = verifyChain(h.db);
    assert.equal(chain.ok, true, `写反馈后哈希链必须完好；${JSON.stringify(chain)}`);
  } finally {
    await h.cleanup();
  }
});

test("/settings：读出来是 0，写成 3 再读就是 3；写 9 被拒（5/6 档永远要人点）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-settings-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ practice: { root: null } }), "utf8");
  const h = await startHarness({ configPath });
  try {
    const before = await call(h, "GET", "/dot/bridge/v1/settings");
    assert.equal(before.status, 200);
    assert.equal(before.json.auto_approve_max_tier, 0, "没写过就是 0（关）");

    const set3 = await call(h, "POST", "/dot/bridge/v1/settings", { auto_approve_max_tier: 3 });
    assert.equal(set3.status, 200, JSON.stringify(set3.json));
    assert.equal(set3.json.auto_approve_max_tier, 3);

    const after = await call(h, "GET", "/dot/bridge/v1/settings");
    assert.equal(after.json.auto_approve_max_tier, 3);

    const saved = JSON.parse(readFileSync(configPath, "utf8")) as { approvals?: { auto_approve_max_tier?: number } };
    assert.equal(saved.approvals?.auto_approve_max_tier, 3, "要真的写进文件");

    const tooBig = await call(h, "POST", "/dot/bridge/v1/settings", { auto_approve_max_tier: 9 });
    assert.equal(tooBig.status, 400, "9 要拒，别默默夹成 4");

    const bad = await call(h, "POST", "/dot/bridge/v1/settings", { auto_approve_max_tier: "三" });
    assert.equal(bad.status, 400);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /tasks/<id>/resume：暂停中的任务能重新排队，别的状态说不行", async () => {
  const h = await startHarness();
  try {
    const t = createTask(h.db, { intent: "在桌面建个文件夹", declared: {}, source: "manual", state: "running" });
    setTaskState(h.db, t.id, "paused", { reason: "你正在用电脑，任务先停下等你说继续" });

    const ok = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${t.id}/resume`, { reason: "我不用电脑了" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(getTask(h.db, t.id)?.state, "queued", "说继续之后要回到排队，派发器才会重新领");

    const again = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${t.id}/resume`, {});
    assert.equal(again.status, 409);
    assert.equal(again.json.error, "not_paused");
  } finally {
    await h.cleanup();
  }
});

test("POST /tasks/<id>/resume：execution_state=none 的 agenda 显式 retry_create 也建新版本审批，v2 审批可决定 200", async () => {
  const h = await startHarness();
  try {
    const made = makeAgendaRetryTask(h, { executionState: "none" });
    const resumed = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${made.taskId}/resume`, {
      retry_create: true, reason: "确认还没建，明确重试",
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.retry_create, true);
    assert.notEqual(resumed.json.new_proposal_id, made.proposalId);
    assert.equal(getTask(h.db, made.taskId)?.state, "queued");

    const approvalId = String(resumed.json.approval_id);
    const approval = getApproval(h.db, approvalId);
    assert.ok(approval !== null);
    assert.equal(approval.status, "pending");
    const detail = JSON.parse(approval.detail_json) as Record<string, unknown>;
    assert.equal((detail["params"] as Record<string, unknown>)["calendar_id"], "cal_v1");
    const picked = JSON.parse(approval.detail_json)["args"] as Record<string, unknown>;
    assert.equal((picked["params"] as Record<string, unknown>)["calendar_id"], "cal_v1");

    const decided = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${approvalId}/decide`, {
      decision: "approved", decided_by: "feishu",
    });
    assert.equal(decided.status, 200, `v2 审批必须能决定：${JSON.stringify(decided.json)}`);
    assert.equal(decided.json.changed, true);
    assert.equal(getApproval(h.db, approvalId)?.status, "approved");
    const proposals = listApprovals(h.db, { task_id: made.taskId }).filter((a) => a.status === "pending");
    assert.equal(proposals.length, 0, "v2 审批决定后不应再冒出 v3 待审批");
  } finally {
    await h.cleanup();
  }
});

test("审批落定会回调 onApprovalDecided（自我优化靠它接着生成补丁），幂等的第二次不叫", async () => {
  const seen: Array<{ approvalId: string; decision: string }> = [];
  const h = await startHarness({
    onApprovalDecided: (input) => {
      seen.push({ approvalId: input.approvalId, decision: input.decision });
      return null;
    },
  });
  try {
    const first = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      decision: "approved",
      note: "同意这条建议",
    });
    assert.equal(first.status, 200);
    assert.equal(seen.length, 1, "落定一次就要回调一次");
    assert.equal(seen[0]?.decision, "approved");

    const again = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      decision: "approved",
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.changed, false);
    assert.equal(seen.length, 1, "幂等的重复答复不许再触发一遍流水线");
  } finally {
    await h.cleanup();
  }
});

function countTasks(db: LedgerDb): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n?: number };
  return Number(row.n ?? 0);
}

test("POST /reply：假 reply 成功 → 200 字段齐全，tasks 行数不变", async () => {
  const fakeReply: ReplyFn = async (input) => ({
    ok: true,
    reply: `回：${input.intent}`,
    model: "deepseek-v4.1-flash",
    usage: { input_tokens: 3, output_tokens: 7 },
    spend_id: "spend_fake",
    event_seq: 9,
    elapsed_ms: 12,
    truncated: false,
  });
  const h = await startHarness({ reply: fakeReply });
  try {
    const before = countTasks(h.db);
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "你好" });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.reply, "回：你好");
    assert.equal(res.json.model, "deepseek-v4.1-flash");
    assert.deepEqual(res.json.usage, { input_tokens: 3, output_tokens: 7 });
    assert.equal(res.json.spend_id, "spend_fake");
    assert.equal(res.json.event_seq, 9);
    assert.equal(res.json.elapsed_ms, 12);
    assert.equal(res.json.truncated, false);
    assert.equal(countTasks(h.db), before, "只回答通道绝不能建任务");
  } finally {
    await h.cleanup();
  }
});

test("POST /reply：via='mcp' 落进 reply_answered；spend_ledger 列不变（无 via）", async () => {
  const complete: ModelComplete = async () => ({
    text: "这是回答。",
    toolCalls: [],
    usage: { input_tokens: 2, output_tokens: 4 },
  });
  const h = await startHarness({ replyFactory: (db) => createReplyService({ db, complete }) });
  try {
    const before = countTasks(h.db);
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "问一句", via: "mcp" });
    assert.equal(res.status, 200);
    assert.equal(res.json.reply, "这是回答。");

    const ev = h.db
      .prepare("SELECT payload_json FROM events WHERE type = 'reply_answered' ORDER BY seq DESC LIMIT 1")
      .get() as { payload_json?: string } | undefined;
    assert.ok(ev !== undefined, "应当写一条 reply_answered");
    const payload = JSON.parse(ev!.payload_json ?? "{}") as Record<string, unknown>;
    assert.equal(payload.via, "mcp");
    assert.equal(countTasks(h.db), before, "不碰 tasks");

    const cols = (h.db.prepare("PRAGMA table_info(spend_ledger)").all() as Array<{ name?: string }>).map((c) => c.name);
    assert.ok(!cols.includes("via"), "spend_ledger 不新增 via 列");
  } finally {
    await h.cleanup();
  }
});

test("POST /reply：缺 intent → 400 bad_intent；未注入 → 503 reply_not_wired；model_timeout → 504；GET → 405", async () => {
  const wired = await startHarness();
  try {
    const bad = await call(wired, "POST", `${BRIDGE_ROUTE_BASE}/reply`, {});
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "bad_intent");

    const noReply = await call(wired, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "问一句" });
    assert.equal(noReply.status, 503);
    assert.equal(noReply.json.error, "reply_not_wired");

    const get = await call(wired, "GET", `${BRIDGE_ROUTE_BASE}/reply`);
    assert.equal(get.status, 405);
  } finally {
    await wired.cleanup();
  }

  const complete: ModelComplete = async () => {
    throw new ModelPoolError("timeout", "aborted");
  };
  const h = await startHarness({ replyFactory: (db) => createReplyService({ db, complete }) });
  try {
    const timeout = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "问一句" });
    assert.equal(timeout.status, 504);
    assert.equal(timeout.json.error, "model_timeout");
    assert.equal(timeout.json.status, 504);
    assert.ok((timeout.json.message as string).includes("55 秒"));
  } finally {
    await h.cleanup();
  }
});

test("POST /reply 失败响应带来源清单（D12）：failed/attempted/todo_sources 原样带出，没有就不出现", async () => {
  const withSources: ReplyFn = async () => ({
    ok: false,
    error: "model_timeout",
    status: 504,
    message: "模型没在时间预算内回完。",
    elapsed_ms: 150000,
    failed_sources: ["日程"],
    attempted_sources: ["日程", "待办"],
    todo_sources: [{ source: "微信", status: "timeout", detail: "30 秒没回" }],
  });
  const h = await startHarness({ reply: withSources });
  try {
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "今天有什么日程" });
    assert.equal(res.status, 504);
    assert.equal(res.json.error, "model_timeout");
    assert.deepEqual(res.json.failed_sources, ["日程"]);
    assert.deepEqual(res.json.attempted_sources, ["日程", "待办"]);
    assert.deepEqual(res.json.todo_sources, [{ source: "微信", status: "timeout", detail: "30 秒没回" }]);
  } finally {
    await h.cleanup();
  }

  const plain: ReplyFn = async () => ({
    ok: false,
    error: "model_empty",
    status: 502,
    message: "模型没给出回答。",
    elapsed_ms: 1200,
  });
  const h2 = await startHarness({ reply: plain });
  try {
    const res = await call(h2, "POST", `${BRIDGE_ROUTE_BASE}/reply`, { intent: "问一句" });
    assert.equal(res.status, 502);
    assert.equal(res.json.error, "model_empty");
    assert.ok(!("failed_sources" in res.json), "没有清单时字段不出现（老客户端不受影响）");
    assert.ok(!("todo_sources" in res.json));
  } finally {
    await h2.cleanup();
  }
});

test("POST /deploy 部署实现抛错：回 500 deploy_crashed（带 patch_id），不是 internal_error", async () => {
  const h = await startHarness({
    deployFn: () => {
      throw new Error("注入：部署炸了");
    },
  });
  try {
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/deploy`, { patch_id: "prop_crash_1" });
    assert.equal(res.status, 500);
    assert.equal(res.json.error, "deploy_crashed");
    assert.equal(res.json.patch_id, "prop_crash_1");
    assert.notEqual(res.json.error, "internal_error");
    assert.ok((res.json.message as string).includes("部署炸了"));
  } finally {
    await h.cleanup();
  }
});

test("POST /deploy 回滚失败：回 409 且响应带 rollback 明细", async () => {
  const h = await startHarness({
    deployFn: () => ({
      ok: false,
      reason: "部署后测试没过：注入；回滚未完成：1 个文件写不回去（build/dot-core/src/x.ts），备份目录 /tmp/bk 可手工恢复",
      rule: "checks_failed",
      patchId: "prop_rb_fail",
      backupDir: "/tmp/bk",
      files: ["build/dot-core/src/x.ts"],
      checks: { ok: false, detail: "注入：测试红" },
      reloadRequested: false,
      rollback: {
        ok: false,
        restored: [],
        failed: [{ path: "build/dot-core/src/x.ts", error: "EISDIR" }],
      },
    }),
  });
  try {
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/deploy`, { patch_id: "prop_rb_fail" });
    assert.equal(res.status, 409);
    assert.equal(res.json.rule, "checks_failed");
    assert.equal(res.json.rollback.ok, false);
    assert.equal(res.json.rollback.failed[0].path, "build/dot-core/src/x.ts");
  } finally {
    await h.cleanup();
  }
});

// ── 第二波 B11-B13：取消乱码、审批 note、记忆列表、四个数据开关 ──────────────

test("POST /tasks/<id>/cancel：reason 带 U+FFFD 乱码 → 400 bad_encoding（照建任务那条）", async () => {
  const h = await startHarness();
  try {
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/cancel`, { reason: "不要删我\ufffd的照片" });
    assert.equal(res.status, 400);
    assert.equal(res.json.error, "bad_encoding");
    assert.ok((res.json.message as string).includes("UTF-8"));
    // 任务没被取消
    assert.equal(getTask(h.db, h.taskId)?.state, "awaiting_approval");
  } finally {
    await h.cleanup();
  }
});

test("POST /approvals/<id>/decide：note 透传写进 decision_note（B10 只加断言，不改代码）", async () => {
  const h = await startHarness();
  try {
    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      decision: "approved",
      note: "界面同意",
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.changed, true);
    const row = getApproval(h.db, h.approvalId);
    assert.equal(row?.decision_note, "界面同意");
    const ev = h.db.prepare("select payload_json from events where type = 'approval_decided' and task_id = ? order by seq desc limit 1").get(h.taskId) as { payload_json: string } | undefined;
    assert.ok(ev && JSON.parse(ev.payload_json).note === "界面同意");
  } finally {
    await h.cleanup();
  }
});

test("GET /memory 与 DELETE /memory/<id>：列表可读、删一条后落盘生效（B12）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-memory-route-"));
  const memPath = join(dir, "memory.jsonl");
  // 用另一只 store 预置数据；handler 构造时读一次，之后读写都从磁盘重读。
  const store = new MemoryStore(memPath);
  const a = store.add("user", "测试记忆甲", { scope: ["甲"] });
  const b = store.add("task", "测试记忆乙", { scope: ["乙"] });
  const h = await startHarness({ memoryPath: memPath });
  try {

    const list = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/memory`);
    assert.equal(list.status, 200);
    assert.equal(list.json.ok, true);
    const ids = (list.json.memories as Array<{ id: string }>).map((m) => m.id);
    assert.deepEqual(ids.sort(), [a.id, b.id].sort());

    const del = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/memory/${encodeURIComponent(b.id)}`);
    assert.equal(del.status, 200);
    assert.equal(del.json.ok, true);
    // 重新读一份，确认落盘真的少一条
    assert.equal(new MemoryStore(memPath).all().some((m) => m.id === b.id), false);
    assert.equal(new MemoryStore(memPath).all().some((m) => m.id === a.id), true);

    const miss = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/memory/mem_nope`);
    assert.equal(miss.status, 404);
    assert.equal(miss.json.error, "memory_not_found");
    rmSync(dir, { recursive: true, force: true });
  } finally {
    setDataClasses(undefined);
    await h.cleanup();
  }
});

test("POST /memory：飞书「记住…」写 profile 记忆，同内容不重复写，非法输入 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-memory-add-"));
  const memPath = join(dir, "memory.jsonl");
  try {
    const h = await startHarness({ memoryPath: memPath });
    try {
      const add = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/memory`, {
        kind: "profile",
        content: "用户希望被称为「小明」",
        source: "feishu",
      });
      assert.equal(add.status, 200);
      assert.equal(add.json.ok, true);
      assert.ok(typeof add.json.id === "string");
      const onDisk = new MemoryStore(memPath).all();
      assert.equal(onDisk.filter((m) => m.kind === "profile").length, 1);
      assert.equal(onDisk[0]?.content, "用户希望被称为「小明」");

      const again = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/memory`, {
        kind: "profile",
        content: "用户希望被称为「小明」",
      });
      assert.equal(again.status, 200);
      assert.equal(again.json.duplicate, true);
      assert.equal(new MemoryStore(memPath).all().length, 1, "同内容不重复写");

      const badKind = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/memory`, { kind: "task", content: "不行" });
      assert.equal(badKind.status, 400);
      const empty = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/memory`, { kind: "profile", content: "" });
      assert.equal(empty.status, 400);
    } finally {
      await h.cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// D9：记忆构成可见——GET /memory 带 composition 只读计数。
test("GET /memory 带 composition：profile/user/task/context/superseded 各是多少条", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-memory-composition-"));
  const memPath = join(dir, "memory.jsonl");
  try {
    const store = new MemoryStore(memPath);
    store.add("profile", "我叫张三", { confidence: 0.9 });
    store.add("user", "我平时用中文", { confidence: 0.9 });
    store.add("task", "做过一次归档", {});
    store.add("context", "工作区是 D 盘", {});
    store.add("user", "旧偏好", { status: "superseded" });
    const h = await startHarness({ memoryPath: memPath });
    try {
      const list = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/memory`);
      assert.equal(list.status, 200);
      assert.deepEqual(list.json.composition, {
        profile: 1,
        user: 2,
        task: 1,
        context: 1,
        superseded: 1,
      });
    } finally {
      await h.cleanup();
    }
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

const LOGIN_DATA = "C:/Users/user/AppData/Local/Microsoft/Edge/User Data/Default/Login Data";

// 回归：handler 构造后另一只 store（工人用的那种）写了新记忆，界面删旧条目时
// 不能拿启动快照整文件覆写，把新写的那条丢掉；新写的那条也必须能删。
test("GET/DELETE /memory：handler 构造后另一实例写的记忆不丢、也能删（并发写回归）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-memory-route-race-"));
  const memPath = join(dir, "memory.jsonl");
  const store = new MemoryStore(memPath);
  const oldA = store.add("user", "旧的甲", { scope: ["甲"] });
  const oldB = store.add("task", "旧的乙", { scope: ["乙"] });
  const h = await startHarness({ memoryPath: memPath });
  try {
    // 工人那只在 handler 构造之后写一条。
    const c = store.add("task", "启动后新写的丙", { scope: ["丙"] });

    const list = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/memory`);
    assert.equal(list.status, 200);
    const ids = (list.json.memories as Array<{ id: string }>).map((m) => m.id);
    assert.ok(ids.includes(c.id), "GET 必须看到构造后新写的条目");

    // 删旧条目后，新写的丙必须还在。
    const del = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/memory/${encodeURIComponent(oldA.id)}`);
    assert.equal(del.status, 200);
    const onDisk = new MemoryStore(memPath).all();
    assert.equal(onDisk.some((m) => m.id === oldA.id), false);
    assert.equal(onDisk.some((m) => m.id === oldB.id), true);
    assert.equal(onDisk.some((m) => m.id === c.id), true, "删旧条目不能把启动后新写的记忆整份覆写掉");

    // 新写的那条本身也要能删（旧快照会 404）。
    const delNew = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/memory/${encodeURIComponent(c.id)}`);
    assert.equal(delNew.status, 200);
    assert.equal(new MemoryStore(memPath).all().some((m) => m.id === c.id), false);
  } finally {
    setDataClasses(undefined);
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 回归：工人持有的那只 store 内存里还有界面删掉的条目。工人下次 add 时必须先对齐
// 磁盘当前内容，不能拿旧快照整文件覆写，把界面删掉的记忆写回复活（用户价值 B12）。
test("界面删记忆后工人再写：被删条目不许复活", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-memory-revive-"));
  const memPath = join(dir, "memory.jsonl");
  try {
    // 工人那只 store，先载入三条（含稍后界面要删的一条）。
    const worker = new MemoryStore(memPath);
    const toDelete = worker.add("user", "界面要删的", { scope: ["删"] });
    const keep = worker.add("task", "保留的", { scope: ["留"] });
    assert.equal(worker.count(), 2);

    // 界面那只 store：删掉其中一条，落盘只剩 keep。
    const ui = new MemoryStore(memPath);
    assert.equal(ui.remove(toDelete.id), true);
    assert.equal(new MemoryStore(memPath).all().some((m) => m.id === toDelete.id), false);

    // 工人用自己过期的内存快照再 add 一条；写前必须对齐磁盘，不能把 toDelete 写回。
    const next = worker.add("task", "下一个任务完成写的", { scope: ["新"] });
    const onDisk = new MemoryStore(memPath).all();
    const ids = onDisk.map((m) => m.id);
    assert.equal(ids.includes(toDelete.id), false, "界面删掉的记忆不许被工人下次写复活");
    assert.equal(ids.includes(keep.id), true);
    assert.equal(ids.includes(next.id), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function loginDataVerdict(): ReturnType<typeof judgeTier> {
  return judgeTier({
    tool: "files", action: "read", args: { path: LOGIN_DATA }, target: LOGIN_DATA,
    workspace: "C:/Users/user", inWorkspace: true,
  });
}

test("GET|POST /data-classes：GET 回读四键、POST 写回校验 + 同进程 judgeTier 立即按新值判（B13）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-dataclasses-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ practice: { root: null } }), "utf8");
  const h = await startHarness({ configPath });
  try {
    setDataClasses(undefined); // 复位模块态，测试之间不互相污染
    const before = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/data-classes`);
    assert.equal(before.status, 200);
    assert.equal(before.json.ok, true);
    assert.deepEqual(before.json.data_classes, {
      credential: "ask", browser_session: "ask", chat_db: "ask", trading_account: "ask",
    });

    // 非法键 / 非法值都 400
    const badKey = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/data-classes`, { data_classes: { credentail: "ask" } });
    assert.equal(badKey.status, 400);
    const badValue = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/data-classes`, { data_classes: { chat_db: "yes" } });
    assert.equal(badValue.status, 400);

    // 拨 browser_session 为 allow：写回文件 + 同进程立刻生效（不能只断 GET 回读）
    const off = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/data-classes`, {
      data_classes: { browser_session: "allow" },
    });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.data_classes.browser_session, "allow");
    const after = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/data-classes`);
    assert.equal(after.json.data_classes.browser_session, "allow");
    const saved = JSON.parse(readFileSync(configPath, "utf8")) as { data_classes?: Record<string, string> };
    assert.equal(saved.data_classes?.browser_session, "allow", "要真的写进 config.json");
    assert.deepEqual(getDataClasses(), after.json.data_classes, "POST 成功后同进程模块态要跟着变");
    const allowVerdict = loginDataVerdict();
    assert.ok(allowVerdict.tier <= 2, `allow 后 Login Data 应显式放行，实际 ${allowVerdict.tier}/${allowVerdict.rule}`);

    // 改严：allow → ask，PASS 后不重启、判档立即变 4 档
    const ask = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/data-classes`, {
      data_classes: { browser_session: "ask" },
    });
    assert.equal(ask.status, 200);
    assert.equal(getDataClasses().browser_session, "ask");
    const askVerdict = loginDataVerdict();
    assert.equal(askVerdict.tier, 4, `改回 ask 后应弹卡，实际 ${askVerdict.tier}/${askVerdict.rule}`);
    assert.equal(askVerdict.handling, "ask");

    // 再改严到 off：6 档直接拒
    const off2 = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/data-classes`, {
      data_classes: { browser_session: "off" },
    });
    assert.equal(off2.status, 200);
    const denyVerdict = loginDataVerdict();
    assert.equal(denyVerdict.tier, 6);
    assert.equal(denyVerdict.handling, "deny");
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
    await h.cleanup();
  }
});

// ── G3：GET /cost/summary（只读成本账本） ─────────────────────────────────

const COST_NOW = new Date("2026-12-09T12:00:00.000Z");

/** 合成本地账本行；时间戳直接写 SQL，不用 recordSpend（它按真实 nowIso 记时间）。 */
function costTask(
  db: LedgerDb,
  input: { intent: string; updated: string; tokens: number; steps: number; spendDay?: string },
): string {
  const task = createTask(db, { intent: input.intent, declared: {}, source: "manual", state: "done" });
  db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(input.updated, input.updated, task.id);
  for (let i = 0; i < input.steps; i += 1) {
    db.prepare(
      `INSERT INTO steps (id, task_id, seq, plan_version, run_epoch, kind, subject_key, side_effect, status, started_at)
       VALUES (?, ?, ?, 1, 0, 'tool', ?, 'safe', 'succeeded', ?)`,
    ).run(`step_${task.id}_${i}`, task.id, i + 1, `subj_${task.id}_${i}`, input.updated);
  }
  if (input.tokens > 0) {
    db.prepare(
      `INSERT INTO spend_ledger (id, task_id, input_tokens, output_tokens, created_at)
       VALUES (?, ?, ?, 1, ?)`,
    ).run(`spend_${task.id}`, task.id, input.tokens - 1, input.spendDay ?? input.updated);
  }
  return task.id;
}

/** harness 默认塞了一单真时间的任务；成本测试里把它挪到窗口外，免得干扰数字。 */
function parkSeedTask(h: Harness): void {
  h.db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE id = ?").run(
    "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", h.taskId,
  );
}

test("GET /cost/summary：days 过滤、按天汇总、token/steps 数字、只读不写账", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    const a = costTask(h.db, {
      intent: "整理季度报表，Bearer abcdefghijklmnop 不要外泄",
      updated: "2026-12-09T11:00:00Z", tokens: 1200, steps: 3,
    });
    const b = costTask(h.db, {
      intent: "归档截图", updated: "2026-12-08T09:00:00Z", tokens: 300, steps: 1,
    });
    costTask(h.db, {
      intent: "老账", updated: "2026-11-20T09:00:00Z", tokens: 9000, steps: 5,
    });
    // 只回答通道的花费（task_id 为 NULL）不能混进任务账本。
    h.db.prepare(
      `INSERT INTO spend_ledger (id, task_id, input_tokens, output_tokens, created_at)
       VALUES ('spend_reply', NULL, 500, 0, '2026-12-09T10:00:00Z')`,
    ).run();

    const eventsBefore = (h.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const spendsBefore = (h.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger").get() as { n: number }).n;

    const week = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(week.status, 200, JSON.stringify(week.json));
    assert.equal(week.json.ok, true);
    assert.equal(week.json.days, 7);
    assert.equal(week.json.from, "2026-12-02T12:00:00.000Z");
    assert.equal(week.json.to, "2026-12-09T12:00:00.000Z");
    assert.equal(week.json.total_tasks, 2);
    assert.equal(week.json.truncated, false);
    assert.deepEqual(week.json.daily, [
      { date: "2026-12-08", tokens: 300, tasks: 1 },
      { date: "2026-12-09", tokens: 1200, tasks: 1 },
    ]);
    assert.deepEqual(
      (week.json.tasks as Array<Record<string, any>>).map((t) => [t.id, t.tokens, t.steps]),
      [[a, 1200, 3], [b, 300, 1]],
      "token 降序，token 从 spend_ledger、步数从 steps 数",
    );
    const rowA = (week.json.tasks as Array<Record<string, any>>).find((t) => t.id === a);
    assert.ok(rowA, "7 天窗口应包含任务 a");
    assert.equal(rowA.state, "done");
    assert.equal(rowA.started_at, "2026-12-09T11:00:00Z");
    assert.equal(rowA.updated_at, "2026-12-09T11:00:00Z");
    assert.ok(rowA.intent.includes("整理季度报表"));
    assert.equal(rowA.intent.includes("abcdefghijklmnop"), false, "intent 摘要不带凭据");
    assert.equal(week.json.tasks.some((t: { id: string }) => t.id === "spend_reply"), false);

    const day = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=1`);
    assert.equal(day.status, 200);
    assert.equal(day.json.total_tasks, 1, "1 天窗口把 12-08 的任务挡在外面");
    assert.deepEqual(day.json.daily, [{ date: "2026-12-09", tokens: 1200, tasks: 1 }]);

    const quarter = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=90`);
    assert.equal(quarter.status, 200);
    assert.equal(quarter.json.total_tasks, 3, "90 天窗口要包含 11-20 的旧账");
    assert.ok(
      (quarter.json.daily as Array<{ date: string; tokens: number }>).some(
        (d) => d.date === "2026-11-20" && d.tokens === 9000,
      ),
    );
    assert.equal(
      (quarter.json.tasks as Array<Record<string, any>>).some((t) => t.tokens === 500),
      false,
      "task_id 为 NULL 的 reply 花费不进汇总",
    );

    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, eventsBefore);
    assert.equal((h.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger").get() as { n: number }).n, spendsBefore);
  } finally {
    await h.cleanup();
  }
});

test("GET /cost/summary：按 token 降序、最多 200 行、total_tasks 报截断前总数", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    for (let i = 1; i <= 205; i += 1) {
      costTask(h.db, {
        intent: `任务${i}`, updated: "2026-12-09T10:00:00Z", tokens: i, steps: 1,
      });
    }
    const res = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary`);
    assert.equal(res.status, 200);
    assert.equal(res.json.days, 7, "不带 days 默认 7");
    assert.equal(res.json.total_tasks, 205);
    assert.equal(res.json.truncated, true);
    assert.equal((res.json.tasks as unknown[]).length, 200);
    const tokens = (res.json.tasks as Array<{ tokens: number }>).map((t) => t.tokens);
    assert.equal(tokens[0], 205);
    assert.equal(tokens[199], 6);
    assert.equal(tokens.every((n, i) => i === 0 || tokens[i - 1] >= n), true, "必须按 token 降序");

    const clamped = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=91`);
    assert.equal(clamped.status, 200);
    assert.equal(clamped.json.days, 90, "days 超过 90 夹到 90");
  } finally {
    await h.cleanup();
  }
});

test("GET /cost/summary：未带 token 401；POST 405；intent 截 80 字", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    const noToken = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`, undefined, null);
    assert.equal(noToken.status, 401);
    assert.equal(noToken.json.error, "unauthorized");

    const wrongToken = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary`, undefined, "wrong");
    assert.equal(wrongToken.status, 401);

    const post = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/cost/summary`, {}, TOKEN);
    assert.equal(post.status, 405);

    const badDays = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=abc`);
    assert.equal(badDays.status, 400);
    assert.equal(badDays.json.error, "bad_days");
    const zeroDays = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=0`);
    assert.equal(zeroDays.status, 400);

    costTask(h.db, {
      intent: `邮件正文很长很长：${"内容".repeat(100)}`,
      updated: "2026-12-09T11:00:00Z", tokens: 10, steps: 2,
    });
    const ok = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(ok.status, 200);
    const intent = (ok.json.tasks as Array<{ intent: string }>)[0]?.intent ?? "";
    assert.equal(intent.length, 80, "intent 摘要只留 80 字");
    assert.equal(intent.includes("内容".repeat(100)), false);
  } finally {
    await h.cleanup();
  }
});

test("GET /cost/summary：明细带脱敏后的 conclusion；没有结论就空串（G4「结论上卡」的数据源）", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    const withCon = costTask(h.db, { intent: "出一份周报", updated: "2026-12-09T11:00:00Z", tokens: 10, steps: 1 });
    appendEvent(h.db, {
      task_id: withCon,
      type: "worker_conclusion",
      payload: { text: `周报写好了，过程里用过 Bearer abcdefghijklmnop。${"结论正文".repeat(80)}` },
    });
    const without = costTask(h.db, { intent: "没写结论的任务", updated: "2026-12-09T10:00:00Z", tokens: 5, steps: 1 });

    const ok = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(ok.status, 200);
    const rows = ok.json.tasks as Array<Record<string, any>>;
    const a = rows.find((t) => t.id === withCon);
    const b = rows.find((t) => t.id === without);
    assert.ok(a && b);
    assert.ok(String(a.conclusion).startsWith("周报写好了"), String(a.conclusion).slice(0, 40));
    assert.equal(String(a.conclusion).includes("abcdefghijklmnop"), false, "结论过脱敏");
    assert.ok(String(a.conclusion).length <= 260, `结论截 260 字，实际 ${String(a.conclusion).length}`);
    assert.equal(b.conclusion, "", "没结论回空串，不编");
  } finally {
    await h.cleanup();
  }
});

test("GET /cost/summary：每一行都算结论（不再只给前 20 行，2026-12-09 第 3 轮复核 blocking）", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    for (let i = 1; i <= 25; i += 1) {
      const id = costTask(h.db, {
        intent: `任务${i}`, updated: "2026-12-09T10:00:00Z", tokens: i, steps: 1,
      });
      appendEvent(h.db, { task_id: id, type: "worker_conclusion", payload: { text: `结论${i}` } });
    }
    const ok = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(ok.status, 200);
    const rows = ok.json.tasks as Array<Record<string, any>>;
    assert.equal(rows.length, 25);
    assert.deepEqual(
      rows.map((t) => t.tokens),
      Array.from({ length: 25 }, (_, i) => 25 - i),
      "token 降序不变",
    );
    // 页面按 updated_at 从这 200 行里取最近 6 条，所以「排在第 21 行以后」的任务也必须有结论。
    assert.equal(
      rows.filter((t) => String(t.conclusion) !== "").length,
      25,
      "25 行全部带 conclusion",
    );
    for (let i = 0; i < 25; i += 1) {
      assert.equal(rows[i].conclusion, `结论${25 - i}`, `第 ${i + 1} 行要有结论`);
    }
  } finally {
    await h.cleanup();
  }
});

test("GET /cost/summary：子任务不进单数与明细，花费照算进 token（复核 N4）", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    const parent = costTask(h.db, { intent: "父任务", updated: "2026-12-09T10:00:00Z", tokens: 100, steps: 1 });
    const child = costTask(h.db, { intent: "delegate 子任务", updated: "2026-12-09T10:30:00Z", tokens: 900, steps: 1 });
    h.db.prepare("UPDATE tasks SET parent_id = ?, source = 'delegate' WHERE id = ?").run(parent, child);

    const ok = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.total_tasks, 1, "单数只算顶层任务");
    assert.deepEqual(
      (ok.json.tasks as Array<{ id: string }>).map((t) => t.id),
      [parent],
      "明细里不冒子任务",
    );
    const day = (ok.json.daily as Array<{ date: string; tokens: number; tasks: number }>).find(
      (d) => d.date === "2026-12-09",
    );
    assert.ok(day);
    assert.equal(day.tokens, 1000, "token 是真花的钱，含子任务");
    assert.equal(day.tasks, 1, "daily.tasks 也只算顶层");
  } finally {
    await h.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// /profile：个性化可看可改（D8 / AC6）
//   GET  → { ok, profile, path, defaults }
//   POST → 只接受白名单键；未知键/越界 400；成功落盘 + 记 profile_changed
// ────────────────────────────────────────────────────────────────────────────

function profileTempDir(): { dir: string; profilePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "dot-profile-route-"));
  return { dir, profilePath: join(dir, "profile.json") };
}

test("/profile GET 返回当前 profile、路径与默认值", async () => {
  const { dir, profilePath } = profileTempDir();
  const h = await startHarness({ profilePath });
  try {
    const r = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/profile`);
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.profile.name, "Charlie");
    assert.equal(r.json.path, profilePath);
    assert.equal(r.json.defaults.name, "Charlie");
    assert.equal(r.json.defaults.toneIntensity, 3);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/profile POST 只接受白名单键：未知键、越界、空更新都 400 且不落盘", async () => {
  const { dir, profilePath } = profileTempDir();
  const h = await startHarness({ profilePath });
  try {
    const unknown = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/profile`, { created_at: "2026-01-01T00:00:00.000Z" });
    assert.equal(unknown.status, 400);
    assert.match(String(unknown.json.message), /未知字段/);

    const bad = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/profile`, { name: "", toneIntensity: 9 });
    assert.equal(bad.status, 400);
    assert.match(String(bad.json.message), /name 要是非空字符串/);
    assert.match(String(bad.json.message), /toneIntensity/);

    const tooLong = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/profile`, { customInstructions: "x".repeat(501) });
    assert.equal(tooLong.status, 400);

    const empty = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/profile`, {});
    assert.equal(empty.status, 400);
    assert.match(String(empty.json.message), /没有要更新的字段/);

    assert.equal(existsSync(profilePath), false, "校验失败一个字节都不写");
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/profile POST 落盘并记 profile_changed 事件", async () => {
  const { dir, profilePath } = profileTempDir();
  const h = await startHarness({ profilePath });
  try {
    const ok = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/profile`, {
      name: "小助手",
      avatar: "🦊",
      style: "concise",
      toneIntensity: 5,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.profile.name, "小助手");
    assert.equal(ok.json.profile.style, "concise");

    const saved = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, unknown>;
    assert.equal(saved.name, "小助手");
    assert.equal(saved.avatar, "🦊");
    assert.equal(saved.toneIntensity, 5);

    const row = h.db
      .prepare("SELECT payload_json FROM events WHERE type = 'profile_changed' ORDER BY seq DESC LIMIT 1")
      .get() as { payload_json?: string } | undefined;
    assert.ok(row?.payload_json, "要落 profile_changed 事件");
    const payload = JSON.parse(row.payload_json) as { changed?: string[] };
    assert.deepEqual([...(payload.changed ?? [])].sort(), ["avatar", "name", "style", "toneIntensity"]);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /approvals/<id>/decide：decided 带上机结果，回调抛错也回明确原因", async () => {
  let throwOnSecond = false;
  const h = await startHarness({
    onApprovalDecided: async () => {
      if (throwOnSecond) throw new Error("部署器炸了");
      return { ok: false, reason: "补丁上机失败：测试" };
    },
  });
  try {
    const first = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${h.approvalId}/decide`, {
      decision: "approved",
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.json.decided, { ok: false, reason: "补丁上机失败：测试" });

    const { approval } = createApproval(h.db, {
      task_id: h.taskId,
      tier: 5,
      title: "第二张补丁卡",
      detail: { question: "同意上机吗", proposal_id: "p_routes", patch_id: "patch_routes" },
      subject_key: "routes-decided-throw",
    });
    throwOnSecond = true;
    const second = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/approvals/${approval.id}/decide`, {
      decision: "approved",
    });
    assert.equal(second.status, 200);
    assert.deepEqual(second.json.decided, { ok: false, reason: "部署器炸了" });
  } finally {
    await h.cleanup();
  }
});

test("POST /tasks/<id>/cancel：父任务取消级联停子任务并撤销未决审批", async () => {
  const h = await startHarness();
  try {
    const child = createTask(h.db, {
      intent: "子任务还在跑",
      parent_id: h.taskId,
      state: "running",
      declared: {},
      source: "test",
    });
    const { approval } = createApproval(h.db, {
      task_id: child.id,
      tier: 2,
      title: "子任务待批",
      detail: { question: "同意吗" },
      subject_key: "routes-cancel-child",
    });

    const res = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/tasks/${h.taskId}/cancel`, {
      reason: "feishu_cancelled",
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.child_count, 1);
    assert.match(res.json.message, /当前这一步跑完就停/);
    assert.equal(getTask(h.db, child.id)?.state, "cancelled");
    assert.equal(getTask(h.db, child.id)?.state_reason, "feishu_cancelled");
    assert.equal(getApproval(h.db, approval.id)?.status, "revoked");
  } finally {
    await h.cleanup();
  }
});


// ── 2026-12-16：触发器 CRUD（飞书私聊控制入口） ──────────────────────────────

test("POST/DELETE /triggers：新建、改间隔、写前备份、删掉，并留事件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-triggers-route-"));
  const triggersPath = join(dir, "triggers.json");
  writeFileSync(
    triggersPath,
    JSON.stringify([
      {
        id: "trg_health",
        name: "每日体检",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 1440, workspace: "C:/data", allowedTools: ["files"] },
        taskTemplate: "体检一下",
        cooldownSec: 3600,
        created_at: "2026-12-01T00:00:00Z",
      },
    ]),
    "utf8",
  );
  const h = await startHarness({ triggersPath });
  try {
    const list = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/triggers`);
    assert.equal(list.status, 200);
    assert.equal(list.json.triggers[0].name, "每日体检");

    const upd = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/triggers`, {
      key: "每日体检",
      every_minutes: 60,
      allowed_tools: ["wecom", "email", "files"],
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.json.trigger.every_minutes, 60);
    assert.deepEqual(upd.json.trigger.allowed_tools, ["wecom", "email", "files"]);
    assert.ok(existsSync(`${triggersPath}.bak`), "写前要备份");
    const ev = h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'trigger_changed'").get() as { n: number };
    assert.ok(ev.n >= 1, "改触发器要留事件");

    const created = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/triggers`, {
      name: "巡检",
      every_minutes: 120,
      task_template: "汇总新增消息",
      workspace: "C:/work",
      allowed_tools: ["wecom", "email", "files"],
      aux_calls: false,
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.trigger.name, "巡检");
    assert.equal(created.json.trigger.aux_calls, false);

    const tooShort = await call(h, "POST", `${BRIDGE_ROUTE_BASE}/triggers`, {
      name: "太短",
      every_minutes: 5,
      task_template: "x",
    });
    assert.equal(tooShort.status, 201, "低于 10 分钟按 10 分钟钳住");
    assert.equal(tooShort.json.trigger.every_minutes, 10);

    const del = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/triggers/${encodeURIComponent("巡检")}`);
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted.name, "巡检");
    const after = JSON.parse(readFileSync(triggersPath, "utf8")) as Array<{ name: string }>;
    assert.ok(!after.some((t) => t.name === "巡检"));
    assert.ok(after.some((t) => t.name === "每日体检"));
    const evDel = h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'trigger_deleted'").get() as { n: number };
    assert.ok(evDel.n >= 1);

    const miss = await call(h, "DELETE", `${BRIDGE_ROUTE_BASE}/triggers/${encodeURIComponent("没这个")}`);
    assert.equal(miss.status, 404);
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /cost/summary 带 by_trigger：按触发器汇总 token、任务数、失败数", async () => {
  const h = await startHarness({ now: () => COST_NOW });
  try {
    parkSeedTask(h);
    const add = (trigger: string, state: string, tokens: number, updated: string): void => {
      const t = createTask(h.db, {
        intent: "主动任务",
        declared: {},
        source: "proactive",
        source_ref: { via: "proactive", trigger },
        state: "done",
      });
      h.db.prepare("UPDATE tasks SET state = ?, updated_at = ?, created_at = ? WHERE id = ?").run(state, updated, updated, t.id);
      h.db.prepare(
        "INSERT INTO spend_ledger (id, task_id, input_tokens, output_tokens, created_at) VALUES (?, ?, ?, 0, ?)",
      ).run(`spend_${t.id}`, t.id, tokens, updated);
    };
    add("企微+邮箱工作监控", "done", 800, "2026-12-09T10:00:00Z");
    add("企微+邮箱工作监控", "failed", 200, "2026-12-09T11:00:00Z");
    add("AI 动态晨报", "done", 500, "2026-12-08T10:00:00Z");

    const res = await call(h, "GET", `${BRIDGE_ROUTE_BASE}/cost/summary?days=7`);
    assert.equal(res.status, 200);
    const by = res.json.by_trigger as Array<{ trigger: string; tokens: number; tasks: number; failed: number }>;
    const monitor = by.find((x) => x.trigger === "企微+邮箱工作监控");
    assert.ok(monitor !== undefined);
    assert.equal(monitor.tokens, 1000);
    assert.equal(monitor.tasks, 2);
    assert.equal(monitor.failed, 1);
    assert.equal(by.find((x) => x.trigger === "AI 动态晨报")?.tokens, 500);
  } finally {
    await h.cleanup();
  }
});

// ── 2026-12-25：JIE-6 / TING-6 / DONG-5 / DONG-6 / BIAN-6 扩展桥路由 ────────────

test("扩展桥路由：goals 建/更/汇报、system/events、memory 导出/偏好档案/隐私 dryRun 与过滤", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-ext-routes-"));
  const memPath = join(dir, "memory.jsonl");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ approvals: { ttl_hours: 24, auto_approve_max_tier: 2 } }), "utf8");
  const store = new MemoryStore(memPath);
  store.add("user", "张三喜欢喝美式咖啡", { person: "张三", topics: ["饮食"] });
  const h = await startHarness({ memoryPath: memPath, configPath, dotDir: dir });
  try {
    // goals：空列表 → 新建 → 汇报 → 更新
    const emptyGoals = await call(h, "GET", `${BRIDGE_V2_BASE}/goals`);
    assert.equal(emptyGoals.status, 200, JSON.stringify(emptyGoals.json));
    assert.equal(emptyGoals.json.ok, true);
    const createdGoal = await call(h, "POST", BRIDGE_V2_ENDPOINTS.goals, {
      title: "完成 Q1 产品重构",
      milestones: ["出方案", "开发", "验收"],
    });
    assert.ok(createdGoal.status === 200 || createdGoal.status === 201, JSON.stringify(createdGoal.json));
    const goalsList = await call(h, "GET", `${BRIDGE_V2_BASE}/goals`);
    assert.ok(JSON.stringify(goalsList.json).includes("完成 Q1 产品重构"));

    // system/events：GET 200、POST 405
    const sysEv = await call(h, "GET", BRIDGE_V2_ENDPOINTS.systemEvents);
    assert.equal(sysEv.status, 200, JSON.stringify(sysEv.json));
    assert.equal(sysEv.json.ok, true);
    const sysPost = await call(h, "POST", BRIDGE_V2_ENDPOINTS.systemEvents, {});
    assert.equal(sysPost.status, 405);

    // memory 子路由不能被 /memory/:id 当成删除：export / preference-profile / privacy dryRun
    const exp = await call(h, "GET", `${BRIDGE_V2_ENDPOINTS.memoryExport}?format=json`);
    assert.equal(exp.status, 200, JSON.stringify(exp.json));
    assert.equal(exp.json.ok, true);
    assert.ok(typeof exp.json.content === "string");
    const md = await call(h, "GET", `${BRIDGE_V2_ENDPOINTS.memoryExport}?format=markdown`);
    assert.equal(md.status, 200);
    assert.equal(md.json.format, "markdown");

    const prof = await call(h, "GET", BRIDGE_V2_ENDPOINTS.memoryPreferenceProfile);
    assert.equal(prof.status, 200, JSON.stringify(prof.json));
    const delAsItem = await call(h, "POST", `${BRIDGE_V2_BASE}/memory/export`, {});
    assert.notEqual(delAsItem.json.error, "memory_not_found", "/memory/export 不能落到删除 /memory/:id 分支");

    const dryDel = await call(h, "POST", BRIDGE_V2_ENDPOINTS.memoryPrivacy, {
      action: "delete_by_person", person: "张三",
    });
    assert.equal(dryDel.status, 200, JSON.stringify(dryDel.json));
    assert.equal(new MemoryStore(memPath).all().length, 1, "默认 dryRun 不能真删记忆");

    // DONG-5 过滤：person 不存在回空数组；存在回匹配条；kinds+limit 行为不变
    const missFilter = await call(h, "GET", `${BRIDGE_V2_BASE}/memory?person=${encodeURIComponent("不存在的人xyz")}`);
    assert.equal(missFilter.status, 200);
    assert.deepEqual(missFilter.json.memories, []);
    const hitFilter = await call(h, "GET", `${BRIDGE_V2_BASE}/memory?person=${encodeURIComponent("张三")}`);
    assert.equal(hitFilter.status, 200);
    assert.equal((hitFilter.json.memories as unknown[]).length, 1);

    // BIAN-6：permissions 带 TTL 与上限档
    const perm = await call(h, "GET", BRIDGE_V2_ENDPOINTS.permissions);
    assert.equal(perm.status, 200);
    assert.equal(perm.json.ttl_hours, 24);
    assert.equal(perm.json.approvals.ttl_hours, 24);
    assert.equal(perm.json.approvals.auto_approve_max_tier, 2);
    // 所有文件都留在临时目录
    assert.ok(existsSync(join(dir, "state")), "goals 状态应落在 harness 临时 dotDir");
  } finally {
    await h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
