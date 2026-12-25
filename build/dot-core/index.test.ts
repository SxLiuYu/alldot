/**
 * index.test.ts —— 插件入口的装载验收（不连真 allbot，用一个假 api）。
 *
 * 验的是「接线对不对」而不是网关行为：
 * - A.7 两条启动断言在开账本之前拦人（断言不过就不建账本文件、不写心跳）；
 * - 配置：文件打底、plugins.entries.dot-core.config（api.pluginConfig）覆盖；
 * - 心跳文件真的写出来（keeper 的 fail-closed 判据，build/tools/keeper.ps1:24-28）；
 * - 注册了哪些东西：练习工具、四个钩子（内置工具 before/after、锚点、gateway_start）、桥路由；
 * - gateway_start 真的跑完整性校验 + recover（孤儿步改成 interrupted）；
 * - 从身份钩子到工具 execute 的整条链路确实通；
 * - 清单版本与 package.json 一致。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import plugin, { PLUGIN_ID, PLUGIN_VERSION, registerDotCore } from "./index.ts";
import { StartupAssertionError } from "./src/config.ts";
import { BRIDGE_ROUTE_BASE } from "./src/bridge/index.ts";
import { SOURCE_EVENT_TYPE } from "./src/proactive/source-event-store.ts";
import { weeklyDigestSlot } from "./src/proactive/weekly-digest.ts";
import { pendingDigestSlot } from "./src/proactive/pending-digest.ts";
import { beginStep, createTask, endStep, getArtifact, listSteps, listTasks, putArtifact, queryEvents, type LedgerDb } from "./src/ledger/index.ts";
import type { AgentToolLike, PluginApiLike, PluginLoggerLike } from "./src/plugin-api.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));

interface Harness {
  api: PluginApiLike;
  tools: AgentToolLike[];
  /** 每件工具注册时带的 opts（按 tools 的下标对齐）。optional 的语义见 index.ts 的注释。 */
  toolOpts: Array<{ optional?: boolean }>;
  hooks: Array<{ events: string | string[]; handler: (event: unknown, ctx: unknown) => unknown; opts?: unknown }>;
  routes: Array<{ path: string; match?: string; auth?: string }>;
  logs: string[];
  dir: string;
  dotDir: string;
  stop: (() => void) | null;
  db: LedgerDb | null;
  cleanup: () => void;
}

