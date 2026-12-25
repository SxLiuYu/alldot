/**
 * src/hands/personal-todo-ops.ts —— 本机个人待办的纯读写操作（手与固定命令共用）。
 *
 * 只碰 ledger todo_items 里 source=local 的行，不涉及审批/对话流程；
 * 文案与 personal_todo 手保持一致，保证「记待办」命令和模型调手看到同一套结果。
 */

import { listTodoItems, upsertTodoItem, type LedgerDb, type TodoItemRow } from "../ledger/index.ts";

export const MAX_LOCAL_TODO_CHARS = 200;

export function localTodoRows(db: LedgerDb): TodoItemRow[] {
  return listTodoItems(db).filter((r) => r.source === "local");
}

export function openLocalTodos(db: LedgerDb): TodoItemRow[] {
  return localTodoRows(db).filter((r) => r.status === "open");
}

export function formatLocalTodoList(rows: readonly TodoItemRow[]): string {
  if (rows.length === 0) return "本机没有未完成的待办。";
  const lines = rows.map((r, i) => `${i + 1}. ${r.title}`).join("\n");
  return `本机未完成待办（${rows.length} 条）：\n${lines}`;
}

export function findLocalTodoTarget(
  rows: readonly TodoItemRow[],
  key: string,
): TodoItemRow | "ambiguous" | null {
  const byId = rows.find((r) => r.id === key);
  if (byId !== undefined) return byId;
  const idxMatch = /^#?(\d+)$/.exec(key);
  if (idxMatch !== null) {
    const idx = Number(idxMatch[1]) - 1;
    return rows[idx] ?? null;
  }
  const lower = key.toLowerCase();
  const hits = rows.filter((r) => r.title.toLowerCase().includes(lower));
  if (hits.length === 1) return hits[0]!;
  return hits.length > 1 ? "ambiguous" : null;
}

export function addLocalTodo(
  db: LedgerDb,
  text: string,
  now: Date = new Date(),
): { row: TodoItemRow; message: string; created: boolean; reopened: boolean } {
  const iso = now.toISOString();
  const ref = `local:${now.getTime()}_${Math.random().toString(36).slice(2, 8)}`;
  const res = upsertTodoItem(db, {
    source: "local",
    sourceRef: ref,
    threadKey: ref,
    title: text,
    snippet: text,
    sender: null,
    occurredAt: iso,
    dedupeKey: `local:${text.toLowerCase()}`,
    mergedRefs: [ref],
    status: "open",
    nowIso: iso,
  });
  const message = res.created
    ? `已记下待办：${res.row.title}`
    : res.reopened
      ? `已重新打开待办：${res.row.title}`
      : `待办已在清单里：${res.row.title}`;
  return { row: res.row, message, created: res.created, reopened: res.reopened };
}

function refsOf(row: TodoItemRow): string[] {
  try {
    const parsed: unknown = JSON.parse(row.merged_refs_json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function completeLocalTodo(
  db: LedgerDb,
  key: string,
  now: Date = new Date(),
): { ok: true; row: TodoItemRow; message: string } | { ok: false; message: string } {
  const open = openLocalTodos(db);
  const hit = findLocalTodoTarget(open, key);
  if (hit === "ambiguous") {
    return { ok: false, message: `「${key}」对上了多条本机待办，请说序号或完整标题` };
  }
  if (hit === null) {
    return { ok: false, message: `本机待办里没找到「${key}」，先看「本机待办」` };
  }
  const iso = now.toISOString();
  const res = upsertTodoItem(db, {
    source: hit.source,
    sourceRef: hit.source_ref,
    threadKey: hit.thread_key,
    title: hit.title,
    snippet: hit.snippet,
    sender: hit.sender,
    occurredAt: hit.occurred_at,
    dedupeKey: hit.dedupe_key,
    mergedRefs: refsOf(hit),
    status: "done",
    doneAt: iso,
    doneEvidenceJson: JSON.stringify({ source: "local", sourceRef: hit.source_ref, at: iso }),
    nowIso: iso,
  });
  return { ok: true, row: res.row, message: `已完成待办：${res.row.title}` };
}
