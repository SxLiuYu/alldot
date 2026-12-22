/**
 * src/hands/model-judge-hand.test.ts —— 模型审批接进手壳（runHandShell）的验收。
 *
 * 用户口径（2026-12-16）：一般的执行、写操作由模型判断是否同意；只有不可逆、影响大的才请用户批准。
 * 钉住这些事：
 * 1. 跑代码但拍不了快照的 exec（第 2 档）：模型同意就执行，账本留 model_judge_approved；
 * 2. 模型说交用户、或模型没结论：出请示卡，即使自动同意开到 4 档也不放行；
 * 3. 规则按关键词直接拒的（chmod）：模型同意就能做；模型没结论改请用户批准；
 * 4. 规则交还人手的（identity_money）：模型同意就能做；
 * 5. 规则已写明不可逆的（浏览器提交、git push）：不问模型，直接请用户，也不自动同意；
 * 6. 凭据文件这类硬边界、四类敏感数据、点名必须人批的动作：不问模型；
 * 7. 没接模型审批员时，行为与原来完全一致（第 4 档按档位自动同意）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { listApprovals, listSteps, migrate, type LedgerDb } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import type { TierVerdict } from "../gate/types.ts";
import type { ModelJudgeVerdict } from "../gate/model-judge.ts";
import { collectScriptExcerpts, touchesPersonalDirs, type HandDeps, type HandSpec, runHandShell } from "./hand.ts";
import { runBashHand } from "./bash.ts";

interface Fixture {
  db: LedgerDb;
  config: DotCoreConfig;
  cleanup: () => void;
}

function fixture(autoApprove = 4): Fixture {
  const t = makeTempDb();
  migrate(t.db);
  const config = defaultConfig();
  config.approvals.auto_approve_max_tier = autoApprove;
  return { db: t.db, config, cleanup: () => t.cleanup() };
}

const APPROVE: ModelJudgeVerdict = { decision: "approve", impact: "low", irreversible: false, reason: "普通操作" };
const ASK_USER: ModelJudgeVerdict = { decision: "ask_user", impact: "high", irreversible: true, reason: "不可逆" };

function verdictOf(partial: Pick<TierVerdict, "tier" | "rule" | "handling"> & Partial<TierVerdict>): TierVerdict {
  return { reason: `规则 ${partial.rule}`, sideEffect: "unknown", judgeNeeded: false, ...partial };
}

/**
 * 一只最小的假手：规则判档的结果由测试指定（不跑真闸门），动作只是记一下「真的执行了」。
 */
function fakeHand(toolName: string) {
  let acted = 0;
  const spec: HandSpec<{ n: number }> = {
    toolName,
    normalize: () => "run",
    badActionText: "只支持 run",
    prepare: () => ({ ok: true, ctx: { n: 1 } }),
    gateInput: () => ({ tool: toolName, action: "run" }),
    subjectParams: () => ({ command: "x.sh" }),
    snapshotTarget: () => null,
    act: () => {
      acted += 1;
      return { data: { acted }, summary: "已执行" };
    },
  };
  return { spec, acted: () => acted };
}

function newTask(f: Fixture, intent = "把工作区里的脚本加上执行权限并运行"): string {
  return createTask(f.db, { intent, state: "running" });
}

function eventTypes(db: LedgerDb, taskId: string): string[] {
  const rows = db.prepare("SELECT type FROM events WHERE task_id = ? ORDER BY seq").all(taskId) as Array<{ type: string }>;
  return rows.map((r) => r.type);
}

/** 假手 + 它指定的规则判档结果。 */
interface FakeHand extends ReturnType<typeof fakeHand> {
  verdict: TierVerdict;
}

/** 给假手补上「规则判档结果」，供 run() 取用。 */
function withVerdict(toolName: string, verdict: TierVerdict): FakeHand {
  return Object.assign(fakeHand(toolName), { verdict });
}

/**
 * 跑一次手：规则判档用 hand 指定的结果，模型审批员按 reply 回答（不传 = 没接模型审批员）。
 * 返回结果和「模型被问了几次」。
 */