function makeHarness(allbotConfig: unknown = {}, pluginConfig?: unknown): Harness {
  const dir = mkdtempSync(join(tmpdir(), "dot-core-entry-"));
  const dotDir = join(dir, ".allbot", "dot");
  const tools: AgentToolLike[] = [];
  const toolOpts: Array<{ optional?: boolean }> = [];
  const hooks: Harness["hooks"] = [];
  const routes: Harness["routes"] = [];
  const logs: string[] = [];

  const logger: PluginLoggerLike = {
    info: (m: string) => logs.push(`info:${m}`),
    warn: (m: string) => logs.push(`warn:${m}`),
    error: (m: string) => logs.push(`error:${m}`),
  };

  const api: PluginApiLike = {
    id: PLUGIN_ID,
    config: allbotConfig,
    pluginConfig: pluginConfig as Record<string, unknown> | undefined,
    logger,
    registerTool: (tool, opts) => {
      tools.push(tool);
      toolOpts.push(opts ?? {});
    },
    registerHook: (events, handler, opts) => hooks.push({ events, handler, opts }),
    on: (hookName, handler, opts) => hooks.push({ events: hookName, handler, opts }),
    registerHttpRoute: (params) => routes.push({ path: params.path, match: params.match, auth: params.auth }),
  };

  const harness: Harness = {
    api,
    tools,
    toolOpts,
    hooks,
    routes,
    logs,
    dir,
    dotDir,
    stop: null,
    db: null,
    cleanup: () => {
      try {
        harness.stop?.();
      } catch {
        // 已经停了就算了
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
  return harness;
}

function hookFor(h: Harness, name: string) {
  const found = h.hooks.find((x) => (Array.isArray(x.events) ? x.events : [x.events]).includes(name));
  assert.ok(found !== undefined, `没注册 ${name} 钩子`);
  return found as { handler: (event: unknown, ctx: unknown) => unknown };
}

const BASE_ALLBOT = { tasks: { enabled: false }, agents: { defaults: { compaction: { mode: "safeguard" } } } };

function writeDotConfig(h: Harness, value: unknown): void {
  mkdirSync(h.dotDir, { recursive: true });
  writeFileSync(join(h.dotDir, "config.json"), JSON.stringify(value), "utf8");
}

/** 预写「需要你」清单状态：临时 dotDir 已推送当前时段，避免时段到点后多查邮箱/多建主动任务。 */
function writePendingDigestState(h: Harness): void {
  mkdirSync(join(h.dotDir, "state"), { recursive: true });
  writeFileSync(
    join(h.dotDir, "state", "pending-digest.json"),
    JSON.stringify({ lastSlot: pendingDigestSlot(new Date()) ?? "none" }),
    "utf8",
  );
}

test("装载：断言 → 配置 → 账本迁移 → 心跳 → 注册工具/钩子/路由", () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });

    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;

    assert.equal(handle.config.practice.root, practiceRoot);
    assert.deepEqual(handle.checks.map((c) => c.id), ["tasks_disabled", "compaction_safeguard"]);
    assert.ok(existsSync(join(h.dotDir, "ledger", "dot.db")));

    // 心跳：keeper 只认这个文件与 600 秒 mtime
    const hbPath = join(h.dotDir, "state", "dot-core.heartbeat");
    assert.ok(existsSync(hbPath), "心跳文件必须写出来");
    const hb = JSON.parse(readFileSync(hbPath, "utf8")) as Record<string, unknown>;
    assert.equal(typeof hb["pid"], "number");
    assert.equal(hb["version"], PLUGIN_VERSION);
    assert.equal(typeof hb["at"], "string");

    // paths.configPath 是 allbot.json，不是 dot 的 config.json（src/bridge/paths.ts 的口径）
    assert.equal(handle.paths.configPath, join(h.dir, ".allbot", "allbot.json"));

    // 抓手的有九个：练习手 + 工作区文件手 + 命令手 + 电脑手 + 已登录/干净两种浏览器手 + 微信手 + 企业微信手 + 按编号取回。
    // optional 的语义是「没进 tools.allow 就不给模型」（C:/allbot-public/src/plugins/tools.ts:146-154），
    // 所以给宿主 agent 用的 practice / dot_recall 必须 optional:false，其余六只只给本机工人用。
    assert.deepEqual(
      h.tools.map((t) => t.name).sort(),
      ["bash", "clean_browser", "desktop", "devices", "dot_recall", "email", "exec", "files", "goal_track", "localmcp", "logged_browser", "personal_todo", "phone", "phone_task", "practice", "proactive_triggers", "tmall", "todo_rules", "wechat", "wecom"],
    );
    const optionalOf = (name: string): boolean | undefined => {
      const idx = h.tools.findIndex((t) => t.name === name);
      assert.ok(idx >= 0, `没注册 ${name}`);
      return h.toolOpts[idx]?.optional;
    };
    assert.equal(optionalOf("practice"), false, "practice 要默认可见（以前就是 optional:false）");
    assert.equal(optionalOf("dot_recall"), false, "dot_recall 也要默认可见，否则模型看不到它");
    for (const name of ["files", "exec", "bash", "desktop", "logged_browser", "clean_browser", "wechat", "wecom", "email", "todo_rules", "phone", "phone_task", "localmcp", "tmall", "devices"]) {
      assert.equal(optionalOf(name), true, `${name} 只给本机工人用，保持 optional`);
    }
    const practiceTool = h.tools.find((t) => t.name === "practice");
    assert.ok(practiceTool, "练习手必须在");
    assert.ok((practiceTool?.parameters as { properties?: Record<string, unknown> }).properties?.["action"] !== undefined);
    for (const name of ["files", "exec", "desktop", "logged_browser", "clean_browser", "wechat", "wecom", "email", "phone", "phone_task", "localmcp", "tmall", "devices"]) {
      const tool = h.tools.find((t) => t.name === name);
      assert.ok(tool, `${name} 要注册成工具`);
      assert.ok((tool?.parameters as { properties?: Record<string, unknown> }).properties?.["action"] !== undefined);
    }
    const recallTool = h.tools.find((t) => t.name === "dot_recall");
    assert.ok(recallTool, "dot_recall 要注册成工具");
    const recallProps = (recallTool?.parameters as { properties?: Record<string, unknown> }).properties ?? {};
    assert.ok(recallProps["ref"] !== undefined && recallProps["step_id"] !== undefined && recallProps["artifact"] !== undefined);

    const hookNames = h.hooks.flatMap((x) => (Array.isArray(x.events) ? x.events : [x.events]));
    for (const name of ["before_tool_call", "after_tool_call", "before_prompt_build", "gateway_start"]) {
      assert.ok(hookNames.includes(name), `缺 ${name}`);
    }

    assert.equal(h.routes[0]?.path, BRIDGE_ROUTE_BASE);
    assert.equal(h.routes[0]?.match, "prefix");
    assert.equal(h.routes[0]?.auth, "gateway");

    assert.ok(h.logs.some((l) => l.includes("启动断言通过：tasks_disabled")));
    assert.ok(h.logs.some((l) => l.includes("已注册内置工具钩子")));
  } finally {
    h.cleanup();
  }
});

test("配置：plugins.entries.dot-core.config 覆盖文件，未写的键保持文件里的值", () => {
  const h = makeHarness(BASE_ALLBOT, {
    practice: { root: "C:/从-pluginConfig-来" },
    budget: { tokens: 123456 },
  });
  try {
    writeDotConfig(h, { practice: { root: "C:/从文件来" }, approvals: { ttl_hours: 12 } });
    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;

    assert.equal(handle.config.practice.root, "C:/从-pluginConfig-来");
    assert.equal(handle.config.budget.tokens, 123456);
    assert.equal(handle.config.approvals.ttl_hours, 12, "pluginConfig 没写的键不能被缺省值盖掉");
    assert.ok(h.logs.some((l) => l.includes("已叠加 plugins.entries.dot-core.config")));
  } finally {
    h.cleanup();
  }
});

