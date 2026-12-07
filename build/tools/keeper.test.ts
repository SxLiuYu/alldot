/**
 * build/tools/keeper.test.ts —— keeper.ps1 / keeper-install.ps1 / keeper-ledger.mjs /
 * probe-health.mjs 的验收。
 *
 * 跑法：node build/tools/run-tests.mjs --only keeper
 *
 * 测试原则：
 * - keeper 的判定用 -PlanFile 驱动（等价于 B.11 的 --disk-free-mb：只换输入，不碰盘面）。
 * - probe-health.mjs 单独测：纯判定函数直接 import，CLI 用 --disk-free-mb / 连不上的假地址。
 * - keep.json 用桥自己的解析器（build/dot-core/src/bridge/keep.ts）读回来验形状。
 * - 真实副作用只在 mkdtemp 目录里发生；keeper 不删任何文件，测试也据此断言。
 * - 不启动/停止任何服务，不注册计划任务（install 只验 dry-run 输出）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  appendEvent,
  migrate,
  nowIso,
  openLedger,
  verifyChain,
} from "../dot-core/src/ledger/index.ts";
import { parseKeepState } from "../dot-core/src/bridge/keep.ts";
import { classifyBalanceRaw, parseModels, run as runProbe } from "./probe-health.mjs";

const ROOT = resolve(process.cwd());
const TOOLS = join(ROOT, "build", "tools");
const KEEPER = join(TOOLS, "keeper.ps1");
const INSTALL = join(TOOLS, "keeper-install.ps1");
const HELPER = join(TOOLS, "keeper-ledger.mjs");
const PROBE = join(TOOLS, "probe-health.mjs");
const BASE_PLAN = JSON.parse(readFileSync(join(TOOLS, "fixtures", "keeper-base-plan.json"), "utf8"));
const PS = "powershell.exe";

function runPs(args: string[], options: any = {}): any {
  if (process.platform === "win32") return spawnSync(PS, args, options);
  const fileIndex = args.indexOf("-File");
  const script = fileIndex >= 0 ? args[fileIndex + 1] : "";
  const rest = fileIndex >= 0 ? args.slice(fileIndex + 2) : args;
  if (script === KEEPER) {
    return spawnSync(process.execPath, ["--no-warnings", join(TOOLS, "keeper-portable.mjs"), ...rest], options);
  }
  if (script === INSTALL) {
    return spawnSync(process.execPath, ["--no-warnings", join(TOOLS, "keeper-portable.mjs"), "-install", ...rest], options);
  }
  return spawnSync(PS, args, options);
}

function basePlan(overrides: Record<string, any> = {}): any {
  return merge(BASE_PLAN, overrides);
}

function merge(base: any, patch: any): any {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out: any = Array.isArray(base) ? [...base] : { ...base };
  for (const key of Object.keys(patch)) {
    const v = patch[key];
    if (v !== null && typeof v === "object" && !Array.isArray(v) && typeof out[key] === "object" && out[key] !== null) {
      out[key] = merge(out[key], v);
    } else {
      out[key] = v;
    }
  }
  return out;
}

interface RunOpts {
  plan?: any;
  args?: string[];
  ledger?: string;
  noState?: boolean;
  prep?: (dir: string) => void;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  json: any;
  dir: string;
  statePath: string;
  backupDir: string;
  outPath: string;
}

function runKeeper(opts: RunOpts = {}): RunResult {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-test-"));
  const backupDir = join(dir, "backups");
  const statePath = join(dir, "keep.json");
  const outPath = join(dir, "out.json");
  if (opts.prep) opts.prep(dir);

  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", KEEPER];
  if (opts.plan !== undefined) {
    const planPath = join(dir, "plan.json");
    writeFileSync(planPath, JSON.stringify(opts.plan, null, 2), "utf8");
    args.push("-PlanFile", planPath);
  }
  args.push("-StateFile", statePath, "-BackupDir", backupDir, "-JsonOut", outPath);
  if (opts.ledger) args.push("-LedgerDbPath", opts.ledger);
  else args.push("-NoLedger");
  if (opts.noState) args.push("-NoState");
  if (opts.args) args.push(...opts.args);

  const r = runPs(args, { encoding: "utf8", timeout: 120000 });
  assert.equal(r.error, undefined, `启动 powershell 失败：${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `keeper 退出码非 0；stdout=${r.stdout}\nstderr=${r.stderr}`);
  const json = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null;
  assert.ok(json, "keeper 没写出 -JsonOut 文件");
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    json,
    dir,
    statePath,
    backupDir,
    outPath,
  };
}

function row(json: any, id: string): any {
  const found = json.rows.find((r: any) => r.id === id);
  assert.ok(found, `没有 ${id} 这一行；实际有 ${json.rows.map((r: any) => r.id).join(",")}`);
  return found;
}

function actionIds(json: any): string[] {
  return json.actions.map((a: any) => a.id);
}

function makeLedger(dir: string, withReport = true): string {
  const path = join(dir, "ledger", "dot.db");
  const db = openLedger(path);
  migrate(db);
  if (withReport) {
    appendEvent(db, { type: "recovery_report", payload: { startedAt: nowIso(), orphans: [], tasksAwaitingHuman: [] } });
  }
  db.close();
  return path;
}

function countEvents(path: string): number {
  const db = openLedger(path, { readOnly: true });
  try {
    return Number((db.prepare("SELECT count(*) AS c FROM events").get() as any).c);
  } finally {
    db.close();
  }
}

const BACKUP_NAMES = Array.from({ length: 20 }, (_, i) => `dot-202611${String(1 + i).padStart(2, "0")}.db`);

function seedBackups(dir: string, names: string[] = BACKUP_NAMES): void {
  const d = join(dir, "backups");
  mkdirSync(d, { recursive: true });
  for (const n of names) writeFileSync(join(d, n), "x", "utf8");
}

// ---------------------------------------------------------------------------
// 判定：全绿
// ---------------------------------------------------------------------------

test("全绿：健康场景没有任何动作，账本通道读到恢复报告", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const ledger = makeLedger(dir);
  const r = runKeeper({ plan: basePlan(), ledger });
  assert.equal(r.json.overall, "green");
  assert.deepEqual(actionIds(r.json), []);
  assert.equal(row(r.json, "ledger").state, "green");
  assert.ok(r.json.ledger.recoveryReport, "账本里的恢复报告应被读出来");
  assert.equal(r.json.dryRun, true, "默认必须是 dry-run");
});

test("plan 缺字段不崩：只输出能判断的行，退出码 0", () => {
  const r = runKeeper({ plan: { now: "2026-11-24T22:00:00Z" }, noState: true });
  assert.ok(r.json.rows.length >= 5);
  assert.equal(r.json.overall, "red", "缺 dot-core 状态时应报红而不是假绿");
});

test("plan 文件坏掉：退出码 2（计划任务的「失败自动重启」看它）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-test-"));
  const planPath = join(dir, "plan.json");
  writeFileSync(planPath, "{ 这不是 JSON", "utf8");
  const r = runPs(
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      KEEPER,
      "-PlanFile",
      planPath,
      "-StateFile",
      join(dir, "keep.json"),
      "-NoState",
      "-NoLedger",
    ],
    { encoding: "utf8", timeout: 60000 },
  );
  assert.equal(r.status, 2, `坏 plan 应退 2；stdout=${r.stdout}\nstderr=${r.stderr}`);
});

// ---------------------------------------------------------------------------
// 3065：只报红不代拉
// ---------------------------------------------------------------------------

test("3065 挂了：报红 + 给人一句话动作，绝不出现代拉动作", () => {
  const plan = basePlan({ probes: { modelPool: { ok: false, status: 0, error: "connection refused" } } });
  const r = runKeeper({ plan });
  assert.equal(row(r.json, "modelPool").state, "red");
  assert.match(row(r.json, "modelPool").action, /Agent2API 程序/);
  assert.equal(r.json.overall, "red");
  assert.ok(!actionIds(r.json).some((id: string) => /model|pool|3065|agent2api/i.test(id)));
});

// ---------------------------------------------------------------------------
// 18789 + dot-core：fail-closed 与起停退避
// ---------------------------------------------------------------------------

test("dot-core 未加载（有心跳过期证据）且网关在：停网关", () => {
  const plan = basePlan({
    probes: { dotCore: { loaded: false, known: true, source: "heartbeat-stale", detail: "心跳文件 900s 前，超过 600s" } },
  });
  const r = runKeeper({ plan });
  assert.equal(row(r.json, "dotCore").state, "red");
  assert.match(row(r.json, "dotCore").detail, /裸奔/);
  const stop = r.json.actions.find((a: any) => a.id === "stop_gateway");
  assert.ok(stop, "dot-core 未加载时必须出现 stop_gateway");
  assert.equal(stop.allowed, true);
  assert.match(stop.cmd, /AllBot Gateway/);
});

test("dot-core 没有任何信号（没心跳、状态接口没标记）：黄，不瞎停网关", () => {
  const plan = basePlan({
    probes: { dotCore: { loaded: false, known: false, source: "no-signal", detail: "没有心跳文件，状态接口也没有标记" } },
  });
  const r = runKeeper({ plan });
  assert.equal(row(r.json, "dotCore").state, "yellow");
  assert.ok(!actionIds(r.json).includes("stop_gateway"));
});

test("一小时内已停 3 次：停网关动作退避", () => {
  const plan = basePlan({
    probes: { dotCore: { loaded: false, known: true, detail: "心跳过期" } },
    gatewayStops: ["2026-11-24T21:05:00Z", "2026-11-24T21:25:00Z", "2026-11-24T21:45:00Z"],
  });
  const r = runKeeper({ plan });
  const stop = r.json.actions.find((a: any) => a.id === "stop_gateway");
  assert.equal(stop.allowed, false);
  assert.match(stop.suppressedReason, /最多 3 次/);
});

test("网关没起：起 gateway.cmd；一小时内已起 4 次还可起", () => {
  const plan = basePlan({
    probes: { gateway: { ok: false, status: 0, error: "connection refused" } },
    gatewayStarts: ["2026-11-24T21:10:00Z", "2026-11-24T21:20:00Z", "2026-11-24T21:30:00Z", "2026-11-24T21:40:00Z"],
  });
  const r = runKeeper({ plan });
  assert.equal(row(r.json, "gateway").state, "red");
  const start = r.json.actions.find((a: any) => a.id === "start_gateway");
  assert.ok(start);
  assert.equal(start.allowed, true);
  assert.match(start.cmd, /gateway\.cmd/);
});

test("网关没起且一小时内已起 5 次：退避并说明原因", () => {
  const plan = basePlan({
    probes: { gateway: { ok: false, status: 0, error: "connection refused" } },
    gatewayStarts: [
      "2026-11-24T21:10:00Z",
      "2026-11-24T21:20:00Z",
      "2026-11-24T21:30:00Z",
      "2026-11-24T21:40:00Z",
      "2026-11-24T21:50:00Z",
    ],
  });
  const r = runKeeper({ plan });
  const start = r.json.actions.find((a: any) => a.id === "start_gateway");
  assert.ok(start, "退避时也要把动作列出来给人看");
  assert.equal(start.allowed, false);
  assert.match(start.suppressedReason, /每小时最多 5 次/);
});

test("刚因 dot-core 停过网关（5 分钟前）：这轮不许起回来", () => {
  const plan = basePlan({
    probes: {
      gateway: { ok: false, status: 0, error: "refused" },
      dotCore: { loaded: false, known: true, detail: "心跳过期" },
    },
    gatewayStops: ["2026-11-24T21:55:00Z"],
  });
  const r = runKeeper({ plan });
  const start = r.json.actions.find((a: any) => a.id === "start_gateway");
  assert.ok(start);
  assert.equal(start.allowed, false);
  assert.match(start.suppressedReason, /起停循环/);
});

test("已有网关进程在跑但 /api/status 没通（冷启动中）：不再起第二个", () => {
  const plan = basePlan({
    probes: { gateway: { ok: false, status: 0, error: "refused" }, gatewayProcess: { count: 1 } },
  });
  const r = runKeeper({ plan });
  const start = r.json.actions.find((a: any) => a.id === "start_gateway");
  assert.ok(start, "退避时也要把动作列出来给人看");
  assert.equal(start.allowed, false);
  assert.match(start.suppressedReason, /已有 1 个网关进程/);
  assert.match(start.suppressedReason, /冷启动/);
});

test("进程数查不到（-1）：不抑制，还是按退避起一个", () => {
  const plan = basePlan({
    probes: { gateway: { ok: false, status: 0, error: "refused" }, gatewayProcess: { count: -1 } },
  });
  const r = runKeeper({ plan });
  assert.equal(r.json.actions.find((a: any) => a.id === "start_gateway").allowed, true);
});

test("网关通了：进程数不影响，报绿、不起", () => {
  const plan = basePlan({ probes: { gateway: { ok: true, status: 200, error: "" }, gatewayProcess: { count: 2 } } });
  const r = runKeeper({ plan, noState: true });
  assert.equal(row(r.json, "gateway").state, "green");
  assert.ok(!actionIds(r.json).includes("start_gateway"));
});

test("超过一小时的旧启动记录不算进退避", () => {
  const plan = basePlan({
    probes: { gateway: { ok: false, status: 0, error: "refused" } },
    gatewayStarts: [
      "2026-11-24T18:00:00Z",
      "2026-11-24T18:10:00Z",
      "2026-11-24T18:20:00Z",
      "2026-11-24T18:30:00Z",
      "2026-11-24T18:40:00Z",
    ],
  });
  const r = runKeeper({ plan });
  assert.equal(r.json.actions.find((a: any) => a.id === "start_gateway").allowed, true);
});

// ---------------------------------------------------------------------------
// 8799：用真实入口起桥
// ---------------------------------------------------------------------------

test("桥没起：只有一个 start_stack 动作，跑 dot-up.ps1（不再各服务一条命令）", () => {
  const r = runKeeper({ plan: basePlan({ probes: { bridge: { ok: false, error: "refused" } } }) });
  const stacks = r.json.actions.filter((a: any) => a.id === "start_stack");
  assert.equal(stacks.length, 1, "一条动作，不是每只服务各一条");
  assert.match(stacks[0].cmd, /dot-up\.ps1/);
  assert.match(stacks[0].cmd, /-SkipGateway/, "网关有退避和 fail-closed，不归 dot-up 管");
  // 老的四条起服动作不该再出现（2026-11-25 收口成一个入口）
  for (const gone of ["start_bridge", "start_windows_mcp", "start_playwright", "start_clean_browser", "start_wechat"]) {
    assert.ok(!actionIds(r.json).includes(gone), `${gone} 应该已经并进 start_stack`);
  }
});

test("桥上没装（入口文件不在）：黄，不给启动动作", () => {
  const r = runKeeper({
    plan: basePlan({ probes: { bridge: { ok: false, error: "refused" } }, startables: { bridgeCmd: false } }),
  });
  assert.equal(row(r.json, "bridge").state, "yellow");
  assert.ok(!actionIds(r.json).includes("start_bridge"));
});

// ---------------------------------------------------------------------------
// 磁盘四档
// ---------------------------------------------------------------------------

test("磁盘四档：>5GB 绿、<5GB 黄、<2GB 红、<800MB 红并请求停接新任务", () => {
  const cases: Array<[number, string, boolean]> = [
    [6000, "green", false],
    [3000, "yellow", false],
    [1500, "red", false],
    [700, "red", true],
  ];
  for (const [mb, state, pause] of cases) {
    const r = runKeeper({ plan: basePlan({ disk: { freeMb: mb } }), noState: true });
    const d = row(r.json, "disk");
    assert.equal(d.state, state, `剩余 ${mb}MB 应为 ${state}，实际 ${d.state}：${d.detail}`);
    assert.equal(r.json.disk.pauseAdmission, pause, `剩余 ${mb}MB 的 pauseAdmission 应为 ${pause}`);
    if (pause) assert.match(d.detail, /admission=paused_disk/);
  }
});

test("磁盘取账本盘与 ~/.allbot 盘里更小的那个", () => {
  const r = runKeeper({
    plan: basePlan({ disk: { freeMb: null, ledgerFreeMb: 9000, allbotFreeMb: 1000 } }),
    noState: true,
  });
  assert.equal(row(r.json, "disk").state, "red");
  assert.equal(r.json.disk.freeMb, 1000);
});

test("读不到磁盘就报未知（黄），不编数", () => {
  const r = runKeeper({ plan: basePlan({ disk: { freeMb: null, detail: "probe-health 跑失败" } }), noState: true });
  assert.equal(row(r.json, "disk").state, "yellow");
  assert.match(row(r.json, "disk").detail, /读不到剩余空间/);
  assert.equal(r.json.disk.freeMb, null);
});

// ---------------------------------------------------------------------------
// 账户探针（level 由 probe-health 判，keeper 只汇总）
// ---------------------------------------------------------------------------

test("账户有一档红：整行红，动作指向换密钥/重开 Agent2API", () => {
  const plan = basePlan({
    probes: {
      balance: {
        enabled: true,
        cheap: { level: "green", note: "HTTP 200" },
        balanced: { level: "red", note: "这一档账户没钱" },
        strong: { level: "green", note: "HTTP 200" },
      },
    },
  });
  const r = runKeeper({ plan, noState: true });
  assert.equal(r.json.balance.balanced.level, "red");
  assert.equal(row(r.json, "balance").state, "red");
  assert.match(row(r.json, "balance").action, /Agent2API/);
});

test("探针没开：三档一律 unknown，不编数", () => {
  const r = runKeeper({ plan: basePlan({ probes: { balance: { enabled: false } } }), noState: true });
  assert.deepEqual(
    [r.json.balance.cheap.level, r.json.balance.balanced.level, r.json.balance.strong.level],
    ["unknown", "unknown", "unknown"],
  );
  assert.match(row(r.json, "balance").detail, /unknown/);
});

// ---------------------------------------------------------------------------
// 备份：只建议，不删
// ---------------------------------------------------------------------------

test("备份 20 份 300MB：建议保留 14、减 6，动作里没有删文件", () => {
  const r = runKeeper({
    plan: basePlan({ backups: { count: 20, totalMb: 300, todayPresent: true, names: BACKUP_NAMES } }),
    noState: true,
  });
  assert.equal(r.json.backups.keep, 14);
  assert.equal(r.json.backups.willDelete, 6);
  assert.equal(r.json.recommendations.backupPrune.keep, 14);
  assert.equal(r.json.recommendations.backupPrune.executor, "dot-core/src/maintenance");
  assert.ok(!actionIds(r.json).includes("prune_backups"), "keeper 不该有删备份的动作");
  assert.equal(row(r.json, "backups").state, "green");
});

test("备份总占用超 5GB：建议减到 7 份", () => {
  const r = runKeeper({
    plan: basePlan({ backups: { count: 20, totalMb: 6000, todayPresent: true, names: BACKUP_NAMES } }),
    noState: true,
  });
  assert.equal(r.json.backups.keep, 7);
  assert.match(row(r.json, "backups").detail, /减到 7/);
});

test("减到 3 份仍超 5GB：标红并让人手动清", () => {
  const r = runKeeper({
    plan: basePlan({ backups: { count: 20, totalMb: 40000, todayPresent: true, names: BACKUP_NAMES } }),
    noState: true,
  });
  assert.equal(r.json.backups.keep, 3);
  assert.equal(r.json.backups.manual, true);
  assert.equal(row(r.json, "backups").state, "red");
  assert.match(row(r.json, "backups").action, /手动清/);
});

test("今天没备份：给出 backup_now 动作", () => {
  const r = runKeeper({ plan: basePlan({ backups: { count: 3, totalMb: 300, todayPresent: false } }), noState: true });
  const b = r.json.actions.find((a: any) => a.id === "backup_now");
  assert.ok(b);
  assert.match(b.cmd, /keeper-ledger\.mjs backup/);
});

test("-Execute 也不删备份文件（删是 dot-core maintenance 的事）", () => {
  const r = runKeeper({
    plan: basePlan({ backups: { count: 20, totalMb: 300, todayPresent: true, names: BACKUP_NAMES } }),
    args: ["-Execute"],
    prep: (dir) => seedBackups(dir),
  });
  assert.equal(readdirSync(r.backupDir).length, 20, "keeper 不许删任何备份文件");
  assert.ok(!actionIds(r.json).includes("prune_backups"));
  assert.equal(r.json.recommendations.backupPrune.willDelete, 6);
});

test("-Execute 与 -DryRun 同时给：仍按 dry-run", () => {
  const r = runKeeper({
    plan: basePlan({ backups: { count: 20, totalMb: 300, todayPresent: true, names: BACKUP_NAMES } }),
    args: ["-Execute", "-DryRun"],
    prep: (dir) => seedBackups(dir),
  });
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.execute, false);
  assert.equal(readdirSync(r.backupDir).length, 20);
});

// ---------------------------------------------------------------------------
// 脸、口闸、看门狗自己
// ---------------------------------------------------------------------------

test("ds-bot 没跑：黄，文案是「脸没开，审批没人点」，不产生代拉动作", () => {
  const r = runKeeper({
    plan: basePlan({ probes: { dsbot: { running: false, detail: "8797 不通、进程也没找到" } } }),
    noState: true,
  });
  const d = row(r.json, "dsbot");
  assert.equal(d.state, "yellow");
  assert.match(d.detail, /脸没开，审批没人点/);
  assert.ok(!actionIds(r.json).some((id: string) => /dsbot|ds-bot/i.test(id)));
});

test("口闸 verify 本轮失败：红，并提醒先别让机器人干活", () => {
  const r = runKeeper({
    plan: basePlan({ probes: { gateVerify: { ok: false, ran: true, detail: "exit=1 FAIL 1. 标记在" } } }),
    noState: true,
  });
  assert.equal(row(r.json, "gateVerify").state, "red");
  assert.match(row(r.json, "gateVerify").action, /先别让它干活/);
});

test("口闸上一轮失败、这一轮没到点：仍然红（红不会 5 分钟消失）", () => {
  const r = runKeeper({
    plan: basePlan({
      probes: { gateVerify: { ok: false, ran: false, detail: "这一轮没跑（每小时一次，未到点）" } },
      gateVerifyLastRunAt: "2026-11-24T21:50:00Z",
      gateVerifyLastOk: false,
      gateVerifyLastDetail: "exit=1 FAIL 3. 102 名单",
    }),
    noState: true,
  });
  const d = row(r.json, "gateVerify");
  assert.equal(d.state, "red");
  assert.match(d.detail, /上一轮/);
  assert.match(d.detail, /102 名单/);
});

test("口闸从没跑过：黄，不报红", () => {
  const r = runKeeper({
    plan: basePlan({
      probes: { gateVerify: { ok: false, ran: false, detail: "这一轮没跑" } },
      gateVerifyLastRunAt: null,
      gateVerifyLastOk: null,
    }),
    noState: true,
  });
  assert.equal(row(r.json, "gateVerify").state, "yellow");
});

test("计划任务 dot-keeper 不在：红（看门狗自己没了）", () => {
  const r = runKeeper({ plan: basePlan({ keeperTask: { exists: false, enabled: false } }), noState: true });
  assert.equal(row(r.json, "keeperTask").state, "red");
});

// ---------------------------------------------------------------------------
// R2：日报任务 dot-daily-report 探针
// ---------------------------------------------------------------------------

const HEALTHY_DAILY = {
  taskExists: true,
  taskEnabled: true,
  lastTaskResult: 0,
  lastRunTime: "2026-11-24T08:59:00.000Z",
  lastRunHours: 23,
  reportPath: "C:/Users/test/.allbot/dot/reports/2026-11-24.md",
  reportExists: true,
  reportNonEmpty: true,
  error: "",
};

test("日报探针健康：任务在、结果 0、26 小时内、昨天日报非空 → 绿，无动作", () => {
  const r = runKeeper({ plan: basePlan({ dailyReport: { ...HEALTHY_DAILY } }), noState: true });
  assert.equal(row(r.json, "dailyReport").state, "green");
  assert.ok(!actionIds(r.json).includes("fix_daily_report"));
});

test("日报探针：任务不存在 → 红 + 可执行的修复动作", () => {
  const r = runKeeper({
    plan: basePlan({
      dailyReport: { ...HEALTHY_DAILY, taskExists: false, error: "找不到任务" },
    }),
    noState: true,
  });
  const d = row(r.json, "dailyReport");
  assert.equal(d.state, "red");
  assert.match(d.detail, /找不到任务/);
  assert.match(d.action, /keeper-install\.ps1.*-DailyReport/);
  assert.ok(actionIds(r.json).includes("fix_daily_report"));
});

test("日报探针：任务被禁用 → 红 + 启用命令", () => {
  const r = runKeeper({
    plan: basePlan({ dailyReport: { ...HEALTHY_DAILY, taskEnabled: false } }),
    noState: true,
  });
  const d = row(r.json, "dailyReport");
  assert.equal(d.state, "red");
  assert.match(d.action, /schtasks \/Change \/TN "dot-daily-report" \/ENABLE/);
  assert.ok(actionIds(r.json).includes("fix_daily_report"));
});

test("日报探针：LastTaskResult 非 0 → 红", () => {
  const r = runKeeper({
    plan: basePlan({ dailyReport: { ...HEALTHY_DAILY, lastTaskResult: 1 } }),
    noState: true,
  });
  const d = row(r.json, "dailyReport");
  assert.equal(d.state, "red");
  assert.match(d.detail, /LastTaskResult=1/);
});

test("日报探针：LastTaskResult=267009（正在运行）→ 不判失败、无修复动作，跳过 26 小时/文件判定", () => {
  const r = runKeeper({
    plan: basePlan({
      dailyReport: {
        ...HEALTHY_DAILY,
        lastTaskResult: 267009,
        lastRunHours: 0.1,
        reportExists: false,
        reportNonEmpty: false,
      },
    }),
    noState: true,
  });
  const d = row(r.json, "dailyReport");
  assert.notEqual(d.state, "red");
  assert.match(d.detail, /正在运行/);
  assert.match(d.detail, /267009/);
  assert.match(d.detail, /本轮不判失败/);
  assert.ok(!actionIds(r.json).includes("fix_daily_report"));
});

test("日报探针：超过 26 小时没跑 → 红", () => {
  const r = runKeeper({
    plan: basePlan({ dailyReport: { ...HEALTHY_DAILY, lastRunHours: 40 } }),
    noState: true,
  });
  assert.equal(row(r.json, "dailyReport").state, "red");
  assert.match(row(r.json, "dailyReport").detail, /26 小时/);
});

test("日报探针：昨天文件不存在 / 空文件 → 红 + 补跑提示", () => {
  for (const patch of [{ reportExists: false }, { reportExists: true, reportNonEmpty: false }]) {
    const r = runKeeper({ plan: basePlan({ dailyReport: { ...HEALTHY_DAILY, ...patch } }), noState: true });
    const d = row(r.json, "dailyReport");
    assert.equal(d.state, "red");
    assert.match(d.detail, /2026-11-24\.md/);
    assert.match(d.action, /--complete-days/);
    // 手动补跑命令必须和计划任务 Action 一致（否则补出来的日报没有微信段）。
    assert.match(d.action, /--days 1 --complete-days --save --wechat/);
    const fix = r.json.actions.find((a: any) => a.id === "fix_daily_report");
    assert.ok(fix, "文件缺失时应有补跑动作");
    assert.match(fix.cmd, /--days 1 --complete-days --save --wechat/);
  }
});

test("日报探针：老 plan 没这字段不多出一行（兼容演练文件）", () => {
  const r = runKeeper({ plan: { now: "2026-11-24T22:00:00Z" }, noState: true });
  assert.ok(!r.json.rows.some((x: any) => x.id === "dailyReport"));
});

// ---------------------------------------------------------------------------
// R11：周报任务 dot-weekly-brief 探针
// ---------------------------------------------------------------------------

const HEALTHY_WEEKLY = {
  taskExists: true,
  taskEnabled: true,
  lastTaskResult: 0,
  lastRunTime: "2026-11-30T09:00:00.000Z",
  lastRunDays: 2,
  reportPath: "C:/Users/test/.allbot/dot/reports/weekly-latest.md",
  reportExists: true,
  reportNonEmpty: true,
  reportFreshDays: 2,
  error: "",
};

test("周报探针健康：任务在、结果 0、8 天内、weekly-latest.md 非空 → 绿，无动作", () => {
  const r = runKeeper({ plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY } }), noState: true });
  const w = row(r.json, "weeklyReport");
  assert.equal(w.state, "green");
  assert.match(w.detail, /周一 09:00/);
  assert.match(w.detail, /weekly-latest\.md/);
  assert.ok(!actionIds(r.json).includes("fix_weekly_report"));
});

test("周报探针：任务不存在 → 红 + 可执行的修复动作", () => {
  const r = runKeeper({
    plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY, taskExists: false, error: "找不到任务" } }),
    noState: true,
  });
  const w = row(r.json, "weeklyReport");
  assert.equal(w.state, "red");
  assert.match(w.detail, /任务不存在或查不到/);
  assert.match(w.detail, /找不到任务/);
  assert.match(w.action, /keeper-install\.ps1.*-WeeklyReport/);
  assert.ok(actionIds(r.json).includes("fix_weekly_report"));
});

test("周报探针：任务被禁用 → 红 + 启用命令", () => {
  const r = runKeeper({
    plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY, taskEnabled: false } }),
    noState: true,
  });
  const w = row(r.json, "weeklyReport");
  assert.equal(w.state, "red");
  assert.match(w.detail, /被禁用/);
  assert.match(w.action, /schtasks \/Change \/TN "dot-weekly-brief" \/ENABLE/);
  assert.ok(actionIds(r.json).includes("fix_weekly_report"));
});

test("周报探针：LastTaskResult 非 0 → 红，文案含结果码", () => {
  const r = runKeeper({
    plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY, lastTaskResult: 1 } }),
    noState: true,
  });
  assert.equal(row(r.json, "weeklyReport").state, "red");
  assert.match(row(r.json, "weeklyReport").detail, /LastTaskResult=1/);
});

test("周报探针：LastTaskResult=267009（正在运行）→ 不判失败、无修复动作，跳过 8 天/文件判定", () => {
  const r = runKeeper({
    plan: basePlan({
      weeklyReport: {
        ...HEALTHY_WEEKLY,
        lastTaskResult: 267009,
        lastRunDays: 0.01,
        reportExists: false,
        reportNonEmpty: false,
        reportFreshDays: 20,
      },
    }),
    noState: true,
  });
  const w = row(r.json, "weeklyReport");
  assert.notEqual(w.state, "red");
  assert.match(w.detail, /正在运行/);
  assert.match(w.detail, /267009/);
  assert.match(w.detail, /本轮不判失败/);
  assert.ok(!actionIds(r.json).includes("fix_weekly_report"));
});

test("周报探针：超过 8 天没跑 → 红，文案含 8 天", () => {
  const r = runKeeper({
    plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY, lastRunDays: 12 } }),
    noState: true,
  });
  assert.equal(row(r.json, "weeklyReport").state, "red");
  assert.match(row(r.json, "weeklyReport").detail, /8 天/);
});

test("周报探针：周报文件缺失 / 空文件 / 过期 → 红，文案含原因", () => {
  for (const patch of [
    { reportExists: false },
    { reportExists: true, reportNonEmpty: false },
    { reportExists: true, reportNonEmpty: true, reportFreshDays: 20 },
  ]) {
    const r = runKeeper({ plan: basePlan({ weeklyReport: { ...HEALTHY_WEEKLY, ...patch } }), noState: true });
    const w = row(r.json, "weeklyReport");
    assert.equal(w.state, "red");
    assert.match(w.detail, /weekly-latest\.md|周报文件/);
    assert.match(w.detail, /不存在|空的|超过 8 天|过期/);
    // 手动补跑命令必须和计划任务 Action 一致（周报还要带 --period week）。
    const fix = r.json.actions.find((a: any) => a.id === "fix_weekly_report");
    assert.ok(fix, "周报异常时应有补跑/修任务动作");
    if (/node ".*daily-brief\.mjs/.test(fix.cmd)) {
      assert.match(fix.cmd, /--period week --save --wechat/);
      assert.match(w.action, /--period week --save --wechat/);
    }
  }
});

test("周报探针：老 plan 没这字段不多出一行（兼容演练文件）", () => {
  const r = runKeeper({ plan: { now: "2026-11-24T22:00:00Z" }, noState: true });
  assert.ok(!r.json.rows.some((x: any) => x.id === "weeklyReport"));
});

test("keeper.ps1 日报/周报修复命令与任务参数一致：都带 --wechat（周报还带 --period week）", () => {
  const src = readFileSync(KEEPER, "utf8");
  // daily-report.mjs 不认 --wechat（实测 exit 2）；补跑提示必须指向 daily-brief.mjs。
  assert.match(src, /\$DailyReportScript = Join-Path \$ToolsDir 'daily-brief\.mjs'/);
  const start = src.indexOf("# 13) R2：日报任务 dot-daily-report");
  const end = src.indexOf("$overall = 'green'", start);
  assert.ok(start >= 0 && end > start, "找不到日报/周报评判段落");
  const block = src.slice(start, end);
  // 日报：补跑命令（行内修复提示 + 文件缺失的 action）必须与计划任务 Action 一致。
  // 源码里脚本路径是拼接出来的：node "' + $DailyReportScript + '" --days ...
  const dailyCmds = block.match(/node "' \+ \$DailyReportScript \+ '"[^\r\n']*/g) ?? [];
  assert.ok(dailyCmds.length >= 2, "日报应有多处补跑命令");
  for (const cmd of dailyCmds) {
    assert.match(cmd, /--days 1 --complete-days --save --wechat/);
  }
  // 周报：同理，必须带 --period week --save --wechat。
  const weeklyCmds = block.match(/node "' \+ \$WeeklyReportScript \+ '"[^\r\n']*/g) ?? [];
  assert.ok(weeklyCmds.length >= 2, "周报应有多处补跑命令");
  for (const cmd of weeklyCmds) {
    assert.match(cmd, /--period week --save --wechat/);
  }
});