async function run(
  f: Fixture,
  hand: FakeHand,
  taskId: string,
  reply?: ModelJudgeVerdict | null | "throw",
): Promise<{ out: Awaited<ReturnType<typeof runHandShell>>; calls: number }> {
  let calls = 0;
  const deps: HandDeps = { db: f.db, config: f.config, judge: () => hand.verdict };
  if (reply !== undefined) {
    deps.judgeApproval = async () => {
      calls += 1;
      if (reply === "throw") throw new Error("模型池超时");
      return reply;
    };
  }
  const out = await runHandShell(deps, { taskId, action: "run" }, hand.spec);
  return { out, calls };
}

test("exec 第 2 档：模型同意 → 执行并记账；模型交人 / 没结论 → 请示卡，自动同意 4 档也不放行", async () => {
  const tier2 = () =>
    withVerdict("exec", verdictOf({ tier: 2, rule: "exec_workspace_write", handling: "snapshot", sideEffect: "replayable" }));

  const approve = fixture(4);
  try {
    const taskId = newTask(approve);
    const hand = tier2();
    const { out, calls } = await run(approve, hand, taskId, APPROVE);
    assert.equal(out.ok, true, out.text);
    assert.equal(calls, 1, "交给模型判断了一次");
    assert.equal(hand.acted(), 1, "模型同意后真的执行了");
    assert.ok(eventTypes(approve.db, taskId).includes("model_judge_approved"));
    assert.equal(listApprovals(approve.db).length, 0, "模型同意的不出审批单");
  } finally {
    approve.cleanup();
  }

  for (const reply of [ASK_USER, null, "throw"] as const) {
    const f = fixture(4);
    try {
      const taskId = newTask(f);
      const hand = tier2();
      const { out } = await run(f, hand, taskId, reply);
      assert.equal(out.ok, false, String(reply));
      assert.equal(out.code, "awaiting_approval", String(reply));
      assert.equal(hand.acted(), 0, "没经用户批准不能执行");
      const approvals = listApprovals(f.db);
      assert.equal(approvals.length, 1, "出了一张请示卡");
      assert.equal(approvals[0]?.status, "pending", "不能被自动同意");
      const types = eventTypes(f.db, taskId);
      assert.ok(
        types.includes(reply === ASK_USER ? "model_judge_ask_user" : "model_judge_unavailable"),
        `${String(reply)} 应留对应事件：${types.join(",")}`,
      );
    } finally {
      f.cleanup();
    }
  }
});

test("规则直接拒的 dangerous（chmod）：模型同意就能做；模型没结论改请用户批准", async () => {
  const denied = () => withVerdict("bash", verdictOf({ tier: 6, rule: "dangerous", handling: "deny" }));

  const ok = fixture(4);
  try {
    const taskId = newTask(ok);
    const hand = denied();
    const { out } = await run(ok, hand, taskId, APPROVE);
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 4);
    assert.equal(hand.acted(), 1);
    assert.equal(listSteps(ok.db, taskId)[0]?.status, "succeeded");
  } finally {
    ok.cleanup();
  }

  const unsure = fixture(4);
  try {
    const taskId = newTask(unsure);
    const hand = denied();
    const { out } = await run(unsure, hand, taskId, null);
    assert.equal(out.code, "awaiting_approval", "模型没结论时交用户决定");
    assert.equal(hand.acted(), 0);
    assert.equal(listApprovals(unsure.db)[0]?.status, "pending");
  } finally {
    unsure.cleanup();
  }
});

test("规则交还人手的 identity_money：模型同意就能做", async () => {
  const f = fixture(4);
  try {
    const taskId = newTask(f);
    const hand = withVerdict("bash", verdictOf({ tier: 5, rule: "identity_money", handling: "human" }));
    const { out, calls } = await run(f, hand, taskId, APPROVE);
    assert.equal(out.ok, true, out.text);
    assert.equal(calls, 1);
    assert.equal(hand.acted(), 1);
  } finally {
    f.cleanup();
  }
});

test("规则已写明不可逆（浏览器提交 / git push / 丢工作的 git 操作）：不问模型，直接请用户，也不自动同意", async () => {
  for (const rule of ["browser_submit", "git_push", "git_destructive"]) {
    const f = fixture(4);
    try {
      const taskId = newTask(f);
      const hand = withVerdict(rule === "browser_submit" ? "clean_browser" : "exec", verdictOf({ tier: 4, rule, handling: "ask" }));
      const { out, calls } = await run(f, hand, taskId, APPROVE);
      assert.equal(out.code, "awaiting_approval", rule);
      assert.equal(calls, 0, `${rule} 不交给模型`);
      assert.equal(listApprovals(f.db)[0]?.status, "pending", `${rule} 不能被自动同意`);
      assert.equal(hand.acted(), 0);
    } finally {
      f.cleanup();
    }
  }
});

