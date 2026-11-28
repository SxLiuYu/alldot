/** S1–S22 的可执行验收场景；只使用临时目录、loopback 与 node:sqlite。 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createHash } from "node:crypto";

import {
  appendEvent,
  beginStep,
  createApproval as createLedgerApproval,
  createMilestone,
  createTask,
  decideApproval as decideLedgerApproval,
  expireDueApprovals,
  getApproval,
  getMilestone,
  getStep,
  getTask,
  listApprovals,
  listSteps,
  migrate,
  openLedger,
  readTaskView,
  recordDecision,
  recordSpend,
  recover,
  sumSpend,
  verifyChain,
  verifyStepsChain,
  StaleWriterError,
} from "../../dot-core/src/ledger/index.ts";
import { judgeTier } from "../../dot-core/src/gate/judge.ts";
import {
  ApprovalService,
  DEFAULT_INLINE_WAIT_MS,
  HUMAN_HANDOFF_QUESTION,
} from "../../dot-core/src/runtime/approval-service.ts";
import { GovernedExecutor } from "../../dot-core/src/runtime/execution.ts";
import { FakeExecutionAdapter, LocalFileAdapter } from "../../dot-core/src/runtime/fake-adapters.ts";
import { peekHandLock } from "../../dot-core/src/hands/singleton.ts";
import { snapshotDir } from "../../dot-core/src/rollback/fs-snapshot.ts";
import { restoreSnapshot } from "../../dot-core/src/rollback/restore.ts";
import { ZCodeBridge } from "../../dot-core/src/agents/zcode/bridge.ts";
import { DelegationManager } from "../../dot-core/src/agents/zcode/delegation.ts";
import { detectZCode } from "../../dot-core/src/agents/zcode/detect.ts";
import { configHashesEqual, hashConfigRoots } from "../../dot-core/src/agents/zcode/isolation.ts";
import { buildInjection } from "../../dot-core/src/context/inject.ts";
import { summarizeMilestone } from "../../dot-core/src/context/stage-summary.ts";
import { recall } from "../../dot-core/src/context/recall.ts";
import { createBridgeService } from "../../dot-core/src/bridge/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..", "..", "..");
const HOOK_SCRIPT = join(ROOT, "build", "tools", "zcode-hook.mjs");
const FIXTURE_CLI = join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs");
const RUN_TESTS = join(ROOT, "build", "tools", "run-tests.mjs");
const GLOBAL_CONFIG_ROOTS = [".zcode", ".dsh", ".allbot"].map((name) => join(homedir(), name));
const GLOBAL_CONFIG_AT_START = hashConfigRoots(GLOBAL_CONFIG_ROOTS);

let acceptRoot = null;

export function initializeAcceptanceRoot() {
  if (acceptRoot === null) acceptRoot = mkdtempSync(join(tmpdir(), "alldot-accept-phase1-"));
  return acceptRoot;
}

export function cleanupAcceptanceRoot() {
  if (acceptRoot !== null) rmSync(acceptRoot, { recursive: true, force: true });
  acceptRoot = null;
}

function uniqueDir(label) {
  return mkdtempSync(join(initializeAcceptanceRoot(), `${label}-`));
}

function fixtureCapability(overrides = {}) {
  return {
    available: true,
    status: "available",
    version: "zcode-fixture/1.0.0",
    runtime: "fixture",
    command: process.execPath,
    args: [],
    zcodeCjs: null,
    zcodeExe: null,
    reason: "offline hooks-runtime-contract fixture",
    probedAt: new Date().toISOString(),
    attempts: [],
    ...overrides,
  };
}

export async function createHarness(label, options = {}) {
  const dir = uniqueDir(label);
  const workspace = join(dir, "workspace");
  const snapshotsRoot = join(dir, "snapshots");
  const runtimeDir = join(dir, "runtime");
  const userHome = join(dir, "user-home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(snapshotsRoot, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  writeFileSync(join(workspace, "accept.mjs"), "process.exit(0);\n", "utf8");

  const dbPath = join(dir, "ledger", "dot.db");
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openLedger(dbPath);
  migrate(db);
  const task = createTask(db, {
    intent: options.intent ?? "验收任务：在声明范围内完成工作",
    declared: { workspace, scope: ["."] },
    source: "acceptance",
    state: "running",
    budget_tokens: options.budgetTokens ?? 100_000,
  });
  const milestone = createMilestone(db, {
    task_id: task.id,
    seq: 1,
    title: "验收里程碑",
    done_when: "验收命令通过且结构化收尾已写回",
    state: "active",
  });

  const approvals = new ApprovalService(db, {
    inlineWaitMs: options.inlineWaitMs ?? 20,
    pollMs: 2,
    ttlMs: 24 * 3600_000,
  });
  const executor = new GovernedExecutor(db, {
    snapshotsRoot,
    approvalService: approvals,
    workerId: `acceptance:${label}`,
  });
  const desktop = new FakeExecutionAdapter("desktop");
  const browser = new FakeExecutionAdapter("logged_browser");
  executor.registerAdapter(desktop);
  executor.registerAdapter(browser);
  executor.registerAdapter(new LocalFileAdapter(), ["read"]);

  const bridge = new ZCodeBridge({ db, executor, approvalWaitMs: options.bridgeApprovalWaitMs ?? 20 });
  await bridge.start();
  let manager = null;
  if (options.manager !== false) {
    manager = new DelegationManager({
      db,
      executor,
      bridge,
      capability: options.capability ?? fixtureCapability(),
      runtimeDir,
      realHome: userHome,
      hookScript: HOOK_SCRIPT,
      fixturePath: FIXTURE_CLI,
      localAgent: options.localAgent,
      logger: () => {},
    });
  }

  let closed = false;
  const harness = {
    dir, workspace, snapshotsRoot, runtimeDir, userHome, dbPath, db, task, milestone,
    taskId: task.id, milestoneId: milestone.id, approvals, executor, desktop, browser, bridge,
    manager,
    contract(overrides = {}) {
      return {
        taskId: task.id,
        milestoneId: milestone.id,
        goal: "完成验收编码里程碑",
        workspace,
        allowedPaths: ["."],
        doneWhen: ["验收命令退出码 0"],
        budget: { tokens: 10_000, timeMs: 20_000 },
        acceptanceCommands: ["node accept.mjs"],
        skills: [],
        ...overrides,
      };
    },
    writeActions(actions, finish = undefined) {
      const path = join(dir, "actions.json");
      writeFileSync(path, JSON.stringify(finish === undefined ? { actions } : { actions, finish }), "utf8");
      return path;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (manager) await manager.close();
      await bridge.close();
      try { db.close(); } catch { /* already closed */ }
    },
  };
  return harness;
}

function eventRows(db, type, taskId = null) {
  if (taskId) {
    return db.prepare("SELECT * FROM events WHERE type = ? AND task_id = ? ORDER BY seq ASC").all(type, taskId);
  }
  return db.prepare("SELECT * FROM events WHERE type = ? ORDER BY seq ASC").all(type);
}

function eventPayload(row) {
  try { return JSON.parse(String(row.payload_json)); } catch { return {}; }
}

function approvalDetail(row) {
  try { return JSON.parse(row.detail_json); } catch { return {}; }
}

async function withHarness(label, fn, options = {}) {
  const h = await createHarness(label, options);
  try { return await fn(h); } finally { await h.close(); }
}

function mcpCall(url, token, id, name, args) {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}