test("整条链路：身份钩子 → 工具 execute → 会计账 → 文件真写出来", async () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });

    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;
    const taskId = createTask(handle.db, { intent: "从入口跑一遍练习", source: "test", declared: {} }).id;
    const tool = h.tools[0];
    assert.ok(tool !== undefined);

    hookFor(h, "before_tool_call").handler(
      { toolName: "practice", params: { action: "write" }, toolCallId: "call-entry-1" },
      { sessionKey: `task:${taskId}`, agentId: "agent-1", runId: "run-1" },
    );

    const result = await tool.execute("call-entry-1", {
      action: "write",
      path: "入口测试.txt",
      content: "从 index.ts 这条线写进来的",
    });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.equal(existsSync(join(practiceRoot, "入口测试.txt")), true);
    assert.equal(readFileSync(join(practiceRoot, "入口测试.txt"), "utf8"), "从 index.ts 这条线写进来的");

    const steps = listSteps(handle.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.status, "succeeded");

    const injected = hookFor(h, "before_prompt_build").handler(
      { prompt: "下一步做什么", messages: [] },
      { sessionKey: `task:${taskId}` },
    ) as { prependSystemContext?: string } | undefined;
    assert.ok(injected?.prependSystemContext?.includes(taskId));
  } finally {
    h.cleanup();
  }
});

test("todo_rules show 读的就是 <dotDir>/todo-rules.json", async () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });
    mkdirSync(h.dotDir, { recursive: true });
    writeFileSync(
      join(h.dotDir, "todo-rules.json"),
      JSON.stringify({ ignoreConversations: [{ source: "wecom", nameContains: "example-group" }] }),
      "utf8",
    );

    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;
    const taskId = createTask(handle.db, { intent: "看待办口径", source: "test", declared: {} }).id;
    const tool = h.tools.find((t) => t.name === "todo_rules");
    assert.ok(tool);

    hookFor(h, "before_tool_call").handler(
      { toolName: "todo_rules", params: { action: "show" }, toolCallId: "call-tr" },
      { sessionKey: `task:${taskId}`, agentId: "agent-1", runId: "run-1" },
    );
    const result = await tool.execute("call-tr", { action: "show" });
    assert.equal(result.isError, false, JSON.stringify(result.content));
    assert.match(JSON.stringify(result.content), /example-group/);
  } finally {
    h.cleanup();
  }
});

test("dot_recall：身份钩子 → 按明细哈希取回全文；没有身份时给可读说明", async () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });

    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;
    const taskId = createTask(handle.db, { intent: "取回明细", source: "test", declared: {} }).id;
    // 明细要挂在这个任务的某一步上才算「它的」（src/context/recall.ts 的归属检查）。
    const step = beginStep(handle.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "practice",
      subject_key: "k-recall-entry",
      side_effect: "safe",
      tier: 1,
    });
    const meta = putArtifact(handle.db, "那一步的完整输出：建了三个文件夹");
    endStep(handle.db, step.id, { status: "succeeded", result_ref: meta.hash });
    const tool = h.tools.find((t) => t.name === "dot_recall");
    assert.ok(tool !== undefined);

    // 没有身份、没传 task_id：拒绝并说明，不猜任务、不跨任务取。
    const noIdentity = await tool.execute("call-recall-x", { artifact: meta.hash });
    assert.equal(noIdentity.isError, true);
    assert.ok((noIdentity.content[0]?.text ?? "").includes("不知道这是哪个任务"));

    hookFor(h, "before_tool_call").handler(
      { toolName: "dot_recall", params: {}, toolCallId: "call-recall-1" },
      { sessionKey: `task:${taskId}`, agentId: "agent-1" },
    );
    const got = await tool.execute("call-recall-1", { artifact: meta.hash });
    assert.equal(got.isError, false, JSON.stringify(got.content));
    assert.ok((got.content[0]?.text ?? "").includes("建了三个文件夹"));
  } finally {
    h.cleanup();
  }
});

test("gateway_start：完整性校验 + recover，孤儿步改成 interrupted", () => {  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });

    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;

    const taskId = createTask(handle.db, { intent: "断电演练", source: "test", declared: {} }).id;
    handle.db.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(taskId);
    beginStep(handle.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "read",
      subject_key: "k1",
      side_effect: "replayable",
      tier: 1,
    });

    hookFor(h, "gateway_start").handler({ port: 18789 }, {});

    const [step] = listSteps(handle.db, taskId);
    assert.equal(step?.status, "interrupted", "started 未结束的步要由恢复协议收掉");
    assert.ok(h.logs.some((l) => l.includes("恢复协议：")));
  } finally {
    h.cleanup();
  }
});

test("主动监控生产接线：开启后启动，邮箱探针故障不建基线，恢复后历史邮件不派任务", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, { practice: { root: practiceRoot }, proactive: { enabled: true, poll_interval_ms: 1000 } });
  const trigger = {
    name: "邮件监控", type: "email", enabled: true, condition: { folder: "INBOX" },
    taskTemplate: "处理邮件 {{uid}}：{{subject}}", cooldownSec: 0,
  };
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([{ ...trigger, id: "trg_test_mail", created_at: new Date().toISOString() }]), "utf8");
  writePendingDigestState(h);
  let mode: "fail" | "ok" = "fail";
  let listCalls = 0;
  const emails = [{ uid: "101", subject: "历史邮件", from: "a@b.com", date: "Mon" }];
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir,
      dotDir: h.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async (_action, _params) => {
        listCalls += 1;
        assert.equal(_action, "list");
        assert.equal(_params.unreadOnly, true, "生产探针必须只查未读");
        if (mode === "fail") return { ok: false, error: "not_configured", message: "假故障" };
        return { ok: true, messages: emails.map((m) => ({ ...m, seen: false })) };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    assert.ok(h.logs.some((l) => l.includes("主动监控已启动")), "生产入口必须启动 monitor");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(listCalls, 1, "启动后立即查了一次邮箱");
    assert.equal(listTasks(handle.db).length, 0, "探针故障不建任务");
    let saved = JSON.parse(readFileSync(join(h.dotDir, "triggers.json"), "utf8")) as Array<{ condition: { emailBaselined?: boolean } }>;
    assert.notEqual(saved[0]?.condition.emailBaselined, true, "故障不能冒充空邮箱建立基线");

    mode = "ok";
    await new Promise((resolve) => setTimeout(resolve, 1200));
    saved = JSON.parse(readFileSync(join(h.dotDir, "triggers.json"), "utf8")) as Array<{ condition: { emailBaselined?: boolean; seenUids?: string[] } }>;
    assert.equal(saved[0]?.condition.emailBaselined, true);
    assert.deepEqual(saved[0]?.condition.seenUids, ["101"]);
    assert.equal(listTasks(handle.db).length, 0, "恢复后的历史未读只记基线，不派任务");
    assert.ok(h.logs.some((l) => l.includes("邮箱探针失败")), "探针故障必须留下可诊断日志");
  } finally {
    h.cleanup();
  }
});

