/** ZCode 探测：只执行 --version，并在临时 HOME 中运行，不碰用户配置。 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ZCodeCapability } from "./types.ts";

/** 标准安装目录随机器变（LOCALAPPDATA）。 */
function defaultInstallRoot(env: NodeJS.ProcessEnv): string {
  const localApp = env.LOCALAPPDATA;
  // 回退也按当前用户的家目录算，不写死用户名（对外发布时别人机器上路径不同）。
  return localApp ? join(localApp, "Programs", "ZCode") : join(homedir(), "AppData", "Local", "Programs", "ZCode");
}

/**
 * charlie 内嵌的 agent 引擎：把 zcode.cjs 放进 build/runtime/zcode/ 即视为自带组件，
 * 不需要用户安装 ZCode 桌面软件（zcode.cjs 是单文件 bundle，裸 node 就能跑）。
 * 探测顺序：env 显式指定 → 内嵌 → 标准安装路径。
 */
function bundledCjsPath(): string {
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), "..", "..", "..", "..", "runtime", "zcode", "zcode.cjs");
}

export interface DetectZCodeOptions {
  env?: NodeJS.ProcessEnv;
  realHome?: string;
  probeTimeoutMs?: number;
  baseDir?: string;
  /** 覆盖内嵌引擎的路径（测试用）；默认取 build/runtime/zcode/zcode.cjs。 */
  bundledCjs?: string;
}

interface Candidate {
  runtime: "node" | "electron";
  command: string;
  args: string[];
  cjs: string;
  exe: string | null;
  env: Record<string, string>;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

export function detectZCode(options: DetectZCodeOptions = {}): ZCodeCapability {
  const env = options.env ?? process.env;
  const home = options.realHome ?? homedir();
  const timeoutMs = options.probeTimeoutMs ?? 8_000;
  const baseDir = options.baseDir ?? join(tmpdir(), "charlie-zcode-detect");
  mkdirSync(baseDir, { recursive: true });
  const isolated = mkdtempSync(join(baseDir, "zcode-probe-"));
  const isolatedHome = join(isolated, "home");
  mkdirSync(join(isolatedHome, ".zcode", "cli"), { recursive: true });

  const installRoot = defaultInstallRoot(env);
  const node = env.ZCODE_NODE || process.execPath;
  // 探测顺序即优先级：env 显式 → charlie 内嵌引擎 → 标准安装路径。
  const sources: Array<{ cjs: string; exe: string | null }> = [];
  if (env.ZCODE_CJS) {
    sources.push({ cjs: env.ZCODE_CJS, exe: env.ZCODE_EXE || null });
  }
  const bundled = options.bundledCjs ?? bundledCjsPath();
  if (existsSync(bundled)) {
    sources.push({ cjs: bundled, exe: null });
  }
  sources.push({ cjs: join(installRoot, "resources", "glm", "zcode.cjs"), exe: join(installRoot, "ZCode.exe") });

  const candidates: Candidate[] = [];
  for (const source of sources) {
    if (!existsSync(source.cjs)) continue;
    candidates.push({ runtime: "node", command: node, args: [source.cjs], cjs: source.cjs, exe: null, env: {} });
    if (source.exe !== null && existsSync(source.exe)) {
      candidates.push({
        runtime: "electron",
        command: source.exe,
        args: [source.cjs],
        cjs: source.cjs,
        exe: source.exe,
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });
    }
  }
  if (env.ZCODE_BIN) {
    candidates.push({ runtime: "node", command: env.ZCODE_BIN, args: [], cjs: env.ZCODE_CJS || bundled, exe: null, env: {} });
  }

  const attempts: ZCodeCapability["attempts"] = [];
  try {
    for (const candidate of candidates) {
      const started = Date.now();
      const result = spawnSync(candidate.command, [...candidate.args, "--version"], {
        cwd: isolated,
        env: {
          ...env,
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          ...candidate.env,
        },
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      });
      const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
      const ok = !result.error && result.status === 0;
      attempts.push({
        runtime: candidate.runtime,
        command: [candidate.command, ...candidate.args].join(" "),
        ok,
        detail: result.error?.message || firstLine(output) || `exit=${String(result.status)} (${Date.now() - started}ms)`,
      });
      if (ok) {
        return {
          available: true,
          status: "available",
          version: firstLine(output) || "unknown",
          runtime: candidate.runtime,
          command: candidate.command,
          args: candidate.args,
          zcodeCjs: candidate.cjs,
          zcodeExe: candidate.exe,
          reason: `${candidate.runtime} 起法 --version 成功`,
          probedAt: new Date().toISOString(),
          attempts,
        };
      }
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }

  const firstExisting = sources.find((source) => existsSync(source.cjs)) ?? null;
  const installed = candidates.length > 0;
  return {
    available: false,
    status: installed ? "unavailable" : "not_installed",
    version: null,
    runtime: null,
    command: null,
    args: [],
    zcodeCjs: firstExisting?.cjs ?? null,
    zcodeExe: firstExisting?.exe != null && existsSync(firstExisting.exe) ? firstExisting.exe : null,
    reason: installed ? "找到 ZCode，但两种起法都未能完成 --version" : "未找到 ZCode 可执行文件",
    probedAt: new Date().toISOString(),
    attempts,
  };
}
