/**
 * ZCode 钩子与 MCP 的 loopback 桥。钩子脚本只转发 JSON；判定、审批和记账
 * 全部发生在本进程的 dot-core 中。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";

import {
  getMilestone,
  getTask,
  listApprovals,
  listMilestones,
  listSteps,
  readTaskView,
  type LedgerDb,
} from "../../ledger/index.ts";
import type { TierVerdict } from "../../gate/types.ts";
import { judgeTier } from "../../gate/judge.ts";
import {
  GovernedExecutor,
  type AdapterRequest,
  type AdapterResult,
  type Authorization,
  type ExecutionAdapter,
  type GovernedCall,
} from "../../runtime/execution.ts";
import type { DelegationContract, ZCodeStreamEvent } from "./types.ts";

interface RunContext {
  token: string;
  runId: string;
  contract: DelegationContract;
  sessionId: string | null;
  resumeSessionId: string | null;
  epoch: number;
  workerId: string;
  knownSessions: Set<string>;
  sessionParents: Map<string, string | null>;
  authorizations: Map<string, Authorization>;
  eventCount: number;
  /** finishRun 置位后再从 runs 注销；保留在 finishedRunIds 里只为诊断。 */
  finished: boolean;
}

export interface RegisteredRun {
  token: string;
  runId: string;
  hookUrl: string;
  mcpUrl: string;
  headers: Record<string, string>;
}

export interface ZCodeBridgeOptions {
  db: LedgerDb;
  executor: GovernedExecutor;
  logger?: (line: string) => void;
  approvalWaitMs?: number;
  port?: number;
  host?: string;
}

interface HookPayload {
  event: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolCallId: string | null;
  sessionId: string | null;
  parentId: string | null;
  parentSessionId: string | null;
  cwd: string | null;
  raw: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === "string" && value !== "") return value;
  return null;
}

function readJson(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        rejectPromise(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolvePromise(raw ? JSON.parse(raw) : {});
      } catch (error) {
        rejectPromise(error);
      }
    });
    req.on("error", rejectPromise);
  });
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function safeRelative(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel));
}

function targetOf(tool: string, input: Record<string, unknown>): string | null {
  for (const key of ["file_path", "filePath", "path", "target", "destination", "dest", "directory"]) {
    const value = input[key];
    if (typeof value === "string" && value !== "") return value;
  }
  if (/^(Bash|Shell|Terminal|Exec|Execute)$/i.test(tool)) {
    return text(input.command, input.cmd);
  }
  return null;
}