test("主动监控接线：enabled=true 构造 ProactiveMonitor 并 start，enabled=false 不构造（C2 验收）", async () => {
  // enabled=true：注入假邮箱探针（不连真邮箱），monitor.start() 之后紧跟「主动监控已启动」日志。
  const on = makeHarness(BASE_ALLBOT);
  const practiceRootOn = join(on.dir, "练习");
  mkdirSync(practiceRootOn, { recursive: true });
  writeDotConfig(on, { practice: { root: practiceRootOn }, proactive: { enabled: true, poll_interval_ms: 600000 } });
  // 空触发器列表不会跑探针；用一条「邮件未读」触发器（形状照 src/proactive/index.ts 的 Trigger，
  // 预置模板已删，这里内联）落一条（临时目录，不是线上 triggers.json）。
  const tpl = {
    name: "邮件未读监控",
    type: "email",
    enabled: true,
    condition: { folder: "INBOX", emailBaselined: false, seenUids: [] as string[] },
    taskTemplate:
      "处理新邮件 {{uid}}：主题「{{subject}}」，来自 {{from}}。读一下正文，需要回复或要动手的事按账本流程做，并把结论告诉我。",
    cooldownSec: 300,
  };
  writeFileSync(join(on.dotDir, "triggers.json"), JSON.stringify([
    { ...tpl, id: "trg_test_email_unread", created_at: new Date().toISOString() },
  ]), "utf8");
  let probeCalls = 0;
  try {
    const handle = registerDotCore(on.api, {
      home: on.dir,
      dotDir: on.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async () => {
        probeCalls += 1;
        return { ok: true, messages: [] };
      },
    });
    on.db = handle.db;
    on.stop = handle.stop;
    assert.ok(on.logs.some((l) => l.includes("主动监控已启动")), "开启时 ProactiveMonitor 必须被构造且 start 被调");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(probeCalls >= 1, "start 之后至少跑过一轮探针");
  } finally {
    on.cleanup();
  }

  // enabled=false：不构造、不启动，注入的探针一次都不该被调。
  const off = makeHarness(BASE_ALLBOT);
  const practiceRootOff = join(off.dir, "练习");
  mkdirSync(practiceRootOff, { recursive: true });
  writeDotConfig(off, { practice: { root: practiceRootOff }, proactive: { enabled: false } });
  try {
    const handle = registerDotCore(off.api, {
      home: off.dir,
      dotDir: off.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async () => {
        throw new Error("关闭状态下邮箱探针不应被调用");
      },
    });
    off.db = handle.db;
    off.stop = handle.stop;
    assert.ok(off.logs.some((l) => l.includes("主动监控未启用")), "关闭时要留下未启用日志");
    assert.equal(off.logs.some((l) => l.includes("主动监控已启动")), false, "关闭时不构造 monitor、不 start");
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    off.cleanup();
  }
});

test("无头工人灰度开关（dispatch.zcode_worker）：true 时装灰度路由，false 时不装（旧路径不变）", () => {
  // 装配处（index.ts）按开关选工人：开着才把无头工人包进派发侧路由，
  // 关着直连本机工人。回退 = 配置布尔改回 false 一个字段——两半装载把两态都钉住。
  const on = makeHarness(BASE_ALLBOT);
  const practiceRootOn = join(on.dir, "练习");
  mkdirSync(practiceRootOn, { recursive: true });
  writeDotConfig(on, {
    practice: { root: practiceRootOn },
    dispatch: { zcode_worker: true, zcode_worker_max_tier: 2 },
  });
  try {
    const handle = registerDotCore(on.api, { home: on.dir, dotDir: on.dotDir, heartbeatIntervalMs: 0 });
    on.db = handle.db;
    on.stop = handle.stop;
    assert.ok(on.logs.some((l) => l.includes("无头工人灰度已开")), "开关开：要装上无头工人灰度路由");
    assert.ok(
      on.logs.some((l) => l.includes("执行通道 本机工人 + 无头工人（灰度）")),
      "派发器就位日志要写清执行通道是灰度组合",
    );
  } finally {
    on.cleanup();
  }

  const off = makeHarness(BASE_ALLBOT);
  const practiceRootOff = join(off.dir, "练习");
  mkdirSync(practiceRootOff, { recursive: true });
  writeDotConfig(off, { practice: { root: practiceRootOff }, dispatch: { zcode_worker: false } });
  try {
    const handle = registerDotCore(off.api, { home: off.dir, dotDir: off.dotDir, heartbeatIntervalMs: 0 });
    off.db = handle.db;
    off.stop = handle.stop;
    assert.equal(off.logs.some((l) => l.includes("无头工人灰度已开")), false, "开关关：不碰无头工人");
    assert.equal(off.logs.some((l) => l.includes("无头工人")), false, "开关关：日志里不出现无头工人");
    assert.ok(off.logs.some((l) => l.includes("执行通道 本机工人")), "开关关：还是本机工人（旧路径原样）");
  } finally {
    off.cleanup();
  }
});

