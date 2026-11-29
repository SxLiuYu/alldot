#!/usr/bin/env node
/**
 * build/tools/run-dispatcher.mjs —— 独立派发器：没有 allbot 网关宿主时也能跑真实任务。
 *
 * 网关里的派发链路是：Dispatcher（领任务）→ 本机工人（模型循环 + 六档闸门 + 账本）。
 * 这两条都不依赖网关本体——这里按 index.ts 的本机降级路径（S22 同构）原样接线：
 *   openLedger(~/.allbot/dot/ledger/dot.db) → Dispatcher{runtime: 本机工人} → start()
 *
 * 用法：
 *   node build/tools/run-dispatcher.mjs                     # 常驻派发（Ctrl+C 停）
 *   node build/tools/run-dispatcher.mjs dispatch "整理 D:/x 的文件" --workspace D:/x
 *       # 创建一条 queued 任务后退出；由常驻进程领取执行
 *
 * 真实任务里的动作仍然过六档闸门（判档在 dot-core），写动作先快照、全部记账。
 * 审批卡（第 4 档）没有桥可推时会停在 awaiting_approval——派任务时尽量把范围
 * 声明清楚（--workspace），让写动作落在档 2。
 */

import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const { openLedger } = await import("../dot-core/src/ledger/db.ts");
const { migrate } = await import("../dot-core/src/ledger/schema.ts");
const {
  createTask,
  getTask,
  recordSpend,
} = await import("../dot-core/src/ledger/index.ts");
const { Dispatcher } = await import("../dot-core/src/dispatch/index.ts");
const { createLocalWorkerRuntime } = await import("../dot-core/src/dispatch/local-worker.ts");
const { defaultConfig, loadConfig } = await import("../dot-core/src/config.ts");
const { IdentityTable } = await import("../dot-core/src/hands/identity.ts");
const { skillIndexPath } = await import("../dot-core/src/skills/index.ts");
const { createLiveAutoApproveMaxTier } = await import("../dot-core/src/runtime/live-config.ts");
// 注意：FILES_TOOL_DESCRIPTION/PARAMETERS 定义在 hands/hand-tool.ts，
// hands/index.ts 不再导出它们——从定义处导入，否则解构出 undefined，
// 模型看到的 files 工具声明是残缺的（dogfooding 2026-11-29 真机定位）。
const { FILES_TOOL_NAME, FILES_TOOL_DESCRIPTION, FILES_TOOL_PARAMETERS } = await import("../dot-core/src/hands/hand-tool.ts");
const { EXEC_TOOL_NAME, EXEC_TOOL_DESCRIPTION, EXEC_TOOL_PARAMETERS } = await import("../dot-core/src/hands/exec.ts");
const { runFilesHand } = await import("../dot-core/src/hands/files.ts");
const { runExecHand } = await import("../dot-core/src/hands/exec.ts");

const dotDir = join(homedir(), ".allbot", "dot");
const ledgerDir = join(dotDir, "ledger");
const ledgerPath = join(ledgerDir, "dot.db");
const snapshotsRoot = join(dotDir, "snapshots");
mkdirSync(ledgerDir, { recursive: true });
mkdirSync(snapshotsRoot, { recursive: true });

const log = (level, message) => console.log(`[${new Date().toISOString()}] [${level}] ${message}`);

if (!existsSync(ledgerPath)) {
  console.log(`账本不存在，新建：${ledgerPath}`);
}
const db = openLedger(ledgerPath);
const migrateResult = migrate(db);
if (migrateResult.applied.length > 0) log("info", `账本迁移：${migrateResult.applied.join("、")}`);

const configPath = join(dotDir, "config.json");
const config = existsSync(configPath) ? loadConfig(configPath) : defaultConfig();
const liveAutoApprove = createLiveAutoApproveMaxTier(configPath, config.approvals.auto_approve_max_tier);

const identity = new IdentityTable();
const handDeps = {
  db,
  config,
  identity,
  snapshotsRoot,
  logger: log,
  liveSettings: { autoApproveMaxTier: liveAutoApprove },
};

const handTools = [
  {
    name: FILES_TOOL_NAME,
    description: FILES_TOOL_DESCRIPTION,
    parameters: FILES_TOOL_PARAMETERS,
    run: (req) => runFilesHand(handDeps, req),
  },
  {
    name: EXEC_TOOL_NAME,
    description: EXEC_TOOL_DESCRIPTION,
    parameters: EXEC_TOOL_PARAMETERS,
    run: (req) => runExecHand(handDeps, req),
  },
];

const subagent = createLocalWorkerRuntime({
  db,
  config,
  logger: log,
  handDeps: { judge: undefined, snapshotsRoot, identity, liveSettings: { autoApproveMaxTier: liveAutoApprove } },
  extraHands: handTools,
  enableRecall: true,
  skillIndexPath: skillIndexPath(dotDir),
  onUsage: (input) => {
    try {
      recordSpend(db, {
        task_id: input.taskId,
        model: input.model,
        input_tokens: input.usage.input_tokens,
        output_tokens: input.usage.output_tokens,
      });
    } catch (err) {
      log("warn", `任务 ${input.taskId} 用量记账失败：${err.message}`);
    }
  },
});

function dispatch(intent, workspace) {
  const declared = workspace === undefined ? {} : { workspace };
  const task = createTask(db, { intent, declared, source: "dispatch-cli", state: "queued" });
  console.log(`已创建任务 ${task.id}（queued）：${intent.slice(0, 120)}`);
  if (workspace !== undefined) console.log(`  工作区：${workspace}`);
  console.log("由常驻派发器领取执行（如果没有常驻进程在跑，先起一个）。");
  return task.id;
}

function serve() {
  const dispatch = new Dispatcher({
    db,
    config,
    runtime: { subagent },
    logger: log,
    lockKey: ledgerPath,
  });
  dispatch.start();
  // 网关环境里进程有别的句柄撑着；独立运行必须自己保活，否则事件循环排空就退出。
  const keepAlive = setInterval(() => {}, 3_600_000);
  void keepAlive;
  log("info", `派发器已启动（ledger=${ledgerPath}）。Ctrl+C 停止。`);
  const stop = () => {
    log("info", "收到退出信号，停止派发器");
    dispatch.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const argv = process.argv.slice(2);
const mode = argv[0] === "dispatch" ? "dispatch" : "serve";
if (mode === "dispatch") {
  const intent = argv[1];
  if (intent === undefined || intent.trim() === "") {
    console.error('用法：run-dispatcher.mjs dispatch "要做的事" [--workspace D:/某目录]');
    process.exit(2);
  }
  const workspaceIndex = argv.indexOf("--workspace");
  const workspace = workspaceIndex >= 0 ? resolve(argv[workspaceIndex + 1]) : undefined;
  if (workspace !== undefined && !existsSync(workspace)) {
    console.error(`工作区不存在：${workspace}`);
    process.exit(2);
  }
  dispatch(intent.trim(), workspace);
} else {
  serve();
}
