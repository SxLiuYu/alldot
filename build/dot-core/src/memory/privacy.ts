/**
 * src/memory/privacy.ts —— DONG-6 偏好档案、隐私控制（按人删除/保留期/项目归档）、导出。
 *
 * 所有写盘都先写临时文件再 rename；改活跃 memory.jsonl 前先留 .bak-privacy-<ts> 备份。
 * 归档是可恢复的 JSONL（不是硬删）；user/profile/preference 默认受保护。
 */

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const DAY_MS = 86_400_000;
const PROTECTED_KINDS = new Set(["user", "profile", "preference"]);

export interface PreferenceItem {
  id: string;
  key: string;
  value: string;
  scope: string;
  updated_at: string;
}

type RawEntry = Record<string, unknown>;

// ── 通用工具 ──────────────────────────────────────────────────────────────────

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** 本地时间戳 yyyymmdd-hhmmss（用于备份/归档文件名）。 */
function tsStamp(d: Date = new Date()): string {
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

function atomicWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function strField(entry: RawEntry, key: string): string | undefined {
  const v = entry[key];
  return typeof v === "string" ? v : undefined;
}

function entryTimeMs(entry: RawEntry): number | null {
  const raw = strField(entry, "occurred_at") ?? strField(entry, "created_at");
  if (raw === undefined || raw.trim() === "") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function memoryFilePath(dotDir: string): string {
  return join(dotDir, "memory.jsonl");
}

function readRawEntries(path: string): RawEntry[] {
  if (!existsSync(path)) return [];
  try {
    const raw = readFileSync(path, "utf8");
    const out: RawEntry[] = [];
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as RawEntry);
        }
      } catch { /* 跳过坏行 */ }
    }
    return out;
  } catch {
    return [];
  }
}

function writeActiveEntries(path: string, entries: RawEntry[]): void {
  const content = entries.length === 0 ? "" : entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  atomicWrite(path, content);
}

function appendJsonl(path: string, entries: RawEntry[]): void {
  if (entries.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  let prefix = "";
  if (existsSync(path)) {
    try {
      const existing = readFileSync(path, "utf8");
      if (existing !== "" && !existing.endsWith("\n")) prefix = "\n";
    } catch { /* ignore */ }
  }
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  appendFileSync(path, prefix + body, "utf8");
}

function backupMemoryFile(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const dest = `${path}.bak-privacy-${tsStamp()}`;
  copyFileSync(path, dest);
  return dest;
}

function parseBody(body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  if (typeof body === "string" && body.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* ignore */ }
  }
  return {};
}

// ── 偏好档案 ──────────────────────────────────────────────────────────────────

function sanitizePreference(raw: unknown): PreferenceItem | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as RawEntry;
  const key = strField(r, "key");
  const value = strField(r, "value");
  if (key === undefined || value === undefined) return null;
  return {
    id: strField(r, "id") ?? `pref_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    key,
    value,
    scope: strField(r, "scope") ?? "global",
    updated_at: strField(r, "updated_at") ?? new Date().toISOString(),
  };
}

/** 用户长期偏好档案（独立于 profile.json 外观档案），存 <dotDir>/preference-profile.json。 */
export function createPreferenceProfileStore(filePath: string) {
  const load = (): PreferenceItem[] => {
    if (!existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { items?: unknown };
      if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
        throw new Error("invalid preference profile shape");
      }
      return parsed.items.map(sanitizePreference).filter((x): x is PreferenceItem => x !== null);
    } catch {
      // 坏 JSON / 坏结构：先把坏文件挪走留证，再当空处理
      try { renameSync(filePath, `${filePath}.corrupt-${tsStamp()}`); } catch { /* ignore */ }
      return [];
    }
  };

  const save = (items: PreferenceItem[]): void => {
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath)) {
      try { copyFileSync(filePath, `${filePath}.bak`); } catch { /* ignore */ }
    }
    atomicWrite(filePath, JSON.stringify({ version: 1, items }, null, 2) + "\n");
  };

  return {
    list(): PreferenceItem[] {
      return load();
    },
    upsert(input: { key: string; value: string; scope?: string; id?: string }): {
      ok: true;
      item: PreferenceItem;
      items: PreferenceItem[];
    } {
      const key = (input.key ?? "").trim();
      const value = (input.value ?? "").trim();
      const scope = (input.scope ?? "").trim() || "global";
      const items = load();
      let item: PreferenceItem | undefined;
      if (typeof input.id === "string" && input.id !== "") {
        item = items.find((i) => i.id === input.id);
      }
      if (item === undefined) item = items.find((i) => i.key === key && i.scope === scope);
      const nowIso = new Date().toISOString();
      if (item !== undefined) {
        item.key = key;
        item.value = value;
        item.scope = scope;
        item.updated_at = nowIso;
      } else {
        item = {
          id: input.id !== undefined && input.id !== "" ? input.id : `pref_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          key,
          value,
          scope,
          updated_at: nowIso,
        };
        items.push(item);
      }
      save(items);
      return { ok: true, item, items };
    },
    remove(idOrKey: string): { removed: boolean } {
      const items = load();
      const idx = items.findIndex((i) => i.id === idOrKey || i.key === idOrKey);
      if (idx === -1) return { removed: false };
      items.splice(idx, 1);
      save(items);
      return { removed: true };
    },
  };
}

