/** ZCode 探测：只执行 --version，并在临时 HOME 中运行，不碰用户配置。 */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ZCodeCapability } from "./types.ts";

/** 标准安装目录随机器变（LOCALAPPDATA）；env 的 ZCODE_CJS / ZCODE_EXE 永远优先。 */
function defaultInstallRoot(env: NodeJS.ProcessEnv): string {
  const localApp = env.LOCALAPPDATA;
  return localApp ? join(localApp, "Programs", "ZCode") : "C:/Users/user/AppData/Local/Programs/ZCode";
}

export interface DetectZCodeOptions {
  env?: NodeJS.ProcessEnv;
  realHome?: string;
  probeTimeoutMs?: number;
  baseDir?: string;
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
  const baseDir = options.baseDir ?? join(tmpdir(), "alldot-zcode-detect");
  mkdirSync(baseDir, { recursive: true });
  const isolated = mkdtempSync(join(baseDir, "zcode-probe-"));
  const isolatedHome = join(isolated, "home");
  mkdirSync(join(isolatedHome, ".zcode", "cli"), { recursive: true });

  const installRoot = defaultInstallRoot(env);
  const cjs = env.ZCODE_CJS || join(installRoot, "resources", "glm", "zcode.cjs");
  const exe = env.ZCODE_EXE || join(installRoot, "ZCode.exe");
  const node = env.ZCODE_NODE || process.execPath;
  const candidates: Candidate[] = [];
  if (existsSync(cjs)) {
    candidates.push({ runtime: "node", command: node, args: [cjs], cjs, exe: null, env: {} });
    if (existsSync(exe)) {
      candidates.push({
        runtime: "electron",
        command: exe,
        args: [cjs],
        cjs,
        exe,
        env: { ELECTRON_RUN_AS_NODE: "1" },
      });
    }
  }
  if (env.ZCODE_BIN) {
    candidates.push({ runtime: "node", command: env.ZCODE_BIN, args: [], cjs, exe: null, env: {} });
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
          zcodeCjs: cjs,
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

  const installed = candidates.length > 0;
  return {
    available: false,
    status: installed ? "unavailable" : "not_installed",
    version: null,
    runtime: null,
    command: null,
    args: [],
    zcodeCjs: existsSync(cjs) ? cjs : null,
    zcodeExe: existsSync(exe) ? exe : null,
    reason: installed ? "找到 ZCode，但两种起法都未能完成 --version" : "未找到 ZCode 可执行文件",
    probedAt: new Date().toISOString(),
    attempts,
  };
}
