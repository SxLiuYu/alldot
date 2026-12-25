/** ZCode 配置隔离与用户目录只读哈希证据。 */

import {
  copyFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

const CREDENTIAL_FILES = [
  "provider_config.json",
  "credentials.json",
  "config.json",
  "setting.json",
  "onboarding-record.json",
] as const;

export type ConfigHashes = Record<string, { exists: boolean; files: Record<string, string> }>;

/**
 * 这条哈希要回答的问题只有一个：「charlie（含它派出去的 ZCode 工头）有没有改用户配置」。
 * 所以只把真正的配置文件算进来——常驻应用（桌面端、状态条插件）每分钟都在写日志、
 * shell 快照、诊断文件，把它们算进去会让这条检查在任何开着 charlie 的机器上恒为假红。
 * 白名单按路径匹配，写法刻意收紧：新出现的运行态文件不会误伤，新出现的配置文件会被抓到。
 */
const CONFIG_FILE_PATTERNS: RegExp[] = [
  /^\.zcode\/v2\/[^/]+\.json$/, // credentials / setting / provider_config / onboarding-record
  /^\.zcode\/cli\/[^/]+\.(?:json|ya?ml)$/, // cli/config.json 等
  /^\.dsh\/[^/]+\.(?:json|ya?ml|txt)$/, // dsh 顶层配置；profiles/ 整个是运行态
  /^\.allbot\/[^/]+\.(?:json|ya?ml|cmd|ps1|txt)$/, // gateway.cmd、keep.json 之类
];

/** 纯性能：这些子树里不可能有配置文件，不进去走（node_modules 还有几百个软链）。 */
const PRUNE_SEGMENTS = new Set(["node_modules", ".git"]);

function isConfigCandidate(rel: string): boolean {
  return CONFIG_FILE_PATTERNS.some((pattern) => pattern.test(rel));
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function hashConfigRoots(roots: readonly string[]): ConfigHashes {
  const out: ConfigHashes = {};
  for (const root of [...new Set(roots.map((r) => r.replace(/[\\/]+$/, "")))].sort()) {
    const files: Record<string, string> = {};
    if (!existsSync(root)) {
      out[root] = { exists: false, files };
      continue;
    }
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = join(dir, entry.name);
        const rel = relative(root, abs).split(sep).join("/");
        const stat = lstatSync(abs);
        if (stat.isSymbolicLink()) {
          // 软链可能指向目录；readFileSync 在目录上抛 EISDIR，只记链接目标即可。
          if (isConfigCandidate(rel)) files[rel] = `symlink:${readlinkSync(abs)}`;
        } else if (stat.isDirectory()) {
          if (!PRUNE_SEGMENTS.has(entry.name.toLowerCase())) walk(abs);
        } else if (stat.isFile()) {
          if (isConfigCandidate(rel)) files[rel] = hashFile(abs);
        }
      }
    };
    walk(root);
    out[root] = { exists: true, files };
  }
  return out;
}

export function configHashesEqual(before: ConfigHashes, after: ConfigHashes): boolean {
  return JSON.stringify(before) === JSON.stringify(after);
}

export interface IsolatedHomeOptions {
  baseDir: string;
  realHome?: string;
  /** 默认只读复制 ~/.zcode/v2 下五个凭据/配置文件。 */
  copyCredentials?: boolean;
  skills?: string[];
}

export interface IsolatedHome {
  dir: string;
  home: string;
  env: Record<string, string>;
  copied: string[];
  linkedSkills: string[];
  cleanup: () => void;
}

export function createIsolatedHome(options: IsolatedHomeOptions): IsolatedHome {
  const realHome = options.realHome ?? homedir();
  mkdirSync(options.baseDir, { recursive: true });
  const dir = mkdtempSync(join(options.baseDir, "zcode-home-"));
  const home = join(dir, "home");
  const zcodeDir = join(home, ".zcode");
  const v2 = join(zcodeDir, "v2");
  const cli = join(zcodeDir, "cli");
  const skillsDir = join(zcodeDir, "skills");
  mkdirSync(v2, { recursive: true });
  mkdirSync(cli, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });

  const copied: string[] = [];
  if (options.copyCredentials !== false) {
    for (const name of CREDENTIAL_FILES) {
      const src = join(realHome, ".zcode", "v2", name);
      if (!existsSync(src) || !lstatSync(src).isFile()) continue;
      copyFileSync(src, join(v2, name));
      try { chmodSync(join(v2, name), 0o600); } catch { /* Windows 权限模型不同 */ }
      copied.push(name);
    }
  }

  const linkedSkills: string[] = [];
  for (const name of options.skills ?? []) {
    const source = join(realHome, ".zcode", "skills", name);
    if (!existsSync(source)) continue;
    const dest = join(skillsDir, name);
    try {
      symlinkSync(source, dest, "dir");
      linkedSkills.push(name);
    } catch {
      // Windows 无创建符号链接权限时用 junction；仍不复制技能代码。
      try {
        symlinkSync(source, dest, "junction");
        linkedSkills.push(name);
      } catch {
        // 找不到技能会在委派结果中明确记录，不静默复制一份来源不明的代码。
      }
    }
  }

  let cleaned = false;
  return {
    dir,
    home,
    copied,
    linkedSkills,
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      ZCODE_HOME: zcodeDir,
    },
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function ensureDir(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
}
