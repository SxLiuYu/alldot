/**
 * src/fs/atomic-write.ts —— 状态/配置文件写入的唯一原子写实现。
 *
 * 临时文件 + 改名；Windows 上目标被编辑器/杀软短暂打开时 renameSync 可能 EPERM/EBUSY，
 * 重试几次仍失败就退回直接写（牺牲原子性，保住数据），再失败返回错误、只记日志不抛。
 * 需要时先留一份 `.bak-<时间戳>` 备份（写配置这类要能回滚的文件）。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export interface AtomicFsDeps {
  mkdirSync: (path: string, opts: { recursive: boolean }) => unknown;
  writeFileSync: (path: string, body: string, encoding: string) => unknown;
  renameSync: (from: string, to: string) => unknown;
  rmSync: (path: string, opts: { force: boolean }) => unknown;
}

const REAL_FS: AtomicFsDeps = {
  mkdirSync: (path, opts) => mkdirSync(path, opts),
  writeFileSync: (path, body, encoding) => writeFileSync(path, body, encoding as BufferEncoding),
  renameSync: (from, to) => renameSync(from, to),
  rmSync: (path, opts) => rmSync(path, opts),
};

export interface AtomicWriteOptions {
  log?: (line: string) => void;
  fsDeps?: Partial<AtomicFsDeps>;
  retries?: number;
  /** 写前备份旧文件；备份路径放在返回值里。 */
  backup?: boolean;
  now?: Date;
  /** 日志前缀，例如「飞书状态：」「共享近期对话：」。 */
  logPrefix?: string;
}

export interface AtomicWriteResult {
  ok: boolean;
  error?: string;
  backupPath?: string;
}

/** 先写临时文件再改名；rename 重试耗尽后退回直接写。永不抛。 */
export function writeTextAtomic(
  filePath: string,
  body: string,
  opts: AtomicWriteOptions = {},
): AtomicWriteResult {
  const log = opts.log;
  const prefix = opts.logPrefix ?? "";
  const fs: AtomicFsDeps = { ...REAL_FS, ...(opts.fsDeps ?? {}) };
  const retries = Math.max(1, opts.retries ?? 3);
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const cleanup = (): void => {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 临时文件清不掉不影响结果
    }
  };
  try {
    fs.mkdirSync(dirname(filePath), { recursive: true });
  } catch (err) {
    const message = String(err);
    log?.(`${prefix}建目录失败（${message.slice(0, 120)}）`);
    return { ok: false, error: message };
  }

  let backupPath: string | undefined;
  if (opts.backup === true && existsSync(filePath)) {
    try {
      const stamp = (opts.now ?? new Date()).toISOString().replace(/[:.]/g, "-");
      backupPath = `${filePath}.bak-${stamp}`;
      copyFileSync(filePath, backupPath);
    } catch (err) {
      const message = String(err);
      log?.(`${prefix}备份失败（${message.slice(0, 120)}）`);
      return { ok: false, error: message };
    }
  }

  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, filePath);
      return { ok: true, ...(backupPath === undefined ? {} : { backupPath }) };
    } catch (err) {
      cleanup();
      if (attempt < retries - 1) continue;
      const renameMessage = String(err);
      log?.(`${prefix}改名失败，退回直接写（${renameMessage.slice(0, 120)}）`);
      try {
        fs.writeFileSync(filePath, body, "utf8");
        return { ok: true, ...(backupPath === undefined ? {} : { backupPath }) };
      } catch (err2) {
        const message = String(err2);
        log?.(`${prefix}直接写也失败（${message.slice(0, 120)}）`);
        return { ok: false, error: message, ...(backupPath === undefined ? {} : { backupPath }) };
      }
    }
  }
  return { ok: false, error: "atomic_write_retries_exhausted" };
}

export interface AtomicJsonOptions extends AtomicWriteOptions {
  indent?: number;
  trailingNewline?: boolean;
}

/** JSON 原子写；indent/trailingNewline 控制排版（和旧调用方写出的文件逐字节一致）。 */
export function writeJsonAtomic(
  filePath: string,
  value: unknown,
  opts: AtomicJsonOptions = {},
): AtomicWriteResult {
  const body = `${JSON.stringify(value, null, opts.indent)}${opts.trailingNewline === true ? "\n" : ""}`;
  return writeTextAtomic(filePath, body, opts);
}