test("主动监控接线：同一账本注册两份，只起一个轮询（防重复建任务）", () => {
  // 真机 2026-12-08：dot-core 插件在同一个网关进程里被注册了 10 份，
  // 每份都 new 一个 ProactiveMonitor。不管的话配了触发器会建出多份重复任务。
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, { practice: { root: practiceRoot }, proactive: { enabled: true, poll_interval_ms: 600000 } });
  writeFileSync(join(h.dotDir, "triggers.json"), "[]", "utf8");
  const handles: Array<{ stop: () => void }> = [];
  try {
    for (let i = 0; i < 3; i += 1) {
      const handle = registerDotCore(h.api, {
        home: h.dir,
        dotDir: h.dotDir,
        heartbeatIntervalMs: 0,
        proactiveEmailRunner: async () => ({ ok: true, messages: [] }),
      });
      h.db = handle.db;
      handles.push(handle);
    }
    const starts = h.logs.filter((l) => l.includes("主动监控已启动")).length;
    assert.equal(starts, 1, "同一账本只允许一个主动监控轮询");
    // 日志可能因插件内部两条路径各写一次，只要求至少各留一条跳过记录。
    assert.ok(h.logs.filter((l) => l.includes("这份跳过")).length >= 2, "其余实例要记跳过日志");
  } finally {
    for (const handle of handles) handle.stop();
    h.cleanup();
  }
});

test("主动监控接线：定时触发器建任务时带上工作区（触发器自己的优先于 default_workspace）", async () => {
  // 2026-12-08 真机第一个主动任务 1 步都没做就失败：declared 里没有 workspace，
  // default_workspace 的兜底只对 explore 子任务生效；补上后又因为工作区是 dot 源码目录、
  // 读 t0 数据全被 outside_root 拒掉，所以触发器要能自己指定工作区。
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  const defaultWs = join(h.dir, "工作区");
  const triggerWs = join(h.dir, "数据区");
  mkdirSync(practiceRoot, { recursive: true });
  mkdirSync(defaultWs, { recursive: true });
  mkdirSync(triggerWs, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    dispatch: { default_workspace: defaultWs },
    proactive: { enabled: true, poll_interval_ms: 600000 },
  });
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([{
    id: "trg_test_schedule",
    name: "定时体检",
    type: "schedule",
    enabled: true,
    condition: { everyMinutes: 1440, workspace: triggerWs },
    taskTemplate: "看一眼数据",
    cooldownSec: 3600,
    created_at: new Date().toISOString(),
  }]), "utf8");
  mkdirSync(join(h.dotDir, "state"), { recursive: true });
  writeFileSync(join(h.dotDir, "state", "weekly-digest.json"), JSON.stringify({ lastSlot: weeklyDigestSlot(new Date()) ?? "" }), "utf8");
  writePendingDigestState(h);
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir,
      dotDir: h.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async () => ({ ok: true, messages: [] }),
    });
    h.db = handle.db;
    h.stop = handle.stop;
    // monitor.start 立刻跑一轮；schedule 没有 lastFired 时首次必触发。
    await new Promise((resolve) => setTimeout(resolve, 200));
    const rows = listTasks(handle.db).filter((t) => t.source === "proactive");
    assert.equal(rows.length, 1, "定时触发器首次应建恰好 1 条任务");
    const declared = JSON.parse(rows[0]!.declared_json) as { workspace?: string };
    assert.equal(declared.workspace, triggerWs, "触发器自己的 workspace 优先");
    assert.equal(rows[0]!.budget_tokens, null, "主动任务不设 token 预算上限（用户 2026-12-16 口径）");
  } finally {
    h.cleanup();
  }
});

test("主动值班第0期：agenda 开启时来源事件入账本，默认不写入", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    proactive: { enabled: true, poll_interval_ms: 1000, agenda: { enabled: true } },
  });
  const trigger = {
    id: "trg_agenda_mail", name: "agenda mail", type: "email", enabled: true,
    condition: {}, taskTemplate: "", cooldownSec: 0,
    created_at: new Date().toISOString(), agenda: { enabled: true },
  };
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([trigger]), "utf8");
  let mode: "baseline" | "new" = "baseline";
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0,
      proactiveEmailRunner: async (action, params) => {
        if (action === "read") {
          assert.equal(params["peek"], true, "监控取正文必须 peek，不能标已读");
          return { ok: true, body: "周会正文" };
        }
        const mails = mode === "baseline" ? [] : [
          { uid: "7", subject: "周会", from: "boss@example.com", date: "Mon" },
        ];
        return { ok: true, messages: mails };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    await new Promise((r) => setTimeout(r, 100));
    mode = "new";
    await new Promise((r) => setTimeout(r, 1300));
    const rows = queryEvents(handle.db, { type: SOURCE_EVENT_TYPE });
    assert.equal(rows.length, 1, "agenda 邮件只记一条来源事件");
    const payload = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    assert.equal(payload["sourceKey"], "email:INBOX:7");
    assert.ok(h.logs.some((l) => l.includes("来源事件 sev_")));
  } finally {
    h.cleanup();
  }
});

