/**
 * src/ledger/schema.ts —— 建表。DDL 逐字来自方案附录 B.8「账本表（DDL 级，摘录）」，
 * 十二张表，一个字不改，只加 `IF NOT EXISTS`（迁移幂等的第二道保险）与注释。
 *
 * 迁移机制照 dotd 的做法（research/_src/dotd/db/migrate.ts 注释里的契约 D1–D3）：
 * PRAGMA user_version 做版本号，不引 ORM、不引迁移框架。但这里只有一个包，
 * 版本号直接是 1。B.8 里的三句 PRAGMA 由 openLedger 执行（synchronous 不能在事务内设）。
 *
 * 方案没有补「历史可查」「磁盘/余额」相关的表，所以这里也不加：磁盘与余额读数
 * 按 B.7 写在 keeper 自己的 `~/.allbot/dot/state/keep.json`，不进账本；
 * 历史查询走 events/steps 两张表本身。
 */

import { appendEvent } from "./events.ts";
import type { LedgerDb } from "./db.ts";
import { inTransaction } from "./db.ts";

export const SCHEMA_VERSION = 1;

/**
 * events 按 (task_id, type) 回查的索引：成本汇总/推送上结论都是
 * 「WHERE task_id = ? AND type = 'worker_conclusion'」，没索引时每行一次全表扫描。
 * 不进 LEDGER_DDL（那十二张表的 DDL 一字不改），照 AGENDA_TABLES_DDL 的做法
 * 每次 migrate 都跑，IF NOT EXISTS 幂等，旧账本下次打开自动补。
 */
export const EVENTS_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_events_task_type ON events (task_id, type);
`;

/** 十二张表（B.8）。顺序按方案原文。 */
export const LEDGER_TABLES = [
  "tasks",
  "milestones",
  "plans",
  "steps",
  "approvals",
  "decisions",
  "locks",
  "workers",
  "snapshots",
  "artifacts",
  "events",
  "spend_ledger",
] as const;

export const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, parent_id TEXT REFERENCES tasks(id),
  intent TEXT NOT NULL, restated TEXT, declared_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','awaiting_approval','paused','done','failed','cancelled')),
  state_reason TEXT, blocked_on_json TEXT, milestone_id TEXT, plan_version INTEGER NOT NULL DEFAULT 1,
  profile TEXT NOT NULL DEFAULT 'balanced', budget_tokens INTEGER, spent_tokens INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL, source_ref TEXT, run_epoch INTEGER NOT NULL DEFAULT 0,
  task_kind TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS milestones (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), seq INTEGER NOT NULL,
  title TEXT NOT NULL, done_when TEXT NOT NULL, summary TEXT,
  state TEXT NOT NULL CHECK (state IN ('pending','active','done','skipped')), created_at TEXT, ended_at TEXT);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL,
  milestone_id TEXT, content_json TEXT NOT NULL, why TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS steps (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), seq INTEGER NOT NULL,
  milestone_id TEXT, plan_version INTEGER NOT NULL, worker_id TEXT, run_epoch INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('llm','tool','human','notify')), tool TEXT,
  parent_id TEXT,
  subject_key TEXT NOT NULL, side_effect TEXT NOT NULL CHECK (side_effect IN ('safe','replayable','unknown')),
  tier INTEGER, status TEXT NOT NULL CHECK (status IN ('pending','started','succeeded','failed','interrupted','skipped','rolled_back')),
  args_ref TEXT, result_ref TEXT, result_hash TEXT, error TEXT, session_key TEXT,
  started_at TEXT, ended_at TEXT, UNIQUE (task_id, seq));

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks(id), step_id TEXT REFERENCES steps(id),
  kind TEXT NOT NULL CHECK (kind IN ('tool_call','question','handoff','intent')), tier INTEGER NOT NULL,
  title TEXT NOT NULL, detail_json TEXT NOT NULL, subject_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','executing','executed','failed','revoked')),
  decided_by TEXT CHECK (decided_by IN ('dsbot','feishu','cli','system')), decision_note TEXT,
  pending_until TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, executed_at TEXT,
  executing_at TEXT);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_open_approval ON approvals(subject_key)
  WHERE status IN ('pending','approved','executing');

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL,
  decided_by TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS locks (
  resource TEXT PRIMARY KEY, task_id TEXT NOT NULL, worker_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, role TEXT NOT NULL, session_key TEXT NOT NULL,
  model TEXT, status TEXT NOT NULL, run_epoch INTEGER NOT NULL, last_event_at TEXT);

CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, milestone_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('git','copy','browser','desktop_list')), ref TEXT NOT NULL,
  restore_json TEXT, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS artifacts (
  hash TEXT PRIMARY KEY, content BLOB NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY, ts TEXT NOT NULL, task_id TEXT, type TEXT NOT NULL,
  payload_json TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS spend_ledger (
  id TEXT PRIMARY KEY, task_id TEXT, worker_id TEXT, model TEXT,
  input_tokens INTEGER, output_tokens INTEGER, created_at TEXT NOT NULL);
`;

