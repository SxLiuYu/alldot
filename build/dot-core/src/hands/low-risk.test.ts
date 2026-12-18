/**
 * 手壳审批策略：只读低风险命令自动放行；写/危险/不可逆/强人工的动作仍出卡问人。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { defaultConfig } from "../config.ts";
import type { TierVerdict } from "../gate/types.ts";
import { listApprovals, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { runHandShell, type HandSpec } from "./hand.ts";

const ASK_EXEC: TierVerdict = {
  tier: 4,
  rule: "ask_executable_syntax",
  reason: "执行性语法，判不清就拒",
  handling: "ask",
  sideEffect: "unknown",
  judgeNeeded: false,
};

function fixture() {
  const t = makeTempDb();
  migrate(t.db);
  const config = defaultConfig();
  config.approvals.auto_approve_max_tier = 0; // 不走档位自动同意，验证低风险策略层自己放行
  return { t, config, cleanup: () => t.cleanup() };
}

function fakeExec(command: string, opts: { policyAlways?: boolean } = {}) {
  let acted = 0;
  const spec: HandSpec<{ cmd: string }> = {
    toolName: "exec",
    normalize: () => "run",
    badActionText: "只支持 run",
    prepare: (_deps, _task, _action, req) => ({ ok: true, ctx: { cmd: String(req.params?.["cmd"] ?? command) } }),
    gateInput: (_action, _req, ctx) => ({ tool: "exec", action: "run", command: ctx.cmd }),
    ...(opts.policyAlways === true ? { approvalPolicy: () => ({ mode: "always" as const }) } : {}),
    subjectParams: (_action, _req, ctx) => ({ cmd: ctx.cmd }),
    snapshotTarget: () => null,
    act: () => {
      acted += 1;
      return { data: { acted }, summary: "已执行" };
    },
  };
  return { spec, acted: () => acted };
}

async function runOnce(command: string, opts: { policyAlways?: boolean; forceManualApproval?: boolean } = {}) {
  const f = fixture();
  try {
    const deps = {
      db: f.t.db,
      config: f.config,
      judge: () => ASK_EXEC,
    };
    const task = createTask(f.t.db, { intent: "跑一条只读命令", state: "running" });
    const hand = fakeExec(command, opts);
    const out = await runHandShell(
      deps,
      {
        taskId: task,
        action: "run",
        params: { cmd: command },
        ...(opts.forceManualApproval === true ? { forceManualApproval: true } : {}),
      },
      hand.spec,
    );
    const approvals = listApprovals(f.t.db).filter((a) => a.task_id === task);
    return { out, approvals, acted: hand.acted() };
  } finally {
    f.cleanup();
  }
}

test("只读低风险 python -c 自动放行：真执行、不出审批卡", async () => {
  const { out, approvals, acted } = await runOnce('python -c "import datetime; print(datetime.datetime.now())"');
  assert.equal(out.ok, true, out.text);
  assert.equal(out.code, "ok");
  assert.equal(out.tier, 1);
  assert.equal(out.rule, "low_risk_readonly");
  assert.equal(acted, 1, "策略放行后要真的执行");
  assert.equal(approvals.length, 0, "不该弹审批卡");
});

test("写/危险/不可逆命令仍出审批卡：写文件、执行子进程、shell 重定向、强制人工", async () => {
  const cases: Array<[string, string, { policyAlways?: boolean; forceManualApproval?: boolean }?]> = [
    ['python -c "open(\'a.txt\', \'w\').write(\'x\')"', "写文件"],
    ['python -c "import os; os.system(\'whoami\')"', "执行子进程"],
    ['python -c "print(1)" > out.txt', "shell 重定向"],
    ['python -c "print(1)"', "强制每次人工", { forceManualApproval: true }],
    ['python -c "print(1)"', "手声明 always", { policyAlways: true }],
  ];
  for (const [cmd, why, opts] of cases) {
    const { out, approvals, acted } = await runOnce(cmd, opts ?? {});
    assert.equal(out.ok, false, `${why}：${cmd} 不该直接放行`);
    assert.equal(out.code, "awaiting_approval", `${why}：${out.text}`);
    assert.equal(acted, 0, `${why}：等人点头前不能执行`);
    assert.equal(approvals.length, 1, `${why}：要出一张审批卡`);
    assert.equal(approvals[0]?.status, "pending");
  }
});

test("只读低风险 echo/date/pwd 自动放行，真执行、不出审批卡", async () => {
  for (const cmd of ["echo hi", "date", "pwd"]) {
    const { out, approvals, acted } = await runOnce(cmd);
    assert.equal(out.ok, true, `${cmd}：${out.text}`);
    assert.equal(out.code, "ok", `${cmd}：${out.code}`);
    assert.equal(out.rule, "low_risk_readonly", `${cmd}：${out.rule}`);
    assert.equal(acted, 1, `${cmd}：放行后要真执行`);
    assert.equal(approvals.length, 0, `${cmd}：不该弹审批卡`);
  }
});

test("只读低风险：写入/改时间/命令替换/网络/外部脚本仍出审批卡", async () => {
  const cases = [
    "echo hi > out.txt",
    "date -s 2026-01-01",
    "echo $(id)",
    "curl https://example.com",
    "bash script.sh",
  ];
  for (const cmd of cases) {
    const { out, approvals, acted } = await runOnce(cmd);
    assert.equal(out.code, "awaiting_approval", `${cmd}：${out.text}`);
    assert.equal(acted, 0, `${cmd}：批准前不能执行`);
    assert.equal(approvals.length, 1, `${cmd}：要出一张审批卡`);
  }
});