test("主动值班：邮件原文从 read 取回并存进 artifacts", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    proactive: { enabled: true, poll_interval_ms: 1000, agenda: { enabled: true } },
  });
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([{
    id: "trg_mail_body", name: "mail body", type: "email", enabled: true,
    condition: {}, taskTemplate: "", cooldownSec: 0,
    created_at: new Date().toISOString(), agenda: { enabled: true },
  }]), "utf8");
  const original = "会议正文：下周三下午两点在项目室开周会，请准备材料。";
  let mode: "baseline" | "new" = "baseline";
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0,
      proactiveEmailRunner: async (action, params) => {
        if (action === "read") {
          assert.equal(params["peek"], true, "监控取正文必须 peek");
          return { ok: true, body: original };
        }
        return {
          ok: true,
          messages: mode === "baseline" ? [] : [{ uid: "11", subject: "周会", from: "b@x.com", date: "Mon" }],
        };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    await new Promise((r) => setTimeout(r, 100));
    mode = "new";
    await new Promise((r) => setTimeout(r, 1300));
    const rows = queryEvents(handle.db, { type: SOURCE_EVENT_TYPE });
    assert.equal(rows.length, 1);
    const payload = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    const bodyHash = String(payload["bodyHash"]);
    const artifact = getArtifact(handle.db, bodyHash);
    assert.equal(artifact.found, true);
    assert.equal(artifact.found ? artifact.content : "", original, "原文必须进 artifacts，不是标题拼接");
  } finally {
    h.cleanup();
  }
});

test("主动值班：agenda 触发器产生带 source_event_id 的 agenda 任务", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    proactive: { enabled: true, poll_interval_ms: 1000, agenda: { enabled: true } },
  });
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([{
    id: "trg_agenda", name: "agenda mail", type: "email", enabled: true,
    condition: {}, taskTemplate: "", cooldownSec: 0,
    created_at: new Date().toISOString(), agenda: { enabled: true },
  }]), "utf8");
  let mode: "baseline" | "new" = "baseline";
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0,
      proactiveEmailRunner: async (action) => {
        if (action === "read") return { ok: true, body: "周会正文" };
        return {
          ok: true,
          messages: mode === "baseline" ? [] : [{ uid: "9", subject: "周会", from: "b@x.com", date: "Mon" }],
        };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    await new Promise((r) => setTimeout(r, 100));
    mode = "new";
    await new Promise((r) => setTimeout(r, 1300));
    const tasks = listTasks(handle.db);
    const agenda = tasks.find((t) => (JSON.parse(t.declared_json || "{}") as Record<string, unknown>)["kind"] === "agenda");
    assert.ok(agenda, "应建出 agenda 任务");
    const declared = JSON.parse(agenda!.declared_json) as Record<string, unknown>;
    assert.match(String(declared["source_event_id"]), /^sev_/);
    assert.equal(declared["proposal_id"], "");
  } finally {
    h.cleanup();
  }
});

test("主动值班：同一 sourceKey 多封不同事件都建任务，onTrigger 不走全局守卫", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    proactive: { enabled: true, poll_interval_ms: 1000, agenda: { enabled: true } },
  });
  writeFileSync(join(h.dotDir, "triggers.json"), JSON.stringify([{
    id: "trg_multi", name: "agenda mail", type: "email", enabled: true,
    condition: {}, taskTemplate: "", cooldownSec: 0,
    created_at: new Date().toISOString(), agenda: { enabled: true },
  }]), "utf8");
  let mails: Array<{ uid: string; subject: string; from: string; date: string }> = [];
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0,
      proactiveEmailRunner: async (action) => {
        if (action === "read") return { ok: true, body: "周会正文" };
        return { ok: true, messages: mails };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    await new Promise((r) => setTimeout(r, 100)); // 基线
    mails = [
      { uid: "21", subject: "周会一", from: "b@x.com", date: "Mon" },
      { uid: "22", subject: "周会二", from: "b@x.com", date: "Tue" },
    ];
    await new Promise((r) => setTimeout(r, 1300));
    const tasks = listTasks(handle.db);
    const agenda = tasks.filter((t) => (JSON.parse(t.declared_json || "{}") as Record<string, unknown>)["kind"] === "agenda");
    assert.equal(agenda.length, 2, "同一 sourceKey 的两封不同邮件都应建来源任务");
    const sources = queryEvents(handle.db, { type: SOURCE_EVENT_TYPE });
    assert.equal(sources.length, 2);
  } finally {
    h.cleanup();
  }
});

test("生产接线：agenda 飞书手包装透传 HandOutcome.approvalId", () => {
  const source = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");
  const runCall = source.match(/const out = await agendaFeishuHand!\.run\(\{[\s\S]*?\n\s*\}\);\s*\n\s*return \{[^\n]*\};/);
  assert.ok(runCall, "找不到 agenda feishu 手调用包装");
  const returned = runCall![0].split("return")[1] ?? "";
  assert.match(returned, /approvalId:\s*out\.approvalId/, "HandOutcome.approvalId 必须透传给 agenda handler");
});