test("keeper-install.ps1 -WeeklyReport 默认 dry-run：打印任务名、daily-brief.mjs、参数与触发时间，不注册", () => {
  const r = runPs(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", INSTALL, "-WeeklyReport"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /dot-weekly-brief/);
  assert.match(r.stdout, /daily-brief\.mjs/);
  assert.match(r.stdout, /--period week --save/);
  assert.match(r.stdout, /node\.exe/);
  assert.match(r.stdout, /每周一 09:00/);
  assert.match(r.stdout, /未实际注册/);
});

test("Update-WeeklyReportTask 真注册：Register-ScheduledTask 带 -Action/-Trigger/-Settings", () => {
  const src = readFileSync(INSTALL, "utf8");
  const start = src.indexOf("function Update-WeeklyReportTask");
  const fn = src.slice(start, src.indexOf("\nWrite-Output ", start));
  assert.match(src, /\$WeeklyReportTaskName = 'dot-weekly-brief'/);
  assert.match(fn, /New-ScheduledTaskAction\s+-Execute\s+\$node/);
  assert.match(fn, /New-ScheduledTaskTrigger\s+-Weekly\s+-DaysOfWeek Monday/);
  // CIM 回读 DaysOfWeek 在 Windows 上是位掩码（Monday=2），不能只认文字。
  assert.match(fn, /-eq 2/);
  assert.match(fn, /Register-ScheduledTask\s+-TaskName \$WeeklyReportTaskName\s+-Action \$action\s+-Trigger \$trigger\s+-Settings \$settings/);
  assert.match(fn, /-Force/);
  assert.match(fn, /找不到 node\.exe/);
  assert.match(fn, /schtasks \/Create \/SC WEEKLY \/D MON \/ST 09:00/);
  assert.match(src, /\$WeeklyReportTriggerAt = '9:00AM'/);
  assert.match(fn, /daily-brief\.mjs/);
  assert.match(fn, /--period week --save/);
});

test("fix_weekly_report 动作有真实执行分支：不会落到 default「未知动作，不执行」", () => {
  const src = readFileSync(KEEPER, "utf8");
  const start = src.indexOf("function Invoke-KeeperActions");
  const exec = src.slice(start, src.indexOf("function Invoke-Keeper {", start));
  assert.match(exec, /'fix_weekly_report'\s*\{/);
  const branch = exec.slice(exec.indexOf("'fix_weekly_report'"), exec.indexOf("'fix_weekly_report'") + 400);
  assert.match(branch, /Invoke-CommandWithTimeout/);
  assert.match(branch, /120000/);
});

test("keeper-install.ps1 -DailyReport 默认 dry-run：打印 node 路径与 daily-brief 完整参数、Settings 与未实际更新", () => {
  const r = runPs(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", INSTALL, "-DailyReport"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /dot-daily-report/);
  assert.match(r.stdout, /daily-brief\.mjs/);
  assert.match(r.stdout, /node\.exe/);
  assert.match(r.stdout, /--days 1 --complete-days --save/);
  assert.match(r.stdout, /StartWhenAvailable=True/);
  assert.match(r.stdout, /RestartInterval=PT5M/);
  assert.match(r.stdout, /未实际更新/);
});

test("Update-DailyReportTask 真正切 Action：Set-ScheduledTask 带 -Action", () => {
  const src = readFileSync(INSTALL, "utf8");
  const start = src.indexOf("function Update-DailyReportTask");
  const fn = src.slice(start, src.indexOf("\nWrite-Output ", start));
  assert.match(fn, /-Action\s+\$action/);
  assert.match(fn, /New-ScheduledTaskAction\s+-Execute\s+\$nodeExe/);
  assert.match(fn, /-Argument\s+\$actionArgument/);
  assert.match(fn, /daily-brief\.mjs/);
  // 找不到 node 时明确失败，不能假装成功。
  assert.match(fn, /找不到 node\.exe/);
});

test("fix_daily_report 动作有真实执行分支：不会落到 default「未知动作，不执行」", () => {
  const src = readFileSync(KEEPER, "utf8");
  const start = src.indexOf("function Invoke-KeeperActions");
  const exec = src.slice(start, src.indexOf("function Invoke-Keeper {", start));
  // 分支必须存在，且确实调用带超时的命令执行 helper（cmd.exe /c + 120s）。
  assert.match(exec, /'fix_daily_report'\s*\{/);
  const branch = exec.slice(exec.indexOf("'fix_daily_report'"), exec.indexOf("'fix_daily_report'") + 400);
  assert.match(branch, /Invoke-CommandWithTimeout/);
  assert.match(branch, /120000/);
  assert.match(src, /function Invoke-CommandWithTimeout/);
  assert.match(src, /WaitForExit\(\$TimeoutMs\)/);
  // 必须先异步读再 WaitForExit，否则卡住的子进程会让同步 ReadToEnd 无限阻塞。
  assert.match(src, /ReadToEndAsync\(\)/);
  assert.ok(src.indexOf("ReadToEndAsync()") < src.indexOf("WaitForExit($TimeoutMs)"));
});

test("Invoke-CommandWithTimeout 超时真的生效：子进程长 sleep 不会挂住 keeper", () => {
  const src = readFileSync(KEEPER, "utf8");
  const fnStart = src.indexOf("function Invoke-CommandWithTimeout");
  const fnEnd = src.indexOf("function Invoke-KeeperActions", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "找不到 Invoke-CommandWithTimeout 函数体");
  const fn = src.slice(fnStart, fnEnd);
  // 子进程睡 20 秒；超时设 200ms。全量并发时 PowerShell 启动可能吃掉 1 秒以上，
  // 所以判据放宽到 8 秒，仍远小于 20 秒，能区分“超时生效”和“真的被拖住”。
  const script = `${fn}\n$sw=[Diagnostics.Stopwatch]::StartNew(); $r = Invoke-CommandWithTimeout -CommandLine 'powershell.exe -NoProfile -Command Start-Sleep -Seconds 20' -TimeoutMs 200; $sw.Stop(); [Console]::Out.WriteLine('ELAPSED=' + $sw.ElapsedMilliseconds + ';OK=' + $r.ok + ';CODE=' + $r.code + ';DETAIL=' + $r.detail)`;
  const r = spawnSync(PS, ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.error, undefined, `启动 powershell 失败：${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `脚本失败；stdout=${r.stdout}\nstderr=${r.stderr}`);
  const m = /ELAPSED=(\d+)/.exec(r.stdout);
  assert.ok(m, `没拿到内部计时：stdout=${r.stdout}\nstderr=${r.stderr}`);
  const elapsed = Number(m[1]);
  assert.ok(elapsed < 8000, `超时未生效：函数内部耗时 ${elapsed}ms，应当远小于子进程的 20s（超时 200ms）`);
  assert.match(r.stdout, /OK=False/);
  assert.match(r.stdout, /CODE=-1/);
  // detail 里带中文，PowerShell 5.1 重定向到管道时可能按 OEM 编码输出，
  // 这里只核对 ASCII 的 200ms 和静态源码里的 taskkill，避免测试受控制台编码影响。
  assert.match(r.stdout, /200ms/);
  assert.match(src, /taskkill\.exe \/PID \$proc\.Id \/T \/F/);
});

test("日报探针：At 接 $null 不报错（Get-RealPlan 在 plan 没 now 时会传 null）", { skip: process.platform !== "win32" }, () => {
  const src = readFileSync(KEEPER, "utf8");
  const fnStart = src.indexOf("function Get-DailyReportProbe");
  const fnEnd = src.indexOf("function Get-KeeperVerdict", fnStart);
  const fn = src.slice(fnStart, fnEnd);
  const script = `${fn}\n$p = Get-DailyReportProbe -At \$null; [Console]::Out.WriteLine('REPORT=' + \$p.reportPath)`;
  const r = spawnSync(PS, ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 30000 });
  assert.equal(r.error, undefined, `启动 powershell 失败：${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `Get-DailyReportProbe -At null 失败；stdout=${r.stdout}\nstderr=${r.stderr}`);
  assert.match(r.stdout, /REPORT=.*\.md/);
  assert.doesNotMatch(r.stderr ?? "", /参数转换/);
});

// ---------------------------------------------------------------------------
// 真实路径烟雾：不能只用 -PlanFile 绕过 Get-RealPlan（那次就漏了 now=null 的 bug）
// ---------------------------------------------------------------------------

test("真实路径：keeper.ps1 -DryRun -Json -NoState -NoLedger 输出合法 JSON，含 dailyReport 行", { skip: process.platform !== "win32" }, () => {
  const r = spawnSync(
    PS,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", KEEPER, "-DryRun", "-Json", "-NoState", "-NoLedger"],
    { encoding: "utf8", timeout: 180000 },
  );
  assert.equal(r.error, undefined, `启动 powershell 失败：${r.error?.message ?? ""}`);
  assert.equal(r.status, 0, `真实路径退出码非 0；stdout=${r.stdout?.slice(0, 2000)}\nstderr=${r.stderr}`);
  const stdout = (r.stdout ?? "").trim();
  assert.ok(stdout.startsWith("{"), `真实路径 stdout 不是 JSON：${stdout.slice(0, 500)}`);
  const json = JSON.parse(stdout);
  assert.ok(Array.isArray(json.rows), "真实路径输出缺 rows");
  assert.ok(json.rows.some((x: any) => x.id === "dailyReport"), "真实路径必须出 dailyReport 行（Get-RealPlan 构造）");
  assert.ok(json.rows.some((x: any) => x.id === "weeklyReport"), "真实路径必须出 weeklyReport 行（Get-RealPlan 构造）");
  assert.ok(!/keeper 自身出错/.test(stdout + (r.stderr ?? "")), "真实路径不能有 keeper 自身出错");
});

// ---------------------------------------------------------------------------
// keep.json：形状要能被桥直接读
// ---------------------------------------------------------------------------

test("keep.json 用桥的解析器读得出来：盘、备份、三档账户、组件", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const ledger = makeLedger(dir);
  const before = countEvents(ledger);
  const r = runKeeper({
    plan: basePlan({
      disk: { freeMb: 9000 },
      backups: { count: 3, totalMb: 300, todayPresent: true, names: ["dot-20261124.db"] },
    }),
    ledger,
  });
  const keep = JSON.parse(readFileSync(r.statePath, "utf8"));
  const view = parseKeepState(keep, r.statePath);
  assert.equal(view.ok, true);
  assert.equal(view.diskFreeMb, 9000);
  assert.equal(view.diskLevel, "green");
  assert.equal(view.backupsBytes, 300 * 1024 * 1024);
  assert.equal(view.balance.cheap.level, "green");
  assert.equal(view.balance.strong.level, "green");
  assert.equal(view.admission, null, "keeper 不许置 admission（那是 dot-core 的事）");
  assert.ok(view.components.some((c) => c.name === "dsbot"));
  assert.ok(view.components.some((c) => c.name === "gateVerify"));
  assert.ok(view.probedAt, "probedAt 要被桥读出来");

  assert.ok(existsSync(join(r.dir, "keeper-report.json")));
  const queue = readFileSync(join(r.dir, "keeper-report-queue.jsonl"), "utf8").split("\n").filter((l) => l.trim() !== "");
  assert.equal(queue.length, 1);
  assert.equal(JSON.parse(queue[0]).kind, "keeper_patrol");
  assert.equal(countEvents(ledger), before, "keeper 不得直接写账本 events");
});

test("-NoState：不写 keep.json / 报告 / 队列", () => {
  const r = runKeeper({ plan: basePlan(), noState: true });
  assert.equal(existsSync(r.statePath), false);
  assert.equal(existsSync(join(r.dir, "keeper-report.json")), false);
});

// ---------------------------------------------------------------------------
// keeper-ledger.mjs：只读、备份、队列落链
// ---------------------------------------------------------------------------

function runHelper(args: string[]): any {
  const r = spawnSync(process.execPath, ["--no-warnings", HELPER, ...args], { encoding: "utf8", timeout: 60000 });
  const line = (r.stdout ?? "").trim().split("\n").pop() ?? "";
  assert.ok(line.startsWith("{"), `helper 输出不是 JSON：${r.stdout}\n${r.stderr}`);
  return JSON.parse(line);
}

test("helper report：读到 events 数、哈希链与恢复报告", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const ledger = makeLedger(dir);
  const out = runHelper(["report", "--db", ledger]);
  assert.equal(out.ok, true);
  assert.equal(out.eventCount, 1);
  assert.equal(out.chain.ok, true);
  assert.ok(out.latestRecoveryReport);
});

test("helper report：账本不存在时如实报错，不编数", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const out = runHelper(["report", "--db", join(dir, "nope.db")]);
  assert.equal(out.ok, false);
  assert.match(out.error, /账本不存在/);
});

test("helper backup：VACUUM INTO 出的备份能打开、events 数一致", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const ledger = makeLedger(dir);
  const outPath = join(dir, "backups", "dot-20261124.db");
  const out = runHelper(["backup", "--db", ledger, "--out", outPath]);
  assert.equal(out.ok, true);
  assert.ok(existsSync(outPath));
  assert.equal(out.verify.events, out.sourceEvents);
  const db = openLedger(outPath, { readOnly: true });
  try {
    assert.equal(verifyChain(db).ok, true);
  } finally {
    db.close();
  }
});

test("helper drain：队列进 events，坏行跳过，队列清空", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-keeper-ledger-"));
  const ledger = makeLedger(dir);
  const queue = join(dir, "queue.jsonl");
  const line1 = JSON.stringify({ kind: "keeper_patrol", generatedAt: nowIso(), overall: "red" });
  const line2 = JSON.stringify({ kind: "keeper_patrol", generatedAt: nowIso(), overall: "green" });
  writeFileSync(queue, `${line1}\n这行不是 JSON\n${line2}\n`, "utf8");
  const before = countEvents(ledger);
  const out = runHelper(["drain", "--db", ledger, "--queue", queue]);
  assert.equal(out.ok, true);
  assert.equal(out.appended, 2);
  assert.equal(out.skipped, 1);
  assert.equal(countEvents(ledger), before + 2);
  assert.equal(readFileSync(queue, "utf8"), "");
  const db = openLedger(ledger, { readOnly: true });
  try {
    const row = db.prepare("SELECT type FROM events ORDER BY seq DESC LIMIT 1").get() as any;
    assert.equal(row.type, "keeper_report");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// probe-health.mjs：B.7 的判定顺序 + 防抖
// ---------------------------------------------------------------------------

test("probe-health 判定顺序：正文优先于状态码", () => {
  assert.equal(classifyBalanceRaw({ status: 429, body: '{"error":{"code":"insufficient_quota"}}' }).level, "red");
  assert.equal(classifyBalanceRaw({ status: 429, body: "余额不足" }).level, "red");
  assert.equal(classifyBalanceRaw({ status: 429, body: "rate limited" }).level, "yellow");
  assert.equal(classifyBalanceRaw({ status: 401, body: "" }).level, "red");
  assert.equal(classifyBalanceRaw({ status: 403, body: "" }).level, "red");
  assert.equal(classifyBalanceRaw({ status: 402, body: "" }).level, "red");
  assert.equal(classifyBalanceRaw({ status: 200, body: "{}" }).level, "green");
  assert.equal(classifyBalanceRaw({ status: 0, error: "ECONNREFUSED" }).level, "red");
});

test("probe-health：没配模型名 → unknown，不是红", async () => {
  assert.deepEqual(parseModels("cheap=a,strong=c"), { cheap: "a", strong: "c" });
  assert.deepEqual(parseModels(""), {});
  const out = await runProbe({
    once: true,
    baseUrl: "http://127.0.0.1:1",
    diskPaths: [],
    models: {},
    skipBalance: false,
    retestMs: 0,
    timeoutMs: 500,
  });
  for (const tier of ["cheap", "balanced", "strong"]) {
    assert.equal(out.balance[tier].level, "unknown", `${tier} 没配模型名时不该判红`);
    assert.equal(out.balance[tier].attempts, 0, "没配模型名不该发请求");
    assert.match(out.balance[tier].note, /没配模型名/);
  }
});

test("probe-health CLI：--disk-free-mb 只换判定输入，输出 unknown 三档", () => {
  const r = spawnSync(process.execPath, ["--no-warnings", PROBE, "--disk-free-mb", "1234", "--skip-balance"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse((r.stdout ?? "").trim());
  assert.equal(out.ok, true);
  assert.equal(out.disk.freeMb, 1234);
  assert.equal(out.disk.forged, true);
  for (const tier of ["cheap", "balanced", "strong"]) {
    assert.equal(out.balance[tier].level, "unknown");
  }
});

test("probe-health：给模型名但连不上 → 重测一次才判红；--once 只打一次", async () => {
  const base = {
    baseUrl: "http://127.0.0.1:1",
    diskPaths: [],
    models: { cheap: "m1" },
    skipBalance: false,
    retestMs: 0,
    timeoutMs: 1500,
  };
  const twoShot = await runProbe({ ...base, once: false });
  assert.equal(twoShot.balance.cheap.attempts, 2);
  assert.equal(twoShot.balance.cheap.level, "red");
  assert.match(twoShot.balance.cheap.note, /两次都失败/);

  const oneShot = await runProbe({ ...base, once: true });
  assert.equal(oneShot.balance.cheap.attempts, 1);
  assert.equal(oneShot.balance.cheap.level, "red");
});

test("probe-health：真实 CLI 输出合法 JSON（不带模型名时不影响退出码）", () => {
  const r = spawnSync(process.execPath, ["--no-warnings", PROBE, "--once", "--retest-ms", "0"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse((r.stdout ?? "").trim());
  assert.equal(out.ok, true);
  assert.ok(out.probedAt);
  assert.ok(out.disk && "freeMb" in out.disk);
});

// ---------------------------------------------------------------------------
// 安装脚本：默认只打印
// ---------------------------------------------------------------------------

test("keeper-install.ps1 默认 dry-run：打印 dot-keeper 规格，未执行，只给一个任务名", () => {
  const r = runPs(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", INSTALL], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /dot-keeper/);
  assert.match(r.stdout, /每 5 分钟/);
  assert.match(r.stdout, /失败最多重启 3 次/);
  assert.match(r.stdout, /未执行/);
  assert.match(r.stdout, /AllBot Gateway/, "要提醒停用原来的网关自启任务");
  assert.ok(!/dot-keeper-every/.test(r.stdout), "不许给「建两个任务」的写法");
});

test("keeper-install.ps1 -Remove 默认也只打印", () => {
  const r = runPs(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", INSTALL, "-Remove"], {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /schtasks \/Delete \/TN "dot-keeper" \/F/);
  assert.match(r.stdout, /未执行/);
});

// ---------------------------------------------------------------------------
// dot-keeper 任务形状：两条注册路径 + -Verify 自检（2026-12-03 实测回归）
// ---------------------------------------------------------------------------

test("keeper-install.ps1 两条注册路径都带登录自启/失败重启/错过补跑/电池可用/5 分钟重复", () => {
  const src = readFileSync(INSTALL, "utf8");
  // 路径 A：Register-ScheduledTask（$registerScript 文案 + 真实 -Execute 块）
  const regBlocks = src.split("$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew");
  assert.equal(regBlocks.length, 3, "应有两处 Register-ScheduledTask 的 Settings 定义（片段 + 真执行）");
  for (const block of regBlocks.slice(1)) {
    const settings = block.slice(0, block.indexOf("\n", block.indexOf("Register-ScheduledTask")));
    assert.match(settings, /-StartWhenAvailable/);
    assert.match(settings, /-RestartCount 3/);
    assert.match(settings, /-RestartInterval \(New-TimeSpan -Minutes 1\)/);
    assert.match(settings, /-AllowStartIfOnBatteries/);
    assert.match(settings, /-DontStopIfGoingOnBatteries/);
  }
  assert.equal((src.match(/New-ScheduledTaskTrigger -AtLogOn/g) ?? []).length, 2, "两个分支都要有登录触发");
  assert.equal((src.match(/RepetitionInterval \(New-TimeSpan -Minutes \$EveryMinutes\)/g) ?? []).length, 2, "两个分支都要保留 5 分钟重复");

  // 路径 B：New-KeeperTaskXml 降级导出
  const xmlStart = src.indexOf("function New-KeeperTaskXml");
  const xmlFn = src.slice(xmlStart, src.indexOf("\n}\n", xmlStart));
  for (const needle of [
    "<LogonTrigger>", "<TimeTrigger>", "<Interval>' + $interval + '</Interval>",
    "<StartWhenAvailable>true</StartWhenAvailable>",
    "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "<RestartOnFailure>", "<Interval>PT1M</Interval>", "<Count>3</Count>",
  ]) {
    assert.ok(xmlFn.includes(needle), `New-KeeperTaskXml 缺 ${needle}`);
  }
  assert.match(xmlFn, /\$interval = 'PT' \+ \[string\]\$EveryMinutes \+ 'M'/, "重复间隔必须由 -EveryMinutes 决定（默认 PT5M）");
});

if (process.platform === "win32") {
  test("keeper-install.ps1 -Verify 用导出的 XML 自检：合格形状 exit 0，实测坏形状逐项报错 exit 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "dot-keeper-shape-"));
    const goodXml = join(dir, "good.xml");
    const badXml = join(dir, "bad.xml");
    // 坏形状 = 用户报告的机器实况：只有 TimeTrigger PT5M，电池两项 true，无登录/补跑/重启。
    const other = join(dir, "other.xml");
    writeFileSync(goodXml, [
      "<Task><Triggers>",
      "<LogonTrigger><Enabled>true</Enabled></LogonTrigger>",
      "<TimeTrigger><Repetition><Interval>PT5M</Interval></Repetition></TimeTrigger>",
      "</Triggers><Settings>",
      "<StartWhenAvailable>true</StartWhenAvailable>",
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "<RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure>",
      "</Settings><Actions Context=\"Author\"><Exec><Command>wscript.exe</Command>",
      "<Arguments>keeper-hidden.vbs</Arguments></Exec></Actions></Task>",
    ].join(""), "utf8");
    writeFileSync(badXml, [
      "<Task><Triggers><TimeTrigger><Repetition><Interval>PT5M</Interval></Repetition></TimeTrigger></Triggers>",
      "<Settings><DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries>",
      "<StopIfGoingOnBatteries>true</StopIfGoingOnBatteries></Settings></Task>",
    ].join(""), "utf8");
    // 间隔不对/重启间隔不对也要被抓住。
    writeFileSync(other, [
      "<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger><TimeTrigger><Repetition><Interval>PT10M</Interval></Repetition></TimeTrigger></Triggers>",
      "<Settings><StartWhenAvailable>true</StartWhenAvailable>",
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
      "<RestartOnFailure><Interval>PT5M</Interval><Count>3</Count></RestartOnFailure></Settings></Task>",
    ].join(""), "utf8");

    const verify = (file: string) => runPs(
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", INSTALL, "-Verify", "-ShapeXmlFile", file],
      { encoding: "utf8", timeout: 60000 },
    );
    const good = verify(goodXml);
    assert.equal(good.status, 0, `合格形状应 exit 0；stdout=${good.stdout}\nstderr=${good.stderr}`);
    assert.match(good.stdout, /自检通过/);

    const bad = verify(badXml);
    assert.equal(bad.status, 1, "实测坏形状必须 exit 1");
    for (const msg of [/没有 LogonTrigger/, /StartWhenAvailable 不是 true/, /没有 RestartOnFailure/,
      /DisallowStartIfOnBatteries 不是 false/, /StopIfGoingOnBatteries 不是 false/]) {
      assert.match(bad.stdout, msg);
    }

    const wrong = verify(other);
    assert.equal(wrong.status, 1, "重复间隔/重启间隔不符必须 exit 1");
    assert.match(wrong.stdout, /重复间隔不是 PT5M/);
    assert.match(wrong.stdout, /RestartOnFailure 的 Interval 不是 PT1M/);

    // Action 纳入自检：可见 powershell（schtasks /Delete 再 -Execute 换来的）必须报红。
    const visibleXml = join(dir, "visible.xml");
    writeFileSync(visibleXml, readFileSync(goodXml, "utf8")
      .replace("wscript.exe", "powershell.exe")
      .replace("keeper-hidden.vbs", "-File keeper.ps1 -Execute"), "utf8");
    const visible = verify(visibleXml);
    assert.equal(visible.status, 1, "可见 powershell Action 必须 exit 1");
    assert.match(visible.stdout, /Action 不是预期的隐藏启动/);
    assert.doesNotMatch(visible.stdout, /schtasks \/Delete \/TN/, "自检提示不能给出删除现有隐藏启动任务的命令");
  });
}

test("keeper-install.ps1 日报任务不存在时走 Register-ScheduledTask -Force（不是只 Set-ScheduledTask）", () => {
  const src = readFileSync(INSTALL, "utf8");
  const start = src.indexOf("function Update-DailyReportTask");
  const fn = src.slice(start, src.indexOf("\nWrite-Output ", start));
  assert.match(fn, /taskExists = \$false/, "查不到任务时标记不存在");
  assert.match(fn, /Register-ScheduledTask\s+-TaskName \$DailyReportTaskName/, "不存在时必须注册");
  assert.match(fn, /-Force/);
  assert.match(fn, /New-ScheduledTaskTrigger -Daily -At '9:00AM'/, "注册时带每天 09:00 触发");
  assert.match(fn, /if \(\$taskExists\)[\s\S]*Set-ScheduledTask[\s\S]*else[\s\S]*Register-ScheduledTask/, "两条分支要分开");
});

test("日报探针 00:00–09:00 查前天文件、09:00 后查昨天文件（Get-DailyReportProbe 两候选 + verdict 时段）", () => {
  const ps = readFileSync(KEEPER, "utf8");
  const fnStart = ps.indexOf("function Get-DailyReportProbe");
  const fnEnd = ps.indexOf("function Get-WeeklyReportProbe", fnStart);
  const fn = ps.slice(fnStart, fnEnd);
  assert.match(fn, /AddDays\(-2\)/, "探针要同时给出前天路径");
  assert.match(fn, /beforeNineReportPath/);
  assert.match(fn, /hour\s*=\s*\$localAt\.Hour/);
  const verdict = ps.slice(ps.indexOf("# 13) R2"), ps.indexOf("# 14) R11"));
  assert.match(verdict, /-lt 9/, "09:00 前切前天文件");
  assert.match(verdict, /beforeNineReportPath/);

  if (process.platform === "win32") {
    const script = `${fn}\n$at = [datetime]::new(2026,12,3,8,0,0,[DateTimeKind]::Local); $p = Get-DailyReportProbe -At $at; [Console]::Out.WriteLine('PATH=' + \$p.reportPath + ';EARLIER=' + \$p.beforeNineReportPath + ';HOUR=' + \$p.hour)`;
    const r = spawnSync(PS, ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 0, `探针失败：${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /PATH=.*2026-12-02\.md/);
    assert.match(r.stdout, /EARLIER=.*2026-12-01\.md/);
    assert.match(r.stdout, /HOUR=8/);
  }
});

test("查询失败不写成上次运行失败：日报/周报 LastTaskResult 查不到时文案区分", () => {
  const r = runKeeper({
    plan: basePlan({
      dailyReport: { ...HEALTHY_DAILY, lastTaskResult: null, error: "Get-ScheduledTaskInfo 失败" },
      weeklyReport: { ...HEALTHY_WEEKLY, lastTaskResult: "", error: "Get-ScheduledTaskInfo 失败" },
    }),
    noState: true,
  });
  const d = row(r.json, "dailyReport");
  const w = row(r.json, "weeklyReport");
  assert.match(d.detail, /上次运行结果查不到/);
  assert.doesNotMatch(d.detail, /上次运行失败/);
  assert.match(w.detail, /上次运行结果查不到/);
  assert.doesNotMatch(w.detail, /上次运行失败/);
});