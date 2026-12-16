/**
 * src/gate/quoted-note.test.ts —— 引号里的中文备注不再把命令判成登录/密码/危险（2026-12-16 优化）。
 *
 * 真机 12-16 05:08 巡检：bash 用 python -c 写游标，python 字符串里的 note 写了
 * 「弱口令登录成功」，整条命令命中 identity_money 第 5 档交人手、任务失败（68 万 token）。
 * 英文命令词（rm / del / reg …）仍按完整文本判，`bash -c "rm -rf ./build"` 照样危险。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { judgeTier } from "./judge.ts";
import type { GateInput } from "./types.ts";

function bashInput(command: string, workspace: string): GateInput {
  return {
    tool: "bash",
    action: "run",
    command,
    args: { command, cwd: "." },
    target: ".",
    workspace,
    reversible: false,
  };
}

const ws = mkdtempSync(join(tmpdir(), "dot-gate-quote-"));
test.after(() => {
  rmSync(ws, { recursive: true, force: true });
});

test("引号里的中文备注写了「登录」：不再按 identity_money 第 5 档交人手", () => {
  const cmd = `python -c "import json; d={'note':'弱口令登录成功拿到 OAuth token'} ; json.dump(d, open('cursor.json','w'))"`;
  const verdict = judgeTier(bashInput(cmd, ws));
  assert.notEqual(verdict.rule, "identity_money");
  assert.notEqual(verdict.tier, 5);
});

test("引号里的中文备注含英文词「token」：整块当备注，不再命中 dangerous（2026-12-16 评估整改）", () => {
  const cmd = `python -c "d={'note':'弱口令登录成功拿到 OAuth token 和 JWT'}; print(d)"`;
  const verdict = judgeTier(bashInput(cmd, ws));
  assert.notEqual(verdict.rule, "dangerous");
  assert.notEqual(verdict.tier, 6);
});

test("引号里带中文备注的真实危险命令：强特征兜底仍判 6 档", () => {
  for (const cmd of [
    `powershell -Command "Remove-Item x -Recurse  # 清理临时文件"`,
    `python -c "import os; os.remove('tmp.txt')  # 清理临时文件"`,
  ]) {
    const verdict = judgeTier(bashInput(cmd, ws));
    assert.equal(verdict.tier, 6, `${cmd} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "dangerous");
  }
});

test("不带引号的中文关键词照旧命中", () => {
  const verdict = judgeTier(bashInput("bash run.sh 删除文件", ws));
  assert.equal(verdict.tier, 6);
  assert.equal(verdict.rule, "dangerous");
  // 对照：去掉危险词后不是 6 档
  const ok = judgeTier(bashInput("bash run.sh 仅整理", ws));
  assert.notEqual(ok.rule, "dangerous");
});

test("引号里的英文命令词照旧命中（bash -c \"rm -rf …\"）", () => {
  // 注意：带 / 的参数在 splitExecArgs 里按路径走，这里用不带斜杠的目标确保它留在 labelText 一路。
  const verdict = judgeTier(bashInput(`bash -c "rm -rf build*"`, ws));
  assert.equal(verdict.tier, 6);
  assert.equal(verdict.rule, "dangerous");
});
