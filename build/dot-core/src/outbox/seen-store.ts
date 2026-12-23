/**
 * src/outbox/seen-store.ts —— 已推 key 的唯一落盘正本（push 与出口共用）。
 *
 * 键空间（与 push 侧 seen 同口径，全键）：
 *   approval:<id> / orphan:<id> / paused:<id>:<ts> / progress:<id>:<bucket> /
 *   result:<id>[:part:N] / notice:<hash> / approval_cleanup_batch（仅出口折叠分组，不落盘）。
 * 旧出口文件里落的是剥离前缀的裸审批 id（apv_x），读入时归一成 approval:apv_x。
 *
 * 落盘是追加式 JSONL（每行 {key, at}）：8799 与 18789 两个进程各持一个 store、
 * 共享同一个 ~/.allbot/dot/state/push-seen.jsonl，各写各的追加行，不会整文件互相覆盖；
 * 不加锁，靠 O_APPEND 小行追加 + 每次 has/add 前按文件大小/时间刷新合并别的进程写入的 key。
 * 旧 ~/.allbot/dot/outbox/seen.json（JSON 数组）在启动时一次性迁移进来，幂等（已有 key 不重复追加）。
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { OutboxStore } from "./types.ts";

/** 统一 seen 文件默认路径：与 push 侧 state/push-seen.jsonl 同一个文件。 */
export function defaultOutboxSeenPath(): string {
  return join(homedir(), ".allbot", "dot", "state", "push-seen.jsonl");
}

/** 出口折叠用的批 key（只作内存分组，不写 seen）。 */
export const APPROVAL_CLEANUP_BATCH_KEY = "approval_cleanup_batch";

const PREFIXED_KEY_RE = /^(approval|orphan|paused|progress|result|notice):/;

/** 把旧出口文件里的裸审批 id 归一成 push 全键；带前缀/折叠 key 原样保留。 */
export function normalizeSeenKey(raw: string): string {
  const key = raw.trim();
  if (key === "") return "";
  if (key === APPROVAL_CLEANUP_BATCH_KEY || PREFIXED_KEY_RE.test(key) || key.startsWith("approval_cleanup:")) {
    return key;
  }
  // 其他自己带命名空间的扩展 key 原样保留；没有冒号的裸 id 是旧出口落盘的审批 id。
  return key.includes(":") ? key : `approval:${key}`;
}

/** 读 seen 文件：兼容 JSON 数组（旧 outbox/seen.json）与追加式 JSONL；读出的 key 一律归一。 */
export function readSeenKeys(path: string): string[] {
  try {
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8").trim();
    if (raw === "") return [];
    if (raw.startsWith("[")) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((k): k is string => typeof k === "string" && k.trim() !== "")
          .map(normalizeSeenKey)
          .filter((k) => k !== "");
      }
      return [];
    }
    return raw
      .split(/\r?\n/)
      .map((line) => {
        try {
          const row = JSON.parse(line) as { key?: unknown };
          return typeof row.key === "string" ? normalizeSeenKey(row.key) : "";
        } catch {
          return "";
        }
      })
      .filter((k) => k !== "");
  } catch {
    return [];
  }
}

/** 统一 seen 文件对应的旧文件（迁移只读它们）：旧出口 outbox/seen.json、旧 push state/push-seen.jsonl。 */
export function legacySeenPathsFor(seenPath: string): string[] {
  const dir = dirname(seenPath);
  const file = basename(seenPath);
  const out = new Set<string>();
  if (file === "push-seen.jsonl" && basename(dir) === "state") {
    out.add(join(dirname(dir), "outbox", "seen.json"));
  } else if (file === "seen.json" && basename(dir) === "outbox") {
    out.add(join(dirname(dir), "state", "push-seen.jsonl"));
  } else {
    out.add(join(dir, "outbox", "seen.json"));
    out.add(join(dir, "state", "push-seen.jsonl"));
  }
  out.delete(seenPath);
  return [...out];
}

/** 文件末尾是不是换行；不存在/空文件/读不到都当是（可直接追加）。 */
function endsWithNewline(path: string): boolean {
  try {
    const st = statSync(path);
    if (st.size === 0) return true;
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(1);
      readSync(fd, buf, 0, 1, st.size - 1);
      return buf[0] === 0x0a;
    } finally {
      closeSync(fd);
    }
  } catch {
    return true;
  }
}