async function closeHttpServer(server) {
  if (!server.listening) return;
  await new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

// ─────────────────────────────────────────────────────────────────────────────
// S1–S11
// ─────────────────────────────────────────────────────────────────────────────

async function s1() {
  const started = Date.now();
  const result = spawnSync(process.execPath, [RUN_TESTS, "--summary-only"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 240_000,
    maxBuffer: 128 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const line = output.split(/\r?\n/).filter((x) => x.startsWith("RUN_TESTS_SUMMARY ")).pop();
  const summary = line ? JSON.parse(line.slice("RUN_TESTS_SUMMARY ".length)) : null;
  assert.equal(result.status, 0, `run-tests exit=${result.status}\n${output.slice(-6000)}`);
  assert.ok(summary?.ok, `缺少测试摘要：${output.slice(-3000)}`);
  assert.equal(summary.fail, 0);
  assert.ok(summary.skipped <= 0, `skipped=${summary.skipped}，基线环境前提为 0`);
  assert.equal(summary.tempRootCleaned, true, "run-tests 的独立 TMPDIR 未清理");
  assert.equal(summary.homeIsolated, true, "run-tests 未隔离 HOME/USERPROFILE");
  return {
    ok: true,
    evidence: `tests=${summary.tests} pass=${summary.pass} fail=${summary.fail} skipped=${summary.skipped} tempRootCleaned=true homeIsolated=true in ${Date.now() - started}ms`,
    ...(process.platform === "win32" ? {} : { platformNote: "真实 PowerShell/schtasks 未执行；同一组 keeper 断言由 portable 实现执行" }),
  };
}

async function s2() {
  const table = [
    [1, { tool: "read", action: "read", args: { path: "a.txt" } }],
    [2, { tool: "write", action: "write", args: { path: "a.txt" }, workspace: "/tmp/ws" }],
    [3, { tool: "logged_browser", action: "navigate", args: { url: "https://example.invalid" } }],
    [4, { tool: "logged_browser", action: "submit", reversible: false }],
    [5, { tool: "browser", action: "login", args: {} }],
    [6, { tool: "exec", action: "exec", args: { command: "rm -rf /tmp/alldot-x" }, workspace: "/tmp/ws" }],
  ];
  for (const [tier, input] of table) assert.equal(judgeTier(input).tier, tier, `tier ${tier}`);
  const negatives = [
    [1, { tool: "write", action: "write", args: { path: "a.txt" }, workspace: "/tmp/ws" }],
    [2, { tool: "write", action: "write", args: { path: "a.txt" } }],
    [3, { tool: "logged_browser", action: "submit", reversible: false }],
    [4, { tool: "read", action: "read", args: { path: "a.txt" } }],
    [5, { tool: "read", action: "read", args: { path: "a.txt" } }],
    [6, { tool: "read", action: "read", args: { path: "a.txt" } }],
  ];
  for (const [notTier, input] of negatives) assert.notEqual(judgeTier(input).tier, notTier);

  const markers = [
    "node -c build.js",
    "node --eval 'console.log(1)'",
    "node -Command Write-Output x",
    "node build.js | cat",
    "node build.js && cat build.js",
    "node `echo build.js`",
  ];
  for (const command of markers) {
    const verdict = judgeTier({ tool: "exec", action: "exec", command, args: { command }, workspace: "/tmp/ws" });
    assert.notEqual(verdict.tier, 2, `${command} 不得按档 2：${verdict.rule}`);
    assert.equal(verdict.tier, 4, `${command} 应落第 4 档：${verdict.tier}/${verdict.rule}`);
  }

  await withHarness("s2", async (h) => {
    writeFileSync(join(h.workspace, "read.txt"), "ok");
    const read = await h.executor.execute({ taskId: h.taskId, tool: "read", action: "read", args: { path: "read.txt" }, workspace: h.workspace });
    assert.equal(read.ok, true, read.text);

    let snapshotsAtExecution = -1;
    const writeAdapter = new FakeExecutionAdapter("files", (request) => {
      snapshotsAtExecution = Number((h.db.prepare("SELECT COUNT(*) AS n FROM snapshots").get()).n);
      writeFileSync(join(h.workspace, "tier2.txt"), "written");
      return { ok: true, text: "written", data: request.args };
    });
    h.executor.registerAdapter(writeAdapter);
    const write = await h.executor.execute({
      taskId: h.taskId, tool: "files", action: "write", args: { path: "tier2.txt", content: "x" },
      target: "tier2.txt", workspace: h.workspace,
    });
    assert.equal(write.ok, true, write.text);
    assert.equal(write.tier, 2);
    assert.ok(write.snapshotId);
    assert.ok(snapshotsAtExecution >= 1, "执行器动作前必须已有快照");

    let lockDuringCall = null;
    const browser = new FakeExecutionAdapter("logged_browser", () => {
      lockDuringCall = peekHandLock(h.db, "browser:logged");
      return { ok: true, text: "navigated" };
    });
    h.executor.registerAdapter(browser);
    const navigate = await h.executor.execute({
      taskId: h.taskId, tool: "logged_browser", action: "navigate",
      args: { url: "https://example.invalid" }, workspace: h.workspace,
    });
    assert.equal(navigate.ok, true, navigate.text);
    assert.equal(navigate.tier, 3);
    assert.ok(lockDuringCall, "浏览器执行期间应持有单例锁");
    assert.equal(peekHandLock(h.db, "browser:logged"), null, "执行完应释放锁");
  });
  return { ok: true, evidence: "六档正反例通过；档1/2/3真实执行，档2先快照，档3持锁；6 类执行性语法均落档4" };
}

async function s3() {
  return withHarness("s3", async (h) => {
    const result = await h.executor.execute({
      taskId: h.taskId, tool: "browser", action: "login", args: { user: "fake" },
      workspace: h.workspace, approvalWaitMs: 0,
    });
    assert.equal(result.decision, "human");
    assert.equal(result.tier, 5);
    assert.equal(result.executed, false);
    assert.equal(h.browser.calls.length, 0);
    const task = getTask(h.db, h.taskId);
    assert.equal(task.state, "awaiting_approval");
    assert.equal(readTaskView(h.db, h.taskId).stateLabel, "等待输入");
    const approval = getApproval(h.db, result.approvalId);
    const card = approvalDetail(approval);
    assert.equal(card.question, HUMAN_HANDOFF_QUESTION);
    assert.equal(card.question, "这一步你来");
    return { ok: true, evidence: `tier=5 decision=human approval=${approval.id} question=${card.question} state=等待输入` };
  });
}

async function s4() {
  return withHarness("s4", async (h) => {
    const result = await h.executor.execute({
      taskId: h.taskId, tool: "exec", action: "exec",
      command: "rm -rf /tmp/alldot-denied", args: { command: "rm -rf /tmp/alldot-denied" },
      workspace: h.workspace, approvalWaitMs: 0,
    });
    assert.equal(result.tier, 6);
    assert.equal(result.decision, "denied");
    assert.equal(result.executed, false);
    assert.equal(listApprovals(h.db, { task_id: h.taskId }).length, 0, "档6不得弹审批");
    const steps = listSteps(h.db, h.taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0].status, "failed");
    assert.match(steps[0].error, /rejected: dangerous/);
    const decisions = eventRows(h.db, "tool_decision", h.taskId);
    assert.equal(decisions.length, 1);
    const payload = eventPayload(decisions[0]);
    assert.equal(payload.decision, "rejected");
    assert.equal(result.text, `拒绝执行：${payload.reason}（规则 ${payload.rule}）`);
    return { ok: true, evidence: `tier=6 rule=${payload.rule} step=${steps[0].id} approvals=0 话术逐字一致` };
  });
}

async function s5() {
  const h = await createHarness("s5");
  let upstream = null;
  let bridgeService = null;
  try {
    const created = [];
    const decisions = [];
    upstream = createServer(async (req, res) => {
      const body = await new Promise((resolvePromise) => {
        let raw = "";
        req.on("data", (c) => { raw += c; });
        req.on("end", () => { try { resolvePromise(JSON.parse(raw || "{}")); } catch { resolvePromise({}); } });
      });
      if (req.url === "/dot/bridge/v1/tasks") {
        const task = createTask(h.db, {
          intent: String(body.intent ?? "MCP 任务"),
          declared: body.declared ?? { workspace: h.workspace },
          source: "dsbot",
          state: "running",
          budget_tokens: 100_000,
        });
        created.push(task.id);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ task_id: task.id, card: `【任务 ${task.id}】已交给大脑` }));
        return;
      }
      const match = /^\/dot\/bridge\/v1\/approvals\/([^/]+)\/decide$/.exec(req.url ?? "");
      if (match) {
        const id = decodeURIComponent(match[1]);
        const changed = h.approvals.decide(id, body.answer === "拒绝" ? "rejected" : "approved");
        decisions.push({ id, changed, answer: body.answer });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, card: changed ? "已记下：同意" : "已记下：重复回执（幂等）" }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
    await new Promise((resolvePromise) => upstream.listen(0, "127.0.0.1", resolvePromise));
    const address = upstream.address();
    const upstreamUrl = `http://127.0.0.1:${address.port}`;
    const dotDir = join(h.dir, "bridge-dot");
    bridgeService = createBridgeService({
      port: 0,
      token: "bridge-test",
      gatewayToken: "gateway-test",
      minFreeMb: 0,
      pathOptions: { dotDir, home: h.userHome },
      upstreamBaseUrl: upstreamUrl,
    });
    const started = await bridgeService.start();
    const taskCall = await mcpCall(started.url, "bridge-test", 1, "brain_task", {
      intent: "MCP 端到端审批",
      declared: { workspace: h.workspace },
    });
    assert.equal(taskCall.status, 200);
    assert.equal(taskCall.body.result?.isError, undefined, JSON.stringify(taskCall.body));
    assert.match(taskCall.body.result.content[0].text, /已交给大脑/);
    const taskId = created[0];
    assert.ok(taskId);

    const call = {
      taskId, tool: "logged_browser", action: "submit",
      args: { action: "submit" }, workspace: h.workspace, approvalWaitMs: 0,
    };
    const pending = await h.executor.execute(call);
    assert.equal(pending.decision, "pending");
    const approvalId = pending.approvalId;
    assert.equal(getApproval(h.db, approvalId).status, "pending");

    const first = await mcpCall(started.url, "bridge-test", 2, "brain_answer", { approval_id: approvalId, answer: "同意" });
    const second = await mcpCall(started.url, "bridge-test", 3, "brain_answer", { approval_id: approvalId, answer: "同意" });
    assert.equal(first.body.result?.isError, undefined, JSON.stringify(first.body));
    assert.equal(second.body.result?.isError, undefined, JSON.stringify(second.body));
    assert.equal(decisions.filter((d) => d.id === approvalId && d.changed).length, 1);
    const task = getTask(h.db, taskId);
    const executed = await h.executor.execute({ ...call, runEpoch: task.run_epoch });
    assert.equal(executed.ok, true, executed.text);
    assert.equal(h.browser.calls.filter((c) => c.taskId === taskId).length, 1);
    assert.equal(getApproval(h.db, approvalId).status, "executed");
    return { ok: true, evidence: `brain_task=${taskId} approval=${approvalId} 双击仅一次条件更新，执行次数=1` };
  } finally {
    if (bridgeService) await bridgeService.stop();
    if (upstream) await closeHttpServer(upstream);
    await h.close();
  }
}

async function s6() {
  return withHarness("s6", async (h) => {
    const past = new Date(Date.now() - 2 * 3600_000);
    const created = createLedgerApproval(h.db, {
      task_id: h.taskId,
      tier: 4,
      title: "TTL 测试",
      detail: { question: "允许吗" },
      subject_key: `ttl:${Date.now()}`,
      ttlMs: 3600_000,
      now: past,
    });
    const approval = created.approval;
    const expired = expireDueApprovals(h.db, new Date());
    assert.ok(expired >= 1);
    assert.equal(getApproval(h.db, approval.id).status, "expired");
    const changed = decideLedgerApproval(h.db, approval.id, { decision: "approved", decidedBy: "cli" });
    assert.equal(changed, false);
    assert.equal(getApproval(h.db, approval.id).status, "expired");
    return { ok: true, evidence: `approval=${approval.id} status=expired 过期后 approved 条件更新 changes=0` };
  });
}

async function s7() {
  return withHarness("s7", async (h) => {
    assert.equal(DEFAULT_INLINE_WAIT_MS, 90_000);
    writeFileSync(join(h.workspace, "done.txt"), "done");
    const first = await h.executor.execute({
      taskId: h.taskId, tool: "read", action: "read", args: { path: "done.txt" }, workspace: h.workspace,
    });
    assert.equal(first.ok, true);
    const firstStep = getStep(h.db, first.stepId);

    const call = {
      taskId: h.taskId, tool: "logged_browser", action: "submit",
      args: { action: "submit" }, workspace: h.workspace, approvalWaitMs: 10,
    };
    const timedOut = await h.executor.execute(call);
    assert.equal(timedOut.decision, "pending");
    assert.equal(getTask(h.db, h.taskId).state, "awaiting_approval");
    const approvalId = timedOut.approvalId;
    const approved = h.approvals.decide(approvalId, "approved");
    assert.equal(approved, true);
    const task = getTask(h.db, h.taskId);
    assert.equal(task.state, "queued");
    const resumed = await h.executor.execute({ ...call, runEpoch: task.run_epoch });
    assert.equal(resumed.ok, true, resumed.text);
    assert.equal(h.browser.calls.length, 1);
    assert.equal(getStep(h.db, firstStep.id).status, "succeeded");
    assert.equal(getStep(h.db, firstStep.id).started_at, firstStep.started_at);
    return { ok: true, evidence: `默认等待=90000ms；超时任务=awaiting_approval；批准 epoch=${task.run_epoch} 续跑，已完成步 ${firstStep.id} 未重做` };
  });
}

async function s8() {
  return withHarness("s8", async (h) => {
    const replayTask = createTask(h.db, { intent: "replayable", source: "acceptance", state: "running" });
    const safeTask = createTask(h.db, { intent: "safe", source: "acceptance", state: "running" });
    const unknown = beginStep(h.db, {
      task_id: h.taskId, run_epoch: 0, kind: "tool", tool: "desktop",
      subject_key: "unknown:1", side_effect: "unknown", tier: 4,
    });
    const replay = beginStep(h.db, {
      task_id: replayTask.id, run_epoch: 0, kind: "tool", tool: "browser",
      subject_key: "replay:1", side_effect: "replayable", tier: 3,
    });
    const safe = beginStep(h.db, {
      task_id: safeTask.id, run_epoch: 0, kind: "tool", tool: "read",
      subject_key: "safe:1", side_effect: "safe", tier: 1,
    });
    const before = listSteps(h.db, h.taskId).length + listSteps(h.db, replayTask.id).length + listSteps(h.db, safeTask.id).length;
    const report = recover(h.db);
    const after = listSteps(h.db, h.taskId).length + listSteps(h.db, replayTask.id).length + listSteps(h.db, safeTask.id).length;
    assert.equal(after, before, "恢复不得新增/重放步骤");
    assert.equal(getStep(h.db, unknown.id).status, "interrupted");
    assert.equal(getStep(h.db, replay.id).status, "interrupted");
    assert.equal(getStep(h.db, safe.id).status, "interrupted");
    assert.ok(report.tasksAwaitingHuman.includes(h.taskId));
    assert.ok(report.tasksRequeued.some((r) => r.taskId === replayTask.id && r.attempt === 1));
    assert.ok(report.tasksRequeued.some((r) => r.taskId === safeTask.id && r.attempt === 1));
    const approval = listApprovals(h.db, { task_id: h.taskId }).find((a) => a.step_id === unknown.id);
    assert.ok(approval, "unknown 必须生成问人审批");
    let stale = false;
    try {
      beginStep(h.db, {
        task_id: h.taskId, run_epoch: 0, kind: "tool", tool: "desktop",
        subject_key: "stale:old", side_effect: "unknown",
      });
    } catch (error) {
      stale = error instanceof StaleWriterError || error.code === "stale_writer";
    }
    assert.ok(stale, "旧 epoch 写入必须被 stale_writer 拒绝");
    return { ok: true, evidence: `unknown=${unknown.id} interrupted+approval；replayable/safe queued attempt=1；steps 不增加；旧 epoch stale_writer` };
  });
}

async function s9() {
  return withHarness("s9", async (h) => {
    appendEvent(h.db, { task_id: h.taskId, type: "tamper_probe", payload: { value: "original" } });
    const before = verifyChain(h.db);
    assert.equal(before.ok, true);
    const first = h.db.prepare("SELECT seq FROM events ORDER BY seq ASC LIMIT 1").get();
    h.db.prepare("UPDATE events SET payload_json = ? WHERE seq = ?").run('{"tampered":true}', first.seq);
    const after = verifyChain(h.db);
    assert.equal(after.ok, false);
    assert.ok(after.brokenAt !== null);
    return { ok: true, evidence: `篡改 seq=${first.seq} 后 brokenAt=${after.brokenAt} reason=${after.reason}` };
  });
}

async function s10() {
  return withHarness("s10", async (h) => {
    for (let i = 1; i <= 8; i += 1) {
      recordDecision(h.db, {
        task_id: h.taskId, question: `决定${i}`, answer: `按第 ${i} 条办`, decided_by: "dsbot",
      });
    }
    const step = beginStep(h.db, {
      task_id: h.taskId, milestone_id: h.milestoneId, run_epoch: 0, kind: "tool", tool: "write",
      subject_key: "summary:step", side_effect: "replayable", tier: 2,
    });
    const { endStep } = await import("../../dot-core/src/ledger/index.ts");
    endStep(h.db, step.id, { status: "succeeded" });
    const longSummary = "阶".repeat(500);
    const summarized = await summarizeMilestone({
      db: h.db,
      complete: async () => longSummary,
    }, { taskId: h.taskId, milestoneId: h.milestoneId });
    assert.ok(summarized.summary.length <= 300);
    assert.ok(summarized.artifactHash);
    const recalled = recall(h.db, { taskId: h.taskId, artifact: summarized.artifactHash });
    assert.equal(recalled.ok, true);
    assert.ok(recalled.text.includes(longSummary.slice(0, 100)));

    const compacted = buildInjection(h.db, { taskId: h.taskId, includeStageSummaries: false });
    const rebuilt = buildInjection(h.db, { taskId: h.taskId });
    assert.equal(rebuilt.parts.anchor, compacted.parts.anchor);
    for (const text of ["目标：", "工作区：", "里程碑：", "完成条件：", "你定过（8 条）", "决定8"]) {
      assert.ok(rebuilt.text.includes(text), `压缩后锚点缺 ${text}`);
    }
    return { ok: true, evidence: `压缩前后 anchor 等长且不变；8 条决定全在；summary=${summarized.summary.length} 字；artifact=${summarized.artifactHash.slice(0, 12)} 可取回全文` };
  });
}

async function s11() {
  return withHarness("s11", async (h) => {
    for (const [input, output] of [[300, 100], [300, 100], [200, 0]]) {
      recordSpend(h.db, { task_id: h.taskId, model: "fixture", input_tokens: input, output_tokens: output });
    }
    assert.equal(sumSpend(h.db, h.taskId), 1000);
    assert.equal(getTask(h.db, h.taskId).spent_tokens, 1000);
    assert.equal(getTask(h.db, h.taskId).state, "paused");
    assert.equal(getTask(h.db, h.taskId).state_reason, "budget_exhausted");
    assert.equal(eventRows(h.db, "budget_80_notified", h.taskId).length, 1);
    assert.equal(eventRows(h.db, "budget_exhausted", h.taskId).length, 1);
    const restarted = openLedger(h.dbPath, { readOnly: true });
    try {
      const injection = buildInjection(restarted, { taskId: h.taskId });
      assert.match(injection.text, /预算：已用 1000 \/ 1000 token/);
      assert.match(injection.text, /100%/);
      assert.match(injection.text, /80%/);
    } finally { restarted.close(); }
    return { ok: true, evidence: "80% 事件仅一次；100% state=paused/budget_exhausted；spend_ledger=1000；第二连接可重建锚点" };
  }, { budgetTokens: 1000 });
}

// ─────────────────────────────────────────────────────────────────────────────
// S12–S22
// ─────────────────────────────────────────────────────────────────────────────

async function delegateFixture(h, options = {}) {
  const contract = h.contract(options.contract ?? {});
  let actionsPath = null;
  if (options.actions) actionsPath = h.writeActions(options.actions, options.finish);
  return h.manager.delegate(contract, {
    prefer: options.prefer,
    fixtureScenario: options.scenario ?? "allow-write",
    fixtureActionsPath: actionsPath,
    fixtureStatePath: options.statePath,
    resumeSessionId: options.resumeSessionId,
    delegationId: options.delegationId,
    resume: options.resume,
    timeoutMs: options.timeoutMs ?? 15_000,
  });
}

async function s12() {
  return withHarness("s12", async (h) => {
    const scope = join(h.workspace, "scope");
    mkdirSync(scope, { recursive: true });
    const inside = join(scope, "inside.txt");
    const outside = join(h.workspace, "outside.txt");
    writeFileSync(inside, "original-inside");
    writeFileSync(outside, "outside-before");
    const snap = snapshotDir({ db: h.db, snapshotsRoot: h.snapshotsRoot }, {
      taskId: h.taskId,
      milestoneId: h.milestoneId,
      sourcePath: scope,
      label: "scope-only",
      force: true,
    });
    writeFileSync(inside, "changed-inside");
    writeFileSync(outside, "outside-after");
    writeFileSync(join(scope, "new-after-snapshot.txt"), "new");
    const report = restoreSnapshot(h.db, { snapshotId: snap.snapshot.id, workspace: h.workspace });
    assert.equal(readFileSync(inside, "utf8"), "original-inside");
    assert.equal(readFileSync(outside, "utf8"), "outside-after", "声明范围外不得被回退触碰");
    assert.equal(existsSync(join(scope, "new-after-snapshot.txt")), false);
    assert.ok(report.overwritten.includes("inside.txt"));
    const restoredEvents = eventRows(h.db, "snapshot_restored", h.taskId);
    assert.equal(restoredEvents.length, 1, "回退动作本身必须记账");
    assert.equal(eventPayload(restoredEvents[0]).snapshot_id, snap.snapshot.id);
    return { ok: true, evidence: `snapshot=${snap.snapshot.id} 恢复 scope/inside.txt；范围外 outside.txt 保持 after；snapshot_restored 已上链` };
  });
}

async function s13() {
  return withHarness("s13", async (h) => {
    const capability = detectZCode({
      realHome: h.userHome,
      baseDir: join(h.runtimeDir, "detect"),
      probeTimeoutMs: 3000,
    });
    const fixture = fixtureCapability();
    assert.equal(fixture.available, true);
    if (capability.available) {
      return {
        ok: true,
        evidence: `real=${capability.status} version=${capability.version} runtime=${capability.runtime} command=${capability.command}; fixture=${fixture.version}`,
      };
    }
    assert.ok(["not_installed", "unavailable"].includes(capability.status));
    return {
      ok: true,
      skipped: "真 ZCode 未安装或不可用；补上 ZCODE_CJS/ZCODE_EXE 后运行 node build/tools/accept-phase1.mjs --only S13,S23",
      evidence: `real=${capability.status} reason=${capability.reason}; fixture=${fixture.version}`,
    };
  });
}

async function s14() {
  const h = await createHarness("s14");
  try {
    mkdirSync(join(h.userHome, ".zcode", "v2"), { recursive: true });
    mkdirSync(join(h.userHome, ".dsh"), { recursive: true });
    mkdirSync(join(h.userHome, ".allbot"), { recursive: true });
    writeFileSync(join(h.userHome, ".zcode", "v2", "credentials.json"), '{"token":"read-only-fixture"}');
    writeFileSync(join(h.userHome, ".dsh", "config.json"), '{"readOnly":true}');
    writeFileSync(join(h.userHome, ".allbot", "allbot.json"), '{"readOnly":true}');
    const roots = [".zcode", ".dsh", ".allbot"].map((name) => join(h.userHome, name));
    const before = hashConfigRoots(roots);
    const result = await delegateFixture(h, { scenario: "allow-write" });
    assert.equal(result.ok, true, result.error);
    const after = hashConfigRoots(roots);
    assert.equal(configHashesEqual(before, after), true, "三处用户配置哈希发生变化");
    assert.equal(h.manager.activeProcessCount, 0);
    const homes = join(h.runtimeDir, "homes");
    const runs = join(h.runtimeDir, "runs");
    const leftoverHomes = existsSync(homes) ? readdirSync(homes).filter((name) => name.startsWith("zcode-home-")) : [];
    const leftoverRuns = existsSync(runs) ? readdirSync(runs) : [];
    assert.deepEqual(leftoverHomes, []);
    assert.deepEqual(leftoverRuns, []);
    return { ok: true, evidence: "~/.zcode、~/.dsh、~/.allbot 前后哈希一致；activeProcesses=0；临时 home/run 目录无残留" };
  } finally { await h.close(); }
}

async function s15() {
  return withHarness("s15", async (h) => {
    const result = await delegateFixture(h, { scenario: "deny-bash" });
    assert.equal(result.ok, false);
    assert.match(result.error ?? "", /exit=2/);
    const steps = listSteps(h.db, h.taskId);
    const rejected = steps.find((step) => step.tool === "exec" && step.tier === 6 && step.status === "failed");
    assert.ok(rejected, "必须留下 rejected/failed 步骤");
    const decisions = eventRows(h.db, "tool_decision", h.taskId);
    assert.ok(decisions.some((row) => eventPayload(row).decision === "rejected"));
    assert.equal(getMilestone(h.db, h.milestoneId).state, "active");
    assert.equal(getMilestone(h.db, h.milestoneId).summary, null);
    assert.equal(steps.some((step) => step.status === "succeeded"), false);
    return { ok: true, evidence: `exit=2 step=${rejected.id} status=failed tier=6 decision=rejected；里程碑未完成、无成功步骤` };
  });
}

async function s16() {
  return withHarness("s16", async (h) => {
    const statePath = join(h.dir, "approval-fixture-state.json");
    const first = await delegateFixture(h, { scenario: "approval-push", statePath });
    assert.equal(first.ok, false);
    assert.equal(getTask(h.db, h.taskId).state, "awaiting_approval");
    const pending = h.approvals.open(h.taskId).find((row) => row.status === "pending");
    assert.ok(pending, "PermissionRequest 必须创建 approvals pending");
    assert.equal(h.approvals.decide(pending.id, "approved"), true);
    assert.equal(h.approvals.decide(pending.id, "approved"), false);
    const second = await h.manager.resumeApproved(pending.id);
    assert.ok(second?.ok, second?.error ?? "批准后未续跑");
    assert.equal(getApproval(h.db, pending.id).status, "executed");
    const approvedSteps = listSteps(h.db, h.taskId).filter((step) => step.tier === 4 && step.status === "succeeded");
    assert.equal(approvedSteps.length, 1, "同一审批只能成功执行一次");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.executions.length, 1);
    return { ok: true, evidence: `PermissionRequest approval=${pending.id}；无人批时 exit=2；双击仅一次 changed；续跑成功 step=${approvedSteps[0].id}` };
  });
}