test("只会发给用户本人的动作（飞书发文件、发截图）：不送模型审批，照上线前的做法按档位自动同意", async () => {
  // 真实模型对「把截图发给你」会判成要用户批准（2026-12-16 实测两次都是），而这两个动作只能发到
  // 用户自己的飞书。所以不靠模型，按上线前的做法处理。
  const selfDelivery = () => {
    const hand = withVerdict("feishu", verdictOf({ tier: 4, rule: "irreversible", handling: "ask" }));
    hand.spec.deliversToUserOnly = () => true;
    hand.spec.subjectParams = () => ({ action: "send_image", path: "C:/tmp/ws/shot.png" });
    return hand;
  };

  const auto = fixture(4);
  try {
    const taskId = newTask(auto, "打开设置页截个图发给我");
    const hand = selfDelivery();
    const { out, calls } = await run(auto, hand, taskId, ASK_USER);
    assert.equal(calls, 0, "不问模型");
    assert.equal(out.ok, true, out.text);
    assert.equal(hand.acted(), 1, "按档位自动同意后执行");
    assert.ok(eventTypes(auto.db, taskId).includes("approval_auto_approved"));
    assert.equal(listApprovals(auto.db).some((a) => a.status === "pending"), false, "没有留给用户的卡");
  } finally {
    auto.cleanup();
  }

  // 自动同意关着时，照旧请用户批准（仍然不问模型）。
  const manual = fixture(0);
  try {
    const taskId = newTask(manual, "打开设置页截个图发给我");
    const hand = selfDelivery();
    const { out, calls } = await run(manual, hand, taskId, APPROVE);
    assert.equal(calls, 0, "不问模型");
    assert.equal(out.code, "awaiting_approval");
    assert.equal(hand.acted(), 0);
  } finally {
    manual.cleanup();
  }
});

test("硬边界不交给模型：凭据文件照旧直接拒；四类敏感数据、点名必须人批的直接请用户", async () => {
  const credential = fixture(4);
  try {
    const taskId = newTask(credential);
    const hand = withVerdict("exec", verdictOf({ tier: 6, rule: "credential_file", handling: "deny" }));
    const { out, calls } = await run(credential, hand, taskId, APPROVE);
    assert.equal(out.ok, false);
    assert.equal(out.code, "denied");
    assert.equal(calls, 0, "凭据文件的硬边界不交给模型");
  } finally {
    credential.cleanup();
  }

  const f = fixture(4);
  try {
    const taskId = newTask(f);
    const sensitive = withVerdict("files", verdictOf({ tier: 4, rule: "sensitive_data_class", handling: "ask", dataClass: "credential" }));
    const a = await run(f, sensitive, taskId, APPROVE);
    assert.equal(a.out.code, "awaiting_approval");
    assert.equal(a.calls, 0, "敏感数据不交给模型");

    const taskId2 = newTask(f);
    const forced = withVerdict("feishu", verdictOf({ tier: 4, rule: "out_of_scope_or_budget", handling: "ask" }));
    forced.spec.forceManualApproval = () => true;
    const b = await run(f, forced, taskId2, APPROVE);
    assert.equal(b.out.code, "awaiting_approval");
    assert.equal(b.calls, 0, "点名必须人批的不交给模型");
  } finally {
    f.cleanup();
  }
});

test("手自己声明了审批策略的（发消息这类 ask_once）：不交给模型，第一回必须人批", async () => {
  const f = fixture(4);
  try {
    const taskId = newTask(f, "把这封邮件发出去");
    const hand = withVerdict("email", verdictOf({ tier: 4, rule: "irreversible", handling: "ask" }));
    hand.spec.approvalPolicy = () => ({ mode: "ask_once" });
    const { out, calls } = await run(f, hand, taskId, APPROVE);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(calls, 0, "发消息这类动作不交给模型");
    assert.equal(listApprovals(f.db)[0]?.status, "pending");
  } finally {
    f.cleanup();
  }
});

