/** ZCode 子进程编排：隔离 HOME、guarded 参数、stream-json、超时与进程组清理。 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  appendEvent,
  inTransaction,
  putArtifact,
  recordSpend,
  upsertSpend,
  upsertWorker,
  type LedgerDb,
} from "../../ledger/index.ts";
import { createIsolatedHome, type IsolatedHome } from "./isolation.ts";
import { parseStreamEvent, type RegisteredRun, ZCodeBridge } from "./bridge.ts";
import type { DelegationContract, ZCodeCapability, ZCodeStreamEvent, ZCodeStructuredFinish, ZCodeUsage } from "./types.ts";
import { guardChildStreams } from "../../runtime/child-streams.ts";

export const DEFAULT_DISALLOWED_TOOLS = Object.freeze([
  "WebFetch",
  "WebSearch",
  "Computer",
  "Browser",
  "TaskStop",
]);

/** ZCode 0.18.3 的事件钩子必须是 [{ hooks: [...] }] 嵌套形状；扁平数组会被 zod .strict() 静默丢弃。 */
export const HOOK_EVENTS = ["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"] as const;

export interface ZCodeRunConfig {
  hooks: {
    enabled: boolean;
    timeoutMs: number;
    maxOutputBytes: number;
    events: Record<string, Array<{ hooks: Array<{ type: "process"; command: string; args: string[]; timeoutMs: number; onError: "deny" }> }>>;
  };
  mcp: { servers: Record<string, { type: "http"; url: string; headers: Record<string, string> }> };
}

export function buildZCodeRunConfig(
  registered: RegisteredRun,
  hookScript: string,
  /** 钩子桥同步等审批的毫秒（config.approvals.inline_wait_ms，默认 90000）。 */
  approvalWaitMs = 90_000,
): ZCodeRunConfig {
  // 钩子必须比审批等待活得久（施工单 §5）：桥在 approvalWaitMs 到点才回 pending→deny，
  // 钩子先死会被 onError:"deny" 收成「钩子失败」而不是「等批超时」。转发脚本的 fetch
  // 超时同口径传下去，三层（桥等待 < 钩子 timeoutMs = 转发 fetch 上限）保持同一条线。
  const hookTimeoutMs = Math.max(120_000, approvalWaitMs + 30_000);
  const hookEntry = () => ({
    hooks: [{
      type: "process" as const,
      command: process.execPath,
      args: [hookScript, "--url", registered.hookUrl, "--token", registered.token, "--timeout-ms", String(hookTimeoutMs)],
      timeoutMs: hookTimeoutMs,
      onError: "deny" as const,
    }],
  });
  const events: ZCodeRunConfig["hooks"]["events"] = {};
  for (const name of HOOK_EVENTS) events[name] = [hookEntry()];
  // 顶层 mcpServers 只在 fallbackPaths 里被兼容读取；自生成的配置必须写 mcp.servers。
  return {
    hooks: { enabled: true, timeoutMs: hookTimeoutMs, maxOutputBytes: 32_768, events },
    mcp: { servers: { charlie: { type: "http", url: registered.mcpUrl, headers: registered.headers } } },
  };
}

/** 探测钩子配置是否采用 ZCode 0.18.3 生效的形状；返回 ok:false 时 reason 含 hook_not_effective。 */
export function hookConfigEffective(config: unknown): { ok: boolean; reason?: string } {
  const events = (config as { hooks?: { events?: unknown } } | null)?.hooks?.events;
  if (events === null || typeof events !== "object" || Array.isArray(events)) {
    return { ok: false, reason: "hook_not_effective: config.hooks.events 缺失" };
  }
  for (const name of HOOK_EVENTS) {
    const entries = (events as Record<string, unknown>)[name];
    if (!Array.isArray(entries) || entries.length === 0) {
      return { ok: false, reason: `hook_not_effective: ${name} 没有钩子条目` };
    }
    for (const entry of entries) {
      const hooks = (entry as { hooks?: unknown } | null)?.hooks;
      if (!Array.isArray(hooks) || hooks.length === 0) {
        return { ok: false, reason: `hook_not_effective: ${name} 不是 [{hooks:[...]}] 嵌套形状` };
      }
      for (const hook of hooks) {
        if ((hook as { type?: unknown } | null)?.type !== "process" || typeof (hook as { command?: unknown } | null)?.command !== "string") {
          return { ok: false, reason: `hook_not_effective: ${name} 的 process 钩子字段不完整` };
        }
      }
    }
  }
  return { ok: true };
}

