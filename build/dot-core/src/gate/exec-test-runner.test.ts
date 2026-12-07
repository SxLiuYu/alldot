/**
 * src/gate/exec-test-runner.test.ts —— node 系测试运行器旗标的闸门回归。
 *
 * 钉住 2026-12-04 的回归：exec 手的 gateInput 补传 workspace 之后，`node --test`
 * 原先靠「工作区核对不了」被 scopeOrUnknown 抬到 4 档提问；工作区能确认在内了，
 * 它就掉回 2 档放行（hands/exec.test.ts 的「会执行代码的命令要人批」因此转红）。
 * 测试运行器会加载并执行测试文件里的任意代码，必须按执行面判 4 档，不依赖工作区
 * 是否已知。同时钉住反向：普通脚本（node build/tools/run-tests.mjs 一类）不受影响，
 * 仍按工作区内写放行，否则工人连全量测试都跑不了。
 *
 * 测试入口固定：node build/tools/run-tests.mjs --only exec-test-runner
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { execArgVerdict, judgeTier } from "./index.ts";

/** judgeTier 只做字符串比对、不读写磁盘；用临时目录当工作区，避免写死本机路径。 */
function withWorkspace<T>(run: (workspace: string) => T): T {
  const workspace = mkdtempSync(join(tmpdir(), "gate-ws-"));
  try {
    return run(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

// ────────────────────────────────────────────────────────────────────────────
// 1. 正例：测试运行器旗标全部 4 档
// ────────────────────────────────────────────────────────────────────────────

test("execArgVerdict 正例：node 的测试运行器旗标全部 4 档 ask_executable_syntax，markers 含旗标原文", () => {
  const positives: Array<[string[], string]> = [
    [["--test"], "--test"],
    [["--test", "foo.test.js"], "--test"],
    [["--test-only", "foo.test.js"], "--test-only"],
    [["--test-name-pattern", "foo", "foo.test.js"], "--test-name-pattern"],
    [["--test-reporter", "spec"], "--test-reporter"],
    [["--experimental-test-coverage"], "--experimental-test-coverage"],
  ];
  for (const [argv, marker] of positives) {
    const verdict = execArgVerdict("node", argv);
    const label = `node ${argv.join(" ")}`;
    assert.equal(verdict.tier, 4, `${label} → ${verdict.tier}/${verdict.decision}`);
    assert.equal(verdict.decision, "ask_executable_syntax", label);
    assert.equal(verdict.executableSyntax, true, label);
    assert.ok(verdict.markers.includes(marker), `${label} markers=${JSON.stringify(verdict.markers)}`);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 2. 作用域与反例：不许误伤
// ────────────────────────────────────────────────────────────────────────────

test("这条规则只作用于 node 系：别的程序带同形旗标不被它判成执行面", () => {
  for (const program of ["python", "git", "npm"]) {
    const verdict = execArgVerdict(program, ["--test"]);
    assert.notEqual(
      verdict.decision,
      "ask_executable_syntax",
      `${program} --test → ${verdict.tier}/${verdict.decision}`,
    );
  }
});

test("反例：普通脚本不受影响，node build/tools/run-tests.mjs 仍按工作区内写放行", () => {
  const plains: string[][] = [
    ["build/tools/run-tests.mjs"],
    ["build/tools/run-tests.mjs", "--only", "gate"],
    ["build.js"],
  ];
  for (const argv of plains) {
    const verdict = execArgVerdict("node", argv);
    const label = `node ${argv.join(" ")}`;
    assert.equal(verdict.tier, 2, `${label} → ${verdict.tier}/${verdict.decision}`);
    assert.equal(verdict.decision, "allow_workspace_write", label);
    assert.equal(verdict.executableSyntax, false, label);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 3. 判档端到端：这次回归的原样形状
// ────────────────────────────────────────────────────────────────────────────

test("judgeTier：工作区能确认在内时，node --test 仍判 4 档提问；同一形状下普通脚本才是 2 档", () => {
  withWorkspace((workspace) => {
    // 与 hands/exec.ts 的 gateInput 同形：workspace 传绝对根，target 传相对 cwd。
    const shape = (command: string) => ({
      tool: "exec",
      action: "exec",
      args: { command, cwd: "." },
      target: ".",
      workspace,
      reversible: false,
    });

    const testRun = judgeTier(shape("node --test"));
    assert.equal(testRun.tier, 4, `node --test → ${testRun.tier}/${testRun.rule}`);
    assert.equal(testRun.handling, "ask", `node --test handling=${testRun.handling}`);
    assert.equal(testRun.rule, "ask_executable_syntax", `node --test rule=${testRun.rule}`);

    // 对照组：证明这个形状下工作区确实核对得过（落的是 2 档，不是 workspace_unknown）。
    // 没有它，上面那条 4 档可能只是因为工作区没对上才成立。
    const plain = judgeTier(shape("node build/tools/run-tests.mjs"));
    assert.equal(plain.tier, 2, `node build/tools/run-tests.mjs → ${plain.tier}/${plain.rule}`);
    assert.equal(plain.rule, "exec_workspace_write");
  });
});