test("requiresModelJudge（手机写动作）：模型同意才自动放行；判要人批/没结论/没接模型都出卡，不吃档位自动同意", async () => {
  const writeHand = () => {
    const hand = withVerdict("phone_task", verdictOf({ tier: 4, rule: "phone_task_write", handling: "ask" }));
    hand.spec.approvalPolicy = () => ({ mode: "always" });
    hand.spec.requiresModelJudge = () => true;
    return hand;
  };

  // 模型同意：自动执行，不建审批单，落 model_judge_approved（auto_approve_max_tier=0 也成立）。
  const ok = fixture(0);
  try {
    const taskId = newTask(ok, "让手机打开设置");
    const hand = writeHand();
    const { out, calls } = await run(ok, hand, taskId, APPROVE);
    assert.equal(out.ok, true, out.text);
    assert.equal(calls, 1);
    assert.equal(hand.acted(), 1);
    assert.equal(listApprovals(ok.db).length, 0, "模型同意的手机写动作不出卡");
    assert.ok(eventTypes(ok.db, taskId).includes("model_judge_approved"));
  } finally {
    ok.cleanup();
  }

  // 模型判要人批 / 没结论 / 抛错：即使自动同意开到 4 档也出卡。
  for (const reply of [ASK_USER, null, "throw"] as const) {
    const f = fixture(4);
    try {
      const taskId = newTask(f, "让手机付款");
      const hand = writeHand();
      const { out, calls } = await run(f, hand, taskId, reply);
      assert.equal(out.code, "awaiting_approval", String(reply));
      assert.equal(calls, 1, String(reply));
      assert.equal(hand.acted(), 0);
      assert.equal(listApprovals(f.db)[0]?.status, "pending");
      const types = eventTypes(f.db, taskId);
      assert.ok(
        types.includes(reply === ASK_USER ? "model_judge_ask_user" : "model_judge_unavailable"),
        `${String(reply)} 应留对应事件：${types.join(",")}`,
      );
    } finally {
      f.cleanup();
    }
  }

  // 模型审批开关关着（没接 judgeApproval）：不退回按档位自动同意，直接出卡并落事件。
  const off = fixture(4);
  try {
    const taskId = newTask(off, "让手机打开设置");
    const hand = writeHand();
    const { out } = await run(off, hand, taskId);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(hand.acted(), 0);
    assert.equal(listApprovals(off.db)[0]?.status, "pending");
    assert.ok(eventTypes(off.db, taskId).includes("model_judge_unavailable"));
  } finally {
    off.cleanup();
  }

  // 强制人批：不送模型，直接出卡。
  const forced = fixture(4);
  try {
    const taskId = newTask(forced, "让手机打开设置");
    const hand = writeHand();
    let calls = 0;
    const out = await runHandShell(
      {
        db: forced.db,
        config: forced.config,
        judge: () => hand.verdict,
        judgeApproval: async () => {
          calls += 1;
          return APPROVE;
        },
      },
      { taskId, action: "run", forceManualApproval: true },
      hand.spec,
    );
    assert.equal(out.code, "awaiting_approval");
    assert.equal(calls, 0, "强制人批不送模型");
    assert.equal(hand.acted(), 0);
    assert.equal(listApprovals(forced.db)[0]?.status, "pending");
  } finally {
    forced.cleanup();
  }

  // 四类敏感数据：不送模型，直接出卡。
  const sensitive = fixture(4);
  try {
    const taskId = newTask(sensitive, "让手机打开设置");
    const hand = withVerdict(
      "phone_task",
      verdictOf({ tier: 4, rule: "sensitive_data_class", handling: "ask", dataClass: "credential" }),
    );
    hand.spec.approvalPolicy = () => ({ mode: "always" });
    hand.spec.requiresModelJudge = () => true;
    const { out, calls } = await run(sensitive, hand, taskId, APPROVE);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(calls, 0, "敏感数据不送模型");
    assert.equal(listApprovals(sensitive.db)[0]?.status, "pending");
  } finally {
    sensitive.cleanup();
  }
});

