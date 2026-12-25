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
 *       # 创建一条 queued 任务后退出；要有常驻派发器在跑，否则明确报错
 *   node build/tools/run-dispatcher.mjs dispatch "整理 D:/x 的文件" --workspace D:/x --wait [--json]
 *       # 隔离 home + 临时账本 + 本进程内派发器，等到终态再退出；--json 输出机器可读
 *
 * --wait 的隔离口径（2026-12-08 复核 blocker 2）：进程里把 USERPROFILE/HOME 指到临时目录，
 * 账本、memory.jsonl、memory-timings.json、profile.json 等所有 homedir() 派生写入都落临时目录；
 * 只把模型池配置 ~/.allbot/allbot.json 和 dot 的 config.json 只读复制/读取到临时侧，
 * 让工人能拿到 key，同时绝不写真 ~/.allbot 下的账本或记忆。
 *
 * 真实任务里的动作仍然过六档闸门（判档在 dot-core），写动作先快照、全部记账。
 * 审批卡（第 4 档）没有桥可推时会停在 awaiting_approval——派任务时尽量把范围
 * 声明清楚（--workspace），让写动作落在档 2。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

// 这些模块本身只定义函数/类；真账本、真 memory 的初始化全部推迟到 invokedDirectly
// 的对应分支，import 本文件做单测时不会碰 ~/.allbot（2026-12-08 复核 blocker 2）。
const { openLedger } = await import("../dot-core/src/ledger/db.ts");
const { migrate } = await import("../dot-core/src/ledger/schema.ts");
const {
  claimDispatcherLock,
  clearOwnedDispatcherLock,
  defaultIsAlive,
  readDispatcherLock,
  residentDispatcherOfLock,
} = await import("../dot-core/src/runtime/dispatcher-lock.ts");
const {
  createTask,
  getTask,
  queryEvents,
  recordSpend,
} = await import("../dot-core/src/ledger/index.ts");
const { Dispatcher } = await import("../dot-core/src/dispatch/index.ts");
const { createLocalWorkerRuntime, readPoolEndpoint } = await import("../dot-core/src/dispatch/local-worker.ts");
const { defaultConfig, loadConfig } = await import("../dot-core/src/config.ts");
const { IdentityTable } = await import("../dot-core/src/hands/identity.ts");
const { skillIndexPath } = await import("../dot-core/src/skills/index.ts");
const { createLiveAutoApproveMaxTier } = await import("../dot-core/src/runtime/live-config.ts");
// 注意：FILES_TOOL_DESCRIPTION/PARAMETERS 定义在 hands/hand-tool.ts，
// hands/index.ts 不再导出它们——从定义处导入，否则解构出 undefined，
// 模型看到的 files 工具声明是残缺的（dogfooding 2026-11-29 真机定位）。
const { FILES_TOOL_NAME, FILES_TOOL_DESCRIPTION, FILES_TOOL_PARAMETERS } = await import("../dot-core/src/hands/hand-tool.ts");
const { EXEC_TOOL_NAME, EXEC_TOOL_DESCRIPTION, EXEC_TOOL_PARAMETERS } = await import("../dot-core/src/hands/exec.ts");
const { runFilesHand, workspaceGateRefusal } = await import("../dot-core/src/hands/files.ts");
const { runExecHand } = await import("../dot-core/src/hands/exec.ts");

const log = (level, message) => console.log(`[${new Date().toISOString()}] [${level}] ${message}`);

/**
 * 工人的共用装配（serve 与 --wait 都走这一条，杜绝两条路径 liveSettings 形状不一致）。
 * complete 只在 --wait 的单测里注入假模型；线上不传，用本机模型池。
 */
function buildRuntime({ db, config, dotDir, snapshotsRoot, logger, liveSettings, identity, complete, poolEndpoint }) {
  const id = identity ?? new IdentityTable();
  const handDeps = { db, config, identity: id, snapshotsRoot, logger, liveSettings };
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
  const subagentDeps = { judge: undefined, snapshotsRoot, identity: id, liveSettings };
  const subagent = createLocalWorkerRuntime({
    db,
    config,
    logger,
    handDeps: subagentDeps,
    extraHands: handTools,
    enableRecall: true,
    skillIndexPath: skillIndexPath(dotDir),
    // key 走内存注入（价值 blocking 3）：临时 home 里不再放 allbot.json 副本。
    ...(poolEndpoint === undefined ? {} : { poolEndpoint }),
    onUsage: (input) => {
      try {
        recordSpend(db, {
          task_id: input.taskId,
          model: input.model,
          input_tokens: input.usage.input_tokens,
          output_tokens: input.usage.output_tokens,
        });
      } catch (err) {
        logger("warn", `任务 ${input.taskId} 用量记账失败：${err.message}`);
      }
    },
    ...(complete === undefined ? {} : { complete }),
  });
  return { handDeps, handTools, subagent, subagentDeps };
}