export interface ZCodeRunOptions {
  db: LedgerDb;
  bridge: ZCodeBridge;
  capability: ZCodeCapability;
  contract: DelegationContract;
  registered: RegisteredRun;
  epoch: number;
  runtimeDir: string;
  hookScript: string;
  fixturePath?: string | null;
  realHome?: string;
  resumeSessionId?: string | null;
  timeoutMs?: number;
  /** 钩子桥等审批的毫秒；与 ZCodeBridge 的 approvalWaitMs 同口径（config.approvals.inline_wait_ms）。 */
  approvalWaitMs?: number;
  env?: NodeJS.ProcessEnv;
  fixtureStatePath?: string | null;
  fixtureScenario?: string | null;
  keepHome?: boolean;
  /** 预检用：覆盖默认工头 prompt，逼出一次确定性的工具调用。 */
  promptOverride?: string;
  /** 预检用：写盘前回调，核对钩子配置形状。 */
  onConfig?: (config: ZCodeRunConfig) => void;
  onEvent?: (event: ZCodeStreamEvent) => void;
  onSession?: (sessionId: string) => void;
  /**
   * D7：usage 事件的语义。「snapshot」= 每个事件是累计快照（后到的覆盖先到的，默认）；
   * 「delta」= 每个事件是增量（逐条累加）。本机源码未证（S7），由配置
   * `dispatch.zcode_usage_semantics` 透传进来，两种语义下 `sumSpend` 都不双计。
   */
  usageSemantics?: "snapshot" | "delta";
  /**
   * D7：是否把运行中的用量写成 live 行（`zcode-usage-live:<runId>`）。
   * **默认关**（N4）：只有显式 `true` 才写；生产链路由配置 `dispatch.zcode_live_usage`
   * （默认 true）显式传进来，探针那次不传 → 不写。
   */
  liveUsage?: boolean;
}

export interface ZCodeRunResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error: string | null;
  sessionId: string | null;
  response: string;
  usage: ZCodeUsage | null;
  structured: ZCodeStructuredFinish | null;
  events: ZCodeStreamEvent[];
  /** handleHook 实际收到的钩子次数（bridge.ts:396）；0 表示钩子没生效。 */
  eventCount: number;
  stdout: string;
  stderr: string;
  homeRemoved: boolean;
}

interface ActiveProcess {
  child: ChildProcess;
  home: IsolatedHome;
  runDir: string;
}

const managers = new Set<ZCodeProcessManager>();
let exitHookInstalled = false;

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      child.kill("SIGKILL");
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
}

function normalizeUsage(value: unknown): ZCodeUsage | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? 0);
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? 0);
  const totalTokens = Number(raw.totalTokens ?? raw.total_tokens ?? inputTokens + outputTokens);
  if (![inputTokens, outputTokens, totalTokens].every(Number.isFinite)) return null;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cost: typeof raw.cost === "number" ? raw.cost : null,
    eventId: typeof raw.eventId === "string" ? raw.eventId : typeof raw.id === "string" ? raw.id : null,
  };
}

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try { return JSON.parse(trimmed); } catch { /* try fenced/object */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    try { return JSON.parse(fenced[1]); } catch { /* fall through */ }
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { /* not JSON */ }
  }
  return null;
}

function normalizeFinish(value: unknown): ZCodeStructuredFinish | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.summary !== "string") return null;
  const files = Array.isArray(raw.files) ? raw.files.filter((x): x is string => typeof x === "string") : [];
  const testsRaw = Array.isArray(raw.tests) ? raw.tests : [];
  const tests = testsRaw.map((item) => {
    const test = item !== null && typeof item === "object" ? item as Record<string, unknown> : {};
    return {
      command: String(test.command ?? ""),
      ok: test.ok === true,
      output: typeof test.output === "string" ? test.output : undefined,
    };
  });
  const costRaw = raw.cost !== null && typeof raw.cost === "object" ? raw.cost as Record<string, unknown> : {};
  return {
    summary: raw.summary,
    files,
    tests,
    cost: {
      tokens: Number(costRaw.tokens ?? raw.tokens ?? 0) || 0,
      amount: typeof costRaw.amount === "number" ? costRaw.amount : null,
    },
    sessionId: typeof raw.sessionId === "string" ? raw.sessionId : null,
  };
}

export class ZCodeProcessManager {
  private readonly active = new Map<string, ActiveProcess>();

