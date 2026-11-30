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

/**
 * 契约任务的默认硬规矩（2026-11-30 真机总结）。
 *
 * 这批 dogfooding 里，凡是任务描述写清「只读必要段落、用 rg/sed、禁用 python -c、
 * 写完即收工」的都干净完成；写宽泛的「整理整个 app.py」就 74 步全在读、
 * 90 万 token 翻船。把这些规矩固化在这里，不用每次靠派活的人记得手打。
 * 只给带契约的任务加——纯问答/纯分析任务不该被逼着写文件。
 */
const CONTRACT_WORK_RULES =
  "做事规矩：只读任务点名的必要段落，不要通读整个文件；用 rg -n 定位、sed -n 看段落、files 的 write 落盘；" +
  "不要用 python -c（它要出请示卡，会把任务卡在等人批）；写完交付物就用一句话收工，不要再反复核对扩大搜索。";

function dispatch(intent, workspace, contract, profile) {
  const effectiveIntent = contract === null ? intent : `${intent}\n${CONTRACT_WORK_RULES}`;
  const declared = { ...(workspace === undefined ? {} : { workspace }) };
  if (contract !== null) declared.contract = contract;
  const task = createTask(db, {
    intent: effectiveIntent,
    declared,
    source: "dispatch-cli",
    state: "queued",
    ...(profile !== undefined ? { profile } : {}),
  });
  console.log(`已创建任务 ${task.id}（queued）：${intent.slice(0, 120)}`);
  if (workspace !== undefined) console.log(`  工作区：${workspace}`);
  if (profile !== undefined) console.log(`  模型档：${profile}`);
  if (contract !== null) {
    console.log(`  契约：${contract.deliverables.length} 个交付物、${contract.constraints.length} 条硬约束——结算时逐项核对，缺一件任务转 paused`);
    for (const d of contract.deliverables) {
      console.log(`    - ${d.path}${d.min_bytes !== undefined ? `（≥${d.min_bytes} 字节）` : ""}${d.content_forbid !== undefined ? `（内容禁匹配 /${d.content_forbid}/）` : ""}`);
    }
  }
  console.log("由常驻派发器领取执行（如果没有常驻进程在跑，先起一个）。");
  return task.id;
}

/**
 * 把用户传的禁词模式收敛到「明确的偷懒标记」，避免误伤正常业务术语。
 * 2026-11-30 真机：`--forbid-content 占位` 把正文里「停牌占位价」「SQL 占位符」
 * 也判成未交付，两个写了 16KB 真内容的任务被误判 paused。
 * 纯裸词、以及「纯裸词用 | 拼成的正则」都收敛（手写最常见的形态）；
 * 混了别的词或带锚点/分组的正则原样尊重。
 */
const VAGUE_FORBID_WORDS = ["占位", "待补", "待填", "TODO", "FIXME"];
const SAFE_FORBID_PATTERN = "TODO|FIXME|待补内容|内容待写|此处省略|略";
function normalizeForbid(raw) {
  if (/[|()[\]{}*+?^$\\]/.test(raw)) {
    const parts = raw.split("|").map((s) => s.trim());
    const allVague = parts.length > 1 && parts.every((p) => VAGUE_FORBID_WORDS.includes(p));
    return allVague ? SAFE_FORBID_PATTERN : raw;
  }
  if (VAGUE_FORBID_WORDS.includes(raw)) return SAFE_FORBID_PATTERN;
  return raw;
}

/**
 * 解析契约参数：--deliverable <相对路径>（可多次）、--min-bytes <n> 与
 * --forbid-content <正则> 只作用于最近一个 --deliverable。
 * 契约写进 declared_json.contract，结算时 settle.ts 会调 checkContract 逐项核对；
 * file 交付物真查磁盘（存在 + 改时间 + 内容字节数 + 禁止模式）。
 */
function parseContractArgs(argv) {
  const deliverables = [];
  const constraints = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--deliverable") {
      const path = argv[++i];
      if (typeof path !== "string" || path.trim() === "") throw new Error("--deliverable 要给相对路径");
      deliverables.push({
        id: `deliverable-${deliverables.length + 1}`,
        description: `文件 ${path.trim()} 已真实写出且内容完整`,
        type: "file",
        path: path.trim(),
        done_when: `文件 ${path.trim()} 存在且内容完整`,
      });
    } else if (a === "--min-bytes") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error("--min-bytes 要给正整数");
      const last = deliverables[deliverables.length - 1];
      if (last === undefined) throw new Error("--min-bytes 要跟在 --deliverable 后面");
      last.min_bytes = Math.floor(n);
    } else if (a === "--forbid-content") {
      const re = argv[++i];
      if (typeof re !== "string" || re.trim() === "") throw new Error("--forbid-content 要给正则");
      const last = deliverables[deliverables.length - 1];
      if (last === undefined) throw new Error("--forbid-content 要跟在 --deliverable 后面");
      last.content_forbid = normalizeForbid(re.trim());
    }
  }
  if (deliverables.length === 0) return null;
  return { version: 1, goal: "", constraints, deliverables };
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

export { parseContractArgs, normalizeForbid, CONTRACT_WORK_RULES };

/** 只在直接执行时跑；被测试 import 时只拿导出的纯函数。 */
const invokedDirectly = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return true;
  }
})();

if (invokedDirectly) {
  const argv = process.argv.slice(2);
  const mode = argv[0] === "dispatch" ? "dispatch" : "serve";
  if (mode === "dispatch") {
    const intent = argv[1];
    if (intent === undefined || intent.trim() === "") {
      console.error(
        '用法：run-dispatcher.mjs dispatch "要做的事" [--workspace D:/某目录] ' +
          "[--deliverable docs/x.md] [--min-bytes 800] [--forbid-content 待补]",
      );
      process.exit(2);
    }
    const workspaceIndex = argv.indexOf("--workspace");
    const workspace = workspaceIndex >= 0 ? resolve(argv[workspaceIndex + 1]) : undefined;
    if (workspace !== undefined && !existsSync(workspace)) {
      console.error(`工作区不存在：${workspace}`);
      process.exit(2);
    }
    // --profile cheap|balanced|strong：账本早就有档位字段，工人按档挑模型
    //（PROFILE_MODELS.strong = glm-5.3-flash）。内容写作类任务用 strong。
    let profile;
    const profileIndex = argv.indexOf("--profile");
    if (profileIndex >= 0) {
      profile = String(argv[profileIndex + 1] ?? "").trim();
      if (!["cheap", "balanced", "strong"].includes(profile)) {
        console.error(`--profile 只认 cheap / balanced / strong，收到：${profile}`);
        process.exit(2);
      }
    }
    let contract = null;
    try {
      contract = parseContractArgs(argv.slice(2));
    } catch (err) {
      console.error(`契约参数有误：${err.message}`);
      process.exit(2);
    }
    if (contract !== null) contract.goal = intent.trim().slice(0, 160);
    dispatch(intent.trim(), workspace, contract, profile);
  } else {
    serve();
  }
}