/** 真账本只在 serve / 不带 --wait 的 dispatch 分支里初始化；import 时不执行。 */
function initRealRuntime() {
  const realHome = homedir();
  const dotDir = join(realHome, ".allbot", "dot");
  const ledgerDir = join(dotDir, "ledger");
  const ledgerPath = join(ledgerDir, "dot.db");
  const snapshotsRoot = join(dotDir, "snapshots");
  mkdirSync(ledgerDir, { recursive: true });
  mkdirSync(snapshotsRoot, { recursive: true });
  if (!existsSync(ledgerPath)) console.log(`账本不存在，新建：${ledgerPath}`);
  const db = openLedger(ledgerPath);
  const migrateResult = migrate(db);
  if (migrateResult.applied.length > 0) log("info", `账本迁移：${migrateResult.applied.join("、")}`);
  const configPath = join(dotDir, "config.json");
  const config = existsSync(configPath) ? loadConfig(configPath) : defaultConfig();
  const liveAutoApprove = createLiveAutoApproveMaxTier(configPath, config.approvals.auto_approve_max_tier);
  const liveSettings = { autoApproveMaxTier: liveAutoApprove, refreshDataClasses: liveAutoApprove.refreshDataClasses };
  return {
    db,
    config,
    dotDir,
    ledgerPath,
    snapshotsRoot,
    lockPath: join(ledgerDir, "dispatcher.lock"),
    ...buildRuntime({ db, config, dotDir, snapshotsRoot, logger: log, liveSettings }),
  };
}

/** 临时账本：建在当前（已隔离的）home 下，由调用方决定何时删。 */
function makeTempLedger() {
  const tmpDir = mkdtempSync(join(homedir(), ".allbot-dispatch-wait-"));
  const path = join(tmpDir, "ledger.db");
  const tempSnapshots = join(tmpDir, "snapshots");
  mkdirSync(tempSnapshots, { recursive: true });
  const db = openLedger(path);
  migrate(db);
  return { db, path, tmpDir, tempSnapshots };
}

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

/** 终态集合：拿到这个就退出轮询。 */
const TERMINAL_STATES = new Set(["done", "failed", "cancelled"]);

/**
 * 从 worker_conclusion 事件取工人结论；取不到返回 null（不编）。
 */
export function conclusionOf(db, taskId) {
  const rows = queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 });
  const last = rows[rows.length - 1];
  if (last === undefined) return null;
  try {
    const payload = JSON.parse(last.payload_json);
    return typeof payload.text === "string" && payload.text.trim() !== "" ? payload.text : null;
  } catch {
    return null;
  }
}

/**
 * @returns {{ ok: boolean; taskId?: string; tempPath?: string; state?: string; reason?: string;
 *            conclusion?: string | null; timedOut?: boolean; error?: string; cleanup?: () => void }}
 */
