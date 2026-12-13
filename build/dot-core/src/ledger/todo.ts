/**
 * src/ledger/todo.ts —— 个人待办表的读写（D12）。
 *
 * 只由 reply/todo-source.ts 调用（收集器算完判定/去重/完成以后落库）；
 * 表由 schema.ts 的 TODO_TABLES_DDL 建，migrate 两个分支都调 ensureTodoTables。
 *
 * 口径：
 * - 唯一键 (source, source_ref)：同一条来源消息只落一行，重复收集只更新 last_seen_at；
 * - 跨来源同文（dedupe_key 相同）不新建行：新引用并进 merged_refs_json，主条目保留；
 * - 状态变化才落事件（todo_item_opened / todo_item_done，task_id 恒为 null），没变化不落；
 * - 已 done 且来源里又出现了更晚的同一条 → 重新 open（todo_item_opened）。
 */

import type { LedgerDb } from "./db.ts";
import { nowIso as defaultNowIso, sha256Hex } from "./db.ts";
import { appendEvent } from "./events.ts";

export interface TodoItemRow {
  id: string;
  source: string;
  source_ref: string;
  thread_key: string;
  title: string;
  snippet: string;
  sender: string | null;
  occurred_at: string;
  status: "open" | "done";
  done_at: string | null;
  done_evidence_json: string | null;
  dedupe_key: string;
  merged_refs_json: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface UpsertTodoInput {
  source: string;
  sourceRef: string;
  threadKey: string;
  title: string;
  snippet: string;
  sender: string | null;
  /** ISO 时间（来源消息/邮件的发生时间）。落库仍取最早一次作为 occurred_at（展示口径）。 */
  occurredAt: string;
  /**
   * 去重合并后这条待办**最新一次**出现的时间（只用于 reopen 判定，不改 occurred_at 的
   * 最早展示口径）。不传 = 用 occurredAt（兼容既有调用）。
   */
  latestOccurredAt?: string;
  dedupeKey: string;
  /** 全部出处（主条目 sourceRef + 合并进来的引用）。 */
  mergedRefs: string[];
  status: "open" | "done";
  doneAt?: string | null;
  doneEvidenceJson?: string | null;
  /** 测试可注入固定时间。 */
  nowIso?: string;
}

export interface UpsertTodoResult {
  row: TodoItemRow;
  created: boolean;
  /** open→done。 */
  closed: boolean;
  /** done→open（有人重新提了同一件事）。 */
  reopened: boolean;
}

const SELECT_COLUMNS =
  "id, source, source_ref, thread_key, title, snippet, sender, occurred_at, status, done_at, " +
  "done_evidence_json, dedupe_key, merged_refs_json, first_seen_at, last_seen_at";

/** todo_ + sha256(source|sourceRef) 前 16 位：同一来源引用恒同一 id。 */
export function todoItemId(source: string, sourceRef: string): string {
  return `todo_${sha256Hex(`${source}|${sourceRef}`).slice(0, 16)}`;
}

export function findTodoByRef(db: LedgerDb, source: string, sourceRef: string): TodoItemRow | null {
  const row = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM todo_items WHERE source = ? AND source_ref = ?`)
    .get(source, sourceRef) as TodoItemRow | undefined;
  return row ?? null;
}

/** 按 dedupe_key 找主条目（跨来源同文合并用）。 */
export function findTodoByDedupeKey(db: LedgerDb, dedupeKey: string): TodoItemRow | null {
  const row = db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM todo_items WHERE dedupe_key = ? ORDER BY occurred_at ASC, id ASC LIMIT 1`)
    .get(dedupeKey) as TodoItemRow | undefined;
  return row ?? null;
}