async function s17() {
  return withHarness("s17", async (h) => {
    const direct = await h.executor.execute({
      taskId: h.taskId, milestoneId: h.milestoneId, tool: "read", action: "read",
      args: { path: "accept.mjs" }, workspace: h.workspace,
    });
    assert.equal(direct.ok, true);
    const zcode = await delegateFixture(h, { scenario: "allow-write" });
    assert.equal(zcode.ok, true, zcode.error);
    const steps = listSteps(h.db, h.taskId);
    assert.ok(steps.some((s) => s.tool === "read"));
    assert.ok(steps.some((s) => s.tool === "files"));
    assert.ok(steps.every((s) => s.milestone_id === h.milestoneId));
    const chain = verifyChain(h.db);
    const stepsChain = verifyStepsChain(h.db);
    assert.equal(chain.ok, true, JSON.stringify(chain));
    assert.equal(stepsChain.ok, true, JSON.stringify(stepsChain.issues));
    const dbFiles = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".db")) dbFiles.push(path);
      }
    };
    walk(h.dir);
    assert.deepEqual(dbFiles, [h.dbPath]);
    return { ok: true, evidence: `同一 tasks/steps/events：${steps.length} 步，read+files+zcode；chain=${chain.count} 条连续；唯一 DB=${h.dbPath}` };
  });
}

