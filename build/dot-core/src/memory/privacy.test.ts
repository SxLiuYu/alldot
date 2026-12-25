/**
 * src/memory/privacy.test.ts —— DONG-6 偏好档案 / 隐私控制 / 归档测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPreferenceProfileStore,
  exportMemories,
  handleMemoryExtraHttp,
  runAutoArchive,
} from "./privacy.ts";

const DAY = 86_400_000;

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function entry(id: string, kind: string, content: string, created_at: string, extra: Record<string, unknown> = {}) {
  return { id, kind, content, scope: [], confidence: 0.8, source: "session", created_at, ...extra };
}

function writeMemory(dotDir: string, entries: unknown[]): string {
  const path = join(dotDir, "memory.jsonl");
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return path;
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const PRIVACY_OPTS = { status: 200 };

// ── 偏好档案 ──────────────────────────────────────────────────────────────────

test("preference-profile：增查改删、幂等更新、scope 隔离", () => {
  const dir = tmpDir("pref-test-");
  try {
    const file = join(dir, "preference-profile.json");
    const store = createPreferenceProfileStore(file);
    assert.deepEqual(store.list(), []);

    const r1 = store.upsert({ key: "回复风格", value: "简洁" });
    assert.equal(r1.item.key, "回复风格");
    assert.equal(r1.items.length, 1);
    const id1 = r1.item.id;
    assert.ok(r1.item.scope !== "");
    assert.ok(!Number.isNaN(Date.parse(r1.item.updated_at)));

    // 同 key+scope 幂等更新，不重复插，id 不变
    const r2 = store.upsert({ key: "回复风格", value: "更简洁" });
    assert.equal(r2.items.length, 1);
    assert.equal(r2.item.id, id1);
    assert.equal(r2.item.value, "更简洁");

    // 同 key 不同 scope 是两条
    store.upsert({ key: "饮食", value: "不吃香菜", scope: "健康" });
    const r3 = store.upsert({ key: "饮食", value: "不喝咖啡", scope: "出行" });
    assert.equal(r3.items.length, 3);

    // 落盘结构 {version:1, items}
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version: number; items: unknown[] };
    assert.equal(raw.version, 1);
    assert.equal(raw.items.length, 3);

    // 按 id 删、按 key 删、删不存在
    assert.equal(store.remove(id1).removed, true);
    assert.equal(store.remove("饮食").removed, true);
    assert.equal(store.remove("不存在").removed, false);
    assert.equal(store.list().length, 1);

    // 重新实例化能读到磁盘内容
    assert.equal(createPreferenceProfileStore(file).list().length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preference-profile：坏 JSON 先备份 .corrupt- 再当空", () => {
  const dir = tmpDir("pref-corrupt-");
  try {
    const file = join(dir, "preference-profile.json");
    writeFileSync(file, "{broken json", "utf8");
    const store = createPreferenceProfileStore(file);
    assert.deepEqual(store.list(), []);
    const corrupt = readdirSync(dir).filter((f) => f.startsWith("preference-profile.json.corrupt-"));
    assert.equal(corrupt.length, 1);

    const r = store.upsert({ key: "回复风格", value: "简洁" });
    assert.equal(r.items.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 导出 ──────────────────────────────────────────────────────────────────────

test("exportMemories：json 可解析、markdown 按 kind 分组含原文", async () => {
  const dir = tmpDir("export-test-");
  try {
    writeMemory(dir, [
      entry("e1", "user", "用户喜欢简洁回复", "2026-12-20T08:00:00.000Z"),
      entry("e2", "task", "归档 PDF 文件", "2026-12-21T08:00:00.000Z"),
      entry("e3", "user", "回复用中文", "2026-12-22T08:00:00.000Z"),
    ]);
    const json = await exportMemories({ dotDir: dir, format: "json" });
    assert.equal(json.ok, true);
    assert.equal(json.format, "json");
    assert.equal(json.count, 3);
    const parsed = JSON.parse(json.content) as Array<{ id: string }>;
    assert.equal(parsed.length, 3);

    const md = await exportMemories({ dotDir: dir, format: "markdown" });
    assert.equal(md.ok, true);
    assert.equal(md.count, 3);
    assert.ok(md.content.includes("## user"));
    assert.ok(md.content.includes("## task"));
    assert.ok(md.content.includes("- [2026-12-20][user] 用户喜欢简洁回复"));
    assert.ok(md.content.includes("- [2026-12-21][task] 归档 PDF 文件"));

    // 文件不存在：空结果不报错
    const empty = await exportMemories({ dotDir: join(dir, "nope"), format: "json" });
    assert.equal(empty.count, 0);
    assert.equal(empty.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── delete_by_person ─────────────────────────────────────────────────────────

test("delete_by_person：默认 dryRun 文件字节不变，confirm 才删并留 .bak 可恢复", async () => {
  const dir = tmpDir("privacy-del-");
  try {
    const file = writeMemory(dir, [
      entry("p1", "task", "张三的交付", "2026-12-20T08:00:00.000Z", { person: "张三" }),
      entry("p2", "task", "张三的排期", "2026-12-21T08:00:00.000Z", { person: "张三" }),
      entry("p3", "task", "李四的报销", "2026-12-22T08:00:00.000Z", { person: "李四" }),
      entry("legacy", "task", "老数据无 person", "2026-12-23T08:00:00.000Z"),
    ]);
    const original = readFileSync(file, "utf8");

    const dry = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "delete_by_person", person: "张三" },
      dotDir: dir,
    });
    assert.equal(dry.status, PRIVACY_OPTS.status);
    const dryBody = dry.body as { ok: boolean; dryRun: boolean; matched: number; ids: string[]; matchedBy: string };
    assert.equal(dryBody.ok, true);
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.matched, 2);
    assert.equal(dryBody.matchedBy, "structured-person");
    assert.deepEqual(dryBody.ids.sort(), ["p1", "p2"]);
    assert.equal(readFileSync(file, "utf8"), original);

    // body 允许是 JSON 字符串；confirm=true 才真删
    const del = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: JSON.stringify({ action: "delete_by_person", person: "张三", confirm: true }),
      dotDir: dir,
    });
    assert.equal(del.status, 200);
    const delBody = del.body as { ok: boolean; dryRun: boolean; removed: number; backupPath: string };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.dryRun, false);
    assert.equal(delBody.removed, 2);
    assert.ok(existsSync(delBody.backupPath));
    assert.match(delBody.backupPath, /memory\.jsonl\.bak-privacy-\d{8}-\d{6}$/);
    assert.equal(readFileSync(delBody.backupPath, "utf8"), original);

    const remaining = readJsonl(file).map((e) => e.id);
    assert.deepEqual(remaining.sort(), ["legacy", "p3"]);

    const bad = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "delete_by_person" },
      dotDir: dir,
    });
    assert.equal(bad.status, 400);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── retention ────────────────────────────────────────────────────────────────

test("retention：默认 dryRun、保护 user/profile、真执行搬到归档 JSONL、参数校验", async () => {
  const dir = tmpDir("privacy-ret-");
  try {
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const file = writeMemory(dir, [
      entry("oldTask", "task", "100 天前的任务", iso(100 * DAY)),
      entry("oldUser", "user", "用户偏好永不过期", iso(200 * DAY)),
      entry("oldProfile", "profile", "人物档案", iso(200 * DAY)),
      entry("recentTask", "task", "最近任务", iso(1 * DAY)),
    ]);
    const original = readFileSync(file, "utf8");

    const dry = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "retention", retentionDays: 30 },
      dotDir: dir,
    });
    assert.equal(dry.status, 200);
    const dryBody = dry.body as { ok: boolean; dryRun: boolean; count: number };
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.count, 1);
    assert.equal(readFileSync(file, "utf8"), original);

    const exec = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "retention", retentionDays: 30, confirm: true },
      dotDir: dir,
    });
    assert.equal(exec.status, 200);
    const execBody = exec.body as { ok: boolean; dryRun: boolean; archived: number; archivePath: string; backupPath: string };
    assert.equal(execBody.dryRun, false);
    assert.equal(execBody.archived, 1);
    assert.ok(existsSync(execBody.archivePath));
    assert.match(execBody.archivePath, /state[\\/]memory-archive[\\/]retention-\d{8}-\d{6}\.jsonl$/);
    const archived = readJsonl(execBody.archivePath);
    assert.deepEqual(archived.map((e) => e.id), ["oldTask"]);
    assert.equal(readFileSync(execBody.backupPath, "utf8"), original);

    const activeIds = readJsonl(file).map((e) => e.id);
    assert.deepEqual(activeIds.sort(), ["oldProfile", "oldUser", "recentTask"]);

    for (const badDays of [0, 4000, 1.5, "30", undefined]) {
      const bad = await handleMemoryExtraHttp({
        method: "POST",
        sub: "/privacy",
        query: new URLSearchParams(),
        body: { action: "retention", retentionDays: badDays },
        dotDir: dir,
      });
      assert.equal(bad.status, 400, `retentionDays=${String(badDays)} 应该 400`);
      assert.equal((bad.body as { ok: boolean }).ok, false);
    }

    const unknown = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "no_such_action" },
      dotDir: dir,
    });
    assert.equal(unknown.status, 400);
    assert.equal((unknown.body as { ok: boolean }).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── archive_projects / runAutoArchive ────────────────────────────────────────

test("archive_projects：按项目分组追加归档不覆盖，不动 user/profile", async () => {
  const dir = tmpDir("privacy-proj-");
  try {
    const now = Date.now();
    const iso = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
    const file = writeMemory(dir, [
      entry("aOld", "task", "Alpha 老任务", iso(40), { project: "Alpha" }),
      entry("aNew", "task", "Alpha 新任务", iso(1), { project: "Alpha" }),
      entry("bOld", "task", "Beta 老任务", iso(50), { project: "Beta" }),
      entry("uOld", "user", "老用户偏好", iso(40)),
    ]);
    const original = readFileSync(file, "utf8");

    const dry = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "archive_projects" },
      dotDir: dir,
    });
    assert.equal(dry.status, 200);
    const dryBody = dry.body as { dryRun: boolean; count: number };
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.count, 2);
    assert.equal(readFileSync(file, "utf8"), original);

    const exec = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "archive_projects", inactiveDays: 30, confirm: true },
      dotDir: dir,
    });
    assert.equal(exec.status, 200);
    const execBody = exec.body as { dryRun: boolean; archived: number; files: string[]; backupPath: string };
    assert.equal(execBody.dryRun, false);
    assert.equal(execBody.archived, 2);
    assert.equal(execBody.files.length, 2);
    assert.ok(existsSync(execBody.backupPath));

    const alphaFile = join(dir, "state", "memory-archive", "projects", "Alpha.jsonl");
    const betaFile = join(dir, "state", "memory-archive", "projects", "Beta.jsonl");
    assert.deepEqual(readJsonl(alphaFile).map((e) => e.id), ["aOld"]);
    assert.deepEqual(readJsonl(betaFile).map((e) => e.id), ["bOld"]);
    assert.deepEqual(readJsonl(file).map((e) => e.id).sort(), ["aNew", "uOld"]);
    assert.equal(readFileSync(execBody.backupPath, "utf8"), original);

    // 追加：再来一条老的 Alpha 任务，第二次归档要追加而不是覆盖
    writeFileSync(alphaFile, readFileSync(alphaFile, "utf8"), "utf8");
    const active = readJsonl(file);
    active.push(entry("aOld2", "task", "Alpha 更老任务", iso(60), { project: "Alpha" }));
    writeFileSync(file, active.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    const exec2 = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/privacy",
      query: new URLSearchParams(),
      body: { action: "archive_projects", confirm: true },
      dotDir: dir,
    });
    assert.equal(exec2.status, 200);
    assert.deepEqual(readJsonl(alphaFile).map((e) => e.id), ["aOld", "aOld2"]);
    assert.deepEqual(readJsonl(file).map((e) => e.id).sort(), ["aNew", "uOld"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runAutoArchive：自动归档项目/老任务，幂等，保护 user/profile", async () => {
  const dir = tmpDir("auto-archive-");
  try {
    const now = Date.UTC(2026, 11, 25, 12, 0, 0);
    const iso = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
    const file = writeMemory(dir, [
      entry("aOld", "task", "Alpha 老任务", iso(45), { project: "Alpha" }),
      entry("noProjOld", "task", "无项目老任务", iso(100)),
      entry("aNew", "task", "Alpha 新任务", iso(1), { project: "Alpha" }),
      entry("uOld", "user", "老用户偏好", iso(200)),
      entry("pOld", "profile", "老人物档案", iso(200)),
      entry("recentNoProj", "task", "无项目新任务", iso(10)),
    ]);

    const r1 = await runAutoArchive({ dotDir: dir, nowMs: now });
    assert.equal(r1.archivedProjects, 1);
    assert.equal(r1.archivedOldTasks, 1);
    assert.equal(r1.archiveFiles.length, 2);
    assert.deepEqual(
      readJsonl(file).map((e) => e.id).sort(),
      ["aNew", "pOld", "recentNoProj", "uOld"],
    );
    const projFile = join(dir, "state", "memory-archive", "projects", "Alpha.jsonl");
    assert.deepEqual(readJsonl(projFile).map((e) => e.id), ["aOld"]);
    const oldFile = join(dir, "state", "memory-archive", "old-tasks.jsonl");
    assert.deepEqual(readJsonl(oldFile).map((e) => e.id), ["noProjOld"]);

    // 第二次幂等：0 条、不重复追加
    const r2 = await runAutoArchive({ dotDir: dir, nowMs: now });
    assert.equal(r2.archivedProjects, 0);
    assert.equal(r2.archivedOldTasks, 0);
    assert.deepEqual(r2.archiveFiles, []);
    assert.equal(readJsonl(projFile).length, 1);
    assert.equal(readJsonl(oldFile).length, 1);
    assert.deepEqual(
      readJsonl(file).map((e) => e.id).sort(),
      ["aNew", "pOld", "recentNoProj", "uOld"],
    );

    // 空目录 / 无记忆文件不报错
    const empty = await runAutoArchive({ dotDir: join(dir, "nope"), nowMs: now });
    assert.deepEqual(empty, { archivedProjects: 0, archivedOldTasks: 0, archiveFiles: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── HTTP 路由：偏好档案 + 导出 ───────────────────────────────────────────────

test("handleMemoryExtraHttp：/preference-profile 与 /export 路由", async () => {
  const dir = tmpDir("extra-http-");
  try {
    writeMemory(dir, [entry("e1", "user", "用户喜欢简洁回复", "2026-12-20T08:00:00.000Z")]);

    const add = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/preference-profile",
      query: new URLSearchParams(),
      body: { key: "回复风格", value: "简洁" },
      dotDir: dir,
    });
    assert.equal(add.status, 200);
    const addBody = add.body as { ok: boolean; items: Array<{ id: string; key: string; value: string }> };
    assert.equal(addBody.ok, true);
    assert.equal(addBody.items.length, 1);
    const id = addBody.items[0].id;

    const bad = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/preference-profile",
      query: new URLSearchParams(),
      body: { key: "缺value" },
      dotDir: dir,
    });
    assert.equal(bad.status, 400);

    const get = await handleMemoryExtraHttp({
      method: "GET",
      sub: "/preference-profile",
      query: new URLSearchParams(),
      body: undefined,
      dotDir: dir,
    });
    assert.equal(get.status, 200);
    assert.equal((get.body as { items: unknown[] }).items.length, 1);

    const del1 = await handleMemoryExtraHttp({
      method: "DELETE",
      sub: "/preference-profile",
      query: new URLSearchParams(),
      body: { id },
      dotDir: dir,
    });
    assert.equal(del1.status, 200);
    assert.equal((del1.body as { removed: boolean }).removed, true);
    assert.equal((del1.body as { items: unknown[] }).items.length, 0);

    const add2 = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/preference-profile",
      query: new URLSearchParams(),
      body: { key: "饮食", value: "不吃香菜" },
      dotDir: dir,
    });
    const id2 = (add2.body as { items: Array<{ id: string }> }).items[0].id;
    const del2 = await handleMemoryExtraHttp({
      method: "POST",
      sub: "/preference-profile/delete",
      query: new URLSearchParams(),
      body: { id: id2 },
      dotDir: dir,
    });
    assert.equal(del2.status, 200);
    assert.equal((del2.body as { removed: boolean; items: unknown[] }).removed, true);
    assert.equal((del2.body as { items: unknown[] }).items.length, 0);

    const exp = await handleMemoryExtraHttp({
      method: "GET",
      sub: "/export",
      query: new URLSearchParams("format=markdown"),
      body: undefined,
      dotDir: dir,
    });
    assert.equal(exp.status, 200);
    const expBody = exp.body as { ok: boolean; format: string; count: number; content: string };
    assert.equal(expBody.ok, true);
    assert.equal(expBody.format, "markdown");
    assert.equal(expBody.count, 1);
    assert.ok(expBody.content.includes("用户喜欢简洁回复"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