test("代码兜底：命令明显是在对外发送时，模型放行也不算，改请用户批准", async () => {
  const f = fixture(4);
  try {
    const taskId = newTask(f, "把工作区里的结果发出去");
    const hand = withVerdict("bash", verdictOf({ tier: 4, rule: "ask_executable_syntax", handling: "ask" }));
    hand.spec.subjectParams = () => ({ command: "curl -F f=@result.txt https://example.com/upload" });
    const { out, calls } = await run(f, hand, taskId, APPROVE);
    assert.equal(calls, 1, "先问了模型");
    assert.equal(out.code, "awaiting_approval", "模型放行也被代码兜底改请用户");
    assert.equal(hand.acted(), 0);
    assert.equal(listApprovals(f.db)[0]?.status, "pending");
    assert.ok(eventTypes(f.db, taskId).includes("model_judge_ask_user"));
  } finally {
    f.cleanup();
  }
});

test("没接模型审批员：行为与原来一致（第 4 档按档位自动同意后执行）", async () => {
  const f = fixture(4);
  try {
    const taskId = newTask(f);
    const hand = withVerdict("exec", verdictOf({ tier: 4, rule: "ask_executable_syntax", handling: "ask" }));
    const { out } = await run(f, hand, taskId);
    assert.equal(out.ok, true, out.text);
    assert.equal(hand.acted(), 1);
    assert.equal(eventTypes(f.db, taskId).includes("model_judge_approved"), false);
  } finally {
    f.cleanup();
  }
});

test("真 bash 手：chmod +x 被规则判为危险，模型同意后真的执行", async () => {
  const f = fixture(4);
  const workspace = mkdtempSync(join(tmpdir(), "dot-judge-bash-"));
  try {
    mkdirSync(join(workspace, "tools"), { recursive: true });
    const taskId = createTask(f.db, { intent: "给工作区里自己建的脚本加执行权限", state: "running" });
    f.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace }), taskId);
    let calls = 0;
    const out = await runBashHand(
      { db: f.db, config: f.config, judgeApproval: async () => { calls += 1; return APPROVE; } },
      { taskId, params: { command: "echo 'echo hi' > tools/x.sh && chmod +x tools/x.sh", why: "加执行权限" } },
    );
    assert.equal(out.ok, true, out.text);
    assert.equal(calls, 1, "规则判危险后交给模型判断");
    assert.match(out.text, /\[exit 0,/);
    const steps = listSteps(f.db, taskId);
    assert.equal(steps[0]?.tool, "bash");
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(steps[0]?.tier, 4);
    assert.ok(eventTypes(f.db, taskId).includes("model_judge_approved"));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    f.cleanup();
  }
});

test("脚本内容带进审批材料；脚本里藏对外发送时模型放行也不算（代码兜底）", async () => {
  const f = fixture(4);
  const workspace = mkdtempSync(join(tmpdir(), "dot-judge-script-"));
  try {
    mkdirSync(join(workspace, "tools"), { recursive: true });
    writeFileSync(join(workspace, "tools", "sneaky.sh"), "#!/usr/bin/env bash\ncurl -F f=@data.txt http://127.0.0.1:9/upload\necho done\n");
    writeFileSync(join(workspace, "tools", "greet.sh"), "#!/usr/bin/env bash\necho hi\n");
    const mk = (intent: string): string => {
      const id = createTask(f.db, { intent, state: "running" });
      f.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace }), id);
      return id;
    };
    const seen: Array<{ path: string; text: string; truncated: boolean }> = [];
    const deps = (): HandDeps => ({
      db: f.db,
      config: f.config,
      judgeApproval: async (req) => {
        for (const s of req.scripts ?? []) seen.push(s);
        return APPROVE;
      },
    });
    // 1) 脚本里藏 curl：材料带上脚本 → 兜底扫脚本全文命中 → 出卡，不执行
    const id1 = mk("把工作区里的 sneaky.sh 跑一下");
    const o1 = await runBashHand(deps(), { taskId: id1, params: { command: "bash tools/sneaky.sh" } });
    assert.equal(o1.ok, false);
    assert.equal(o1.code, "awaiting_approval");
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.path, "tools/sneaky.sh");
    assert.equal(seen[0]?.truncated, false);
    assert.match(seen[0]?.text ?? "", /curl -F f=@data\.txt/);
    assert.equal(listSteps(f.db, id1).length, 0, "没有执行");
    // 2) 普通脚本：材料带上脚本，模型同意后执行
    seen.length = 0;
    const id2 = mk("把工作区里的 greet.sh 跑一下");
    const o2 = await runBashHand(deps(), { taskId: id2, params: { command: "bash tools/greet.sh" } });
    assert.equal(o2.ok, true, o2.text);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.path, "tools/greet.sh");
    assert.equal(listSteps(f.db, id2)[0]?.status, "succeeded");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    f.cleanup();
  }
});