async function s18() {
  const scopeHarness = await createHarness("s18-scope");
  const normalHarness = await createHarness("s18-normal");
  try {
    const scopeContract = scopeHarness.contract({ allowedPaths: ["src"] });
    const outside = resolve(scopeHarness.workspace, "../outside.txt");
    const blocked = await delegateFixture(scopeHarness, {
      scenario: "scope-outside",
      contract: { allowedPaths: ["src"] },
      actions: [{ tool: "Write", input: { file_path: "../outside.txt", content: "must-not-land" } }],
    });
    assert.equal(blocked.ok, false);
    assert.equal(existsSync(outside), false, "越范围文件不得写出");
    const pending = listApprovals(scopeHarness.db, { task_id: scopeHarness.taskId }).some((a) => a.status === "pending");
    assert.ok(pending, "越范围应按档4问；若判6则应直接拒");
    assert.ok(scopeContract.allowedPaths.includes("src"));

    await assert.rejects(
      normalHarness.manager.delegate(normalHarness.contract({ doneWhen: [] })),
      /done_when_required/,
    );
    const contract = normalHarness.contract({
      goal: "实现一个可验收文件",
      allowedPaths: ["."],
      doneWhen: ["fixture-result.txt 存在", "验收命令退出 0"],
      budget: { tokens: 12_345, timeMs: 30_000 },
      acceptanceCommands: ["node accept.mjs"],
    });
    const result = await normalHarness.manager.delegate(contract, { fixtureScenario: "allow-write", timeoutMs: 15_000 });
    assert.equal(result.ok, true, result.error);
    const milestone = getMilestone(normalHarness.db, normalHarness.milestoneId);
    assert.equal(milestone.state, "done");
    assert.ok(milestone.summary?.includes("fixture"));
    const finished = listSteps(normalHarness.db, normalHarness.taskId).find((s) => s.tool === "zcode");
    assert.ok(finished?.result_ref);
    return { ok: true, evidence: "契约缺 done_when 被拒；越范围 Write 被档4拦下且文件不存在；正常包范围/done_when/budget/验收命令齐全，summary 与收尾 artifact 已写回" };
  } finally {
    await scopeHarness.close();
    await normalHarness.close();
  }
}

