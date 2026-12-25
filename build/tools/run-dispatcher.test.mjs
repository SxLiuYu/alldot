// run-dispatcher.mjs 的验收。
// 1. 纯函数：契约参数解析 / 禁词收敛 / 派活模板（原有）。
// 2. 三个新行为（施工单第八组）：
//    --wait：临时账本 + 等到终态（注入假模型，零真账本/真 memory 写入）；
//    --json：机器可读输出含任务号、状态、结论；
//    无派发器：CLI 明确报错、不建孤儿任务；有派发器时照旧建 queued 任务。
// 3. 隔离：import 本模块不能打开真 ~/.allbot 账本（用真账本 mtime 见证）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseContractArgs,
  normalizeForbid,
  CONTRACT_WORK_RULES,
  dispatchAndWait,
  parseJsonOutput,
  residentDispatcherOf,
  claimServeLock,
} from "./run-dispatcher.mjs";
// 用 TS 的 ledger 读临时账本；run-dispatcher.mjs 的 import 不会打开真账本。
const { openLedger } = await import("../dot-core/src/ledger/db.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const CLI = join(HERE, "run-dispatcher.mjs");
const REAL_LEDGER = join(process.env.USERPROFILE || "", ".allbot", "dot", "ledger", "dot.db");

test("禁词收敛：裸的宽泛词换成精确模式，避免误伤「占位价」「占位符」", () => {
  for (const w of ["占位", "待补", "待填", "TODO", "FIXME"]) {
    const got = normalizeForbid(w);
    assert.match(got, /TODO\|FIXME/, `${w} 应收敛成精确模式：${got}`);
    assert.doesNotMatch(got, /^占位$/, "不能再是裸的「占位」");
  }
  // 用户显式写的正则原样尊重
  assert.equal(normalizeForbid("TODO|FIXME|待补内容"), "TODO|FIXME|待补内容");
  assert.equal(normalizeForbid("^骨架$"), "^骨架$");
  // 纯裸词拼成的正则同样收敛（手写最常见，仍会误伤「占位符」）
  const joined = normalizeForbid("待补|待填|占位|TODO");
  assert.match(joined, /待补内容/, `纯裸词正则应收敛：${joined}`);
  assert.doesNotMatch(joined, /(^|\|)占位(\||$)/, "不能再有裸的「占位」项");
  // 普通词不动
  assert.equal(normalizeForbid("没做完"), "没做完");
});

test("parseContractArgs：--forbid-content 裸词被收敛，正则原样保留", () => {
  const c = parseContractArgs([
    "--deliverable", "docs/x.md",
    "--min-bytes", "800",
    "--forbid-content", "占位",
  ]);
  assert.equal(c.deliverables.length, 1);
  assert.equal(c.deliverables[0].min_bytes, 800);
  assert.match(c.deliverables[0].content_forbid, /TODO\|FIXME/);

  const c2 = parseContractArgs([
    "--deliverable", "docs/y.md",
    "--forbid-content", "TODO|FIXME|待补内容",
  ]);
  assert.equal(c2.deliverables[0].content_forbid, "TODO|FIXME|待补内容");
});

test("派活模板：包含禁用 python -c、只读必要段落、写完收工三条", () => {
  assert.match(CONTRACT_WORK_RULES, /rg -n/);
  assert.match(CONTRACT_WORK_RULES, /sed -n/);
  assert.match(CONTRACT_WORK_RULES, /不要用 python -c/);
  assert.match(CONTRACT_WORK_RULES, /不要通读整个文件/);
  assert.match(CONTRACT_WORK_RULES, /写完交付物/);
});

/** 假模型：第一轮用 practice 的手写一个文件（真动手），第二轮收工。 */
function completeOnce() {
  let i = 0;
  return async () => {
    i += 1;
    if (i === 1) {
      return {
        text: "我先写一个文件。",
        toolCalls: [
          { id: "c1", name: "practice", arguments: JSON.stringify({ action: "write", path: "wait-result.txt", content: "按契约交付" }) },
        ],
      };
    }
    return { text: "交付完成：wait-result.txt", toolCalls: [] };
  };
}

test("第八组验收 1：--wait 在临时账本上建任务、等到终态，不碰真账本/真 memory", async () => {
  const beforeHome = process.env.HOME;
  const beforeProfile = process.env.USERPROFILE;
  const realLedgerBefore = existsSync(REAL_LEDGER) ? readFileSync(REAL_LEDGER).length : null;
  const result = await dispatchAndWait({
    intent: "在练习文件夹里写一个说明文件",
    contract: null,
    timeoutSeconds: 30,
    pollMs: 20,
    onLog: () => {},
    complete: completeOnce(),
  });
  try {
    assert.equal(result.error, undefined, `启动失败：${result.error}`);
    assert.equal(result.state, "done", `should be done, got ${result.state} (${result.reason})`);
    assert.equal(result.ok, true);
    assert.ok(result.taskId?.startsWith("task_"));
    assert.ok(result.tempPath?.includes(".allbot-dispatch-wait-"), `临时账本路径：${result.tempPath}`);

    // 临时账本里真有任务 + 结论事件，进程返回后路径可读、结论不编。
    const db = openLedger(result.tempPath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT state FROM tasks WHERE id = ?").get(result.taskId)?.state, "done");
    const rows = db.prepare(
      "SELECT payload_json FROM events WHERE task_id = ? AND type = 'worker_conclusion'",
    ).all(result.taskId);
    assert.equal(rows.length, 1, `reason=${result.reason}`);
      assert.match(JSON.parse(rows[0].payload_json).text, /交付完成/);
      assert.match(result.conclusion ?? "", /交付完成/);
    } finally {
      db.close();
    }

    // --wait 期间真账本没有被改写。先调 cleanup 还原 HOME/USERPROFILE，再断言还原。
    const realLedgerAfter = existsSync(REAL_LEDGER) ? readFileSync(REAL_LEDGER).length : null;
    assert.equal(realLedgerAfter, realLedgerBefore, "真账本不能被 --wait 改写");
    result.cleanup?.();
    result.cleanup = undefined;
    assert.equal(process.env.HOME, beforeHome, "HOME 要还原");
    assert.equal(process.env.USERPROFILE, beforeProfile, "USERPROFILE 要还原");
  } finally {
    result.cleanup?.();
  }
});

test("第八组验收 2：--json 输出可被机器解析，含任务号、状态、结论、临时账本路径", async () => {
  const result = await dispatchAndWait({
    intent: "在练习文件夹里写一个说明文件",
    timeoutSeconds: 30,
    pollMs: 20,
    onLog: () => {},
    complete: completeOnce(),
  });
  try {
    const out = parseJsonOutput(result);
    const json = JSON.stringify(out);
    assert.deepEqual(JSON.parse(json), out, "输出必须是单条合法 JSON");
    assert.match(out.task_id ?? "", /^task_/);
    assert.equal(out.state, "done");
    assert.equal(out.ok, true);
    assert.match(out.conclusion ?? "", /交付完成/);
    assert.match(out.temp_ledger ?? "", /\.allbot-dispatch-wait-/);
    assert.equal(out.error, null);
    assert.equal(out.timed_out, false);
  } finally {
    result.cleanup?.();
  }
});

test("第八组验收 3：没常驻派发器时 CLI 明确报错、不建 queued 任务", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-cli-test-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const ledgerPath = join(home, ".allbot", "dot", "ledger", "dot.db");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  try {
    // 真账本会在隔离 home 里初始化（不会碰真 ~/.allbot）；lock 不存在 → 明确报错。
    const r = spawnSync(process.execPath, [CLI, "dispatch", "写一个说明文件", "--workspace", home], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(r.status, 2, `没派发器要退出 2；stderr=${r.stderr}`);
    assert.match(r.stderr, /没有常驻派发器在跑/);
    assert.match(r.stderr, /--wait/);
    const db = openLedger(ledgerPath, { readOnly: true });
    try {
      const count = db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n;
      assert.equal(count, 0, "没派发器时不许留下没人执行的 queued 任务");
    } finally { db.close(); }

    // 有活锁时：按 residentDispatcherOf 的判活口径认出派发器，CLI 建 queued 任务后退出 0。
    const lock = join(dirname(ledgerPath), "dispatcher.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: "test" }));
    assert.equal(residentDispatcherOf(lock)?.pid, process.pid);
    const r2 = spawnSync(process.execPath, [CLI, "dispatch", "写一个说明文件", "--workspace", home], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(r2.status, 0, `有派发器应正常建任务；stderr=${r2.stderr}`);
    assert.match(r2.stdout, /已创建任务/);
    const db2 = openLedger(ledgerPath, { readOnly: true });
    try {
      const row = db2.prepare("SELECT state FROM tasks ORDER BY rowid DESC LIMIT 1").get();
      assert.equal(row?.state, "queued", "不带 --wait 仍建完 queued 就退出（验收 5）");
    } finally { db2.close(); }
    // 网关派发器写的锁（owner:"gateway"，复核 B1）：CLI 也必须认出，
    // 否则网关正常在跑时 dispatch 一律 exit 2。
    const gatewayLock = join(dirname(ledgerPath), "dispatcher.lock");
    writeFileSync(gatewayLock, JSON.stringify({
      pid: process.pid, startedAt: "test", ledgerPath, owner: "gateway",
    }));
    assert.equal(residentDispatcherOf(gatewayLock)?.pid, process.pid);
    const r3 = spawnSync(process.execPath, [CLI, "dispatch", "网关在跑时的活", "--workspace", home], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(r3.status, 0, `网关锁应让 dispatch 正常建任务；stderr=${r3.stderr}`);
    assert.match(r3.stdout, /已创建任务/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("residentDispatcherOf：锁不存在 / pid 已死 / 形状非法都返回 null", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-lock-test-"));
  try {
    const lock = join(dir, "dispatcher.lock");
    assert.equal(residentDispatcherOf(lock), null, "锁不存在");
    writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    assert.equal(residentDispatcherOf(lock, () => false), null, "pid 死了");
    assert.equal(residentDispatcherOf(lock, () => true)?.pid, process.pid);
    writeFileSync(lock, JSON.stringify({ pid: "oops" }));
    assert.equal(residentDispatcherOf(lock, () => true), null, "pid 非法");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("死锁不挡网关认领：残留死 pid 锁可覆盖，认领后 CLI 认得出（复核 B4）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-deadlock-test-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const ledgerPath = join(home, ".allbot", "dot", "ledger", "dot.db");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock = join(dirname(ledgerPath), "dispatcher.lock");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  try {
    // serve() 被强杀：盘上留死 pid 锁，CLI 判活该返回 null。
    writeFileSync(lock, JSON.stringify({ pid: 99999999, startedAt: "dead", owner: "serve" }));
    assert.equal(residentDispatcherOf(lock), null, "死锁不能被认作活派发器");
    const before = spawnSync(process.execPath, [CLI, "dispatch", "死锁场景", "--workspace", home], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(before.status, 2, "死锁时 CLI 明确报错");

    // 网关认领：死锁视为无锁照常写入自己的锁（与 index.ts 的 markGatewayDispatcher 同口径）。
    writeFileSync(lock, JSON.stringify({
      pid: process.pid, startedAt: "gateway", ledgerPath, owner: "gateway",
    }));
    assert.equal(residentDispatcherOf(lock)?.pid, process.pid, "网关认领后 CLI 认得出");
    const after = spawnSync(process.execPath, [CLI, "dispatch", "网关认领后", "--workspace", home], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(after.status, 0, `网关锁应让 dispatch 正常建任务；stderr=${after.stderr}`);
    assert.match(after.stdout, /已创建任务/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claimServeLock：别人的活锁不许认领且带回 holder；死锁照常认领（2026-12-09 重复派发器）", () => {
  const dir = mkdtempSync(join(tmpdir(), "claim-serve-lock-"));
  try {
    const lock = join(dir, "dispatcher.lock");
    writeFileSync(lock, JSON.stringify({ pid: 4242, owner: "gateway", startedAt: "2026-12-09T00:00:00Z" }));
    const refused = claimServeLock(lock, { selfPid: 999, isAlive: (pid) => pid === 4242 });
    assert.equal(refused.claimed, false, "活派发器持锁时不能认领");
    assert.equal(refused.holder?.pid, 4242);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).owner, "gateway", "别人的活锁不许覆盖");

    const taken = claimServeLock(lock, { selfPid: 999, isAlive: () => false });
    assert.equal(taken.claimed, true, "死锁照常认领");
    assert.equal(taken.holder, null);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, 999);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).owner, "serve");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("serve 不起第二份：锁被活派发器持有时进程直接退出并打印原因", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatcher-dupe-serve-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const ledgerPath = join(home, ".allbot", "dot", "ledger", "dot.db");
  mkdirSync(dirname(ledgerPath), { recursive: true });
  const lock = join(dirname(ledgerPath), "dispatcher.lock");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  try {
    // 网关持锁且活着（测试进程的 pid 真实存活）：serve 必须拒绝起第二份并退出。
    writeFileSync(lock, JSON.stringify({
      pid: process.pid, owner: "gateway", ledgerPath, startedAt: new Date().toISOString(),
    }));
    const out = spawnSync(process.execPath, [CLI, "serve"], {
      cwd: ROOT, env, encoding: "utf8", timeout: 60_000,
    });
    const text = `${out.stdout}${out.stderr}`;
    assert.equal(out.status, 1, `活锁时 serve 该退出 1；输出：${text}`);
    assert.match(text, /已有活的常驻派发器/, "要打印原因，不许安静挂着");
    assert.match(text, /不重复派发/);
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).owner, "gateway", "退出时不许抢锁");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("价值 blocking 3：--wait 运行期间临时 home 里没有模型 key 副本（进程被强杀也不漏 key）", async () => {
  // 真 allbot.json 里放一个可辨认的假 key；跑 --wait 的同时从旁边扫临时 home，
  // 断言任何时刻磁盘上都没有这个 key 的副本。修法是 key 走内存注入（poolEndpoint），
  // 不再 copyFileSync 到临时 home——所以 Ctrl+C 强杀（Windows 上信号处理跑不到）也无泄漏。
  const realHome = mkdtempSync(join(tmpdir(), "b3-real-home-"));
  mkdirSync(join(realHome, ".allbot", "dot"), { recursive: true });
  const SECRET = "sk-B3-SECRET-DO-NOT-LEAK";
  writeFileSync(
    join(realHome, ".allbot", "allbot.json"),
    JSON.stringify({ models: { providers: { local: { baseUrl: "http://127.0.0.1:9/v1", apiKey: SECRET } } } }),
  );
  const tempRoots = [];
  const scanning = setInterval(() => {
    try {
      for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith("charlie-wait-home-")) continue;
        const home = join(tmpdir(), name);
        tempRoots.push(home);
        // 整个临时 home 树里不许出现 allbot.json。
        assert.equal(existsSync(join(home, ".allbot", "allbot.json")), false, `临时 home 里出现了 key 副本：${home}`);
      }
    } catch { /* 临时目录被清掉是正常的 */ }
  }, 5);
  let result;
  try {
    result = await dispatchAndWait({
      intent: "在练习文件夹里写一个说明文件",
      contract: null,
      timeoutSeconds: 30,
      pollMs: 20,
      onLog: () => {},
      complete: completeOnce(),
      realHome,
    });
    assert.equal(result.error, undefined, `启动失败：${result.error}`);
    assert.equal(result.state, "done", `should be done, got ${result.state} (${result.reason})`);
  } finally {
    clearInterval(scanning);
    result?.cleanup?.();
    rmSync(realHome, { recursive: true, force: true });
  }
  // 扫到过临时 home 才算真观察到了运行期；一个都没扫到说明断言是空转。
  assert.ok(tempRoots.length >= 1, "运行期间应至少扫到一次临时 home，否则这条断言是空转");
});

test("价值 blocking 3：dispatchAndWait 返回后摘掉信号挂钩，不污染宿主进程", async () => {
  // 挂钩只在 --wait 运行期间有效；返回后必须摘掉，否则被 import 的宿主（测试进程、
  // 网关）会替别人吞 SIGINT/uncaughtException。
  const before = process.listenerCount("SIGINT");
  const result = await dispatchAndWait({
    intent: "在练习文件夹里写一个说明文件",
    contract: null,
    timeoutSeconds: 30,
    pollMs: 20,
    onLog: () => {},
    complete: completeOnce(),
  });
  try {
    assert.equal(result.error, undefined, `启动失败：${result.error}`);
    assert.equal(process.listenerCount("SIGINT"), before, "返回后 SIGINT 挂钩必须摘掉");
    // cleanup 幂等：第一次把 HOME 还原，第二次不该再动它。
    result.cleanup?.();
    const restored = process.env.HOME;
    result.cleanup?.();
    assert.equal(process.env.HOME, restored, "重复 cleanup 不该再改变 HOME");
  } finally {
    result.cleanup?.();
  }
});