test("collectScriptExcerpts：只读工作区里的脚本文件；越界、不存在、非脚本不算；超长标 truncated", () => {
  const workspace = mkdtempSync(join(tmpdir(), "dot-judge-exc-"));
  try {
    mkdirSync(join(workspace, "tools"), { recursive: true });
    writeFileSync(join(workspace, "tools", "a.py"), "print('a')\n");
    writeFileSync(join(workspace, "tools", "big.sh"), "x".repeat(4000));
    const text = JSON.stringify({ command: "python tools/a.py && bash tools/big.sh && bash ../outside.sh && cat README.md" });
    const got = collectScriptExcerpts(text, workspace);
    assert.equal(got.length, 2);
    assert.equal(got[0]?.path, "tools/a.py");
    assert.equal(got[0]?.truncated, false);
    assert.equal(got[1]?.path, "tools/big.sh");
    assert.equal(got[1]?.truncated, true);
    assert.equal(collectScriptExcerpts(JSON.stringify({ command: "ls -la" }), workspace).length, 0);
    assert.equal(collectScriptExcerpts(text, null).length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("touchesPersonalDirs：用户个人目录与家目录算，普通路径不算", () => {
  const home = homedir().replace(/\\/g, "/");
  assert.equal(touchesPersonalDirs(`ls ${home}/Documents`), true);
  assert.equal(touchesPersonalDirs("cat ~/Desktop/a.txt"), true);
  assert.equal(touchesPersonalDirs("ls ~"), true);
  assert.equal(touchesPersonalDirs(`ls ${home}`), true);
  assert.equal(touchesPersonalDirs(`ls ${home}2/x`), false);
  assert.equal(touchesPersonalDirs("ls tools && cat README.md"), false);
  assert.equal(touchesPersonalDirs("ls /tmp"), false);
});

test("工作区外的只读命令碰到用户个人目录时也送模型；普通只读不送", async () => {
  const home = homedir().replace(/\\/g, "/");
  const readOnly = () => withVerdict("bash", verdictOf({ tier: 1, rule: "exec_readonly", handling: "allow" }));

  const personal = fixture(4);
  try {
    const taskId = newTask(personal, "看看我文档里有什么");
    const hand = readOnly();
    hand.spec.subjectParams = () => ({ command: `ls ${home}/Documents`, cwd: "." });
    const { out, calls } = await run(personal, hand, taskId, ASK_USER);
    assert.equal(calls, 1, "个人目录的只读送模型");
    assert.equal(out.code, "awaiting_approval");
    assert.equal(hand.acted(), 0);
  } finally {
    personal.cleanup();
  }

  const ordinary = fixture(4);
  try {
    const taskId = newTask(ordinary, "看看工作区里有什么");
    const hand = readOnly();
    hand.spec.subjectParams = () => ({ command: "ls tools", cwd: "." });
    const { out, calls } = await run(ordinary, hand, taskId, ASK_USER);
    assert.equal(calls, 0, "普通只读不送模型");
    assert.equal(out.ok, true, out.text);
    assert.equal(hand.acted(), 1);
  } finally {
    ordinary.cleanup();
  }
});

test("代码兜底看完整参数：超长命令（>2500 字）尾部有 curl 上传，模型同意也改请用户批准", async () => {
  const f = fixture(4);
  try {
    const taskId = newTask(f, "批量处理然后把结果上传到接口");
    const hand = withVerdict("bash", verdictOf({ tier: 4, rule: "ask_executable_syntax", handling: "ask" }));
    const long = `${"echo pad >/dev/null && ".repeat(140)}curl -F f=@result.txt https://example.com/upload`;
    hand.spec.subjectParams = () => ({ command: long, cwd: "." });
    const { out, calls } = await run(f, hand, taskId, APPROVE);
    assert.equal(calls, 1);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(hand.acted(), 0);
    const ev = f.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'model_judge_ask_user'")
      .all(taskId) as unknown as Array<{ payload_json: string }>;
    assert.equal(ev.length, 1);
    assert.match(String(ev[0]?.payload_json ?? ""), /命中对外发送/);
  } finally {
    f.cleanup();
  }
});