/** 真正追加一行；同 key 已在文件里则跳过（出口 store.add 与 push 推循环各登记一次时不写重复行）。 */
function appendSeenLineIfNew(path: string, normalized: string, at: string): void {
  mkdirSync(dirname(path), { recursive: true });
  if (readSeenKeys(path).includes(normalized)) return;
  const prefix = endsWithNewline(path) ? "" : "\n";
  appendFileSync(path, prefix + JSON.stringify({ key: normalized, at }) + "\n", "utf8");
}

/**
 * 追加一行 {key, at}；写入失败静默吞掉（记不下最多重推一次）。
 * 落盘前查一次文件里是否已有该 key：同一 key 可能被出口 store.add 与 push 推循环各登记一次
 * （2026-12-23 真机 push-e2e 实测同 key 2ms 内写两行），重复追加只污染 seen 文件。
 */
export function appendSeenKey(path: string, key: string, at: string = new Date().toISOString()): void {
  const normalized = normalizeSeenKey(key);
  if (normalized === "") return;
  try {
    appendSeenLineIfNew(path, normalized, at);
  } catch {
    /* 落盘失败不影响进程内去重 */
  }
}

/** 把整份 key 集合原子写成 JSONL（旧 JSON 数组文件升级用；写临时文件再 rename）。 */
function rewriteSeenFile(path: string, keys: Iterable<string>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const body = [...keys].map((key) => JSON.stringify({ key, at: new Date().toISOString() })).join("\n");
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, body === "" ? "" : body + "\n", "utf8");
    renameSync(tmp, path);
  } catch {
    /* 改写失败不阻塞：旧文件仍可读，后续 append 会补 */
  }
}

/**
 * 把旧 seen 文件预置进统一文件，返回本次新迁入的 key。
 * 时机：store 构造（出口启动）与 startPushLoop 启动时各跑一次；幂等——统一文件里已有的 key 不再写。
 * 统一文件本身若是旧 JSON 数组格式，顺手原子改写成 JSONL，避免后续追加粘在数组后面。
 */
export function migrateSeenFile(targetPath: string, legacyPaths: readonly string[]): string[] {
  let targetIsArray = false;
  try {
    if (existsSync(targetPath)) targetIsArray = readFileSync(targetPath, "utf8").trimStart().startsWith("[");
  } catch {
    /* 读不到就当不存在 */
  }
  const existing = new Set(readSeenKeys(targetPath));
  const added: string[] = [];
  for (const legacyPath of legacyPaths) {
    if (legacyPath === targetPath) continue;
    for (const key of readSeenKeys(legacyPath)) {
      if (existing.has(key)) continue;
      existing.add(key);
      added.push(key);
    }
  }
  if (targetIsArray) {
    // 旧数组格式只保留归一后的 key，重写成 JSONL；数组里原有 key 也要保留。
    rewriteSeenFile(targetPath, existing);
    return added;
  }
  for (const key of added) appendSeenKey(targetPath, key);
  return added;
}

function fileSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

/**
 * 统一 seen 文件存储。构造时先迁移旧文件，再读入内存；has/add 前按文件签名刷新，
 * 这样另一个进程（8799/18789）追加的 key 立刻可见。写入只追加以防整文件互相覆盖。
 */
export class SeenFileStore implements OutboxStore {
  private readonly path: string;
  private readonly seen: Set<string>;
  private signature: string;

  constructor(path: string, legacyPaths: readonly string[] = legacySeenPathsFor(path)) {
    this.path = path;
    migrateSeenFile(path, legacyPaths);
    this.seen = new Set(readSeenKeys(path));
    this.signature = fileSignature(path);
  }

  private refresh(): void {
    const sig = fileSignature(this.path);
    if (sig === this.signature) return;
    this.signature = sig;
    for (const key of readSeenKeys(this.path)) this.seen.add(key);
  }

  has(key: string): boolean {
    this.refresh();
    const normalized = normalizeSeenKey(key);
    return normalized !== "" && this.seen.has(normalized);
  }

  add(key: string): void {
    this.refresh();
    const normalized = normalizeSeenKey(key);
    if (normalized === "" || this.seen.has(normalized)) return;
    this.seen.add(normalized);
    appendSeenKey(this.path, normalized);
    this.signature = fileSignature(this.path);
  }

  keys(): string[] {
    this.refresh();
    return [...this.seen];
  }
}