test("某一件工具注册抛错：插件照样加载，钩子与桥路由都在", () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const practiceRoot = join(h.dir, "练习");
    mkdirSync(practiceRoot, { recursive: true });
    writeDotConfig(h, { practice: { root: practiceRoot } });

    // 模拟「宿主这次不让注册工具」：六件工具全挂，但插件本身不能跟着掉线。
    h.api.registerTool = () => {
      throw new Error("宿主这次不让注册工具");
    };
    const handle = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = handle.db;
    h.stop = handle.stop;

    assert.ok(existsSync(join(h.dotDir, "ledger", "dot.db")), "账本还是要开起来");
    assert.equal(h.tools.length, 0);
    assert.ok(h.logs.some((l) => l.includes("注册失败")), "每件工具各记一条 warn");
    const hookNames = h.hooks.flatMap((x) => (Array.isArray(x.events) ? x.events : [x.events]));
    for (const name of ["before_tool_call", "after_tool_call", "before_prompt_build", "gateway_start"]) {
      assert.ok(hookNames.includes(name), `缺 ${name}`);
    }
    assert.equal(h.routes[0]?.path, BRIDGE_ROUTE_BASE, "桥路由照挂");
  } finally {
    h.cleanup();
  }
});

test("A.7 断言不过：抛错且不创建账本文件、不写心跳", () => {
  const h = makeHarness({ tasks: { enabled: true } });
  try {
    assert.throws(
      () => registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 }),
      (err: unknown) => err instanceof StartupAssertionError,
    );
    assert.equal(existsSync(join(h.dotDir, "ledger", "dot.db")), false);
    assert.equal(existsSync(join(h.dotDir, "state", "dot-core.heartbeat")), false, "断言不过不写心跳");
    assert.equal(h.tools.length, 0);
  } finally {
    h.cleanup();
  }
});

test("A.7 断言不过：compaction 不是 safeguard 也拦", () => {
  const h = makeHarness({ agents: { defaults: { compaction: { mode: "default" } } } });
  try {
    assert.throws(
      () => registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 }),
      (err: unknown) => err instanceof StartupAssertionError && (err as StartupAssertionError).checks.includes("compaction_safeguard"),
    );
    assert.equal(existsSync(join(h.dotDir, "ledger", "dot.db")), false);
  } finally {
    h.cleanup();
  }
});

test("清单与 package.json 的 id/版本对得上，默认导出可被 allbot 直接调", () => {
  const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8")) as {
    name: string;
    version: string;
    main: string;
    allbot?: { extensions?: string[] };
  };
  assert.equal(pkg.name, "dot-core");
  assert.equal(pkg.main, "./index.ts");
  assert.deepEqual(pkg.allbot?.extensions, ["./index.ts"]);
  assert.equal(pkg.version, PLUGIN_VERSION);
  assert.equal(plugin.id, PLUGIN_ID);
  assert.equal(plugin.version, PLUGIN_VERSION);
  assert.equal(typeof plugin.register, "function");
  assert.equal((plugin.configSchema as { type?: string }).type, "object");
});

