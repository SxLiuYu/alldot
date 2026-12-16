/**
 * src/gate/model-judge-hardening.test.ts —— 2026-12-16 评估整改的审批员侧验收：
 *   1. runModelJudge 重试与原调用共用总预算（不再每次各给 25 秒）；
 *   2. 审批缓存键含 materials（换内容不会复用旧判定）；
 *   3. 超大脚本在提示词里标「超过 256KB 没读全」。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  modelJudgeMemoKey,
  runModelJudge,
  buildModelJudgePrompt,
  type ModelJudgeRequest,
  type ModelJudgeVerdict,
} from "./model-judge.ts";

function req(overrides: Partial<ModelJudgeRequest> = {}): ModelJudgeRequest {
  return {
    taskId: "task_x",
    intent: "把结果写到文件里",
    tool: "exec",
    action: "run",
    argsText: '{"cmd":"node build.js"}',
    rule: "unclear",
    tier: 4,
    reason: "测试",
    workspaceHint: '{"workspace":"C:/tmp/ws"}',
    ...overrides,
  };
}

const GOOD: ModelJudgeVerdict = { decision: "approve", impact: "low", irreversible: false, reason: "普通操作" };

test("runModelJudge：重试共用预算，第二次拿到的 timeoutMs 不超过总预算，且逐次变小", async () => {
  const timeouts: Array<number | undefined> = [];
  let calls = 0;
  const verdict = await runModelJudge(
    req(),
    async (_prompt, timeoutMs) => {
      calls += 1;
      timeouts.push(timeoutMs);
      if (calls === 1) return "不是 JSON";
      return JSON.stringify(GOOD);
    },
    { retries: 1, budgetMs: 25_000 },
  );
  assert.equal(verdict?.decision, "approve");
  assert.equal(calls, 2);
  assert.ok((timeouts[0] ?? 0) > 0 && (timeouts[0] ?? 0) <= 25_000, `第一次 timeoutMs=${timeouts[0]}`);
  assert.ok((timeouts[1] ?? 0) > 0 && (timeouts[1] ?? 0) <= (timeouts[0] ?? 0), `第二次 timeoutMs=${timeouts[1]}`);
});

test("runModelJudge：预算剩得不够就不重问（只调一次，返回 null）", async () => {
  let calls = 0;
  const verdict = await runModelJudge(
    req(),
    async () => {
      calls += 1;
      return "不是 JSON";
    },
    { retries: 1, budgetMs: 50, minRetryMs: 2_000 },
  );
  assert.equal(verdict, null);
  assert.equal(calls, 1, "预算 50ms 不够最小重试额度，不该重问");
});

test("modelJudgeMemoKey：materials 不同 → 键不同；相同 → 键相同", () => {
  const a = req({ materials: [{ label: "邮件正文", text: "明天开会" }] });
  const b = req({ materials: [{ label: "邮件正文", text: "明天取消" }] });
  const a2 = req({ materials: [{ label: "邮件正文", text: "明天开会" }] });
  assert.notEqual(modelJudgeMemoKey(a), modelJudgeMemoKey(b));
  assert.equal(modelJudgeMemoKey(a), modelJudgeMemoKey(a2));
  assert.notEqual(modelJudgeMemoKey(req()), modelJudgeMemoKey(a));
});

test("buildModelJudgePrompt：超大脚本在提示词里标明没读全", () => {
  const prompt = buildModelJudgePrompt(
    req({ scripts: [{ path: "tools/big.sh", text: "#!/bin/bash\necho hi\n", truncated: true, oversized: true }] }),
  );
  assert.match(prompt, /超过 256KB 没读全/);
  assert.match(prompt, /不能判 approve/);
});