function pathTokens(command: string): string[] {
  const tokens = command.match(/(?:[A-Za-z]:[\\/]|\/|\.\.?[\\/])[^\s"'`;&|<>]+/g) ?? [];
  return tokens.map((token) => token.replace(/^["']|["']$/g, ""));
}

export function parseHookPayload(rawValue: unknown): HookPayload {
  const raw = asRecord(rawValue);
  const input = asRecord(raw.tool_input ?? raw.toolInput ?? raw.input);
  const event = text(raw.hook_event_name, raw.hookEventName, raw.event) ?? "PreToolUse";
  return {
    event,
    toolName: text(raw.tool_name, raw.toolName) ?? "unknown",
    toolInput: input,
    toolCallId: text(raw.tool_use_id, raw.toolCallId, raw.call_id),
    sessionId: text(raw.session_id, raw.sessionId),
    parentId: text(raw.parent_tool_call_id, raw.parentToolCallId, raw.parent_id, raw.parentId),
    parentSessionId: text(raw.parent_session_id, raw.parentSessionId),
    cwd: text(raw.cwd, raw.working_directory),
    raw,
  };
}

export function parseStreamEvent(rawValue: unknown): ZCodeStreamEvent {
  const raw = asRecord(rawValue);
  const payload = asRecord(raw.payload);
  const type = text(raw.type, payload.type) ?? "unknown";
  const sessionId = text(raw.session_id, raw.sessionId, payload.session_id, payload.sessionId);
  const parentId = text(
    raw.parent_id,
    raw.parent_tool_call_id,
    raw.parentToolCallId,
    payload.parent_id,
    payload.parent_tool_call_id,
    payload.parentToolCallId,
  );
  const parentSessionId = text(raw.parent_session_id, raw.parentSessionId, payload.parent_session_id, payload.parentSessionId);
  const toolName = text(raw.tool_name, raw.toolName, payload.toolName, payload.tool_name);
  const toolCallId = text(raw.tool_call_id, raw.toolCallId, payload.toolCallId, payload.tool_call_id);
  return { type, sessionId, parentId, parentSessionId, toolName, toolCallId, payload, raw };
}

class LedgerQueryAdapter implements ExecutionAdapter {
  readonly name = "alldot_ledger_query";
  private readonly db: LedgerDb;
  constructor(db: LedgerDb) { this.db = db; }

  async execute(request: AdapterRequest): Promise<AdapterResult> {
    const query = text(request.args.query, request.args.kind) ?? "status";
    if (query === "steps") {
      return { ok: true, text: JSON.stringify(listSteps(this.db, request.taskId)), data: listSteps(this.db, request.taskId) };
    }
    if (query === "milestones") {
      const rows = listMilestones(this.db, request.taskId);
      return { ok: true, text: JSON.stringify(rows), data: rows };
    }
    if (query === "approvals") {
      const rows = listApprovals(this.db, { task_id: request.taskId, limit: 100 });
      return { ok: true, text: JSON.stringify(rows), data: rows };
    }
    const task = getTask(this.db, request.taskId);
    if (task === null) return { ok: false, text: "任务不存在", error: "task_not_found" };
    const view = readTaskView(this.db, request.taskId);
    return {
      ok: true,
      text: JSON.stringify({ task, view }),
      data: { task, view },
    };
  }
}

export class ZCodeBridge {
  private readonly options: ZCodeBridgeOptions;
  private server: Server | null = null;
  private readonly runs = new Map<string, RunContext>();
  private readonly finishedRunIds = new Set<string>();
  private readonly logger: (line: string) => void;
  private readonly approvalWaitMs: number;
  private readonly queryAdapter: LedgerQueryAdapter;
  url: string | null = null;

  constructor(options: ZCodeBridgeOptions) {
    this.options = options;
    this.logger = options.logger ?? (() => {});
    this.approvalWaitMs = options.approvalWaitMs ?? 90_000;
    this.queryAdapter = new LedgerQueryAdapter(options.db);
    options.executor.registerAdapter(this.queryAdapter);
  }

  async start(): Promise<string> {
    if (this.url !== null) return this.url;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.logger(`bridge error: ${(error as Error).message}`);
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: (error as Error).message });
        else res.end();
      });
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.server?.once("error", rejectPromise);
      this.server?.listen(this.options.port ?? 0, this.options.host ?? "127.0.0.1", () => resolvePromise());
    });
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("bridge_listen_failed");
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    this.server = null;
    this.url = null;
  }

  registerRun(contract: DelegationContract, options: { runId?: string; sessionId?: string | null; epoch: number; workerId?: string }): RegisteredRun {
    if (this.url === null) throw new Error("bridge_not_started");
    const token = randomBytes(24).toString("hex");
    const runId = options.runId ?? `run_${randomUUID()}`;
    const sessionId = options.sessionId ?? null;
    this.runs.set(token, {
      token,
      runId,
      contract,
      sessionId,
      resumeSessionId: sessionId,
      epoch: options.epoch,
      workerId: options.workerId ?? `zcode:${runId}`,
      knownSessions: new Set(sessionId ? [sessionId] : []),
      sessionParents: new Map(),
      authorizations: new Map(),
      eventCount: 0,
      finished: false,
    });
    return {
      token,
      runId,
      hookUrl: `${this.url}/hooks`,
      mcpUrl: `${this.url}/mcp`,
      headers: { authorization: `Bearer ${token}` },
    };
  }

  /**
   * 委派结束（成功或失败）时注销 run：晚到的钩子/MCP 调用拿不到 run，
   * 会走 handle() 里既有的 401 unauthorized 分支，不能再用旧 token 写入。
   * 重复调用幂等；token 不在这里记，避免长期持有凭据。
   */
  finishRun(runId: string): void {
    for (const [token, run] of [...this.runs]) {
      if (run.runId !== runId) continue;
      run.finished = true;
      this.runs.delete(token);
      run.authorizations.clear();
      this.finishedRunIds.add(runId);
    }
  }

  isRunFinished(runId: string): boolean {
    return this.finishedRunIds.has(runId);
  }

  /** 委派前预检用：这个 run 的钩子处理次数；0 表示钩子没生效。 */
  eventCountOf(runId: string): number {
    for (const run of this.runs.values()) if (run.runId === runId) return run.eventCount;
    return 0;
  }

  private runFor(req: IncomingMessage): RunContext | null {
    const header = req.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : "";
    return this.runs.get(token) ?? null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: true, service: "zcode-hook-bridge" });
      return;
    }
    const run = this.runFor(req);
    if (run === null) {
      sendJson(res, 401, { ok: false, error: "unauthorized", reason: "钩子缺少有效 run token；fail-closed" });
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed" });
      return;
    }
    const body = await readJson(req);
    if (req.url === "/mcp") {
      await this.handleMcp(run, body, res);
      return;
    }
    if (req.url === "/hooks" || req.url?.startsWith("/hooks/")) {
      const result = await this.handleHook(run, body);
      sendJson(res, 200, result);
      return;
    }
    sendJson(res, 404, { ok: false, error: "not_found" });
  }

  private validateSession(run: RunContext, hook: HookPayload): string | null {
    const sessionId = hook.sessionId;
    if (!sessionId) return null;
    if (run.knownSessions.has(sessionId)) return sessionId;
    const hasParent = hook.parentSessionId !== null || hook.parentId !== null;
    if (hasParent) {
      run.knownSessions.add(sessionId);
      run.sessionParents.set(sessionId, hook.parentId);
      return sessionId;
    }
    if (run.sessionId === null) {
      run.sessionId = sessionId;
      run.knownSessions.add(sessionId);
      return sessionId;
    }
    if (sessionId === run.resumeSessionId) {
      run.knownSessions.add(sessionId);
      return sessionId;
    }
    return null;
  }

  private scopeVerdict(run: RunContext, hook: HookPayload, base: TierVerdict): TierVerdict | undefined {
    const shellTool = /^(Bash|Shell|Terminal|Exec|Execute)$/i.test(hook.toolName);
    const target = shellTool ? null : targetOf(hook.toolName, hook.toolInput);
    const workspace = resolve(run.contract.workspace);
    const allowed = run.contract.allowedPaths.map((p) => resolve(workspace, p));
    const targets: string[] = [];
    if (target !== null) {
      if (/^(Bash|Shell|Terminal|Exec|Execute)$/i.test(hook.toolName)) targets.push(...pathTokens(target));
      else targets.push(target);
    }
    if (targets.length === 0) {
      if (/^(Read|Write|Edit|Glob|Grep|NotebookEdit)$/i.test(hook.toolName)) {
        return {
          ...base,
          tier: 4,
          handling: "ask",
          rule: "out_of_scope_or_budget",
          judgeNeeded: true,
          reason: "ZCode 文件工具没有可核验路径，按声明范围外处理",
        };
      }
      return undefined;
    }
    const outside = targets.find((raw) => {
      const abs = isAbsolute(raw) ? resolve(raw) : resolve(workspace, raw);
      return !allowed.some((root) => safeRelative(root, abs));
    });
    if (outside === undefined) return undefined;
    if (base.tier === 6 || base.tier === 5) return base;
    return {
      ...base,
      tier: 4,
      handling: "ask",
      rule: "out_of_scope_or_budget",
      judgeNeeded: true,
      reason: `ZCode 动作超出委派声明范围：${outside}`,
    };
  }

  private async handleHook(run: RunContext, body: unknown): Promise<Record<string, unknown>> {
    const hook = parseHookPayload(body);
    run.eventCount += 1;
    const task = getTask(this.options.db, run.contract.taskId);
    if (task === null) return { decision: "block", reason: "任务不存在，拒绝执行" };
    if (task.milestone_id !== null && task.milestone_id !== run.contract.milestoneId) {
      return { decision: "block", reason: "当前里程碑已变化，旧 ZCode 运行不得继续写入" };
    }
    // 纵深防御：指针没动但里程碑已被 finish（或重排跳过）时，旧 run 也不得再写。
    // 指针守卫只看 tasks.milestone_id，finish 会先把 milestone 标 done 再挪指针，
    // 中间窗口和大意漏挪指针的情况都靠这里兜住。
    const milestone = run.contract.milestoneId
      ? getMilestone(this.options.db, run.contract.milestoneId)
      : null;
    if (milestone !== null && (milestone.state === "done" || milestone.state === "skipped")) {
      return { decision: "block", reason: "里程碑已结束，旧 ZCode 运行不得继续写入" };
    }
    if (this.validateSession(run, hook) === null && hook.sessionId !== null) {
      return { decision: "block", reason: `无法把会话 ${hook.sessionId} 归到任务 ${run.contract.taskId}，拒绝执行` };
    }
    const callKey = `${run.runId}:${hook.toolCallId ?? createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 24)}`;
    const parentId = hook.parentId ?? (hook.parentSessionId ? run.sessionParents.get(hook.parentSessionId) ?? null : null);

    if (/^PostToolUse/i.test(hook.event)) {
      const authorization = run.authorizations.get(callKey);
      if (authorization?.stepId) {
        const response = asRecord(hook.raw.tool_response ?? hook.raw.toolResponse ?? hook.raw.result);
        const ok = response.ok !== false && response.error === undefined && hook.raw.success !== false;
        const result: AdapterResult = {
          ok,
          text: text(response.text, response.output, hook.raw.output) ?? JSON.stringify(response),
          data: response,
          error: ok ? null : text(response.error, hook.raw.error) ?? "ZCode 工具调用失败",
        };
        this.options.executor.complete(authorization, result);
        run.authorizations.delete(callKey);
      }
      return { decision: "allow", event: hook.event };
    }

    const tool = mapToolName(hook.toolName);
    const action = mapAction(hook.toolName, hook.toolInput);
    const command = text(hook.toolInput.command, hook.toolInput.cmd);
    const target = targetOf(hook.toolName, hook.toolInput);
    const gateInput: GovernedCall = {
      taskId: run.contract.taskId,
      milestoneId: run.contract.milestoneId,
      sessionKey: hook.sessionId ? `zcode:${hook.sessionId}` : `zcode:${run.runId}`,
      parentId,
      runEpoch: run.epoch,
      workerId: run.workerId,
      tool,
      action,
      args: hook.toolInput,
      command: command ?? undefined,
      target: target ?? undefined,
      workspace: run.contract.workspace,
      externalCallId: callKey,
      deferApproval: /^PreToolUse/i.test(hook.event),
      approvalWaitMs: this.approvalWaitMs,
    };
    // 先让统一闸门判一次，再用声明范围收紧；最终仍由 executor 记账和执行状态迁移。
    const judged = judgeTier(gateInput);
    const scoped = this.scopeVerdict(run, hook, judged);
    if (scoped) gateInput.verdictOverride = scoped;

    const existing = run.authorizations.get(callKey);
    if (existing?.allowed) return { decision: "allow", event: hook.event, stepId: existing.stepId };

    let authorization: Authorization;
    try {
      authorization = await this.options.executor.authorize(gateInput);
    } catch (error) {
      return { decision: "block", reason: `记账/epoch 围栏拒绝：${(error as Error).message}` };
    }
    if (authorization.allowed && authorization.stepId) {
      run.authorizations.set(callKey, authorization);
      return { decision: "allow", event: hook.event, stepId: authorization.stepId, approvalId: authorization.approvalId };
    }
    if (authorization.decision === "ask") {
      return { decision: "ask", event: hook.event, reason: authorization.reason, approvalId: authorization.approvalId };
    }
    return {
      decision: "block",
      event: hook.event,
      reason: authorization.reason,
      approvalId: authorization.approvalId,
      stepId: authorization.stepId,
    };
  }

  private async handleMcp(run: RunContext, body: unknown, res: ServerResponse): Promise<void> {
    const message = asRecord(body);
    const id = message.id ?? null;
    const method = text(message.method) ?? "";
    if (method === "initialize") {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "alldot-governed-tools", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === "tools/list") {
      sendJson(res, 200, { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }
    if (method !== "tools/call") {
      sendJson(res, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
      return;
    }
    const params = asRecord(message.params);
    const name = text(params.name) ?? "";
    const args = asRecord(params.arguments);
    const tool = name === "alldot_desktop" ? "desktop" : name === "alldot_browser" ? "logged_browser" : "alldot_ledger_query";
    const action = text(args.action) ?? (tool === "alldot_ledger_query" ? "read" : "execute");
    const result = await this.options.executor.execute({
      taskId: run.contract.taskId,
      milestoneId: run.contract.milestoneId,
      sessionKey: run.sessionId ? `zcode:${run.sessionId}` : `zcode:${run.runId}`,
      runEpoch: run.epoch,
      workerId: run.workerId,
      tool,
      action,
      args,
      workspace: run.contract.workspace,
      approvalWaitMs: this.approvalWaitMs,
    });
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: {
        content: [{ type: "text", text: result.text }],
        isError: !result.ok,
        structuredContent: {
          ok: result.ok,
          decision: result.decision,
          tier: result.tier,
          rule: result.rule,
          stepId: result.stepId,
          approvalId: result.approvalId,
          data: (result as AdapterResult).data ?? null,
        },
      },
    });
  }
}