/**
 * 主动值班两张业务表（收尾修复方案 2.1）。追加在十二张表之外，不动原 DDL。
 * 每次 migrate 都跑（含 user_version 已是 1 的旧账本），用 IF NOT EXISTS 幂等。
 */
export const AGENDA_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS agenda_extraction_budget (
  day TEXT NOT NULL, source_id TEXT NOT NULL, reserved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, source_id));

CREATE TABLE IF NOT EXISTS agenda_extraction_retry (
  source_id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT, last_error TEXT, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS agenda_cleanup_state (
  key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS agenda_sources (
  id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, source_key TEXT NOT NULL,
  content_hash TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
  task_id TEXT, body_hash TEXT NOT NULL, full_body_hash TEXT,
  extraction_status TEXT NOT NULL DEFAULT 'pending',
  extraction_hash TEXT, last_error TEXT, dispatched_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(trigger_id, source_key, content_hash));

CREATE TABLE IF NOT EXISTS agenda_proposals (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL, task_id TEXT,
  matter_key TEXT NOT NULL, status TEXT NOT NULL, artifact_hash TEXT NOT NULL,
  calendar_id TEXT, event_id TEXT, start_minute TEXT,
  approval_id TEXT, execution_state TEXT NOT NULL DEFAULT 'none',
  last_error TEXT, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(source_id, matter_key));
`;

/**
 * 个人待办一张业务表（D12）。追加在十二张表与主动值班五张表之外，不动原 DDL。
 * 每次 migrate 都跑（含 user_version 已是 1 的旧账本），用 IF NOT EXISTS 幂等。
 * 唯一键 (source, source_ref)：同一条来源消息只落一行；跨来源同文的合并靠 dedupe_key，
 * 主条目保留、其余引用进 merged_refs_json（不新建行，避免 remaining 条数重复）。
 */
export const TODO_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS todo_items (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT NOT NULL,
  thread_key TEXT NOT NULL, title TEXT NOT NULL, snippet TEXT NOT NULL,
  sender TEXT, occurred_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  done_at TEXT, done_evidence_json TEXT,
  dedupe_key TEXT NOT NULL, merged_refs_json TEXT NOT NULL DEFAULT '[]',
  first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  UNIQUE(source, source_ref));

CREATE INDEX IF NOT EXISTS idx_todo_items_dedupe ON todo_items (dedupe_key);
CREATE INDEX IF NOT EXISTS idx_todo_items_status ON todo_items (status, occurred_at);
`;

export function ensureTodoTables(db: LedgerDb): void {
  db.exec(TODO_TABLES_DDL);
}

/**
 * 旧库补列。阶段 A 的表没有阶段 B 的提取/执行字段，migrate 必须每次都跑这段，
 * 且只能 ADD COLUMN：不删表、不重写历史、不要求 user_version 升版。
 */
const AGENDA_SOURCE_COLUMNS: Array<[string, string]> = [
  ["extraction_status", "TEXT NOT NULL DEFAULT 'pending'"],
  ["extraction_hash", "TEXT"],
  ["last_error", "TEXT"],
  ["dispatched_at", "TEXT"],
];
const AGENDA_PROPOSAL_COLUMNS: Array<[string, string]> = [
  ["approval_id", "TEXT"],
  ["execution_state", "TEXT NOT NULL DEFAULT 'none'"],
  ["last_error", "TEXT"],
  ["version", "INTEGER NOT NULL DEFAULT 1"],
];

export function ensureAgendaTables(db: LedgerDb): void {
  db.exec(AGENDA_TABLES_DDL);
  for (const [column, ddl] of AGENDA_SOURCE_COLUMNS) {
    if (!hasColumn(db, "agenda_sources", column)) {
      db.exec(`ALTER TABLE agenda_sources ADD COLUMN ${column} ${ddl}`);
    }
  }
  for (const [column, ddl] of AGENDA_PROPOSAL_COLUMNS) {
    if (!hasColumn(db, "agenda_proposals", column)) {
      db.exec(`ALTER TABLE agenda_proposals ADD COLUMN ${column} ${ddl}`);
    }
  }
  migrateAgendaProposalUnique(db);
}

function hasColumn(db: LedgerDb, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  return rows.some((row) => row.name === column);
}

/**
 * 旧库三列唯一键合并规则：同 (source_id, matter_key) 的重复行，
 * 先比 version（有 version 列时；旧库无该列时全部视为 1），
 * 再比 updated_at（保留更晚更新的行），
 * 只有前两项都相同时才用 terminal 状态（scheduled/dismissed）打破平局。
 */
function migrateAgendaProposalUnique(db: LedgerDb): void {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agenda_proposals'")
    .get() as { sql?: string } | undefined;
  if (typeof sql?.sql !== "string" || !/UNIQUE\s*\(\s*source_id\s*,\s*matter_key\s*,\s*start_minute\s*\)/i.test(sql.sql)) {
    return;
  }
  const proposalColumns = db.prepare("PRAGMA table_info(agenda_proposals)").all() as Array<{ name: string }>;
  const hasVersion = proposalColumns.some((c) => c.name === "version");
  const hasExecution = proposalColumns.some((c) => c.name === "execution_state");
  const columns = proposalColumns.map((c) => c.name);
  const quoted = columns.map((c) => `"${c}"`).join(", ");
  const rows = db.prepare(`SELECT ${quoted} FROM agenda_proposals`).all() as Array<Record<string, unknown>>;
  const keep = new Map<string, Record<string, unknown>>();
  const dropped: Array<{ row: Record<string, unknown>; kept: Record<string, unknown> }> = [];

  const rank = (row: Record<string, unknown>): [number, number, number] => {
    // 旧库没有 version 列时统一视为 1，不把缺列误判成 0。
    const version = hasVersion ? Number(row["version"] ?? 1) : 1;
    const updatedAt = Date.parse(String(row["updated_at"] ?? "")) || 0;
    const status = typeof row["status"] === "string" ? row["status"] : "";
    const terminal = status === "scheduled" || status === "dismissed" ? 1 : 0;
    return [version, updatedAt, terminal];
  };
  const newer = (a: Record<string, unknown>, b: Record<string, unknown>): boolean => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i]! > rb[i]!) return true;
      if (ra[i]! < rb[i]!) return false;
    }
    return false;
  };

  for (const row of rows) {
    const key = `${String(row["source_id"] ?? "")}\u0000${String(row["matter_key"] ?? "")}`;
    const current = keep.get(key);
    if (current === undefined) {
      keep.set(key, row);
    } else if (newer(row, current)) {
      dropped.push({ row: current, kept: row });
      keep.set(key, row);
    } else {
      dropped.push({ row, kept: current });
    }
  }

  db.exec("ALTER TABLE agenda_proposals RENAME TO agenda_proposals_legacy");
  db.exec(`
    CREATE TABLE agenda_proposals (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, task_id TEXT,
      matter_key TEXT NOT NULL, status TEXT NOT NULL, artifact_hash TEXT NOT NULL,
      calendar_id TEXT, event_id TEXT, start_minute TEXT,
      approval_id TEXT, execution_state TEXT NOT NULL DEFAULT 'none',
      last_error TEXT, version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(source_id, matter_key));
  `);
  const insert = db.prepare(`
    INSERT INTO agenda_proposals
      (id, source_id, task_id, matter_key, status, artifact_hash, calendar_id, event_id,
       approval_id, execution_state, last_error, version, start_minute, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const row of keep.values()) {
    insert.run(
      String(row["id"] ?? ""), String(row["source_id"] ?? ""),
      typeof row["task_id"] === "string" ? row["task_id"] : null,
      String(row["matter_key"] ?? ""), String(row["status"] ?? ""),
      String(row["artifact_hash"] ?? ""),
      typeof row["calendar_id"] === "string" ? row["calendar_id"] : null,
      typeof row["event_id"] === "string" ? row["event_id"] : null,
      typeof row["approval_id"] === "string" ? row["approval_id"] : null,
      hasExecution && typeof row["execution_state"] === "string" ? row["execution_state"] : "none",
      typeof row["last_error"] === "string" ? row["last_error"] : null,
      hasVersion ? Number(row["version"] ?? 1) : 1,
      typeof row["start_minute"] === "string" ? row["start_minute"] : "",
      String(row["created_at"] ?? ""), String(row["updated_at"] ?? ""),
    );
  }
  db.exec("DROP TABLE agenda_proposals_legacy");

  // 重复行不能静默丢：每条被合并的行都留一条可检索的迁移审计事件（带哈希链）。
  for (const { row, kept } of dropped) {
    appendEvent(db, {
      task_id: typeof row["task_id"] === "string" ? row["task_id"] : null,
      type: "agenda_proposal_migrated",
      payload: {
        proposal_id: row["id"], source_id: row["source_id"], matter_key: row["matter_key"],
        kept_id: kept["id"], reason: "legacy_unique_start_minute_merge",
      },
    });
  }
}

export interface MigrationResult {
  from: number;
  to: number;
  applied: string[];
}

export function getUserVersion(db: LedgerDb): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const v = row?.user_version;
  return typeof v === "number" ? v : 0;
}

/**
 * 幂等建表。跑两次不报错：第二次 user_version 已是 1 直接返回 applied: []。
 * 若 user_version 被外部弄丢，DDL 全是 IF NOT EXISTS，重跑也不会炸。
 */
export function migrate(db: LedgerDb): MigrationResult {
  const from = getUserVersion(db);
  if (from >= SCHEMA_VERSION) {
    ensureRuntimeColumns(db);
    ensureAgendaTables(db);
    ensureTodoTables(db);
    db.exec(EVENTS_INDEX_DDL);
    return { from, to: from, applied: [] };
  }

  inTransaction(db, () => {
    db.exec(LEDGER_DDL);
    ensureRuntimeColumns(db);
    ensureAgendaTables(db);
    ensureTodoTables(db);
    db.exec(EVENTS_INDEX_DDL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });

  return { from, to: SCHEMA_VERSION, applied: ["001_ledger"] };
}

/** 兼容已经 user_version=1 的现有账本：只加可空列，不重写历史。 */
export function ensureRuntimeColumns(db: LedgerDb): void {
  if (!hasColumn(db, "steps", "parent_id")) {
    db.exec("ALTER TABLE steps ADD COLUMN parent_id TEXT");
  }
  // executing_at：进程在批准之后、落终态之前崩溃时，靠它判断孤儿单是否过期。
  // 旧库没有这一列时按 COALESCE(decided_at, created_at) 兜底（见 closeOrphanedExecutingApprovals）。
  if (!hasColumn(db, "approvals", "executing_at")) {
    db.exec("ALTER TABLE approvals ADD COLUMN executing_at TEXT");
  }
  // task_kind：任务分类（flash 第一波 B8）。可空，历史行 NULL。
  if (!hasColumn(db, "tasks", "task_kind")) {
    db.exec("ALTER TABLE tasks ADD COLUMN task_kind TEXT");
  }
}

/** 体检：十二张表缺几张。返回缺失的表名。 */
export function missingTables(db: LedgerDb): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name?: string }>;
  const present = new Set(rows.map((r) => String(r.name ?? "")));
  return LEDGER_TABLES.filter((t) => !present.has(t));
}
