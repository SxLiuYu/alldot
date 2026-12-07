/**
 * src/selfimprove/deploy.test.ts —— 部署这条路的验收。
 *
 * 每组测试都在临时仓库里跑：临时根下造出 build/dot-core/src/...、写一个 pending 补丁，
 * 检查器一律注入（不跑真的全量测试，那要 50 秒且与这里的判断无关）。
 *
 * 要钉住的四件事：
 * 1. 成功：真改了源码、补丁从 pending 挪到 applied、写了重启请求；
 * 2. 测试红：源码回滚到原样、补丁留着（下次还能再试）、记 self_deploy_rollback；
 * 3. 黑名单：pending 里就算塞了 gate 的补丁，部署前再查一遍也要拒；
 * 4. 打不上（上下文对不上）：一个字节都不写。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { APPLIED_DIR, deployPendingPatch, PENDING_DIR, splitPatchByFile } from "./index.ts";
import { HEALTH_EVENT_PENDING } from "./health.ts";
import type { SelfImproveConfigSlice } from "./types.ts";

function cfg(enabled = true): SelfImproveConfigSlice {
  return { self_improve: { enabled, max_proposals_per_day: 2 } };
}

interface Repo {
  root: string;
  patchId: string;
  reloadPath: string;
  cleanup: () => void;
}

/** 造一个最小仓库：一个可改的文件 + 一个 pending 补丁。 */
function makeRepo(patchBody: string, target = "build/dot-core/src/dispatch/prompt.ts"): Repo {
  const root = mkdtempSync(join(tmpdir(), "dot-deploy-test-"));
  const file = join(root, ...target.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "第一行\n第二行\n第三行\n", "utf8");
  const patchId = "prop_test1";
  const pending = join(root, PENDING_DIR);
  mkdirSync(pending, { recursive: true });
  writeFileSync(join(pending, `${patchId}.patch`), patchBody, "utf8");
  return {
    root,
    patchId,
    reloadPath: join(root, ".state", "reload-request.json"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function goodPatch(target = "build/dot-core/src/dispatch/prompt.ts"): string {
  return [
    `--- a/${target}`,
    `+++ b/${target}`,
    "@@ -1,3 +1,3 @@",
    " 第一行",
    "-第二行",
    "+第二行（改过）",
    " 第三行",
    "",
  ].join("\n");
}

test("splitPatchByFile：一个文件的补丁拆成一段，路径归一", () => {
  const sections = splitPatchByFile(goodPatch());
  assert.equal(sections.length, 1);
  assert.equal(sections[0]?.path, "build/dot-core/src/dispatch/prompt.ts");
});

test("部署成功：真改了源码、补丁挪到 applied、写了重启请求、记 self_deploy_ok", () => {
  const t = makeTempDb();
  const r = makeRepo(goodPatch());
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "注入：过了" }),
    });
    assert.equal(out.ok, true, out.reason);
    assert.equal(out.files.length, 1);
    assert.equal(out.reloadRequested, true);

    const content = readFileSync(join(r.root, "build/dot-core/src/dispatch/prompt.ts"), "utf8");
    assert.match(content, /第二行（改过）/);

    assert.equal(existsSync(join(r.root, PENDING_DIR, `${r.patchId}.patch`)), false);
    assert.equal(existsSync(join(r.root, APPLIED_DIR, `${r.patchId}.patch`)), true);

    const req = JSON.parse(readFileSync(r.reloadPath, "utf8")) as { patchId: string };
    assert.equal(req.patchId, r.patchId);

    const ev = t.db.prepare("SELECT type FROM events WHERE type = 'self_deploy_ok'").get() as { type: string };
    assert.equal(ev.type, "self_deploy_ok");

    // 部署成功后立刻记一条健康基线 pending（doneRate / avg_steps 来自当前账本）。
    const healthRow = t.db
      .prepare(`SELECT type, payload_json FROM events WHERE type = ?`)
      .get(HEALTH_EVENT_PENDING) as { type: string; payload_json: string } | undefined;
    assert.ok(healthRow, "成功路径必须记一条 pending 健康事件");
    const health = JSON.parse(healthRow.payload_json) as {
      patch_id: string;
      at: string;
      done_rate: number;
      avg_steps: number;
    };
    assert.equal(health.patch_id, r.patchId);
    assert.equal(typeof health.at, "string");
    assert.equal(typeof health.done_rate, "number");
    assert.equal(typeof health.avg_steps, "number");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("部署后测试红：源码回滚原样、补丁留着、记 self_deploy_rollback", () => {
  const t = makeTempDb();
  const r = makeRepo(goodPatch());
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: false, detail: "注入：测试红" }),
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "checks_failed");
    assert.equal(out.rollback?.ok, true, "正常回滚要如实报成功");

    const content = readFileSync(join(r.root, "build/dot-core/src/dispatch/prompt.ts"), "utf8");
    assert.equal(content, "第一行\n第二行\n第三行\n", "源码必须一个字节都没变");
    assert.equal(existsSync(join(r.root, PENDING_DIR, `${r.patchId}.patch`)), true, "补丁要留着，下次还能再试");
    assert.equal(existsSync(join(r.root, APPLIED_DIR, `${r.patchId}.patch`)), false);
    assert.equal(existsSync(r.reloadPath), false, "没部署成功就不该请求重启");

    const ev = t.db.prepare("SELECT type FROM events WHERE type = 'self_deploy_rollback'").get() as { type: string };
    assert.equal(ev.type, "self_deploy_rollback");

    // 回滚路径绝不记健康基线：明天不该回看一个没上线的补丁。
    const healthRow = t.db
      .prepare(`SELECT type FROM events WHERE type = ?`)
      .get(HEALTH_EVENT_PENDING);
    assert.equal(healthRow, undefined);
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("pending 里塞了黑名单文件的补丁：部署前再查一遍也要拒，源码不动", () => {
  const t = makeTempDb();
  const gateTarget = "build/dot-core/src/gate/policy.ts";
  const r = makeRepo(goodPatch(gateTarget), gateTarget);
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "不该跑到这里" }),
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "gate");
    assert.equal(readFileSync(join(r.root, ...gateTarget.split("/")), "utf8"), "第一行\n第二行\n第三行\n");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("补丁上下文对不上：整单放弃，一个字节都不写", () => {
  const t = makeTempDb();
  const target = "build/dot-core/src/dispatch/prompt.ts";
  const mismatch = [
    `--- a/${target}`,
    `+++ b/${target}`,
    "@@ -1,3 +1,3 @@",
    " 完全不一样的第一行",
    "-某行",
    "+某行（改过）",
    " 别的行",
    "",
  ].join("\n");
  const r = makeRepo(mismatch, target);
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "不该跑到这里" }),
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "patch_conflict");
    assert.equal(readFileSync(join(r.root, ...target.split("/")), "utf8"), "第一行\n第二行\n第三行\n");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("开关关着：一律不部署（fail-closed）", () => {
  const t = makeTempDb();
  const r = makeRepo(goodPatch());
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(false),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "不该跑到这里" }),
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "disabled");
    assert.equal(readFileSync(join(r.root, "build/dot-core/src/dispatch/prompt.ts"), "utf8"), "第一行\n第二行\n第三行\n");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("checks 失败 + 回滚失败：rule 仍 checks_failed、rollback.ok=false、事件带 backup_dir、reason 含备份目录与失败文件", () => {
  const t = makeTempDb();
  const target = "build/dot-core/src/dispatch/prompt.ts";
  const r = makeRepo(goodPatch(target), target);
  try {
    migrate(t.db);
    const abs = join(r.root, ...target.split("/"));
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => {
        // 把目标文件换成一个同名目录：回滚写这个路径会抛（writeFileSync → EISDIR/EPERM）。
        rmSync(abs, { force: true });
        mkdirSync(abs, { recursive: true });
        return { ok: false, detail: "注入：测试红" };
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "checks_failed");
    assert.ok(out.rollback !== null);
    assert.equal(out.rollback?.ok, false);
    assert.equal(out.rollback?.failed[0]?.path, target);
    assert.deepEqual(out.rollback?.restored, [], "唯一的目标文件写不回去，restored 必须是空的");
    assert.deepEqual(out.files, [target], "被改的文件要如实回报");
    assert.match(out.reason, /回滚未完成/);
    assert.ok((out.backupDir ?? "") !== "" && out.reason.includes(out.backupDir ?? "___"), "reason 要带备份目录");
    assert.ok(out.reason.includes(target), "reason 要带失败文件名");

    const row = t.db
      .prepare("SELECT payload_json FROM events WHERE type = 'self_deploy_rollback'")
      .get() as { payload_json: string } | undefined;
    assert.ok(row, "回滚失败也必须记 self_deploy_rollback");
    const payload = JSON.parse(row.payload_json) as { rollback_ok: boolean; backup_dir: string; rule: string };
    assert.equal(payload.rollback_ok, false);
    assert.ok((payload.backup_dir ?? "") !== "", "事件要带 backup_dir");
    assert.equal(payload.rule, "checks_failed");

    assert.equal(existsSync(join(r.root, PENDING_DIR, `${r.patchId}.patch`)), true, "补丁要留着");
    assert.equal(existsSync(r.reloadPath), false, "回滚失败不该请求重启");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});

test("写盘失败 + 回滚失败：rule 仍 write_failed、rollback.ok=false、事件带 backup_dir、reason 先写盘失败后回滚未完成", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("root 下 chmod 只读不生效，跳过");
    return;
  }
  const tmp = makeTempDb();
  const target = "build/dot-core/src/dispatch/prompt.ts";
  const r = makeRepo(goodPatch(target), target);
  const abs = join(r.root, ...target.split("/"));
  try {
    migrate(tmp.db);
    chmodSync(abs, 0o444); // 只读：写盘与回滚写同一路径都会抛 EPERM
    const out = deployPendingPatch({
      db: tmp.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "不该跑到这里：写盘就先失败了" }),
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "write_failed");
    assert.ok(out.rollback !== null);
    assert.equal(out.rollback?.ok, false);
    assert.match(out.reason, /写盘失败/);
    assert.match(out.reason, /回滚未完成/);
    assert.ok(out.reason.indexOf("写盘失败") < out.reason.indexOf("回滚未完成"), "先写盘失败再回滚结论");
    assert.ok((out.backupDir ?? "") !== "" && out.reason.includes(out.backupDir ?? "___"), "reason 要带备份目录");
    assert.ok(out.reason.includes(target), "reason 要带失败文件名");
    assert.deepEqual(out.files, [target]);

    const row = tmp.db
      .prepare("SELECT payload_json FROM events WHERE type = 'self_deploy_rollback'")
      .get() as { payload_json: string } | undefined;
    assert.ok(row);
    const payload = JSON.parse(row.payload_json) as { rollback_ok: boolean; backup_dir: string; rule: string };
    assert.equal(payload.rollback_ok, false);
    assert.ok((payload.backup_dir ?? "") !== "");
    assert.equal(payload.rule, "write_failed");
  } finally {
    try {
      chmodSync(abs, 0o666);
    } catch {
      // 目录已被换掉就忽略
    }
    r.cleanup();
    tmp.cleanup();
  }
});