/** 窗口内的待办（按发生时间升序）；不给 since 就全取。 */
export function listTodoItems(db: LedgerDb, filter: { sinceIso?: string } = {}): TodoItemRow[] {
  if (filter.sinceIso === undefined) {
    return db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM todo_items ORDER BY occurred_at ASC, id ASC`)
      .all() as unknown as TodoItemRow[];
  }
  return db
    .prepare(`SELECT ${SELECT_COLUMNS} FROM todo_items WHERE occurred_at >= ? ORDER BY occurred_at ASC, id ASC`)
    .all(filter.sinceIso) as unknown as TodoItemRow[];
}

function parseRefs(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 落一条待办。已存在（同 source+sourceRef，或跨来源同 dedupe_key）就更新引用与最近出现时间，
 * 否则插入新行。状态变化落事件；没变化不落。返回落库后的行与三个变化标记。
 */
export function upsertTodoItem(db: LedgerDb, input: UpsertTodoInput): UpsertTodoResult {
  const nowIso = input.nowIso ?? defaultNowIso();
  const byRef = findTodoByRef(db, input.source, input.sourceRef);
  const existing = byRef ?? findTodoByDedupeKey(db, input.dedupeKey);
  const doneAt = input.status === "done" ? input.doneAt ?? nowIso : null;
  const evidence = input.status === "done" ? input.doneEvidenceJson ?? null : null;

  if (existing === null) {
    const id = todoItemId(input.source, input.sourceRef);
    const refs = [...new Set([`${input.source}:${input.sourceRef}`, ...input.mergedRefs])];
    db.prepare(
      `INSERT INTO todo_items (id, source, source_ref, thread_key, title, snippet, sender, occurred_at,
        status, done_at, done_evidence_json, dedupe_key, merged_refs_json, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.source,
      input.sourceRef,
      input.threadKey,
      input.title,
      input.snippet,
      input.sender,
      input.occurredAt,
      input.status,
      doneAt,
      evidence,
      input.dedupeKey,
      JSON.stringify(refs),
      nowIso,
      nowIso,
    );
    const row = findTodoByRef(db, input.source, input.sourceRef)!;
    appendEvent(db, {
      task_id: null,
      type: "todo_item_opened",
      payload: { todo_id: row.id, source: row.source, source_ref: row.source_ref, title: row.title, status: row.status },
    });
    if (input.status === "done") {
      appendEvent(db, {
        task_id: null,
        type: "todo_item_done",
        payload: { todo_id: row.id, source: row.source, source_ref: row.source_ref, done_at: doneAt },
      });
    }
    return { row, created: true, closed: input.status === "done", reopened: false };
  }

  const refs = [...new Set([...parseRefs(existing.merged_refs_json), `${input.source}:${input.sourceRef}`, ...input.mergedRefs])];
  // 主条目的发生时间取最早的那次；已 done 且这次来源里出现得更晚 → 重新 open。
  const occurredAt = existing.occurred_at <= input.occurredAt ? existing.occurred_at : input.occurredAt;
  // R2-CODE-02/R2-L3：reopen 要按「最新一次出现」判，而不是最早那次（跨引用重复提出时
  // 主条目的 occurred_at 不换，旧时间永远传不进 reopen）。
  const latestOccurredAt = input.latestOccurredAt ?? input.occurredAt;
  const reopened =
    existing.status === "done" && latestOccurredAt > (existing.done_at ?? "") && input.status === "open";
  const closed = existing.status === "open" && input.status === "done";
  // CODE-02/L3：已 done 且这次没有更晚的出现，旧的 open 输入不能把状态静默翻回 open
  // （完成消息滑出窗口/被条数上限截掉时，下一轮仍会传同一条旧请求的 open）。
  const keepDone = existing.status === "done" && input.status === "open" && !reopened;
  const status: "open" | "done" = keepDone ? "done" : reopened ? "open" : input.status;
  const nextDoneAt = status === "done" ? doneAt ?? existing.done_at : null;
  const nextEvidence = status === "done" ? evidence ?? existing.done_evidence_json : null;
  db.prepare(
    `UPDATE todo_items SET thread_key = ?, title = ?, snippet = ?, sender = ?, occurred_at = ?,
       status = ?, done_at = ?, done_evidence_json = ?, dedupe_key = ?, merged_refs_json = ?, last_seen_at = ?
     WHERE id = ?`,
  ).run(
    input.threadKey,
    input.title,
    input.snippet,
    input.sender,
    occurredAt,
    status,
    nextDoneAt,
    nextEvidence,
    input.dedupeKey,
    JSON.stringify(refs),
    nowIso,
    existing.id,
  );
  const row = db.prepare(`SELECT ${SELECT_COLUMNS} FROM todo_items WHERE id = ?`).get(existing.id) as unknown as TodoItemRow;
  if (closed) {
    appendEvent(db, {
      task_id: null,
      type: "todo_item_done",
      payload: { todo_id: row.id, source: row.source, source_ref: row.source_ref, done_at: nextDoneAt },
    });
  }
  if (reopened) {
    appendEvent(db, {
      task_id: null,
      type: "todo_item_opened",
      payload: {
        todo_id: row.id,
        source: row.source,
        source_ref: row.source_ref,
        title: row.title,
        status: "open",
        reason: "reopened",
      },
    });
  }
  return { row, created: false, closed, reopened };
}
