import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { detectZCode } from "./detect.ts";
import { configHashesEqual, createIsolatedHome, hashConfigRoots } from "./isolation.ts";
import { ZCodeBridge } from "./bridge.ts";
import { buildZCodeRunConfig, hookConfigEffective } from "./runner.ts";
import { createMilestone, createTask, decideApproval, listApprovals, migrate, openLedger, queryEvents, updateMilestone } from "../../ledger/index.ts";
import { ApprovalService } from "../../runtime/approval-service.ts";
import { GovernedExecutor } from "../../runtime/execution.ts";
import { createZCodeForeman } from "../../dispatch/zcode-foreman.ts";
import { createDefaultProbeSandbox } from "./delegation.ts";
// @ts-expect-error phase1 JS harness intentionally has no TypeScript declarations.
import { cleanupAcceptanceRoot, createHarness, ROOT } from "../../../../tools/phase1/checks.mjs";

test("探测不到真 ZCode 时返回 not_installed，且不写用户目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-detect-test-"));
  try {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const before = hashConfigRoots([join(home, ".zcode")]);
    // LOCALAPPDATA 也要指到空目录：探测在 env/内嵌都不在时会回退到标准安装路径
    // （%LOCALAPPDATA%/Programs/ZCode），装了 ZCode 软件的机器上不隔离它，这条永远过不了
    //（2026-11-29 在装机机器上实测复现）。
    const emptyAppData = join(dir, "appdata-empty");
    mkdirSync(emptyAppData, { recursive: true });
    const result = detectZCode({
      env: {
        ...process.env,
        LOCALAPPDATA: emptyAppData,
        ZCODE_CJS: join(dir, "missing.cjs"),
        ZCODE_EXE: join(dir, "missing.exe"),
        ZCODE_BIN: "",
      },
      realHome: home,
      baseDir: join(dir, "probe"),
      // 内嵌引擎位与本机真实安装都不参与这条断言：它只证明「全都不在」时的行为。
      bundledCjs: join(dir, "missing-bundled.cjs"),
    });
    assert.equal(result.available, false);
    assert.equal(result.status, "not_installed");
    assert.equal(configHashesEqual(before, hashConfigRoots([join(home, ".zcode")])), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** 写一个响应 --version 的假引擎，模拟内嵌的 zcode.cjs。 */
function writeFakeEngine(dir: string, version: string): string {
  const bundled = join(dir, "runtime", "zcode", "zcode.cjs");
  mkdirSync(dirname(bundled), { recursive: true });
  writeFileSync(bundled, `if (process.argv.includes("--version")) { console.log("${version}"); process.exit(0); }\n`);
  return bundled;
}

test("内嵌引擎：build/runtime/zcode/zcode.cjs 存在即可用，无需安装 ZCode 软件", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-bundled-test-"));
  try {
    const bundled = writeFakeEngine(dir, "zcode-bundled/0.0.1");
    const result = detectZCode({
      env: { ...process.env, ZCODE_CJS: "", ZCODE_EXE: "", ZCODE_BIN: "", LOCALAPPDATA: join(dir, "no-such-localappdata") },
      realHome: join(dir, "home"),
      baseDir: join(dir, "probe"),
      bundledCjs: bundled,
    });
    assert.equal(result.available, true);
    assert.equal(result.runtime, "node");
    assert.equal(result.zcodeCjs, bundled);
    assert.match(result.version ?? "", /zcode-bundled/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("env 显式指定的引擎优先于内嵌引擎", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-precedence-test-"));
  try {
    const bundled = writeFakeEngine(dir, "zcode-bundled/0.0.1");
    const explicit = join(dir, "explicit.cjs");
    writeFileSync(explicit, `if (process.argv.includes("--version")) { console.log("zcode-explicit/0.0.2"); process.exit(0); }\n`);
    const result = detectZCode({
      env: { ...process.env, ZCODE_CJS: explicit, ZCODE_EXE: "", ZCODE_BIN: "", LOCALAPPDATA: join(dir, "no-such-localappdata") },
      realHome: join(dir, "home"),
      baseDir: join(dir, "probe"),
      bundledCjs: bundled,
    });
    assert.equal(result.available, true);
    assert.equal(result.zcodeCjs, explicit);
    assert.match(result.version ?? "", /zcode-explicit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("隔离 HOME 只读复制凭据，清理后无残留", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-isolation-test-"));
  try {
    const realHome = join(dir, "real-home");
    const credentials = join(realHome, ".zcode", "v2");
    mkdirSync(credentials, { recursive: true });
    writeFileSync(join(credentials, "credentials.json"), '{"token":"fixture"}');
    const before = hashConfigRoots([join(realHome, ".zcode")]);
    const home = createIsolatedHome({ baseDir: join(dir, "runtime"), realHome });
    assert.equal(readFileSync(join(home.home, ".zcode", "v2", "credentials.json"), "utf8"), '{"token":"fixture"}');
    assert.equal(configHashesEqual(before, hashConfigRoots([join(realHome, ".zcode")])), true);
    const isolatedDir = home.dir;
    home.cleanup();
    assert.equal(readFileSync(join(realHome, ".zcode", "v2", "credentials.json"), "utf8"), '{"token":"fixture"}');
    let exists = true;
    try { readFileSync(join(isolatedDir, "home", ".zcode", "v2", "credentials.json")); } catch { exists = false; }
    assert.equal(exists, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fixture ZCode 走完委派、验收与结构化收尾", async () => {
  const h = await createHarness("zcode-unit");
  try {
    const result = await h.manager.delegate(h.contract(), { fixtureScenario: "allow-write", timeoutMs: 10_000 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.path, "zcode");
    assert.ok(result.sessionId);
    assert.ok(result.stepIds.length >= 2);
    assert.equal(h.manager.activeProcessCount, 0);
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("bridge：里程碑 done 后旧 run 写入被 block，finishRun 后旧 token 走既有 401", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-bridge-test-"));
  const db = openLedger(join(dir, "dot.db"));
  let bridge: ZCodeBridge | null = null;
  try {
    migrate(db);
    const taskId = createTask(db, { intent: "bridge guard", state: "running", source: "test", declared: { workspace: dir } }).id;
    const milestoneId = createMilestone(db, { task_id: taskId, seq: 1, title: "写文件", done_when: "写完", state: "active" }).id;
    const executor = new GovernedExecutor(db, {
      snapshotsRoot: join(dir, "snapshots"),
      approvalService: new ApprovalService(db, { inlineWaitMs: 1, pollMs: 1 }),
    });
    bridge = new ZCodeBridge({ db, executor });
    const baseUrl = await bridge.start();
    const registered = bridge.registerRun({
      taskId,
      milestoneId,
      goal: "写文件",
      workspace: dir,
      allowedPaths: ["."],
      doneWhen: ["写完"],
      budget: { tokens: 1000, timeMs: 1000 },
      acceptanceCommands: [],
    }, { runId: "run-guard-test", epoch: 0 });

    const hook = async () => {
      const res = await fetch(`${baseUrl}/hooks`, {
        method: "POST",
        headers: { "content-type": "application/json", ...registered.headers },
        body: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, "x.txt") } }),
      });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };

    // 指针还没变，但里程碑已 done：守卫必须靠状态把旧写入拦住。
    updateMilestone(db, milestoneId, { state: "done" });
    const blocked = await hook();
    assert.equal(blocked.status, 200);
    assert.equal(blocked.body.decision, "block");
    assert.match(String(blocked.body.reason), /里程碑已结束/);

    // finishRun 注销后，同一个 token 落回 handler 原有的 fail-closed 401。
    bridge.finishRun("run-guard-test");
    assert.equal(bridge.isRunFinished("run-guard-test"), true);
    const gone = await hook();
    assert.equal(gone.status, 401);
    assert.equal(gone.body.error, "unauthorized");
    assert.match(String(gone.body.reason), /fail-closed/);
  } finally {
    try { await bridge?.close(); } catch { /* 已关 */ }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner 生成的配置是 ZCode 0.18.3 嵌套钩子 + mcp.servers，扁平钩子判 hook_not_effective", () => {
  const registered = {
    token: "t",
    runId: "r",
    hookUrl: "http://127.0.0.1:1/hooks",
    mcpUrl: "http://127.0.0.1:1/mcp",
    headers: { authorization: "Bearer t" },
  };
  const config = buildZCodeRunConfig(registered, "/tmp/hook.mjs") as unknown as Record<string, unknown>;
  const hooks = config.hooks as { events: Record<string, Array<{ hooks: Array<{ type: string }> }>> };
  assert.equal(hooks.events.PreToolUse?.[0]?.hooks?.[0]?.type, "process");
  assert.equal(hookConfigEffective(config).ok, true);
  const mcp = config.mcp as { servers: Record<string, { type: string }> };
  assert.equal(mcp.servers.alldot?.type, "http");
  assert.equal(config.mcpServers, undefined, "顶层 mcpServers 在 ZCode 0.18.3 不生效");

  const flat = JSON.parse(JSON.stringify(config));
  flat.hooks.events.PreToolUse = [{ type: "process", command: "node", args: [] }];
  const rejected = hookConfigEffective(flat);
  assert.equal(rejected.ok, false);
  assert.match(String(rejected.reason), /hook_not_effective/);
});

test("前置探测正向路径：eventCount>=1、tool_decision 落账，委派成功", async () => {
  const fixtureCli = join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs");
  const h = await createHarness("zcode-probe-positive", {
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [fixtureCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
  });
  try {
    const result = await h.manager.delegate(h.contract(), {
      probe: true,
      probeTimeoutMs: 10_000,
      timeoutMs: 15_000,
    });
    assert.equal(result.ok, true, result.error ?? "");
    const decisions = queryEvents(h.db, { type: "tool_decision", taskId: h.taskId });
    const summary = decisions.map((row) => {
      try { const p = JSON.parse(row.payload_json) as { tier?: number; rule?: string }; return `${p.tier}:${p.rule}`; } catch { return "?"; }
    });
    // fixture harness 声明了 workspace，预检的 node -e 落 2 档（exec_workspace_write）；
    // 施工单第一组验收 2 的 tier=4 是真机探针（无 workspace），需真 ZCode，不在单测范围。
    // 这里钉住确定可验的部分：预检真的写出 tool_decision，且 eventCount>=1 让委派通过。
    const gated = decisions.filter((row) => {
      try { return ((JSON.parse(row.payload_json) as { tier?: number }).tier ?? 0) >= 2; } catch { return false; }
    });
    assert.ok(gated.length >= 1, `预检动作应留下 tool_decision；全部=${summary.join(",")}`);
    // 第 3 轮复核价值 B1/N5：探针任务/步骤/事件全在独立临时账本里，委派结束即销毁。
    // 生产账本里既没有探针任务，也没有探针 external_call_id。
    const probeTasks = h.db.prepare(
      "SELECT id FROM tasks WHERE source = 'zcode-hook-probe' OR id LIKE '%_probe'",
    ).all();
    assert.equal(probeTasks.length, 0, "生产账本不许留下探针任务（含 _probe 后缀）");
    assert.equal(
      decisions.some((row) => row.payload_json.includes(`_probe:fixture-`)),
      false,
      "真任务不该出现探针 external_call_id（..._probe:fixture-call-0）",
    );
    // 预检 run 注销后，真委派有独立的 runId；两者互不串号。
    assert.notEqual(result.runId, undefined);
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("探针任务落在独立临时账本，委派结束即销毁；同 delegationId 重入不撞 UNIQUE（复核 B1/B2）", async () => {
  const fixtureCli = join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs");
  const records: Array<{ probeTaskId: string; probeTaskCount: number; closed: boolean }> = [];
  const h = await createHarness("zcode-probe-sandbox", {
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [fixtureCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
    probeSandbox: async (runId: string) => {
      const real = await createDefaultProbeSandbox(runId);
      const record = { probeTaskId: real.probeTaskId, probeTaskCount: 0, closed: false };
      records.push(record);
      return {
        ...real,
        close: async () => {
          // 关库前先数沙箱里的探针任务，证明探测真的在沙箱里跑了任务。
          record.probeTaskCount = (real.db.prepare(
            "SELECT COUNT(*) AS n FROM tasks WHERE source = 'zcode-hook-probe'",
          ).get() as { n: number }).n;
          await real.close();
          record.closed = true;
        },
      };
    },
  });
  const delegationId = "del_sandbox_reentry_test";
  try {
    // 第一次：corruptConfig 让探测形状自检失败，避免真委派跑完；沙箱仍建任务+里程碑+销毁。
    const first = await h.manager.delegate(h.contract(), {
      probe: true, probeTimeoutMs: 5_000, timeoutMs: 5_000,
      delegationId,
      corruptConfig: (config: unknown) => {
        const c = config as { hooks: { events: Record<string, unknown> } };
        c.hooks.events.PreToolUse = [{ type: "process", command: "node", args: [] }];
      },
    });
    assert.equal(first.hookNotEffective, true);
    assert.equal(records.length, 1, "探测必须建沙箱");
    assert.equal(records[0].closed, true, "探测结束必须销毁沙箱");
    assert.equal(records[0].probeTaskCount, 1, "探针任务必须落在沙箱账本里");

    // 生产账本没有探针任务，也没有探针后缀 id。
    const prodProbeTasks = h.db.prepare(
      "SELECT id FROM tasks WHERE source = 'zcode-hook-probe' OR id LIKE '%_probe'",
    ).all();
    assert.equal(prodProbeTasks.length, 0, "生产账本不许有探针任务");

    // 第二次：同 delegationId + resume:true。旧实现 createTask 固定 id 会抛 UNIQUE；
    // 新实现每次新建沙箱、探针 id 带独立后缀，不该抛。
    const second = await h.manager.delegate(h.contract(), {
      probe: true, probeTimeoutMs: 5_000, timeoutMs: 5_000,
      delegationId, resume: true, prefer: "zcode",
    });
    assert.equal(typeof second.ok, "boolean", "同 delegationId 重入不该抛异常");
    assert.equal(records.length, 2, "第二次探测应建第二个独立沙箱");
    assert.equal(records[1].closed, true, "第二次沙箱也要销毁");
    assert.notEqual(records[1].probeTaskId, records[0].probeTaskId, "两次探针 id 不能相同");
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("前置探测：钩子配置被写坏时 delegate 报 hook_not_effective，不静默跑完", async () => {
  const fixtureCli = join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs");
  const h = await createHarness("zcode-probe-negative", {
    // runtime=node 让 verifyHook 不豁免；命令仍指向离线夹具，保证测试确定性。
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [fixtureCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
  });
  try {
    const result = await h.manager.delegate(h.contract(), {
      probe: true,
      probeTimeoutMs: 5_000,
      timeoutMs: 5_000,
      corruptConfig: (config: unknown) => {
        const c = config as { hooks: { events: Record<string, unknown> } };
        c.hooks.events.PreToolUse = [{ type: "process", command: "node", args: [] }];
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.hookNotEffective, true);
    assert.match(String(result.error), /hook_not_effective/);
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("前置探测：模型零工具调用判 hook_not_effective，工头回 unavailable（施工单验收 3/4，价值 blocking 2）", async () => {
  // 假 CLI 立刻返回结构化收尾、零工具调用：探针 prompt 已指定一个确定的 node -e 动作，
  // eventCount=0 就是钩子链路没通。按 fail-closed 判 hookNotEffective，让工头回 unavailable，
  // 不许在无 alldot 钩子记账/判档下继续真委派。
  const dir = mkdtempSync(join(tmpdir(), "zcode-probe-inconclusive-"));
  const silentCli = join(dir, "silent.mjs");
  writeFileSync(silentCli, [
    'if (process.argv.includes("--version")) { console.log("silent/1.0"); process.exit(0); }',
    'process.stdout.write(JSON.stringify({summary:"no tools",files:[],tests:[],cost:{tokens:0},sessionId:"silent"}));',
  ].join("\n"));
  const h = await createHarness("zcode-probe-inconclusive", {
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [silentCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
  });
  try {
    const result = await h.manager.delegate(h.contract(), {
      probe: true, probeTimeoutMs: 5_000, prefer: "zcode", timeoutMs: 5_000,
    });
    assert.equal(result.ok, false, "零工具调用不能继续真委派");
    assert.equal(result.hookNotEffective, true, "零工具调用必须判 hook_not_effective");
    assert.match(String(result.error), /hook_not_effective/);
    assert.match(String(result.error), /eventCount=0/);
    // 真委派不许在钩子没确认的情况下跑：没有 zcode_stream_event / tool_decision。
    const decisions = queryEvents(h.db, { type: "tool_decision", taskId: h.taskId });
    assert.equal(decisions.length, 0, "钩子没确认时不该有真委派的 tool_decision");
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("前置探测：探针超时判 hook_not_effective（施工单验收 6：超时判 unavailable，不是无限等）", async () => {
  // 假 CLI 挂住不退出：探针必须被 probeTimeoutMs 收住，并判钩子未生效。
  const dir = mkdtempSync(join(tmpdir(), "zcode-probe-timeout-"));
  const hangCli = join(dir, "hang.mjs");
  writeFileSync(hangCli, [
    'if (process.argv.includes("--version")) { console.log("hang/1.0"); process.exit(0); }',
    'setInterval(() => {}, 1000);',
  ].join("\n"));
  const h = await createHarness("zcode-probe-timeout", {
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [hangCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
  });
  try {
    const started = Date.now();
    const result = await h.manager.delegate(h.contract(), {
      probe: true, probeTimeoutMs: 1_500, prefer: "zcode", timeoutMs: 1_500,
    });
    const elapsed = Date.now() - started;
    assert.equal(result.hookNotEffective, true, "超时必须判 hook_not_effective");
    assert.match(String(result.error), /hook_not_effective/);
    assert.match(String(result.error), /超时/);
    // 探针有成本上限：1.5 秒的探针不许把整条委派拖成几十秒。
    assert.ok(elapsed < 20_000, `探针必须有成本上限，实际耗时 ${elapsed}ms`);
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("前置探测：探针工作区是临时目录，模型违背 prompt 写文件也落不到真工作区（价值 blocking 1）", async () => {
  // 探针 prompt 写「不要修改任何文件」，但模型未必照做。探针必须在沙箱工作区跑：
  // 写动作只落临时目录，快照随沙箱销毁，用户真工作区一个字节都不变。
  const fixtureCli = join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs");
  const seen: Array<{ probeWorkspace: string; declaredWorkspace: string }> = [];
  const h = await createHarness("zcode-probe-workspace", {
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [fixtureCli],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
    probeSandbox: async (runId: string) => {
      const real = await createDefaultProbeSandbox(runId);
      seen.push({ probeWorkspace: real.probeWorkspace, declaredWorkspace: h.workspace });
      return real;
    },
  });
  try {
    const before = readdirSync(h.workspace).sort();
    const result = await h.manager.delegate(h.contract(), {
      probe: true, probeTimeoutMs: 10_000, timeoutMs: 15_000,
      corruptConfig: (config: unknown) => {
        const c = config as { hooks: { events: Record<string, unknown> } };
        c.hooks.events.PreToolUse = [{ type: "process", command: "node", args: [] }];
      },
    });
    assert.equal(result.hookNotEffective, true);
    assert.equal(seen.length, 1, "探针必须建沙箱");
    // 探针工作区不是真工作区，也不是它的子目录。
    assert.notEqual(seen[0].probeWorkspace, seen[0].declaredWorkspace, "探针不能在真工作区跑");
    assert.equal(
      seen[0].probeWorkspace.startsWith(seen[0].declaredWorkspace),
      false,
      `探针工作区不能落在真工作区内：${seen[0].probeWorkspace}`,
    );
    assert.match(seen[0].probeWorkspace, /alldot-zcode-probe-/, "探针工作区应在探针临时目录下");
    // 真工作区没被探针动过。
    assert.deepEqual(readdirSync(h.workspace).sort(), before, "探针不许在真工作区留文件");
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("ZCodeForeman.delegate：钩子无效时返回 unavailable 且 reason 含 hook_not_effective", async () => {
  const h = await createHarness("zcode-foreman-probe-negative");
  const foreman = createZCodeForeman({
    db: h.db,
    snapshotsRoot: h.snapshotsRoot,
    runtimeDir: h.runtimeDir,
    hookScript: join(ROOT, "build", "tools", "zcode-hook.mjs"),
    realHome: h.userHome,
    capability: {
      available: true, status: "available", version: "test", runtime: "node",
      command: process.execPath, args: [join(ROOT, "build", "tools", "fixtures", "zcode-fixture.mjs")],
      zcodeCjs: null, zcodeExe: null, reason: "test", probedAt: new Date().toISOString(), attempts: [],
    },
    probeEnabled: true,
    corruptConfig: (config) => {
      const c = config as { hooks: { events: Record<string, unknown> } };
      c.hooks.events.PreToolUse = [{ type: "process", command: "node", args: [] }];
    },
  });
  try {
    const result = await foreman.delegate({
      taskId: h.taskId, milestoneId: h.milestoneId, goal: "probe", workspace: h.workspace,
      allowedPaths: ["."], doneWhen: ["done"], acceptanceCommands: ["node -e 0"], budget: { tokens: 1000, timeMs: 5000 },
    });
    assert.equal(result.status, "unavailable");
    assert.match(String(result.reason), /hook_not_effective/);
  } finally {
    await foreman.close();
    await h.close();
    cleanupAcceptanceRoot();
  }
});

test("验收命令等批准：4 档的 node -e / node --test 在有审批通道时能等到批准，而不是直接判失败", async () => {
  // 实测 node -e 与 node --test 都落 4 档 ask（judge.ts 的 ask_executable_syntax）。
  // 原来 runAcceptance 写 approvalWaitMs: 0 → 立刻拿到「等批准」把委派判 failed，
  // 还在账本留一张孤儿审批单。现在按 config.approvals.inline_wait_ms 的口径等。
  for (const command of ["node -e 0", "node --test accept.mjs"]) {
    const h = await createHarness("zcode-acceptance-wait", { managerApprovalWaitMs: 5_000 });
    try {
      // 委派跑到验收命令那一步时，从旁边把审批单批掉。
      // 审批服务的 request 是异步轮询（pollMs=2），所以旁路用 setInterval 批得进去；
      // 不能用 wait() —— 那是 Atomics.wait 同步阻塞，会把本线程卡死。
      let approvedId: string | null = null;
      const timer = setInterval(() => {
        if (approvedId !== null) return;
        for (const row of listApprovals(h.db, { status: "pending", limit: 50 })) {
          if (row.task_id === h.taskId) {
            decideApproval(h.db, row.id, { decision: "approved", decidedBy: "cli" });
            approvedId = row.id;
            break;
          }
        }
      }, 5);
      let result;
      try {
        result = await h.manager.delegate(h.contract({ acceptanceCommands: [command] }), {
          fixtureScenario: "allow-write",
          timeoutMs: 10_000,
        });
      } finally {
        clearInterval(timer);
      }
      assert.ok(approvedId !== null, `${command}：审批单要真的出现过并被批掉`);
      assert.equal(result.ok, true, `${command}：等到批准后验收命令应通过（${String(result.error ?? "")}）`);
      const open = listApprovals(h.db, { status: "pending", limit: 50 });
      assert.equal(open.length, 0, `${command}：批完不留孤儿审批单`);
    } finally {
      await h.close();
      cleanupAcceptanceRoot();
    }
  }
});