// ── 导出 ──────────────────────────────────────────────────────────────────────

const KIND_ORDER = ["profile", "user", "preference", "task", "context"];

function renderMarkdown(entries: RawEntry[]): string {
  const groups = new Map<string, RawEntry[]>();
  for (const e of entries) {
    const kind = strField(e, "kind") ?? "unknown";
    const list = groups.get(kind) ?? [];
    list.push(e);
    groups.set(kind, list);
  }
  const kinds = [...groups.keys()].sort((a, b) => {
    const ia = KIND_ORDER.indexOf(a);
    const ib = KIND_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return a.localeCompare(b);
  });
  const out: string[] = ["# 记忆导出", ""];
  for (const kind of kinds) {
    out.push(`## ${kind}`, "");
    for (const e of groups.get(kind) ?? []) {
      const date = (strField(e, "occurred_at") ?? strField(e, "created_at") ?? "").slice(0, 10);
      const content = (strField(e, "content") ?? "").replace(/\s+/g, " ").trim();
      out.push(`- [${date}][${kind}] ${content}`);
    }
    out.push("");
  }
  return out.join("\n");
}

/** 只读导出全部记忆：json（格式化 JSON）/ markdown（按 kind 分组）。 */
export async function exportMemories(input: {
  dotDir: string;
  format?: "json" | "markdown";
}): Promise<{ ok: boolean; format: string; count: number; content: string }> {
  const format = input.format === "markdown" ? "markdown" : "json";
  const entries = readRawEntries(memoryFilePath(input.dotDir));
  if (format === "json") {
    return { ok: true, format, count: entries.length, content: JSON.stringify(entries, null, 2) };
  }
  return { ok: true, format, count: entries.length, content: renderMarkdown(entries) };
}

// ── 隐私动作 ──────────────────────────────────────────────────────────────────

function deleteByPerson(dotDir: string, body: Record<string, unknown>): { status: number; body: unknown } {
  const person = (typeof body.person === "string" ? body.person : "").trim();
  if (person === "") return { status: 400, body: { ok: false, error: "person_required" } };
  const path = memoryFilePath(dotDir);
  const entries = readRawEntries(path);
  const hits = entries.filter((e) => typeof e.person === "string" && e.person === person);
  const confirm = body.confirm === true;
  if (!confirm) {
    return {
      status: 200,
      body: {
        ok: true,
        dryRun: true,
        matched: hits.length,
        ids: hits.slice(0, 20).map((e) => strField(e, "id") ?? ""),
        matchedBy: "structured-person",
      },
    };
  }
  const backupPath = backupMemoryFile(path);
  const remaining = entries.filter((e) => !(typeof e.person === "string" && e.person === person));
  if (existsSync(path) || remaining.length > 0) writeActiveEntries(path, remaining);
  return {
    status: 200,
    body: {
      ok: true,
      dryRun: false,
      removed: hits.length,
      matchedBy: "structured-person",
      ...(backupPath === undefined ? {} : { backupPath }),
    },
  };
}