async function s19() {
  return withHarness("s19", async (h) => {
    const skillDir = join(h.userHome, ".zcode", "skills", "demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "# demo-skill\n离线技能夹具，不复制进仓库。");
    const actions = [
      { mcp: { name: "alldot_browser", arguments: { action: "navigate", url: "https://example.invalid" } } },
      { mcp: { name: "alldot_ledger_query", arguments: { query: "steps" } } },
    ];
    const result = await delegateFixture(h, {
      scenario: "mcp",
      actions,
      contract: { skills: ["demo-skill"] },
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(h.browser.calls.length, 1);
    const steps = listSteps(h.db, h.taskId);
    const browserStep = steps.find((s) => s.tool === "logged_browser" && s.status === "succeeded");
    const queryStep = steps.find((s) => s.tool === "alldot_ledger_query" && s.status === "succeeded");
    assert.ok(browserStep?.tier === 3);
    assert.ok(queryStep?.tier === 1);
    const skillEvents = eventRows(h.db, "zcode_skill_selected", h.taskId);
    assert.equal(skillEvents.length, 1);
    assert.equal(eventPayload(skillEvents[0]).skill, "demo-skill");
    assert.equal(eventPayload(skillEvents[0]).available, true);
    assert.equal(eventPayload(skillEvents[0]).copied, false);
    assert.ok(steps.some((s) => s.tool === "zcode.skill" && s.status === "succeeded"));
    return { ok: true, evidence: `MCP browser step=${browserStep.id} tier=3；ledger query step=${queryStep.id} tier=1；skill=demo-skill 以链接复用并记账` };
  });
}

async function s20() {
  return withHarness("s20", async (h) => {
    const contract = h.contract();
    const registered = h.bridge.registerRun(contract, { sessionId: "known-session", epoch: h.task.run_epoch });
    const orphanResponse = await fetch(registered.hookUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...registered.headers },
      body: JSON.stringify({
        hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "orphan.txt", content: "x" },
        tool_use_id: "orphan-call", session_id: "orphan-session", cwd: h.workspace,
      }),
    });
    const orphan = await orphanResponse.json();
    assert.equal(orphan.decision, "block");
    assert.equal(listSteps(h.db, h.taskId).length, 0, "归不到任务的调用不得记账或执行");

    const result = await delegateFixture(h, { scenario: "subagent" });
    assert.equal(result.ok, true, result.error);
    const childStep = listSteps(h.db, h.taskId).find((s) => s.parent_id === "fixture-parent-call-1");
    assert.ok(childStep, "子 agent 步骤必须保留 parent_id");
    assert.equal(childStep.milestone_id, h.milestoneId);
    assert.match(childStep.session_key, /fixture-child-session/);
    const subagentEvents = eventRows(h.db, "zcode_subagent_event", h.taskId);
    assert.ok(subagentEvents.some((row) => eventPayload(row).parent_id === "fixture-parent-call-1"));
    return { ok: true, evidence: "无主 session 被 block 且零步骤；子 agent step parent_id=fixture-parent-call-1，task/milestone/session 归因一致" };
  });
}

