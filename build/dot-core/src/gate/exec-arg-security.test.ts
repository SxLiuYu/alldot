/**
 * src/gate/exec-arg-security.test.ts —— 可执行性参数（-r/--require/--import/-m）的闸门回归。
 *
 * 钉住 2026-12-02 复审结论：node -r/--require/--import/--loader/--experimental-loader
 * 与 python -m 都能在启动时执行任意代码，必须同 python -c 一样判 4 档
 * ask_executable_syntax；同时字母旗标不得全局化，git/tsc 的 -m、ls/grep/rg 的 -r
 * 仍按原档位放行。最后验证 exec 手第 2 档的账本口径是 unavailable_exec。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getArtifact, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { execArgVerdict, judgeTier } from "./index.ts";
import { runExecHand } from "../hands/exec.ts";

const WORKSPACE = "C:/Users/user/Documents/研究/dot";

// ────────────────────────────────────────────────────────────────────────────
// 1. 正例：启动即执行代码的旗标全部 4 档
// ────────────────────────────────────────────────────────────────────────────

test("execArgVerdict 正例：node -r/--require/--import/--loader 与 python -m 全部 4 档且 markers 含旗标原文", () => {
  const positives: Array<[string, string[], string]> = [
    ["node", ["-r", "./x.js", "app.js"], "-r"],
    ["node", ["--require", "./x.js", "app.js"], "--require"],
    ["node", ["--import", "./x.mjs", "app.js"], "--import"],
    ["node", ["--require=./x.js", "app.js"], "--require=./x.js"],
    ["node", ["--loader", "ts-node/esm", "app.js"], "--loader"],
    ["node", ["--experimental-loader", "./l.js", "app.js"], "--experimental-loader"],
    ["python", ["-m", "http.server"], "-m"],
    ["python", ["-m", "some.pkg.mod"], "-m"],
    ["python3", ["-m", "pytest"], "-m"],
  ];
  for (const [program, argv, marker] of positives) {
    const verdict = execArgVerdict(program, argv);
    const label = `${program} ${argv.join(" ")}`;
    assert.equal(verdict.tier, 4, `${label} → ${verdict.tier}/${verdict.decision}`);
    assert.equal(verdict.decision, "ask_executable_syntax", label);
    assert.equal(verdict.refuseIfUnclear, true, label);
    assert.ok(verdict.markers.includes(marker), `${label} markers=${JSON.stringify(verdict.markers)}`);
  }

  // 整条命令字符串形态（judge 走内置钩子时 command 是字符串）。
  const asCommand = execArgVerdict("", "node -r ./x.js app.js");
  assert.equal(asCommand.tier, 4, JSON.stringify(asCommand));
  assert.ok(asCommand.markers.includes("-r"), JSON.stringify(asCommand.markers));
});

// ────────────────────────────────────────────────────────────────────────────
// 2. 反例：字母旗标不得全局化误伤
// ────────────────────────────────────────────────────────────────────────────

test("execArgVerdict 反例锁死：字母旗标不得全局化误伤普通程序", () => {
  // git commit -m / tsc -m 的 -m 不是 python 的模块执行。
  assert.equal(
    execArgVerdict("git", ["commit", "-m", "wip"]).tier,
    2,
    JSON.stringify(execArgVerdict("git", ["commit", "-m", "wip"])),
  );
  assert.equal(execArgVerdict("tsc", ["-m", "esnext", "src/index.ts"]).tier, 2);
  // ls/grep/rg 的 -r 是递归，不是 node 的 require。
  assert.equal(execArgVerdict("ls", ["-r"]).tier, 1);
  assert.equal(execArgVerdict("grep", ["-r", "foo", "src"]).tier, 1);
  assert.equal(execArgVerdict("rg", ["-r", "foo"]).tier, 1);
  // --print 是 eslint 的只读用法，不得打成 4 档。
  assert.equal(
    execArgVerdict("eslint", ["--print-config", "src/a.ts"]).tier,
    2,
    JSON.stringify(execArgVerdict("eslint", ["--print-config", "src/a.ts"])),
  );
});

// ────────────────────────────────────────────────────────────────────────────
// 3. 控制组：原有档位不变
// ────────────────────────────────────────────────────────────────────────────

test("execArgVerdict 控制组不变：node app.js=2、python -c=4、pwsh -Command=4", () => {
  const nodeApp = execArgVerdict("node", ["app.js"]);
  assert.equal(nodeApp.tier, 2);
  assert.equal(nodeApp.decision, "allow_workspace_write");

  const py = execArgVerdict("python", ["-c", "print(1)"]);
  assert.equal(py.tier, 4);
  assert.ok(py.markers.includes("-c"), JSON.stringify(py.markers));

  const ps = execArgVerdict("pwsh", ["-Command", "Get-ChildItem"]);
  assert.equal(ps.tier, 4);
  assert.ok(ps.markers.includes("-Command"), JSON.stringify(ps.markers));
});

// ────────────────────────────────────────────────────────────────────────────
// 4. judgeTier 集成：工作区内 payload 提到 4 档，工作区外/未知范围仍 4 档
// ────────────────────────────────────────────────────────────────────────────

test("judgeTier 集成：node -r / python -m 从 2 档提到 4 档，node app.js 仍 2 档", () => {
  const nodeRequire = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node -r ./x.js app.js" },
    workspace: WORKSPACE,
    target: WORKSPACE,
  });
  assert.equal(nodeRequire.tier, 4, `node -r → ${nodeRequire.tier}/${nodeRequire.rule}`);
  assert.equal(nodeRequire.rule, "ask_executable_syntax");
  assert.equal(nodeRequire.handling, "ask");
  assert.ok(nodeRequire.exec?.markers.includes("-r"), JSON.stringify(nodeRequire.exec?.markers));

  const pythonModule = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "python -m http.server" },
    workspace: WORKSPACE,
    target: WORKSPACE,
  });
  assert.equal(pythonModule.tier, 4, `python -m → ${pythonModule.tier}/${pythonModule.rule}`);
  assert.equal(pythonModule.rule, "ask_executable_syntax");
  assert.equal(pythonModule.handling, "ask");

  // 对照：普通工作区内脚本仍 2 档、承诺快照。
  const nodeApp = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node app.js" },
    workspace: WORKSPACE,
    target: WORKSPACE,
  });
  assert.equal(nodeApp.tier, 2, `node app.js → ${nodeApp.tier}/${nodeApp.rule}`);
  assert.equal(nodeApp.rule, "exec_workspace_write");
  assert.equal(nodeApp.handling, "snapshot");
});

test("judgeTier 工作区口径：工作区外 payload 判超范围，未知范围判 workspace_unknown", () => {
  const outsidePayload = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node -r /tmp/evil.js app.js" },
    workspace: WORKSPACE,
  });
  assert.equal(outsidePayload.tier, 4, `node -r /tmp/evil.js → ${outsidePayload.tier}/${outsidePayload.rule}`);
  assert.equal(outsidePayload.rule, "out_of_scope_or_budget");
  assert.equal(outsidePayload.judgeNeeded, true);

  for (const command of ["node -r ./x.js app.js", "python -m http.server"]) {
    const unknownScope = judgeTier({ tool: "exec", action: "exec", args: { command } });
    assert.equal(unknownScope.tier, 4, `${command} 无 workspace → ${unknownScope.tier}/${unknownScope.rule}`);
    assert.equal(unknownScope.rule, "workspace_unknown");
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 5. 账本口径：exec 手第 2 档记 snapshot=workspace，动手前给工作区拍整目录快照（2026-12-16）
// ────────────────────────────────────────────────────────────────────────────

test("exec 手第 2 档：步骤 args 的 snapshot=workspace，动手前拍到工作区快照", async () => {
  const t = makeTempDb();
  const workspace = mkdtempSync(join(tmpdir(), "dot-exec-arg-ws-"));
  const snapsRoot = mkdtempSync(join(tmpdir(), "dot-exec-arg-snaps-"));
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "跑一下构建" });
    t.db
      .prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace }), taskId);
    writeFileSync(join(workspace, "build.js"), "// 无副作用\n", "utf8");

    const infos: string[] = [];
    const deps = {
      db: t.db,
      config: defaultConfig(),
      snapshotsRoot: snapsRoot,
      judge: () => ({
        tier: 2 as const,
        reason: "测试注入：工作区内写",
        rule: "exec_workspace_write",
        handling: "snapshot" as const,
        sideEffect: "replayable" as const,
        judgeNeeded: false,
      }),
      logger: (level: "info" | "warn" | "error", message: string) => {
        if (level === "info") infos.push(message);
      },
    };

    const out = await runExecHand(deps, { taskId, action: "run", params: { cmd: "node build.js" } });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 2, `注入 judge 应判第 2 档：${out.tier}/${out.rule}`);
    assert.ok(out.snapshotRef !== null && out.snapshotRef !== undefined, "命令动手前要拍到工作区快照");

    const steps = listSteps(t.db, taskId);
    assert.equal(steps.length, 1);
    const argsRef = steps[0]?.args_ref;
    assert.ok(argsRef, "第 2 档 exec 步骤必须有 args_ref");
    const artifact = getArtifact(t.db, argsRef!);
    assert.equal(artifact.found, true, "args artifact 应存在");
    const parsed = JSON.parse(String(artifact.content)) as { snapshot?: string };
    assert.equal(parsed.snapshot, "workspace", `args artifact snapshot=${parsed.snapshot}（应 workspace）`);
    assert.ok(
      infos.some((m) => m.includes("命令前已给工作区拍快照")),
      `info 日志应记一条已拍快照，实际 infos=${JSON.stringify(infos)}`,
    );
  } finally {
    t.cleanup();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(snapsRoot, { recursive: true, force: true });
  }
});