function mapToolName(name: string): string {
  if (/^(Bash|Shell|Terminal|Exec|Execute)$/i.test(name)) return "exec";
  if (/^(Write|Edit|MultiEdit|NotebookEdit|CreateFile)$/i.test(name)) return "files";
  if (/^(Read|Glob|Grep|ListDir)$/i.test(name)) return "read";
  if (/browser/i.test(name)) return "logged_browser";
  if (/desktop|computer/i.test(name)) return "desktop";
  return name;
}

function mapAction(name: string, input: Record<string, unknown>): string {
  if (/^(Bash|Shell|Terminal|Exec|Execute)$/i.test(name)) return "exec";
  if (/^(Write|Edit|MultiEdit|NotebookEdit|CreateFile)$/i.test(name)) return "write";
  if (/^(Read|Glob|Grep|ListDir)$/i.test(name)) return "read";
  return text(input.action, input.operation) ?? name.toLowerCase();
}

const MCP_TOOLS = [
  {
    name: "alldot_desktop",
    description: "通过 dot-core 六档闸门操作 fake/真实桌面执行器；每次调用记账。",
    inputSchema: { type: "object", additionalProperties: true, required: ["action"], properties: { action: { type: "string" } } },
  },
  {
    name: "alldot_browser",
    description: "通过 dot-core 六档闸门操作浏览器执行器；每次调用记账并使用单例锁。",
    inputSchema: { type: "object", additionalProperties: true, required: ["action"], properties: { action: { type: "string" } } },
  },
  {
    name: "alldot_ledger_query",
    description: "只读查询当前任务的 status/steps/milestones/approvals；查询本身也过闸门并记账。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: { query: { type: "string", enum: ["status", "steps", "milestones", "approvals"] } },
    },
  },
] as const;
