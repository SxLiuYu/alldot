/**
 * src/context/sections.ts —— 系统提示词的分节组装（移植自 ZCode context/sections）。
 *
 * 移植三节：
 * - env-info.ts 的环境块（工作目录 / 平台 / 系统版本 / 是否 git 仓库 / 分支与状态快照；
 *   Windows 上 cmd.exe 执行 Bash 的提醒原样保留——那是拿 36% 的冻结名一步换来的实测教训）；
 * - instruction-files.ts 的项目说明文件（AGENTS.md 等：preamble 声明这些指示**优先于
 *   默认行为**，正文限长截断）；
 * - current-date.ts 的当前时间行（charlie 原有，收进来统一由分节组装）。
 *
 * 适配：ZCode 的节是流式刷新的（有 announcement/delta），charlie 的 systemPrompt 每次
 * runLoop 组装一次，只取「一次性完整渲染」这一层；git 快照用 spawnSync 同步取，
 * 只在工作区确实是 git 仓库时才花这个开销。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { platform, release } from "node:os";

/** 项目说明文件的类型标注（对齐 instruction-files.ts 的三分类，charlie 只用第一类）。 */
export const INSTRUCTIONS_PREAMBLE =
  "以下是代码库与用户指示。务必遵守这些指示。重要：这些指示**优先于默认行为**，必须原样执行。";

export interface InstructionFile {
  path: string;
  type: string;
  body: string;
}

// 新名 charlie.md 优先，旧名 alldot.md 回落，兼容改名前的仓库。
const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "agents.md", "charlie.md", "alldot.md"] as const;
const INSTRUCTION_FILE_MAX_BYTES = 8 * 1024;
const GIT_STATUS_MAX_CHARS = 800;

/** Windows 上 Bash 工具由 cmd.exe 执行的提醒（env-info.ts 的 CMD_SHELL_RULE 原文，实测校准过）。 */
export const CMD_SHELL_RULE =
  "Bash 类工具的命令由 cmd.exe 解析。不要用 ls、cat、head、tail、grep、wc 这类 Unix 命令；" +
  "列目录和读文件优先用专用文件工具，需要 shell 时用 dir、type、findstr。";

export interface EnvSectionInput {
  /** 工作区绝对路径；空则跳过工作目录与 git 两行。 */
  workspace?: string | null;
}

/** 环境块：一次性渲染。git 快照只在 workspace/.git 存在时才取。当前时间由
 * systemPrompt 的「现在是…」一行负责，这里不重复。 */
export function buildEnvSection(input: EnvSectionInput = {}): string {
  const shell = platform() === "win32" ? (process.env.ComSpec ?? "cmd.exe") : (process.env.SHELL ?? "/bin/sh");
  const lines = [
    "# 运行环境",
    `平台：${platform()}（系统版本 ${release()}）`,
    `Shell：${shell}`,
  ];
  if (platform() === "win32") lines.push(`提示：${CMD_SHELL_RULE}`);
  const workspace = input.workspace?.trim() ?? "";
  if (workspace !== "" && existsSync(workspace)) {
    lines.push(`工作目录：${workspace}`);
    const isGitRepo = existsSync(join(workspace, ".git"));
    lines.push(`是 git 仓库：${isGitRepo ? "是" : "否"}`);
    if (isGitRepo) {
      const git = gitSnapshot(workspace);
      if (git !== null) lines.push(...git);
    }
  }
  return lines.join("\n");
}

interface GitSnapshot {
  branch: string;
  status: string;
  recent: string;
}

function gitSnapshot(workspace: string): string[] | null {
  try {
    const branchResult = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workspace, encoding: "utf8", timeout: 5_000, windowsHide: true });
    const statusResult = spawnSync("git", ["status", "--porcelain", "-b"], { cwd: workspace, encoding: "utf8", timeout: 5_000, windowsHide: true });
    const logResult = spawnSync("git", ["log", "--oneline", "-5"], { cwd: workspace, encoding: "utf8", timeout: 5_000, windowsHide: true });
    if (branchResult.status !== 0) return null;
    const branch = (branchResult.stdout ?? "").trim();
    const statusRaw = (statusResult.stdout ?? "").split(/\r?\n/).filter(Boolean);
    const status = statusRaw.length === 0 ? "（干净）" : statusRaw.slice(0, 20).join("；").slice(0, GIT_STATUS_MAX_CHARS);
    const lines = [
      "# git 状态（会话开始时的快照，对话期间不会更新）",
      `当前分支：${branch}`,
      `工作区状态：${status}`,
    ];
    const recent = (logResult.stdout ?? "").split(/\r?\n/).filter(Boolean).slice(0, 5);
    if (recent.length > 0) lines.push(`最近提交：\n${recent.join("\n").slice(0, GIT_STATUS_MAX_CHARS)}`);
    return lines;
  } catch {
    return null;
  }
}

/**
 * 收集工作区根目录的项目说明文件（AGENTS.md / agents.md / charlie.md / alldot.md 回落，
 * 取存在的第一个，正文限 8KB）。文件不存在或读不了返回空数组，不抛错。
 */
export function collectInstructionFiles(workspace: string | null | undefined, maxBytes = INSTRUCTION_FILE_MAX_BYTES): InstructionFile[] {
  const root = workspace?.trim() ?? "";
  if (root === "" || !existsSync(root)) return [];
  for (const name of INSTRUCTION_FILE_NAMES) {
    const path = join(root, name);
    if (!existsSync(path)) continue;
    try {
      if (!statSync(path).isFile()) continue;
      const raw = readFileSync(path, "utf8");
      const body = raw.length > maxBytes ? `${raw.slice(0, maxBytes)}…（截断）` : raw;
      if (body.trim() === "") continue;
      return [{ path, type: "项目指示（随代码库提供）", body }];
    } catch {
      return [];
    }
  }
  return [];
}

/** 完整公告：preamble 加全部文件块（对齐 renderInstructionAnnouncement）。 */
export function renderInstructionAnnouncement(files: readonly InstructionFile[]): string {
  if (files.length === 0) return "";
  return `${INSTRUCTIONS_PREAMBLE}\n\n${files
    .map((file) => `${file.path} 的内容（${file.type}）：\n\n${file.body}`)
    .join("\n\n")}`;
}
