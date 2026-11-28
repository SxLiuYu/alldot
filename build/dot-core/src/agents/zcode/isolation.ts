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
 * 这些目录/文件是常驻进程自己写的运行态，不属于「用户配置」：
 * 日志、账本、锁、缓存、会话记录每分钟都在变，把它们算进哈希会让
 * 「agent 有没有偷改用户配置」在任何开着 ZCode/ds-bot 的机器上恒为假红。
 * 目录名（node_modules）也在这里排除：pnpm 装的是目录软链，读内容会 EISDIR。
 */
const VOLATILE_SEGMENTS = new Set([
  "log", "logs", "db", "cache", "tmp", "temp", "runtime", "sessions",
  "rollout", "memory-diagnostics", "bots-runtime-locks", "node_modules", ".git",
]);
const VOLATILE_SUFFIXES = [".log", ".sqlite", ".sqlite-wal", ".sqlite-shm", ".db", ".db-wal", ".db-shm", ".lock"];

function isVolatile(rel: string): boolean {
  const segments = rel.split("/");
  if (segments.some((segment) => VOLATILE_SEGMENTS.has(segment.toLowerCase()))) return true;
  const name = segments[segments.length - 1] ?? "";
  return VOLATILE_SUFFIXES.some((suffix) => name.endsWith(suffix)) || name.startsWith("lease-");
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
        if (isVolatile(rel)) continue;
        const stat = lstatSync(abs);
        if (stat.isSymbolicLink()) {
          // 软链可能指向目录；readFileSync 在目录上抛 EISDIR，只记链接目标即可。
          files[rel] = `symlink:${readlinkSync(abs)}`;
        } else if (stat.isDirectory()) {
          walk(abs);
        } else if (stat.isFile()) {
          files[rel] = hashFile(abs);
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