/** 两文件补丁：用 diff --git 头分段，避免 +++ 行串段。 */
function twoFilePatch(f1: string, f2: string): string {
  const hunk = [" 第一行", "-第二行", "+第二行（改过）", " 第三行"];
  return [
    `diff --git a/${f1} b/${f1}`,
    `--- a/${f1}`,
    `+++ b/${f1}`,
    "@@ -1,3 +1,3 @@",
    ...hunk,
    `diff --git a/${f2} b/${f2}`,
    `--- a/${f2}`,
    `+++ b/${f2}`,
    "@@ -1,3 +1,3 @@",
    ...hunk,
    "",
  ].join("\n");
}

test("尽力而为不中断：第一个文件回滚失败不影响第二个，事件照记", () => {
  const tmp = makeTempDb();
  const f1 = "build/dot-core/src/a.ts";
  const f2 = "build/dot-core/src/b.ts";
  const root = mkdtempSync(join(tmpdir(), "dot-deploy-test-"));
  for (const rel of [f1, f2]) {
    const p = join(root, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "第一行\n第二行\n第三行\n", "utf8");
  }
  const patchId = "prop_two";
  const pending = join(root, PENDING_DIR);
  mkdirSync(pending, { recursive: true });
  writeFileSync(join(pending, `${patchId}.patch`), twoFilePatch(f1, f2), "utf8");
  const abs1 = join(root, ...f1.split("/"));
  try {
    migrate(tmp.db);
    const out = deployPendingPatch({
      db: tmp.db,
      root,
      patchId,
      config: cfg(),
      reloadRequestPath: join(root, ".state", "reload-request.json"),
      runChecks: () => {
        rmSync(abs1, { force: true });
        mkdirSync(abs1, { recursive: true });
        return { ok: false, detail: "注入：测试红" };
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "checks_failed");
    assert.equal(out.rollback?.ok, false);
    assert.deepEqual(out.rollback?.failed.map((f) => f.path), [f1]);
    assert.ok(out.rollback?.restored.includes(f2), "第二个文件要还原");
    assert.equal(readFileSync(join(root, ...f2.split("/")), "utf8"), "第一行\n第二行\n第三行\n");

    const row = tmp.db
      .prepare("SELECT payload_json FROM events WHERE type = 'self_deploy_rollback'")
      .get() as { payload_json: string } | undefined;
    assert.ok(row, "回滚哪怕部分失败也必须记 self_deploy_rollback");
    const payload = JSON.parse(row.payload_json) as {
      rollback_ok: boolean;
      backup_dir: string;
      rollback_failed: Array<{ path: string }>;
    };
    assert.equal(payload.rollback_ok, false);
    assert.ok((payload.backup_dir ?? "") !== "");
    assert.deepEqual(payload.rollback_failed.map((f) => f.path), [f1]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("外层兜底：注入抛错的读取器 → 不抛、rule=internal、记 self_deploy_crashed、不多记 self_deploy_failed", () => {
  const t = makeTempDb();
  const target = "build/dot-core/src/dispatch/prompt.ts";
  const r = makeRepo(goodPatch(target), target);
  try {
    migrate(t.db);
    const out = deployPendingPatch({
      db: t.db,
      root: r.root,
      patchId: r.patchId,
      config: cfg(),
      reloadRequestPath: r.reloadPath,
      runChecks: () => ({ ok: true, detail: "不该跑到这里" }),
      readFileText: () => {
        throw new Error("注入：读炸了");
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.rule, "internal");
    assert.match(out.reason, /内部错误/);

    const crashed = t.db
      .prepare("SELECT payload_json FROM events WHERE type = 'self_deploy_crashed'")
      .get() as { payload_json: string } | undefined;
    assert.ok(crashed, "必须记 self_deploy_crashed");
    const payload = JSON.parse(crashed.payload_json) as { rule: string; patch_id: string; stack: string };
    assert.equal(payload.rule, "internal");
    assert.equal(payload.patch_id, r.patchId);
    assert.equal(typeof payload.stack, "string");

    const failedRow = t.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'self_deploy_failed'")
      .get() as { n: number };
    assert.equal(failedRow.n, 0, "不要多记 self_deploy_failed");
  } finally {
    r.cleanup();
    t.cleanup();
  }
});