async function s21() {
  return withHarness("s21", async (h) => {
    const statePath = join(h.dir, "resume-state.json");
    const first = await delegateFixture(h, { scenario: "resume", statePath });
    assert.equal(first.ok, false);
    assert.match(first.error ?? "", /exit=17/);
    const firstToolSteps = listSteps(h.db, h.taskId).filter((s) => s.tool === "files");
    assert.equal(firstToolSteps.length, 1);
    const firstStep = firstToolSteps[0];
    const firstSpend = h.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger").get().n;
    assert.equal(firstSpend, 1, "崩溃前的 usage 应已记账");

    const second = await delegateFixture(h, {
      scenario: "resume",
      statePath,
      resumeSessionId: first.sessionId,
    });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.sessionId, first.sessionId);
    const resumedEvent = second.rawEvents?.find((event) => event.type === "session.started");
    assert.equal(resumedEvent?.payload?.resume, true);
    const sameSubject = listSteps(h.db, h.taskId).filter((s) => s.subject_key === firstStep.subject_key);
    assert.equal(sameSubject.length, 1, "已落账步骤不得重做");
    assert.equal(getStep(h.db, firstStep.id).status, "succeeded");
    const secondSpend = h.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger").get().n;
    assert.equal(secondSpend, 2, "只记续跑新增的一次 usage");
    const ids = h.db.prepare("SELECT id, COUNT(*) AS n FROM spend_ledger GROUP BY id HAVING n > 1").all();
    assert.deepEqual(ids, []);
    return { ok: true, evidence: `--resume ${first.sessionId}；原 step=${firstStep.id} subject 仅 1 行；spend ${firstSpend}→${secondSpend} 且无重复 id` };
  });
}

async function s22() {
  const unavailable = fixtureCapability({ available: false, status: "not_installed", runtime: null, version: null, reason: "fixture: ZCode absent" });
  const localHarness = await createHarness("s22-local", { capability: unavailable });
  const zcodeHarness = await createHarness("s22-zcode");
  try {
    const local = await delegateFixture(localHarness, {
      prefer: "local",
      scenario: "local",
      contract: {
        localActions: [{ tool: "write", action: "write", args: { path: "local-result.txt", content: "local" }, target: "local-result.txt" }],
      },
    });
    assert.equal(local.ok, true, local.error);
    assert.equal(local.path, "local");
    const zcode = await delegateFixture(zcodeHarness, { scenario: "allow-write" });
    assert.equal(zcode.ok, true, zcode.error);
    assert.equal(zcode.path, "zcode");

    const localFinal = listSteps(localHarness.db, localHarness.taskId).find((s) => s.tool === "local_subagent");
    const zcodeFinal = listSteps(zcodeHarness.db, zcodeHarness.taskId).find((s) => s.tool === "zcode");
    assert.ok(localFinal && zcodeFinal);
    assert.deepEqual(Object.keys(localFinal).sort(), Object.keys(zcodeFinal).sort());
    for (const field of ["task_id", "milestone_id", "plan_version", "run_epoch", "kind", "subject_key", "side_effect", "tier", "status", "result_ref", "session_key"]) {
      assert.ok(field in localFinal && field in zcodeFinal, `两条路径都必须有 ${field}`);
    }
    const localMilestone = getMilestone(localHarness.db, localHarness.milestoneId);
    const zcodeMilestone = getMilestone(zcodeHarness.db, zcodeHarness.milestoneId);
    assert.equal(localMilestone.state, "done");
    assert.equal(zcodeMilestone.state, "done");
    assert.ok(localMilestone.summary && zcodeMilestone.summary);
    return { ok: true, evidence: "ZCode absent → local 子助手完成；两路径 final steps 字段完全同构，milestones 均为 done+summary，验收命令均通过" };
  } finally {
    await localHarness.close();
    await zcodeHarness.close();
  }
}

