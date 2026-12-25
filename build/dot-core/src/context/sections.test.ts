/**
 * src/context/sections.test.ts —— 系统提示词分节（移植自 ZCode context/sections）+
 * tool-search 机制的验收。
 *
 * 钉住：环境块（平台/Shell/cmd.exe 提醒/工作目录/git 快照）、AGENTS.md 指示文件
 * （preamble 优先级声明、8KB 截断、不存在时为空）、tool-search 阈值门控与检索排序。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEnvSection, collectInstructionFiles, CMD_SHELL_RULE, renderInstructionAnnouncement } from "./sections.ts";
import {
  formatToolSearchResults,
  searchToolDeclarations,
  shouldEnableToolSearch,
  TOOL_SEARCH_THRESHOLD,
} from "./tool-search.ts";
import { migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { systemPrompt } from "../dispatch/local-worker.ts";

test("环境块：平台/Shell/cmd.exe 提醒；工作目录与 git 快照按需出现", () => {
  const bare = buildEnvSection({ workspace: null });
  assert.match(bare, /平台：win32/);
  assert.match(bare, /Shell：/);
  assert.match(bare, new RegExp(CMD_SHELL_RULE.slice(0, 12)));

  const dir = mkdtempSync(join(tmpdir(), "dot-sections-"));
  try {
    const withWs = buildEnvSection({ workspace: dir });
    assert.match(withWs, /工作目录：/);
    assert.match(withWs, /是 git 仓库：否/);
    assert.ok(!withWs.includes("当前分支"), "非 git 目录不带 git 快照");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("指示文件：AGENTS.md 带优先级声明、8KB 截断、不存在为空", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-instructions-"));
  try {
    assert.deepEqual(collectInstructionFiles(dir), []);
    writeFileSync(join(dir, "AGENTS.md"), "提交信息用中文。");
    const files = collectInstructionFiles(dir);
    assert.equal(files.length, 1);
    assert.match(files[0]!.body, /提交信息用中文/);
    const announcement = renderInstructionAnnouncement(files);
    assert.match(announcement, /优先于默认行为/);
    assert.match(announcement, /提交信息用中文/);

    // 超长截断
    writeFileSync(join(dir, "AGENTS.md"), "长".repeat(20_000));
    const truncated = collectInstructionFiles(dir);
    assert.ok(truncated[0]!.body.length < 20_000);
    assert.ok(truncated[0]!.body.includes("（截断）"));

    // 全空白的 AGENTS.md 视为没有
    writeFileSync(join(dir, "AGENTS.md"), "   \n");
    assert.deepEqual(collectInstructionFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("指示文件：charlie.md 优先，旧名 alldot.md 回落", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-instructions-charlie-"));
  try {
    // 只有旧名 alldot.md 时回落读取
    writeFileSync(join(dir, "alldot.md"), "旧名指示。");
    const legacy = collectInstructionFiles(dir);
    assert.equal(legacy.length, 1);
    assert.match(legacy[0]!.body, /旧名指示/);
    assert.ok(legacy[0]!.path.endsWith("alldot.md"));

    // 新旧都在时取 charlie.md
    writeFileSync(join(dir, "charlie.md"), "新名指示。");
    const fresh = collectInstructionFiles(dir);
    assert.equal(fresh.length, 1);
    assert.match(fresh[0]!.body, /新名指示/);
    assert.ok(fresh[0]!.path.endsWith("charlie.md"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("systemPrompt：声明了工作区时，环境块与 AGENTS.md 指示进入系统提示词", () => {
  const t = makeTempDb();
  const dir = mkdtempSync(join(tmpdir(), "dot-sysprompt-"));
  try {
    migrate(t.db);
    writeFileSync(join(dir, "AGENTS.md"), "本项目的提交信息用中文。");
    const taskId = createTask(t.db, { intent: "干活" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: dir }), taskId);
    const task = t.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as unknown as Parameters<typeof systemPrompt>[1];
    const config = defaultConfig();
    void config;
    const prompt = systemPrompt(t.db, task, ["practice"]);
    assert.match(prompt, /# 运行环境/);
    assert.match(prompt, /工作目录：/);
    assert.match(prompt, /本项目的提交信息用中文/);
    assert.match(prompt, /优先于默认行为/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    t.cleanup();
  }
});

// ── tool-search ──────────────────────────────────────────────────────────────

const SAMPLE_DECLS = [
  { type: "function", function: { name: "practice", description: "练习文件夹里建目录、写文件、读文件", parameters: { properties: { action: {} } } } },
  { type: "function", function: { name: "desktop", description: "点桌面上别的程序、往别的程序里打字", parameters: {} } },
  { type: "function", function: { name: "exec", description: "跑一次 shell 命令（跑测试、构建）", parameters: {} } },
];

test("tool-search：阈值门控——charlie 当前 ~10 个工具不启用", () => {
  assert.equal(TOOL_SEARCH_THRESHOLD, 30);
  assert.equal(shouldEnableToolSearch(["a", "b", "practice"]), false);
  assert.equal(shouldEnableToolSearch(Array.from({ length: 31 }, (_, i) => `t${i}`)), true);
});

test("tool-search：名字命中权重最高、参数结构也参与、limit 生效", () => {
  const hits = searchToolDeclarations(SAMPLE_DECLS, "跑测试", 8);
  assert.equal(hits[0]?.function?.name, "exec");
  const byName = searchToolDeclarations(SAMPLE_DECLS, "desktop", 8);
  assert.equal(byName[0]?.function?.name, "desktop");
  const limited = searchToolDeclarations(SAMPLE_DECLS, "文件 程序 命令", 1);
  assert.equal(limited.length, 1);
  const none = searchToolDeclarations(SAMPLE_DECLS, "发微信", 8);
  assert.deepEqual(none, []);
  const formatted = formatToolSearchResults(hits);
  assert.match(formatted, /exec：/);
  assert.match(formatToolSearchResults([]), /没有匹配的工具/);
});