export async function dispatchAndWait(input) {
  const {
    intent,
    workspace,
    contract,
    profile,
    timeoutSeconds = 600,
    pollMs = 2000,
    onLog,
    complete,
    realHome: realHomeInput,
  } = input;
  const logger = onLog ?? log;

  // 工作区闸：--wait 仍然要过，避免误在不该动的地方写文件。
  const declared = { ...(workspace === undefined ? {} : { workspace }) };
  if (contract !== null) declared.contract = contract;
  const effectiveIntent = contract === null ? intent : `${intent}\n${CONTRACT_WORK_RULES}`;
  const wsRefusal = workspaceGateRefusal(effectiveIntent, declared);
  if (wsRefusal !== null) {
    return { ok: false, error: `workspace 闸拒：${wsRefusal}` };
  }

  // 保存真 home，再把 homedir() 派生的一切写入挪到临时 home。
  const realHome = realHomeInput ?? homedir();
  const tempHome = mkdtempSync(join(tmpdir(), "charlie-wait-home-"));
  const savedUserProfile = process.env.USERPROFILE;
  const savedHome = process.env.HOME;
  process.env.USERPROFILE = tempHome;
  process.env.HOME = tempHome;
  let tempDb = null;
  let cleanedUp = false;
  const cleanup = () => {
    // 幂等：信号处理与正常返回路径都会调，重复调不能把还原做两遍。
    if (cleanedUp) return;
    cleanedUp = true;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    try { tempDb?.close(); } catch { /* 已关就算了 */ }
    try { rmSync(tempHome, { recursive: true, force: true }); } catch { /* 删不掉也别让退出崩 */ }
  };
  // 价值 blocking 3：Ctrl+C / SIGTERM / 未捕获异常时也必须删临时 home——里面有
  // allbot.json（模型 key）副本。只在正常/异常返回路径调 cleanup 的话，进程被打断时
  // key 副本就留在 %TEMP%\charlie-wait-home-* 了。
  const onSignal = (signal) => {
    cleanup();
    // 保留 128+信号码 的约定，让外层知道是被信号打断而不是正常退出。
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const onUncaught = (error) => {
    cleanup();
    console.error(`dispatchAndWait 未捕获异常：${error?.stack ?? error}`);
    process.exit(1);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);
  const unhook = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
  };

  try {
    // 模型 key 不落盘（价值 blocking 3）：真 allbot.json 只在内存里解析成 endpoint 函数，
    // 临时 home 里不再放副本。进程被强杀（Windows 上 Ctrl+C 就是强杀，SIGINT 处理跑不到）
    // 时盘上也找不到 key。判档开关走 dot 的 config.json（不含 key）照旧只读复制。
    const realAllbot = join(realHome, ".allbot", "allbot.json");
    const tempDotDir = join(tempHome, ".allbot");
    mkdirSync(tempDotDir, { recursive: true });
    const poolEndpoint = () => readPoolEndpoint(realAllbot);
    const configPath = join(realHome, ".allbot", "dot", "config.json");
    const config = existsSync(configPath) ? loadConfig(configPath) : defaultConfig();
    // 练习手按 config.practice.root 落盘；--wait 必须把它拨到临时目录，
    // 否则假模型（或真模型的一次 practice write）会写进真实练习文件夹。
    const tempPractice = join(tempHome, "练习");
    mkdirSync(tempPractice, { recursive: true });
    config.practice.root = tempPractice;
    // liveSettings 从临时 config.json 现读档位/数据类，避免误读真配置路径。
    const tempConfigPath = join(tempHome, ".allbot", "dot", "config.json");
    mkdirSync(dirname(tempConfigPath), { recursive: true });
    writeFileSync(tempConfigPath, JSON.stringify(config, null, 2), "utf8");
    const liveAutoApprove = createLiveAutoApproveMaxTier(
      tempConfigPath,
      config.approvals.auto_approve_max_tier,
    );
    const liveSettings = { autoApproveMaxTier: liveAutoApprove, refreshDataClasses: liveAutoApprove.refreshDataClasses };

    const temp = makeTempLedger();
    tempDb = temp.db;
    const tempLedger = temp.path;
    const { subagent } = buildRuntime({
      db: temp.db,
      config,
      dotDir: join(realHome, ".allbot", "dot"), // 技能索引只读自真目录
      snapshotsRoot: temp.tempSnapshots,
      logger,
      liveSettings,
      complete,
      poolEndpoint,
    });
    const dispatch = new Dispatcher({
      db: temp.db,
      config,
      runtime: { subagent },
      logger,
      lockKey: tempLedger,
    });

    let task;
    try {
      task = createTask(temp.db, {
        intent: effectiveIntent,
        declared,
        source: "dispatch-cli-wait",
        state: "queued",
        ...(profile !== undefined ? { profile } : {}),
      });
    } finally {
      if (!task) temp.db.close();
    }

    dispatch.start();
    const started = Date.now();
    let lastState = "queued";
    let lastReason = undefined;
    try {
      while (Date.now() - started < timeoutSeconds * 1000) {
        const row = getTask(temp.db, task.id);
        if (row) {
          lastState = row.state;
          lastReason = row.state_reason;
          if (TERMINAL_STATES.has(row.state)) break;
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
    } finally {
      dispatch.stop();
    }

    const row = getTask(temp.db, task.id);
    const finalState = row ? row.state : lastState;
    const finalReason = row ? row.state_reason : lastReason;
    const isTerminal = TERMINAL_STATES.has(finalState);
    const ok = finalState === "done";

    // 账本保留到函数返回之后：调用方要读 tempPath / 查结论，默认不删。
    // cleanup() 交给调用方（测试会显式调；CLI 保留路径供人排查）。
    // 信号挂钩在这里摘掉：返回后进程若还活着（测试进程、被 import 的宿主），
    // 不能继续替别人拦 SIGINT/uncaughtException。cleanup 本身幂等，晚点调照样清。
    unhook();
    return {
      ok,
      taskId: task.id,
      tempPath: tempLedger,
      state: finalState,
      reason: finalReason ?? undefined,
      conclusion: conclusionOf(temp.db, task.id),
      timedOut: !isTerminal,
      cleanup,
    };
  } catch (error) {
    unhook();
    cleanup();
    return { ok: false, error: `dispatchAndWait 异常：${error.message}` };
  }
}

/** --json 的机器可读输出：结论与可用账本路径都要在内。 */
export function parseJsonOutput(result) {
  return {
    task_id: result.taskId ?? null,
    state: result.state ?? null,
    ok: result.ok === true,
    timed_out: result.timedOut === true,
    reason: result.reason ?? null,
    conclusion: result.conclusion ?? null,
    error: result.error ?? null,
    temp_ledger: result.tempPath ?? null,
  };
}

/**
 * 常驻派发器检测：serve() 在真账本目录写 dispatcher.lock（含 pid），
 * 用 process.kill(pid, 0) 判活。锁不在或进程已死 → 返回 null，CLI 报错不建任务。
 * 判活逻辑与网关、serve() 共用 runtime/dispatcher-lock.ts；isAlive 可注入便于单测。
 */
export function residentDispatcherOf(
  lockPath,
  isAlive = defaultIsAlive,
  readLock = readDispatcherLock,
) {
  return residentDispatcherOfLock(lockPath, isAlive, readLock);
}

/**
 * serve() 的锁判定（2026-12-09）：已有活派发器（网关或另一个 serve）持锁时，
 * 不许再起第二份安静挂着抢任务——真机上两份派发器日志互相看不见，排查白花半天。
 * 返回 { claimed, holder }：claimed=false 时 serve() 打印原因并直接退出。
 * isAlive 可注入便于单测；判活口径与网关、CLI 共用 dispatcher-lock.ts。
 */
export function claimServeLock(lockPath, opts = {}) {
  const selfPid = opts.selfPid ?? process.pid;
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const claimed = claimDispatcherLock(
    lockPath,
    { pid: selfPid, owner: "serve", ...(opts.ledgerPath === undefined ? {} : { ledgerPath: opts.ledgerPath }) },
    isAlive,
  );
  return { claimed, holder: claimed ? null : residentDispatcherOfLock(lockPath, isAlive) };
}

function dispatch(db, runtime, lockPath, intent, workspace, contract, profile) {
  const effectiveIntent = contract === null ? intent : `${intent}\n${CONTRACT_WORK_RULES}`;
  const declared = { ...(workspace === undefined ? {} : { workspace }) };
  if (contract !== null) declared.contract = contract;
  // 与 brain_task / delegate 同一套 workspace 闸（2026-12-07）：只拦「一看就要动
  // exec/files 手」又认不出工作区的任务，建之前就拒并说清要补什么。
  const wsRefusal = workspaceGateRefusal(effectiveIntent, declared);
  if (wsRefusal !== null) {
    console.error(`拒绝建任务：${wsRefusal}`);
    console.error('提示：加 --workspace D:/某目录，或把路径写进任务原话。');
    return null;
  }
  const resident = residentDispatcherOf(lockPath);
  if (resident === null) {
    console.error("没有常驻派发器在跑：任务建了也没人领取执行。");
    console.error("二选一：");
    console.error("  1) 先起常驻派发器：node build/tools/run-dispatcher.mjs（Ctrl+C 停）");
    console.error('  2) 本次直接等结果：node build/tools/run-dispatcher.mjs dispatch "..." --wait [--json]');
    return null;
  }
  console.log(`常驻派发器在跑（pid=${resident.pid}），任务会被领取。`);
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

function serve(runtime) {
  const { db, config, ledgerPath, lockPath, snapshotsRoot, subagent } = runtime;
  const dispatch = new Dispatcher({
    db,
    config,
    runtime: { subagent },
    logger: log,
    lockKey: ledgerPath,
  });
  // 写锁前按与网关一致口径判活：别的活派发器的锁不覆盖，死锁照常覆盖。
  // 2026-12-09：claim 失败 = 已有别的活派发器（网关或另一个 serve）持锁在跑。
  // 本进程直接退出并打印原因，不许再起一份安静挂着抢任务（真机：网关持锁、
  // pid 2344 的 serve 照样跑，两份派发器日志互相看不见，排查白花半天）。
  const { claimed, holder } = claimServeLock(lockPath, { selfPid: process.pid, ledgerPath });
  if (!claimed) {
    const who = holder === null
      ? "另一个活进程"
      : `pid=${holder.pid}${holder.startedAt ? `（${holder.startedAt} 起）` : ""}`;
    log("error", `已有活的常驻派发器在跑（${who}，lock=${lockPath}）：本进程不重复派发，退出。`);
    log("error", "要接管派发：先停掉上面那个进程（网关持锁时就停网关），再重新启动本命令。");
    process.exit(1);
  }
  dispatch.start();
  // 网关环境里进程有别的句柄撑着；独立运行必须自己保活，否则事件循环排空就退出。
  const keepAlive = setInterval(() => {}, 3_600_000);
  void keepAlive;
  log("info", `派发器已启动（ledger=${ledgerPath}，lock=${lockPath}）。Ctrl+C 停止。`);
  const stop = () => {
    log("info", "收到退出信号，停止派发器");
    dispatch.stop();
    // 只删自己写的锁（owner+pid），网关还在跑时不会把它的锁删掉。
    try { clearOwnedDispatcherLock(lockPath, "serve", process.pid); } catch { /* 删不掉就留着，判活时发现 pid 死了会忽略 */ }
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
          "[--deliverable docs/x.md] [--min-bytes 800] [--forbid-content 待补] [--wait] [--json]",
      );
      process.exit(2);
    }
    const workspaceIndex = argv.indexOf("--workspace");
    const workspace = workspaceIndex >= 0 ? resolve(argv[workspaceIndex + 1]) : undefined;
    if (workspace !== undefined && !existsSync(workspace)) {
      console.error(`工作区不存在：${workspace}`);
      process.exit(2);
    }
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

    const waitIndex = argv.indexOf("--wait");
    const doWait = waitIndex >= 0;
    const jsonIndex = argv.indexOf("--json");
    const doJson = jsonIndex >= 0;

    if (doWait) {
      const timeoutIndex = argv.indexOf("--timeout");
      const timeoutArg = timeoutIndex >= 0 ? argv[timeoutIndex + 1] : undefined;
      const timeoutSeconds = timeoutArg !== undefined ? Math.max(5, Number(timeoutArg)) : 600;

      const result = await dispatchAndWait({
        intent: intent.trim(),
        workspace,
        contract,
        profile,
        timeoutSeconds: Number.isFinite(timeoutSeconds) ? timeoutSeconds : 600,
        onLog: doJson ? () => {} : log,
      });

      if (doJson) {
        const out = parseJsonOutput(result);
        // 字段在 cleanup() 之前算，说的是「即将清理」而不是「已清理」（复核 N2）。
        out.temp_home_will_clean = result.cleanup !== undefined;
        process.stdout.write(JSON.stringify(out) + "\n");
        // 复核 N1（价值）：退出时删临时 home，连带里面的 allbot.json（模型 key）副本。
        result.cleanup?.();
        process.exit(result.ok ? 0 : 1);
      }

      if (result.error) {
        console.error(`任务启动失败：${result.error}`);
        result.cleanup?.();
        process.exit(2);
      }
      console.log(`任务 ${result.taskId} 终态：${result.state}${result.reason ? `（${result.reason}）` : ""}`);
      if (result.conclusion) console.log(`  结论：${result.conclusion}`);
      if (result.timedOut) console.log("  --wait 超时（没走到终态就退出）");
      console.log("  临时账本随临时 home 在退出时清理（含模型 key 副本，不保留路径）");
      result.cleanup?.();
      process.exit(result.ok ? 0 : 1);
    }

    // 不带 --wait：真账本只在走到这里才初始化；没常驻派发器就明确报错，不建孤儿任务。
    const runtime = initRealRuntime();
    const taskId = dispatch(runtime.db, runtime, runtime.lockPath, intent.trim(), workspace, contract, profile);
    process.exit(taskId === null ? 2 : 0);
  } else {
    serve(initRealRuntime());
  }
}