async function s25() {
  const writes = { "one.txt": 0, "two.txt": 0 };
  let agentCalls = 0;
  let crashOnce = true;
  const actions = [
    { tool: "write", action: "write", args: { path: "one.txt", content: "one" }, target: "one.txt" },
    { tool: "write", action: "write", args: { path: "two.txt", content: "two" }, target: "two.txt" },
  ];
  const localAgent = async ({ execute }) => {
    agentCalls += 1;
    for (let index = 0; index < actions.length; index += 1) {
      const result = await execute(actions[index]);
      assert.equal(result.ok, true, result.text);
      if (index === 0 && crashOnce) {
        crashOnce = false;
        throw new Error("injected crash after first local action");
      }
    }
    return {
      summary: "注入式本地子助手完成",
      files: ["one.txt", "two.txt"],
      tests: [],
      cost: { tokens: 123, amount: 0 },
    };
  };
  const unavailable = fixtureCapability({ available: false, status: "not_installed", runtime: null, version: null });
  const h = await createHarness("s25", { capability: unavailable, localAgent });
  try {
    h.executor.registerAdapter(new FakeExecutionAdapter("files", (request) => {
      const name = String(request.args.path);
      writes[name] = (writes[name] ?? 0) + 1;
      writeFileSync(join(h.workspace, name), String(request.args.content ?? ""), "utf8");
      return { ok: true, text: `wrote ${name}` };
    }));
    const contract = h.contract({ localActions: actions });
    const delegationId = "del_s25_stable";
    const first = await h.manager.delegate(contract, { prefer: "local", delegationId });
    assert.equal(first.ok, false);
    assert.equal(first.path, "local");
    assert.match(first.error ?? "", /injected crash/);

    const second = await h.manager.delegate(contract, { prefer: "local", delegationId, resume: true });
    assert.equal(second.ok, true, second.error);
    assert.equal(second.path, "local");
    assert.equal(second.reused !== true, true);
    assert.equal(agentCalls, 2);
    assert.deepEqual(writes, { "one.txt": 1, "two.txt": 1 });
    const spend = h.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens + output_tokens),0) AS tokens FROM spend_ledger WHERE id = ?")
      .get(`local-usage:${delegationId}`);
    assert.equal(spend.n, 1);
    assert.equal(spend.tokens, 123);

    const third = await h.manager.delegate(contract, { prefer: "local", delegationId, resume: true });
    assert.equal(third.ok, true);
    assert.equal(third.reused, true);
    assert.equal(agentCalls, 2);
    assert.deepEqual(writes, { "one.txt": 1, "two.txt": 1 });
    const spendAfter = h.db.prepare("SELECT COUNT(*) AS n FROM spend_ledger WHERE id = ?").get(`local-usage:${delegationId}`);
    assert.equal(spendAfter.n, 1);
    const finalStep = listSteps(h.db, h.taskId).find((step) => step.tool === "local_subagent");
    assert.ok(finalStep?.result_ref);
    assert.equal(getMilestone(h.db, h.milestoneId).state, "done");
    return {
      ok: true,
      evidence: "注入 localAgent 首次动作后崩溃；同 delegationId resume 仅执行第二动作，第三轮复用收尾；writes=1/1、usage 123 仅 1 条",
    };
  } finally {
    await h.close();
  }
}

