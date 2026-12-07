/**
 * src/ledger/events.ts —— 哈希链。每条 events 记录带上一条的指纹；
 * 改任何一个字段，从那条起后面全对不上（方案 5.5「全轨迹指纹链」）。
 *
 * 链的算法（本模块定死的口径，ledger-check 与恢复协议都按它复算）：
 *   hash = sha256(JSON.stringify([seq, ts, task_id, type, payload_json, prev_hash]))
 * - seq 显式取「当前最大 +1」，不靠 rowid 自增，这样哈希在插入前就能算出来；
 * - prev_hash 空表时为 64 个 '0'（GENESIS_HASH）；
 * - payload_json 落库的原字符串参与哈希，复算时直接拿库里的原文，不重新序列化。
 */

import type { LedgerDb } from "./db.ts";
import {
  canonicalJson,
  inTransaction,
  nowIso,
  sha256Hex,
} from "./db.ts";
import type { AppendEventInput, ChainStatus, EventRow } from "./types.ts";

export const GENESIS_HASH = "0".repeat(64);

interface HashParts {
  seq: number;
  ts: string;
  task_id: string | null;
  type: string;
  payload_json: string;
  prev_hash: string;
}

/** 单条记录的指纹。写与校验都调这一个函数，保证口径只有一份。 */
export function hashEvent(parts: HashParts): string {
  return sha256Hex(
    JSON.stringify([
      parts.seq,
      parts.ts,
      parts.task_id,
      parts.type,
      parts.payload_json,
      parts.prev_hash,
    ]),
  );
}

export interface AppendedEvent {
  seq: number;
  ts: string;
  hash: string;
  prev_hash: string;
}

/**
 * 追加一条事件，串起哈希链。写操作在 BEGIN IMMEDIATE 里做：
 * 并发的第二个写者会等 busy_timeout，等到后拿到的 max(seq) 已经是新的，不会撞车。
 */