test("同一进程装两份 dot-core：第二份不跑恢复协议，stop 后主份能交出去", () => {
  const h = makeHarness(BASE_ALLBOT);
  const h2 = makeHarness(BASE_ALLBOT);
  try {
    // 两份指向同一个账本：模拟网关 [gateway] 与 [plugins] 各加载一次（两个 jiti 副本）。
    const first = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    const second = registerDotCore(h2.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = first.db;
    h.stop = first.stop;

    assert.ok(
      h2.logs.some((l) => l.includes("同一进程里已经有一份 dot-core")),
      `第二份应该知道自己是副份：${h2.logs.join("\n")}`,
    );
    assert.ok(
      !h2.logs.some((l) => l.includes("恢复协议已在加载时执行")),
      "副份不该跑恢复协议",
    );
    assert.ok(
      h.logs.some((l) => l.includes("恢复协议已在加载时执行")),
      "主份照常跑恢复协议",
    );

    // 副份的账本照样能读（手和路由要用），只是常驻工作归主份。
    const row = second.db.prepare("select count(*) n from tasks").get() as { n: number };
    assert.equal(row.n, 0);

    // 主份停掉后让出所有权：再起一份仍然是主份（测试里「同一个账本反复起」靠这条）。
    second.stop();
    first.stop();
    h.stop = null;
    const third = registerDotCore(h2.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    assert.ok(
      h2.logs.filter((l) => l.includes("恢复协议已在加载时执行")).length >= 1,
      "主份让出后，新起的一份要能跑恢复协议",
    );
    third.stop();
  } finally {
    h.cleanup();
    h2.cleanup();
  }
});

test("僵尸工人行：加载时全清，钩子里只清半小时没心跳的（别误杀本进程的工人）", () => {
  const h = makeHarness(BASE_ALLBOT);
  try {
    const first = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = first.db;
    const taskId = createTask(first.db, { intent: "跑一条任务", source: "test", state: "running" }).id;
    const insertWorker = (id: string, at: string) =>
      first.db
        .prepare(
          "INSERT INTO workers (id, task_id, role, session_key, model, status, run_epoch, last_event_at) VALUES (?, ?, 'worker', ?, 'm', 'running', 0, ?)",
        )
        .run(id, taskId, `task:${taskId}`, at);

    // 钩子那次：刚心跳过的工人（本进程的）不能被清掉
    insertWorker("w_fresh", new Date().toISOString());
    const hook = hookFor(h, "gateway_start");
    hook.handler({}, {});
    const fresh = first.db.prepare("SELECT status FROM workers WHERE id = 'w_fresh'").get() as { status: string };
    assert.equal(fresh.status, "running", "钩子里不许清还活着的工人");

    // 加载那次：这个进程一步活都还没派，账上所有 running 都是上一进程留下的
    insertWorker("w_stale", new Date(Date.now() - 5 * 60 * 1000).toISOString());
    first.stop();
    h.stop = null;
    const second = registerDotCore(h.api, { home: h.dir, dotDir: h.dotDir, heartbeatIntervalMs: 0 });
    h.db = second.db;
    h.stop = second.stop;
    const rows = second.db.prepare("SELECT id, status FROM workers ORDER BY id").all() as Array<{ id: string; status: string }>;
    assert.deepEqual(
      rows.map((r) => `${r.id}=${r.status}`),
      ["w_fresh=lost", "w_stale=lost"],
      "加载时要把所有 running 工人行标成 lost（包括 5 分钟前那条）",
    );
  } finally {
    h.cleanup();
  }
});

test("工作巡检采集器：无新增（来源没配/没新增）不建任务不推送，写下来源健康状态", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    wecom: { enabled: false },
    proactive: { enabled: true, poll_interval_ms: 600000 },
  });
  writeFileSync(
    join(h.dotDir, "todo-rules.json"),
    JSON.stringify({
      ignoreConversations: [{ source: "wecom", nameContains: "5.245" }],
      explicitOnlyTopics: [{ keywords: ["舆情监测"] }],
      alwaysRemindTopics: [{ keywords: ["党支部"] }],
    }),
    "utf8",
  );
  writeFileSync(
    join(h.dotDir, "triggers.json"),
    JSON.stringify([
      {
        id: "trg_test_patrol",
        name: "企微+邮箱工作巡检",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 10, collector: "work_monitor", workspace: practiceRoot },
        taskTemplate: "企微+邮箱工作巡检：看有没有新活",
        cooldownSec: 0,
        created_at: new Date().toISOString(),
      },
    ]),
    "utf8",
  );
  // 采集器的邮箱读取默认直读本机 home 的 email.json；测试注入 reader 按「未配置邮箱」返回，不碰真实邮箱。
  writePendingDigestState(h);
  const stateFile = join(h.dotDir, "state", "collector-trg_test_patrol.json");
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir,
      dotDir: h.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async () => ({ ok: true, messages: [] }),
      collectorEmailReader: async () => ({ ok: true, attempted: false, notConfigured: true, emails: [], failureDetail: "" }),
    });
    h.db = handle.db;
    h.stop = handle.stop;
    const deadline = Date.now() + 2000;
    while (!existsSync(stateFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rows = listTasks(handle.db).filter((t) => t.source === "proactive");
    assert.equal(rows.length, 0, "采集阶段没有新增就不建巡检任务、不推送");
    assert.ok(existsSync(stateFile), "采集状态文件（游标+来源健康）要写出");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { sourceHealth?: { failures?: Record<string, number> } };
    assert.deepEqual(state.sourceHealth?.failures ?? {}, {});
  } finally {
    h.cleanup();
  }
});

test("工作巡检采集器：邮箱读取走注入的 collectorEmailReader，失败进来源健康状态", async () => {
  const h = makeHarness(BASE_ALLBOT);
  const practiceRoot = join(h.dir, "练习");
  mkdirSync(practiceRoot, { recursive: true });
  writeDotConfig(h, {
    practice: { root: practiceRoot },
    wecom: { enabled: false },
    proactive: { enabled: true, poll_interval_ms: 600000 },
  });
  writeFileSync(
    join(h.dotDir, "triggers.json"),
    JSON.stringify([
      {
        id: "trg_test_patrol_injected",
        name: "企微+邮箱工作巡检",
        type: "schedule",
        enabled: true,
        condition: { everyMinutes: 10, collector: "work_monitor", workspace: practiceRoot },
        taskTemplate: "企微+邮箱工作巡检：看有没有新活",
        cooldownSec: 0,
        created_at: new Date().toISOString(),
      },
    ]),
    "utf8",
  );
  writePendingDigestState(h);
  const stateFile = join(h.dotDir, "state", "collector-trg_test_patrol_injected.json");
  let readerCalls = 0;
  try {
    const handle = registerDotCore(h.api, {
      home: h.dir,
      dotDir: h.dotDir,
      heartbeatIntervalMs: 0,
      proactiveEmailRunner: async () => ({ ok: true, messages: [] }),
      collectorEmailReader: async () => {
        readerCalls += 1;
        return { ok: false, attempted: true, notConfigured: false, emails: [], failureDetail: "测试注入" };
      },
    });
    h.db = handle.db;
    h.stop = handle.stop;
    const deadline = Date.now() + 2000;
    while (!existsSync(stateFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(readerCalls, 1, "采集器必须调用注入的邮箱 reader");
    assert.ok(existsSync(stateFile), "采集状态文件要写出");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { sourceHealth?: { failures?: Record<string, number> } };
    assert.ok((state.sourceHealth?.failures?.["email"] ?? 0) >= 1, "注入的失败要记进来源健康状态");
    assert.equal(listTasks(handle.db).filter((t) => t.source === "proactive").length, 0, "邮箱失败不建任务");
  } finally {
    h.cleanup();
  }
});