function retentionAction(dotDir: string, body: Record<string, unknown>): { status: number; body: unknown } {
  const rawDays = body.retentionDays;
  if (typeof rawDays !== "number" || !Number.isInteger(rawDays) || rawDays < 1 || rawDays > 3650) {
    return { status: 400, body: { ok: false, error: "invalid_retention_days" } };
  }
  const retentionDays = rawDays;
  const now = Date.now();
  const cutoff = now - retentionDays * DAY_MS;
  const path = memoryFilePath(dotDir);
  const entries = readRawEntries(path);
  const expired = entries.filter((e) => {
    const kind = strField(e, "kind") ?? "";
    if (PROTECTED_KINDS.has(kind)) return false;
    const t = entryTimeMs(e);
    return t !== null && t < cutoff;
  });
  const dryRun = !(body.confirm === true && body.dryRun !== true);
  if (dryRun) {
    return {
      status: 200,
      body: {
        ok: true,
        dryRun: true,
        count: expired.length,
        ids: expired.slice(0, 20).map((e) => strField(e, "id") ?? ""),
      },
    };
  }
  if (expired.length === 0) {
    return { status: 200, body: { ok: true, dryRun: false, archived: 0 } };
  }
  const backupPath = backupMemoryFile(path);
  const archivePath = join(dotDir, "state", "memory-archive", `retention-${tsStamp()}.jsonl`);
  mkdirSync(dirname(archivePath), { recursive: true });
  atomicWrite(archivePath, expired.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const expiredSet = new Set(expired);
  writeActiveEntries(path, entries.filter((e) => !expiredSet.has(e)));
  return {
    status: 200,
    body: {
      ok: true,
      dryRun: false,
      archived: expired.length,
      archivePath,
      ...(backupPath === undefined ? {} : { backupPath }),
    },
  };
}

function archiveProjectsAction(dotDir: string, body: Record<string, unknown>): { status: number; body: unknown } {
  const rawDays = body.inactiveDays === undefined ? 30 : body.inactiveDays;
  const inactiveDays = typeof rawDays === "number" ? rawDays : Number(rawDays);
  if (!Number.isFinite(inactiveDays) || inactiveDays <= 0) {
    return { status: 400, body: { ok: false, error: "invalid_inactive_days" } };
  }
  const now = Date.now();
  const cutoff = now - inactiveDays * DAY_MS;
  const path = memoryFilePath(dotDir);
  const entries = readRawEntries(path);
  const candidates = entries.filter((e) => {
    if (strField(e, "kind") !== "task") return false;
    const project = strField(e, "project");
    if (project === undefined || project.trim() === "") return false;
    const t = entryTimeMs(e);
    return t !== null && t < cutoff;
  });
  const projects = [...new Set(candidates.map((e) => strField(e, "project") ?? ""))];
  const dryRun = !(body.confirm === true && body.dryRun !== true);
  if (dryRun) {
    return {
      status: 200,
      body: {
        ok: true,
        dryRun: true,
        count: candidates.length,
        projects,
        ids: candidates.slice(0, 20).map((e) => strField(e, "id") ?? ""),
      },
    };
  }
  if (candidates.length === 0) {
    return { status: 200, body: { ok: true, dryRun: false, archived: 0, files: [] } };
  }
  const backupPath = backupMemoryFile(path);
  const groups = new Map<string, RawEntry[]>();
  for (const e of candidates) {
    const project = strField(e, "project") ?? "";
    const list = groups.get(project) ?? [];
    list.push(e);
    groups.set(project, list);
  }
  const files: string[] = [];
  for (const [project, list] of groups) {
    const file = join(dotDir, "state", "memory-archive", "projects", `${encodeURIComponent(project)}.jsonl`);
    appendJsonl(file, list);
    files.push(file);
  }
  const candidateSet = new Set(candidates);
  writeActiveEntries(path, entries.filter((e) => !candidateSet.has(e)));
  return {
    status: 200,
    body: {
      ok: true,
      dryRun: false,
      archived: candidates.length,
      files,
      ...(backupPath === undefined ? {} : { backupPath }),
    },
  };
}

// ── HTTP 路由（供主会话在 bridge routes 里接线，不直接依赖 bridge） ─────────────

/**
 * 支持：
 *   GET  /export?format=json|markdown
 *   GET|POST|DELETE /preference-profile（POST /preference-profile/delete 也支持）
 *   POST /privacy { action: delete_by_person | retention | archive_projects, ... }
 */
export async function handleMemoryExtraHttp(input: {
  method: string;
  sub: string;
  query: URLSearchParams;
  body: unknown;
  dotDir: string;
}): Promise<{ status: number; body: unknown }> {
  const method = (input.method ?? "").toUpperCase();
  const sub = input.sub ?? "";
  const query = input.query ?? new URLSearchParams();
  const dotDir = input.dotDir;
  if (sub === "/export") return handleMemoryExportExtra(method, query, dotDir);
  if (PROFILE_EXTRA_SUBS.has(sub)) return handlePreferenceProfileExtra(method, sub, query, parseBody(input.body), dotDir);
  if (sub === "/privacy") return handlePrivacyExtra(method, parseBody(input.body), dotDir);
  return { status: 404, body: { ok: false, error: "not_found" } };
}

// ── 自动归档（主会话每天调一次） ──────────────────────────────────────────────

/** 自动归档：超期无活动的项目 task → projects/<项目>.jsonl；超期老 task → old-tasks.jsonl。
 *  永不碰 user/profile/preference；幂等（已移走的不会重复追加）；无变动不写备份。 */
export async function runAutoArchive(input: {
  dotDir: string;
  projectInactiveDays?: number;
  taskArchiveAfterDays?: number;
  nowMs?: number;
}): Promise<{ archivedProjects: number; archivedOldTasks: number; archiveFiles: string[] }> {
  const cutoffs = archiveCutoffsOf(input);
  const path = memoryFilePath(input.dotDir);
  const entries = readRawEntries(path);
  const cands = collectArchiveCandidates(entries, cutoffs.project, cutoffs.oldTask);
  if (cands.projects.length === 0 && cands.oldTasks.length === 0) {
    return { archivedProjects: 0, archivedOldTasks: 0, archiveFiles: [] };
  }
  const archiveFiles = appendArchiveFiles(input.dotDir, cands);
  const archivedSet = new Set<RawEntry>([...cands.projects, ...cands.oldTasks]);
  backupMemoryFile(path);
  writeActiveEntries(path, entries.filter(notInSet(archivedSet)));
  return {
    archivedProjects: cands.projects.length,
    archivedOldTasks: cands.oldTasks.length,
    archiveFiles,
  };
}

type ExtraHttpResult = { status: number; body: unknown };

const PROFILE_EXTRA_SUBS = new Set(["/preference-profile", "/preference-profile/delete"]);

function extra405(): ExtraHttpResult {
  return { status: 405, body: { ok: false, error: "method_not_allowed" } };
}

async function handleMemoryExportExtra(method: string, query: URLSearchParams, dotDir: string): Promise<ExtraHttpResult> {
  if (method !== "GET") return extra405();
  const format = query.get("format") === "markdown" ? "markdown" : "json";
  return { status: 200, body: await exportMemories({ dotDir, format }) };
}

function firstNonEmptyStr(cands: Array<string | null | undefined>): string {
  for (const c of cands) {
    if (typeof c === "string" && c.trim() !== "") return c.trim();
  }
  return "";
}

function profileDeleteExtra(
  method: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
  store: ReturnType<typeof createPreferenceProfileStore>,
): ExtraHttpResult {
  if (method !== "POST" && method !== "DELETE") return extra405();
  const bId = typeof body.id === "string" ? body.id : undefined;
  const bKey = typeof body.key === "string" ? body.key : undefined;
  const idOrKey = firstNonEmptyStr([bId, bKey, query.get("id"), query.get("key")]);
  if (idOrKey === "") return { status: 400, body: { ok: false, error: "id_required" } };
  const result = store.remove(idOrKey);
  return { status: 200, body: { ok: true, removed: result.removed, items: store.list() } };
}

function profileUpsertExtra(body: Record<string, unknown>, store: ReturnType<typeof createPreferenceProfileStore>): ExtraHttpResult {
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const value = typeof body.value === "string" ? body.value.trim() : "";
  if (key === "" || value === "") return { status: 400, body: { ok: false, error: "key_and_value_required" } };
  const input = {
    key,
    value,
    ...(typeof body.scope === "string" && body.scope.trim() !== "" ? { scope: body.scope.trim() } : {}),
    ...(typeof body.id === "string" && body.id.trim() !== "" ? { id: body.id.trim() } : {}),
  };
  const result = store.upsert(input);
  return { status: 200, body: { ok: true, items: result.items } };
}

function handlePreferenceProfileExtra(
  method: string,
  sub: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
  dotDir: string,
): ExtraHttpResult {
  const store = createPreferenceProfileStore(join(dotDir, "preference-profile.json"));
  if (sub === "/preference-profile/delete" || method === "DELETE") return profileDeleteExtra(method, query, body, store);
  if (method === "GET") return { status: 200, body: { ok: true, items: store.list() } };
  if (method === "POST") return profileUpsertExtra(body, store);
  return extra405();
}

function handlePrivacyExtra(method: string, body: Record<string, unknown>, dotDir: string): ExtraHttpResult {
  if (method !== "POST") return extra405();
  const action = typeof body.action === "string" ? body.action : "";
  if (action === "delete_by_person") return deleteByPerson(dotDir, body);
  if (action === "retention") return retentionAction(dotDir, body);
  if (action === "archive_projects") return archiveProjectsAction(dotDir, body);
  return { status: 400, body: { ok: false, error: `unknown_action:${action}` } };
}

function archiveCutoffsOf(input: { projectInactiveDays?: number; taskArchiveAfterDays?: number; nowMs?: number }): { project: number; oldTask: number } {
  const now = input.nowMs ?? Date.now();
  return {
    project: now - (input.projectInactiveDays ?? 30) * DAY_MS,
    oldTask: now - (input.taskArchiveAfterDays ?? 90) * DAY_MS,
  };
}

function collectArchiveCandidates(entries: RawEntry[], projectCutoff: number, oldTaskCutoff: number): { projects: RawEntry[]; oldTasks: RawEntry[] } {
  const projects: RawEntry[] = [];
  const oldTasks: RawEntry[] = [];
  for (const e of entries) {
    const bucket = archiveBucketFor(e, projectCutoff, oldTaskCutoff);
    if (bucket === "project") projects.push(e);
    else if (bucket === "old_task") oldTasks.push(e);
  }
  return { projects, oldTasks };
}

function groupArchiveByProject(list: RawEntry[]): Map<string, RawEntry[]> {
  const groups = new Map<string, RawEntry[]>();
  for (const e of list) {
    const project = strField(e, "project") ?? "";
    const arr = groups.get(project) ?? [];
    arr.push(e);
    groups.set(project, arr);
  }
  return groups;
}

function appendArchiveFiles(dotDir: string, cands: { projects: RawEntry[]; oldTasks: RawEntry[] }): string[] {
  const archiveFiles: string[] = [];
  if (cands.projects.length > 0) {
    const groups = groupArchiveByProject(cands.projects);
    for (const [project, list] of groups) {
      const file = join(dotDir, "state", "memory-archive", "projects", `${encodeURIComponent(project)}.jsonl`);
      appendJsonl(file, list);
      archiveFiles.push(file);
    }
  }
  if (cands.oldTasks.length > 0) {
    const oldTasksFile = join(dotDir, "state", "memory-archive", "old-tasks.jsonl");
    appendJsonl(oldTasksFile, cands.oldTasks);
    archiveFiles.push(oldTasksFile);
  }
  return archiveFiles;
}

function notInSet<T>(set: Set<T>): (item: T) => boolean {
  return (item: T): boolean => !set.has(item);
}

function isArchiveableTaskEntry(e: RawEntry): boolean {
  const kind = strField(e, "kind") ?? "";
  if (PROTECTED_KINDS.has(kind)) return false;
  if (kind !== "task") return false;
  return entryTimeMs(e) !== null;
}

function archiveBucketFor(e: RawEntry, projectCutoff: number, oldTaskCutoff: number): "project" | "old_task" | null {
  if (!isArchiveableTaskEntry(e)) return null;
  const t = entryTimeMs(e);
  if (t === null) return null;
  const project = strField(e, "project");
  const hasProject = project !== undefined && project.trim() !== "";
  if (hasProject && t < projectCutoff) return "project";
  if (!hasProject && t < oldTaskCutoff) return "old_task";
  return null;
}