export function appendEvent(db: LedgerDb, input: AppendEventInput): AppendedEvent {
  if (typeof input.type !== "string" || input.type.length === 0) {
    throw new Error("appendEvent: type 不能为空");
  }

  const payloadJson =
    input.payload_json !== undefined
      ? input.payload_json
      : canonicalJson(input.payload ?? null);

  return inTransaction(db, () => {
    const last = db
      .prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1")
      .get() as { seq?: number; hash?: string } | undefined;

    const seq = typeof last?.seq === "number" ? last.seq + 1 : 1;
    const prevHash = typeof last?.hash === "string" ? last.hash : GENESIS_HASH;
    const ts = input.ts ?? nowIso();

    const hash = hashEvent({
      seq,
      ts,
      task_id: input.task_id ?? null,
      type: input.type,
      payload_json: payloadJson,
      prev_hash: prevHash,
    });

    db.prepare(
      `INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(seq, ts, input.task_id ?? null, input.type, payloadJson, prevHash, hash);

    return { seq, ts, hash, prev_hash: prevHash };
  });
}

/**
 * 从头复算整条链。返回断链位置（events.seq）。
 * 只查不改，只读连接也能跑。
 *
 * 注意口径：**本函数只校验 events 表自己**。steps 表被改过时链不会断
 * （改的是业务行，不是事件行），那种情况要用 verifyStepsChain()/verifyLedger()
 * —— 每次写步都会在同一个事务里追加一条带全字段快照的事件，两者一比就知道。
 * recover 的第 1 步两件都查。
 */
export function verifyChain(db: LedgerDb): ChainStatus {
  const rows = db
    .prepare(
      `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
       FROM events ORDER BY seq ASC`,
    )
    .all() as unknown as EventRow[];

  let prev = GENESIS_HASH;
  for (const row of rows) {
    const seq = Number(row.seq);
    if (row.prev_hash !== prev) {
      return {
        ok: false,
        brokenAt: seq,
        reason: "prev_hash_mismatch",
        count: rows.length,
        lastHash: prev,
      };
    }
    const expected = hashEvent({
      seq,
      ts: String(row.ts),
      task_id: row.task_id === null ? null : String(row.task_id),
      type: String(row.type),
      payload_json: String(row.payload_json),
      prev_hash: String(row.prev_hash),
    });
    if (expected !== row.hash) {
      return {
        ok: false,
        brokenAt: seq,
        reason: "hash_mismatch",
        count: rows.length,
        lastHash: prev,
      };
    }
    prev = expected;
  }

  return { ok: true, brokenAt: null, reason: null, count: rows.length, lastHash: prev };
}

/**
 * 按条件查事件，按 seq 升序。只读。
 * 给主动值班的来源事件回查用：事件有哈希链，按 type / task_id 过滤不破坏链。
 */
export function queryEvents(
  db: LedgerDb,
  opts: { type?: string; taskId?: string | null; limit?: number } = {},
): EventRow[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (opts.type !== undefined) {
    clauses.push("type = ?");
    params.push(opts.type);
  }
  if (opts.taskId !== undefined) {
    if (opts.taskId === null) clauses.push("task_id IS NULL");
    else {
      clauses.push("task_id = ?");
      params.push(opts.taskId);
    }
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.floor(opts.limit ?? 200));
  const sql = `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
       FROM events ${where} ORDER BY seq ASC LIMIT ?`;
  const rows =
    params.length === 0
      ? db.prepare(sql).all(limit)
      : params.length === 1
        ? db.prepare(sql).all(params[0] as string, limit)
        : db.prepare(sql).all(params[0] as string, params[1] as string, limit);
  return rows as unknown as EventRow[];
}

/**
 * 倒序分页扫描事件，供兼容旧事件/按 ID 回读使用。
 * 与 queryEvents 的升序窗口不同：这里从最新 seq 往回找，命中即可停。
 * maxEvents 是硬上限；扫完仍未命中返回 null，调用方必须报错或按新事件处理，
 * 不能把「前 10000 条没找到」当成不存在。
 */
export function scanEventsDesc<T>(
  db: LedgerDb,
  opts: { type?: string; pageSize?: number; maxEvents?: number; match: (event: EventRow) => T | null },
): T | null {
  const pageSize = Math.max(1, Math.floor(opts.pageSize ?? 500));
  const maxEvents = Math.max(pageSize, Math.floor(opts.maxEvents ?? 100_000));
  let upper: number | null = null;
  let scanned = 0;
  const typeClause = opts.type === undefined ? "" : "WHERE type = ?";
  while (scanned < maxEvents) {
    const rows = upper === null
      ? db.prepare(
          `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
           FROM events ${typeClause} ORDER BY seq DESC LIMIT ?`,
        ).all(...(opts.type === undefined ? [] : [opts.type]), pageSize)
        : db.prepare(
          `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
           FROM events ${typeClause === "" ? "WHERE" : typeClause + " AND"} seq < ? ORDER BY seq DESC LIMIT ?`,
        ).all(...(opts.type === undefined ? [] : [opts.type]), upper, pageSize);
    const events = rows as unknown as EventRow[];
    if (events.length === 0) return null;
    for (const event of events) {
      scanned += 1;
      if (scanned > maxEvents) {
        throw new Error(`scanEventsDesc: 扫描超过 ${maxEvents} 条事件仍未命中，拒绝当作不存在`);
      }
      const hit = opts.match(event);
      if (hit !== null && hit !== undefined) return hit;
    }
    const lastSeq = Number(events[events.length - 1]!.seq);
    if (events.length < pageSize || lastSeq <= 1) return null;
    upper = lastSeq;
  }
  throw new Error(`scanEventsDesc: 扫描超过 ${maxEvents} 条事件仍未命中，拒绝当作不存在`);
}

/** 按 seq 取单条事件。找不到返回 null。 */
export function getEvent(db: LedgerDb, seq: number): EventRow | null {
  const row = db
    .prepare(
      `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
       FROM events WHERE seq = ?`,
    )
    .get(Math.floor(seq)) as unknown as EventRow | undefined;
  return row ?? null;
}

/** 最近 n 条事件（状态页/恢复报告取原文用）。 */
export function tailEvents(db: LedgerDb, n = 20): EventRow[] {
  const rows = db
    .prepare(
      `SELECT seq, ts, task_id, type, payload_json, prev_hash, hash
       FROM events ORDER BY seq DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.floor(n))) as unknown as EventRow[];
  return rows.reverse();
}
