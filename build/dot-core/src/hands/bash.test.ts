/**
 * src/hands/bash.test.ts —— FreeHand 风格 bash 手的验收。
 *
 * 钉住六件事：
 * 1. 只读命令判第 1 档、真跑、输出与退出码进账本；
 * 2. 带 shell 语法/重定向/heredoc 的命令在自动同意开到 4 档时能真跑并写出文件；
 * 3. 默认（自动同意关）会出请示卡；
 * 4. timeout_s 会杀掉整个进程组并标 killed；
 * 5. 退出码非零照样把输出和退出码交给模型（不是抛异常）；
 * 6. 危险命令（rm）6 档拒、凭据命令直接拒、非法 timeout_s 拒。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import { runBashHand } from "./bash.ts";

interface Fixture {
  db: ReturnType<typeof makeTempDb>;
  config: DotCoreConfig;
  workspace: string;
  cleanup: () => void;
}

function fixture(autoApprove = 0): Fixture {
  const t = makeTempDb();
  migrate(t.db);
  const workspace = mkdtempSync(join(tmpdir(), "dot-bash-ws-"));
  const config = defaultConfig();
  config.approvals.auto_approve_max_tier = autoApprove;
  return {
    db: t,
    config,
    workspace,
    cleanup: () => {
      rmSync(workspace, { recursive: true, force: true });
      t.cleanup();
    },
  };
}

function taskWithWorkspace(f: Fixture, workspace: string | null, intent = "造工具"): string {
  const id = createTask(f.db.db, { intent, state: "running" });
  if (workspace !== null) {
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace }), id);
  }
  return id;
}

test("bash 手：只读命令一档放行，真跑并记账", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "echo hello-bash" } },
    );
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 1);
    assert.match(out.text, /hello-bash/);
    assert.match(out.text, /\[exit 0,/);
    const steps = listSteps(f.db.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "bash");
    assert.equal(steps[0]?.status, "succeeded");
  } finally {
    f.cleanup();
  }
});

test("bash 手：默认不自动同意，带重定向的命令出请示卡", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "echo hi > out.txt" } },
    );
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(existsSync(join(f.workspace, "out.txt")), false, "没批准前不能写盘");
  } finally {
    f.cleanup();
  }
});

test("bash 手：自动同意 4 档时可写脚本并运行（heredoc + 管道）", async () => {
  const f = fixture(4);
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const cmd = [
      "mkdir -p tools",
      "cat > tools/hello.sh <<'EOF'",
      "#!/usr/bin/env bash",
      "echo tool-made | tr a-z A-Z",
      "EOF",
      "bash tools/hello.sh",
      "echo after-pipe | sed 's/after/OK/'",
    ].join("\n");
    const out = await runBashHand({ db: f.db.db, config: f.config }, { taskId, params: { command: cmd, why: "造一个小工具并跑通" } });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /TOOL-MADE/);
    assert.equal(existsSync(join(f.workspace, "tools", "hello.sh")), true);
    assert.match(readFileSync(join(f.workspace, "tools", "hello.sh"), "utf8"), /tr a-z A-Z/);
  } finally {
    f.cleanup();
  }
});

test("bash 手：超时会杀掉进程组并标 killed", async () => {
  const f = fixture(4);
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const started = Date.now();
    const out = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "echo start; sleep 5; echo end", timeout_s: 1 } },
    );
    const elapsed = Date.now() - started;
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /start/);
    assert.match(out.text, /killed after 1s timeout/);
    assert.ok(elapsed < 4000, `应在 1 秒左右被中止，实际 ${elapsed}ms`);
    const data = out.data as Record<string, unknown> | null;
    assert.equal(data?.["killed"], true);
  } finally {
    f.cleanup();
  }
});

test("bash 手：非零退出码把输出和退出码交给模型，不抛异常", async () => {
  const f = fixture(4);
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "echo boom; exit 3" } },
    );
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /boom/);
    assert.match(out.text, /\[exit 3,/);
    const data = out.data as Record<string, unknown> | null;
    assert.equal(data?.["exit_code"], 3);
  } finally {
    f.cleanup();
  }
});

test("bash 手：危险命令 6 档拒、凭据命令直接拒、非法 timeout_s 拒", async () => {
  const f = fixture(4);
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const dangerous = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "rm -rf foo" } },
    );
    assert.equal(dangerous.ok, false);
    assert.equal(dangerous.code, "denied");

    const credential = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "cat ~/.allbot/dot/bridge-token" } },
    );
    assert.equal(credential.ok, false);
    assert.equal(credential.code, "bad_action");

    const badTimeout = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId, params: { command: "echo x", timeout_s: 0 } },
    );
    assert.equal(badTimeout.ok, false);
    assert.equal(badTimeout.code, "bad_action");

    const noWorkspace = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId: taskWithWorkspace(f, null), params: { command: "echo x" } },
    );
    assert.equal(noWorkspace.ok, false);
    assert.equal(noWorkspace.code, "workspace_missing");
  } finally {
    f.cleanup();
  }
});

test("bash 手：相对原名或系统目录的工作区在 mkdir 前拒绝，不抛 EPERM", async () => {
  const f = fixture();
  try {
    const relative = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId: taskWithWorkspace(f, "桌面"), params: { command: "echo x" } },
    );
    assert.equal(relative.ok, false);
    assert.equal(relative.code, "workspace_missing");
    assert.match(relative.text, /绝对路径|不允许系统路径/);

    const system = await runBashHand(
      { db: f.db.db, config: f.config },
      { taskId: taskWithWorkspace(f, "C:\\Windows\\system32"), params: { command: "echo x" } },
    );
    assert.equal(system.ok, false);
    assert.equal(system.code, "workspace_missing");
  } finally {
    f.cleanup();
  }
});