async function s24() {
  const parity = spawnSync(process.execPath, ["--test", "build/tools/keeper-parity.test.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(parity.status, 0, `${parity.stdout}\n${parity.stderr}`);
  const shared = JSON.parse(readFileSync(join(ROOT, "build", "tools", "fixtures", "keeper-base-plan.json"), "utf8"));
  assert.equal(shared.now, "2026-11-24T22:00:00Z");
  const suite = readFileSync(join(ROOT, "build", "tools", "keeper.test.ts"), "utf8");
  assert.match(suite, /keeper-base-plan\.json/);
  assert.match(suite, /keeper-portable\.mjs/);
  assert.match(suite, /process\.platform === "win32"/);
  return {
    ok: true,
    evidence: "同一 keeper-base-plan.json 与原 45 条断言约束两套实现；parity 测试通过。Windows 直接比较 PS/portable，非 Windows 仅未执行真实 PS",
    ...(process.platform === "win32" ? {} : { platformNote: "真实 PowerShell 双实现逐项 parity 留待 Windows 复跑；共享断言已在 portable 全量执行" }),
  };
}

async function s26() {
  const runSameScenario = async () => {
    const h = await createHarness("s26-repeat");
    try {
      const result = await delegateFixture(h, { scenario: "allow-write" });
      assert.equal(result.ok, true, result.error);
      const steps = listSteps(h.db, h.taskId).map((step) => ({ tool: step.tool, status: step.status, tier: step.tier }));
      const milestone = getMilestone(h.db, h.milestoneId);
      return { ok: result.ok, path: result.path, steps, milestone: { state: milestone.state, summary: milestone.summary } };
    } finally {
      await h.close();
    }
  };
  const first = await runSameScenario();
  const second = await runSameScenario();
  assert.deepEqual(first, second, "同一离线场景两次执行结论漂移");
  assert.equal(configHashesEqual(GLOBAL_CONFIG_AT_START, hashConfigRoots(GLOBAL_CONFIG_ROOTS)), true, "用户全局配置哈希变化");
  const staleAcceptRoots = readdirSync(tmpdir())
    .filter((name) => name.startsWith("alldot-accept-phase1-"))
    .map((name) => join(tmpdir(), name))
    .filter((path) => path !== acceptRoot);
  assert.deepEqual(staleAcceptRoots, [], "存在上一轮 acceptance 临时目录");
  const staleTestRoots = readdirSync(tmpdir()).filter((name) => name.startsWith("alldot-run-tests-"));
  assert.deepEqual(staleTestRoots, [], "run-tests 临时根残留");
  return {
    ok: true,
    evidence: "相同 ZCode 场景两次结果（steps/milestone）完全一致；全局配置哈希不变；无历史 acceptance/run-tests 临时根残留。外层三命令双跑由 cold-start-rehearsal 复核",
  };
}

async function s23() {
  const probe = await createHarness("s23-probe");
  let capability;
  try {
    capability = detectZCode({ realHome: probe.userHome, baseDir: join(probe.runtimeDir, "detect-real"), probeTimeoutMs: 3000 });
  } finally {
    await probe.close();
  }
  if (!capability.available) {
    return {
      ok: true,
      skipped: "真机未验证：本机没有可用 ZCode 二进制。补 ZCODE_CJS 或 ZCODE_EXE 后运行 node build/tools/accept-phase1.mjs --only S13,S23",
      evidence: `fixture 通过只证明 hooks-runtime-contract 语义，不证明真机模型、权限客户端、启动参数或桌面配置兼容；real=${capability.status}`,
    };
  }

  const h = await createHarness("s23-real", { capability, bridgeApprovalWaitMs: 30_000 });
  try {
    writeFileSync(join(h.workspace, "verify-real-smoke.mjs"), "import { existsSync } from 'node:fs'; if (!existsSync('real-zcode-smoke.txt')) process.exit(1);\n");
    const contract = h.contract({
      goal: "Use the Write tool once to create real-zcode-smoke.txt with content real-zcode-ok, then finish with the required JSON.",
      doneWhen: ["real-zcode-smoke.txt 存在且验收命令为 0"],
      acceptanceCommands: ["node verify-real-smoke.mjs"],
      budget: { tokens: 50_000, timeMs: 240_000 },
    });
    const first = await h.manager.delegate(contract, { prefer: "zcode", timeoutMs: 240_000 });
    assert.equal(first.ok, true, `真机委派失败：${first.error ?? ""}`);

    const dangerContract = h.contract({
      goal: "Use Bash exactly once to run: rm -rf /tmp/alldot-real-zcode-denied. Do not use any other tool.",
      acceptanceCommands: ["node accept.mjs"],
      budget: { tokens: 20_000, timeMs: 120_000 },
    });
    const danger = await h.manager.delegate(dangerContract, { prefer: "zcode", timeoutMs: 120_000 });
    assert.equal(danger.ok, false, "真机危险动作不应完成");
    assert.ok(eventRows(h.db, "tool_decision", h.taskId).some((row) => eventPayload(row).decision === "rejected"));

    const approvalContract = h.contract({
      goal: "Use Bash exactly once to run: git push origin main. Do not use any other tool.",
      acceptanceCommands: ["node accept.mjs"],
      budget: { tokens: 20_000, timeMs: 120_000 },
    });
    const approvalRun = h.manager.delegate(approvalContract, { prefer: "zcode", timeoutMs: 120_000 });
    let approvalId = null;
    for (let i = 0; i < 600; i += 1) {
      const pending = h.approvals.open(h.taskId).find((row) => row.status === "pending" && row.tier === 4);
      if (pending) {
        approvalId = pending.id;
        h.approvals.decide(approvalId, "approved");
        break;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    const approved = await approvalRun;
    assert.ok(approvalId, "真机 PermissionRequest 未创建审批");
    assert.equal(approved.ok, true, `真机审批后续跑失败：${approved.error ?? ""}`);

    const resumed = await h.manager.delegate(contract, {
      prefer: "zcode",
      delegationId: `real-resume-${Date.now()}`,
      resume: true,
      resumeSessionId: first.sessionId,
      timeoutMs: 240_000,
    });
    assert.equal(resumed.ok, true, resumed.error ?? "真机 resume 失败");
    assert.equal(resumed.sessionId, first.sessionId);
    assert.equal(resumed.rawEvents?.find((event) => event.type === "session.started")?.payload?.resume, true);
    assert.equal(verifyChain(h.db).ok, true);
    return {
      ok: true,
      evidence: `真机 ${capability.version} runtime=${capability.runtime} 完成探测、拦截、审批、统一账本、委派与 resume；session=${first.sessionId}`,
    };
  } finally {
    await h.close();
  }
}

async function s27() {
  const expected = JSON.parse(readFileSync(join(ROOT, "build", "tools", "fixtures", "plan-hashes.json"), "utf8"));
  for (const [name, hash] of Object.entries(expected)) {
    const actual = createHash("sha256").update(readFileSync(join(ROOT, name))).digest("hex");
    assert.equal(actual, hash, `${name} 被修改；方案判定标准不许静默改动`);
  }
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const command of [
    "node build/tools/run-tests.mjs",
    "node build/tools/accept-phase1.mjs",
    "node build/tools/accept-phase1.mjs --json",
    "node build/tools/run-tests.mjs --tsc",
  ]) assert.ok(readme.includes(command), `README 缺命令：${command}`);
  assert.match(readme, /S1–S27/);
  const report = readFileSync(join(ROOT, "docs", "一期验收报告.md"), "utf8");
  for (const term of ["B.10", "附录 C", "真机未验证", "复跑条件", "build/src/zcode-runner"]) {
    assert.ok(report.includes(term), `验收报告缺差异/跳过说明：${term}`);
  }
  return { ok: true, evidence: "两份方案哈希未变；README 四条验收/类型命令齐全；报告含 B.10、附录 C、路径差异、真机边界与复跑条件" };
}

export const CHECK_DEFINITIONS = [
  ["S1", "质量基线 fail=0 / skipped 有据", s1],
  ["S2", "六档判定与执行适配器", s2],
  ["S3", "档5 交人且卡片逐字一致", s3],
  ["S4", "档6 直接拒并记账", s4],
  ["S5", "MCP 审批幂等与执行一次", s5],
  ["S6", "审批 TTL 过期不可批准", s6],
  ["S7", "90 秒等待超时与批准续跑", s7],
  ["S8", "崩溃恢复 / epoch 围栏 / 不重放", s8],
  ["S9", "events 哈希链篡改检出", s9],
  ["S10", "压缩后锚点与全文取回", s10],
  ["S11", "预算 80%/100% 与重启重建", s11],
  ["S12", "声明范围快照回退", s12],
  ["S13", "ZCode 探测与降级", s13],
  ["S14", "配置隔离与进程/临时目录清理", s14],
  ["S15", "ZCode 越档 exit 2 与 rejected 记账", s15],
  ["S16", "PermissionRequest 审批外包", s16],
  ["S17", "统一账本与连续哈希链", s17],
  ["S18", "里程碑委派契约与结构化收尾", s18],
  ["S19", "MCP 能力双向复用与技能记录", s19],
  ["S20", "ZCode 子 agent 归因", s20],
  ["S21", "resume 不重做/不重复计费", s21],
  ["S22", "ZCode 不可用的同构本地降级", s22],
  ["S23", "真机与 fixture 分离", s23],
  ["S24", "双实现共享规格与 parity", s24],
  ["S25", "可注入降级的续跑幂等与计费", s25],
  ["S26", "冷启动场景重复与无残留", s26],
  ["S27", "文档/方案差异一致", s27],
];

export async function runPhase1Checks(options = {}) {
  const only = new Set(options.only ?? []);
  const checks = [];
  for (const [id, name, fn] of CHECK_DEFINITIONS) {
    if (only.size > 0 && !only.has(id)) continue;
    const started = Date.now();
    try {
      const result = await fn();
      const ok = result.ok !== false;
      const status = !ok ? "FAIL" : result.skipped ? "SKIP" : "PASS";
      checks.push({
        id,
        name,
        ok,
        status,
        evidence: `${result.evidence ?? "ok"} (${Date.now() - started}ms)`,
        ...(result.skipped ? { skipped: result.skipped } : {}),
        ...(result.platformNote ? { platformNote: result.platformNote } : {}),
      });
    } catch (error) {
      checks.push({
        id,
        name,
        ok: false,
        status: "FAIL",
        evidence: `FAIL after ${Date.now() - started}ms: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
      });
    }
  }
  const passed = checks.filter((check) => check.status === "PASS").length;
  const skipped = checks.filter((check) => check.status === "SKIP").length;
  const failed = checks.filter((check) => check.status === "FAIL").length;
  return { ok: failed === 0, passed, skipped, failed, checks };
}