  get activeCount(): number { return this.active.size; }

  constructor() {
    managers.add(this);
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once("exit", () => {
        for (const manager of managers) manager.closeAllSync();
      });
    }
  }

  private closeAllSync(): void {
    for (const active of this.active.values()) {
      killTree(active.child);
      try { active.home.cleanup(); } catch { /* best effort */ }
      try { rmSync(active.runDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    this.active.clear();
  }

  async closeAll(): Promise<void> {
    const children: ChildProcess[] = [];
    for (const [runId, active] of this.active) {
      children.push(active.child);
      killTree(active.child);
      active.home.cleanup();
      try { rmSync(active.runDir, { recursive: true, force: true }); } catch { /* best effort */ }
      this.active.delete(runId);
    }
    await Promise.all(children.map((child) => new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolvePromise();
      child.once("close", () => resolvePromise());
      setTimeout(resolvePromise, 1000).unref();
    })));
  }

  async run(options: ZCodeRunOptions): Promise<ZCodeRunResult> {
    const { contract, registered, capability } = options;
    sweepStaleHomes(options.runtimeDir);
    const runDir = join(options.runtimeDir, "runs", registered.runId);
    mkdirSync(runDir, { recursive: true });
    const home = createIsolatedHome({
      baseDir: join(options.runtimeDir, "homes"),
      realHome: options.realHome,
      skills: contract.skills,
    });
    writeFileSync(join(home.dir, "owner.json"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    const configPath = join(home.home, ".zcode", "cli", "config.json");
    const config = buildZCodeRunConfig(registered, options.hookScript, options.approvalWaitMs);
    options.onConfig?.(config);
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

    const prompt = options.promptOverride ?? [
      "你是 Charlie 的编码工头，只能在声明的工作区与范围内动作。",
      "必须使用 guarded 权限；不得尝试关闭钩子、修改 Charlie 配置或访问未声明路径。",
      "完成后只输出一个 JSON 对象（不要 Markdown 代码块之外的解释），结构：",
      '{"summary":"做了什么","files":["相对路径"],"tests":[{"command":"...","ok":true,"output":"..."}],"cost":{"tokens":0,"amount":null}}',
      "委派契约：",
      JSON.stringify(contract),
    ].join("\n");

    const cliArgs = ["--cwd", contract.workspace, "--mode", "guarded", "--output-format", "stream-json", "--prompt", prompt];
    for (const tool of DEFAULT_DISALLOWED_TOOLS) cliArgs.push("--disallowed-tools", tool);
    if (options.resumeSessionId) cliArgs.push("--resume", options.resumeSessionId);

    // 只有能力记录声明 runtime=fixture 才走夹具；真机能力（node/electron）即使上层
    // 为了夹具测试塞了 fixturePath 也不许劫持真机运行——2026-11-28 真机排查：
    // 验收夹具常驻 options.fixturePath，把 S23 的真机段静默换成了夹具（夹具写的是
    // fixture-result.txt，验收脚本找的是 real-zcode-smoke.txt，于是恒失败）。
    const isFixture = capability.runtime === "fixture";
    const fixturePath = options.fixturePath ?? defaultFixturePath();
    let command: string;
    let args: string[];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      ...home.env,
      CHARLIE_ZCODE_HOOK_URL: registered.hookUrl,
      CHARLIE_ZCODE_HOOK_TOKEN: registered.token,
      CHARLIE_ZCODE_RUN_ID: registered.runId,
      CHARLIE_TASK_ID: contract.taskId,
      CHARLIE_MILESTONE_ID: contract.milestoneId,
      CHARLIE_SESSION_KEY: contract.sessionKey ?? `zcode:${registered.runId}`,
    };
    if (isFixture) {
      command = process.execPath;
      args = [resolve(fixturePath), ...cliArgs];
      env.ZCODE_FIXTURE_STATE = options.fixtureStatePath ?? join(runDir, "fixture-state.json");
      if (options.fixtureScenario) env.ZCODE_FIXTURE_SCENARIO = options.fixtureScenario;
    } else if (capability.runtime === "electron") {
      command = capability.command ?? capability.zcodeExe ?? "";
      args = [...capability.args, ...cliArgs];
      env.ELECTRON_RUN_AS_NODE = "1";
    } else {
      command = capability.command ?? process.execPath;
      args = [...capability.args, ...cliArgs];
    }

    const timeoutMs = Math.max(1, options.timeoutMs ?? contract.budget.timeMs ?? 120_000);
    const events: ZCodeStreamEvent[] = [];
    let stdout = "";
    let stdoutBuffer = "";
    let stderr = "";
    let response = "";
    let sessionId: string | null = options.resumeSessionId ?? null;
    const usageState: { current: ZCodeUsage | null; total: ZCodeUsage } = {
      current: null,
      total: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: null, eventId: null },
    };
    const usageSemantics = options.usageSemantics ?? "snapshot";
    const liveUsage = options.liveUsage === true;
    const liveSpendId = `zcode-usage-live:${registered.runId}`;
    // D7（N3）：开跑前先处理同任务留下的旧 live 行（上次崩溃没退役的）：
    // 转成权威行 `zcode-usage-recovered:<旧 runId>` + 把旧 live 行退役为 0，两步同事务。
    // 这样「崩溃留下的 live 行」不会与新 run 的权威行叠加（不双计），也不会被静默清零（不丢账）。
    try {
      const stale = options.db
        .prepare(
          "SELECT id, input_tokens, output_tokens FROM spend_ledger WHERE task_id = ? AND id LIKE 'zcode-usage-live:%' AND id != ?",
        )
        .all(contract.taskId, liveSpendId) as Array<{ id: string; input_tokens: number | null; output_tokens: number | null }>;
      if (stale.length > 0) {
        inTransaction(options.db, () => {
          for (const row of stale) {
            const inTok = Number(row.input_tokens ?? 0);
            const outTok = Number(row.output_tokens ?? 0);
            const recoveredId = `zcode-usage-recovered:${String(row.id).replace(/^zcode-usage-live:/, "")}`;
            recordSpend(options.db, {
              id: recoveredId,
              task_id: contract.taskId,
              worker_id: `zcode:${registered.runId}`,
              model: "zcode",
              input_tokens: inTok,
              output_tokens: outTok,
            });
            upsertSpend(options.db, {
              id: row.id,
              task_id: contract.taskId,
              worker_id: null,
              model: "zcode",
              input_tokens: 0,
              output_tokens: 0,
            });
          }
        });
      }
    } catch {
      // 清理旧 live 行失败不阻断本次 run：最坏情况是多一条 live 行，不伪报花费成功。
    }
    let structured: ZCodeStructuredFinish | null = null;
    let timedOut = false;
    let homeRemoved = false;

    // 会话归因（组 3·审查 4）：带 parent 的是子会话，不许记成工头；每个会话只绑一次，
    // 父子事件交替不再重复写 zcode_session_bound。zcode-sub 行终态在收口时统一落。
    const boundSessions = new Set<string>(options.resumeSessionId ? [options.resumeSessionId] : []);
    const childSessions = new Set<string>();

    const appendStreamLedger = (event: ZCodeStreamEvent): void => {
      if (!/subagent|tool\.|session|result|message/i.test(event.type)) return;
      try {
        appendEvent(options.db, {
          task_id: contract.taskId,
          type: /subagent/i.test(event.type) ? "zcode_subagent_event" : "zcode_stream_event",
          payload: {
            run_id: registered.runId,
            event_type: event.type,
            session_id: event.sessionId,
            parent_id: event.parentId,
            parent_session_id: event.parentSessionId,
            tool_name: event.toolName,
            tool_call_id: event.toolCallId,
            payload: event.payload,
          },
        });
        if (/subagent\.start|subagent_started/i.test(event.type) && event.sessionId) {
          childSessions.add(event.sessionId);
          upsertWorker(options.db, {
            id: `zcode-sub:${event.sessionId}`,
            task_id: contract.taskId,
            role: "zcode_subagent",
            session_key: `zcode:${event.sessionId}`,
            status: "running",
            run_epoch: options.epoch,
          });
        }
      } catch {
        // 流事件审计失败不直接杀进程；真正的工具记账在钩子里 fail-closed。
      }
    };

    const handleLine = (line: string): void => {
      if (!line.trim().startsWith("{")) return;
      let raw: unknown;
      try { raw = JSON.parse(line); } catch { return; }
      const event = parseStreamEvent(raw);
      events.push(event);
      appendStreamLedger(event);
      options.onEvent?.(event);
      if (event.sessionId && event.sessionId !== sessionId) {
        const isChild =
          childSessions.has(event.sessionId) ||
          event.parentSessionId !== null ||
          event.parentId !== null;
        if (isChild) childSessions.add(event.sessionId);
        sessionId = event.sessionId;
        options.onSession?.(sessionId);
        // 子会话不绑工头；同一会话不重复绑（否则父子交替会写多条 zcode_session_bound）。
        if (!isChild && !boundSessions.has(sessionId)) {
          boundSessions.add(sessionId);
          try {
            upsertWorker(options.db, {
              id: `zcode:${sessionId}`,
              task_id: contract.taskId,
              role: "zcode_foreman",
              session_key: `zcode:${sessionId}`,
              status: "running",
              run_epoch: options.epoch,
            });
            appendEvent(options.db, {
              task_id: contract.taskId,
              type: "zcode_session_bound",
              payload: { run_id: registered.runId, session_id: sessionId, resume: !!options.resumeSessionId },
            });
          } catch { /* 归因失败由钩子拒绝，这里不伪造成功 */ }
        }
      }
      const rawUsage = event.payload.usage ?? event.raw.usage;
      const normalizedUsage = normalizeUsage(rawUsage);
      if (normalizedUsage) {
        usageState.current = normalizedUsage;
        // D7 第 3 条：snapshot 语义下总量 = 最新快照；delta 语义下逐条累加。
        usageState.total =
          usageSemantics === "snapshot"
            ? normalizedUsage
            : {
                inputTokens: usageState.total.inputTokens + normalizedUsage.inputTokens,
                outputTokens: usageState.total.outputTokens + normalizedUsage.outputTokens,
                totalTokens: usageState.total.totalTokens + normalizedUsage.totalTokens,
                cost:
                  usageState.total.cost != null && normalizedUsage.cost != null
                    ? usageState.total.cost + normalizedUsage.cost
                    : (normalizedUsage.cost ?? usageState.total.cost ?? null),
                eventId: normalizedUsage.eventId,
              };
        // D7 第 4 条：live 行写「到目前为止的总量」，两种语义下都成立。
        // N4：只有显式 liveUsage===true 才写（runner 侧默认关）。
        if (liveUsage) {
          try {
            upsertSpend(
              options.db,
              {
                id: liveSpendId,
                task_id: contract.taskId,
                worker_id: `zcode:${sessionId ?? registered.runId}`,
                model: "zcode",
                input_tokens: usageState.total.inputTokens,
                output_tokens: usageState.total.outputTokens,
              },
              { eventThreshold: 1000 },
            );
          } catch {
            // live 落账失败不能杀进程：权威行在 finish 时照记总量。
          }
        }
      }
      const candidateFinish = event.payload.structured_output ?? event.raw.structured_output ?? event.payload.finish ?? event.raw.finish;
      const normalizedFinish = normalizeFinish(candidateFinish);
      if (normalizedFinish) structured = normalizedFinish;
      if (event.type === "result" || event.type === "turn.completed") {
        const candidateResponse = event.raw.response ?? event.payload.response ?? event.raw.result;
        if (typeof candidateResponse === "string") response = candidateResponse;
        if (structured === null) structured = normalizeFinish(extractJson(response));
      }
    };

    try {
      const child = spawn(command, args, {
        cwd: contract.workspace,
        env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.active.set(registered.runId, { child, home, runDir });
      // 超时 killTree 后管道读端可能发 ECONNRESET/EPIPE；没监听会变成未捕获异常（2026-12-20）。
      guardChildStreams(child);
      child.stdout?.on("data", (chunk: Buffer) => {
        const textChunk = chunk.toString("utf8");
        stdout = `${stdout}${textChunk}`.slice(-16 * 1024 * 1024);
        stdoutBuffer += textChunk;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) handleLine(line);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4 * 1024 * 1024);
      });

      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnError: Error | null }>((resolvePromise) => {
        let spawnError: Error | null = null;
        child.on("error", (error) => { spawnError = error; });
        child.on("close", (code, signal) => resolvePromise({ code, signal, spawnError }));
      });
      clearTimeout(timer);
      if (stdoutBuffer.trim()) handleLine(stdoutBuffer);

      const usage = usageState.current;
      if (usage) {
        const total = usageState.total;
        const usageKey = usage.eventId ?? createHash("sha256")
          .update(`${sessionId ?? registered.runId}|${total.inputTokens}|${total.outputTokens}`)
          .digest("hex");
        try {
          // D7 第 5 条（N3）：两步同事务。
          // 先退役 live 行（delta = −总量，`tasks.spent_tokens` 修正回来），再写权威行 total；
          // 先退役后写是为了让 recordSpend 里的预算提醒看到真实总量（否则事务内会看到 2×total）。
          // 任一步抛错整个事务回滚：`sumSpend` 不会出现 2×total，也不会只剩一半。
          inTransaction(options.db, () => {
            if (liveUsage) {
              upsertSpend(options.db, {
                id: liveSpendId,
                task_id: contract.taskId,
                worker_id: `zcode:${sessionId ?? registered.runId}`,
                model: "zcode",
                input_tokens: 0,
                output_tokens: 0,
              });
            }
            // 范围成本 r4 §4 第 7 条：权威行走 upsertSpend。`recordSpend` 是 INSERT OR IGNORE，
            // resume 后同一个 usageKey（末事件值与上轮相同）会把新 total 丢掉（漏计）。
            upsertSpend(options.db, {
              id: `zcode-usage:${usageKey}`,
              task_id: contract.taskId,
              worker_id: `zcode:${sessionId ?? registered.runId}`,
              model: "zcode",
              input_tokens: total.inputTokens,
              output_tokens: total.outputTokens,
            });
          });
        } catch {
          // 确定性 id 已存在时 upsert 自身按 delta 更新；其他错误不能伪报花费成功。
        }
      }

      const ok = exit.code === 0 && exit.spawnError === null && !timedOut;
      const error = timedOut
        ? `ZCode 超时（${timeoutMs}ms），进程组已清理`
        : exit.spawnError
          ? exit.spawnError.message
          : exit.code === 0
            ? null
            : `ZCode exit=${String(exit.code)} signal=${String(exit.signal)}`;
      // worker 行终态收口（组 3·审查 4）：工头只收绑过的会话（别把子会话的
      // zcode:<id> 记成工头）；zcode-sub 行同轮落终态，不再漏在 running。
      const runStatus = ok ? "stopped" : timedOut ? "timed_out" : "crashed";
      const foremen = new Set<string>(boundSessions);
      if (sessionId !== null && !childSessions.has(sessionId)) foremen.add(sessionId);
      for (const foremanId of foremen) {
        try {
          upsertWorker(options.db, {
            id: `zcode:${foremanId}`,
            task_id: contract.taskId,
            role: "zcode_foreman",
            session_key: `zcode:${foremanId}`,
            status: runStatus,
            run_epoch: options.epoch,
          });
        } catch { /* worker 状态是辅助信息 */ }
      }
      for (const childId of childSessions) {
        try {
          upsertWorker(options.db, {
            id: `zcode-sub:${childId}`,
            task_id: contract.taskId,
            role: "zcode_subagent",
            session_key: `zcode:${childId}`,
            status: runStatus,
            run_epoch: options.epoch,
          });
        } catch { /* worker 状态是辅助信息 */ }
      }
      putArtifact(options.db, JSON.stringify({ runId: registered.runId, stdout, stderr, exit, timedOut, events }));
      return {
        ok,
        exitCode: exit.code,
        signal: exit.signal,
        timedOut,
        error,
        sessionId,
        response,
        usage,
        structured,
        events,
        eventCount: options.bridge.eventCountOf(registered.runId),
        stdout,
        stderr,
        homeRemoved: !options.keepHome,
      };
    } finally {
      const active = this.active.get(registered.runId);
      if (active) killTree(active.child);
      this.active.delete(registered.runId);
      if (!options.keepHome) { home.cleanup(); homeRemoved = true; }
      if (!options.keepHome) rmSync(runDir, { recursive: true, force: true });
    }
  }
}

export function defaultFixturePath(): string {
  return resolve(process.cwd(), "build", "tools", "fixtures", "zcode-fixture.mjs");
}

export function sweepStaleHomes(runtimeDir: string): number {
  const homes = join(runtimeDir, "homes");
  if (!existsSync(homes)) return 0;
  let removed = 0;
  for (const name of readdirSafe(homes)) {
    const dir = join(homes, name);
    const lock = join(dir, "owner.json");
    let alive = false;
    try {
      const raw = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number; startedAt?: string };
      if (typeof raw.pid === "number") {
        try { process.kill(raw.pid, 0); alive = true; } catch { alive = false; }
      }
      if (raw.startedAt && Date.now() - Date.parse(raw.startedAt) > 24 * 3600_000) alive = false;
    } catch {
      alive = false;
    }
    if (!alive) {
      rmSync(dir, { recursive: true, force: true });
      removed += 1;
    }
  }
  return removed;
}

function readdirSafe(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}
