/**
 * settings-extra.test.ts —— 权限设置 / 触发器管理 / 记忆过滤的桥路由验收（2026-12-15）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { MemoryStore } from "../memory/index.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler } from "./index.ts";

const TOKEN = "settings-extra-token-0123456789";

interface Harness {
  dir: string;
  db: LedgerDb;
  url: string;
  configPath: string;
  triggersPath: string;
  sentinelPath: string;
  memoryPath: string;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-settings-extra-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const configPath = join(dir, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ approvals: { auto_approve_max_tier: 2 }, data_classes: { credential: "off" } }),
    "utf8",
  );
  const triggersPath = join(dir, "triggers.json");
  writeFileSync(
    triggersPath,
    JSON.stringify(
      [
        {
          id: "trg_daily",
          name: "每日体检",
          type: "schedule",
          enabled: true,
          condition: { everyMinutes: 1440, workspace: "D:/项目/t0", budgetTokens: 80000 },
          lastFired: "2026-12-15T01:00:00.000Z",
        },
        {
          name: "AI 动态晨报",
          type: "schedule",
          enabled: true,
          condition: { everyMinutes: 1440 },
        },
      ],
      null,
      2,
    ),
    "utf8",
  );
  const sentinelPath = join(dir, "sentinel.json");
  const memoryPath = join(dir, "memory.jsonl");
  const keepPath = join(dir, "keep.json");
  const handler = createBridgeRouteHandler({
    db,
    token: TOKEN,
    keepPath,
    configPath,
    triggersPath,
    sentinelPath,
    memoryPath,
  });
  const server: Server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled && !res.headersSent) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not_mine" }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");
  return {
    dir,
    db,
    url: `http://127.0.0.1:${addr.port}`,
    configPath,
    triggersPath,
    sentinelPath,
    memoryPath,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      try {
        db.close();
      } catch {
        /* 已关就算了 */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  h: Harness,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${h.url}${BRIDGE_ROUTE_BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-dot-bridge-token": TOKEN },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
}

test("GET /permissions：自动同意档 + 四类敏感数据 + 工具权限总览；POST /permissions/sentinel 写回并留事件", async () => {
  const h = await startHarness();
  try {
    const over = await call(h, "GET", "/permissions");
    assert.equal(over.status, 200, JSON.stringify(over.json));
    assert.equal(over.json.auto_approve_max_tier, 2);
    assert.equal(over.json.data_classes.credential, "off");
    assert.equal(over.json.data_classes.chat_db, "ask");
    assert.deepEqual(over.json.sentinel.wechat, { read: true, write: true, exec: false });
    assert.deepEqual(over.json.sentinel.exec, { read: false, write: false, exec: true });

    const set = await call(h, "POST", "/permissions/sentinel", { service: "wechat", write: false });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.deepEqual(set.json.permission, { read: true, write: false, exec: false });
    const saved = JSON.parse(readFileSync(h.sentinelPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual((saved.wechat as { write: boolean }).write, false);

    const over2 = await call(h, "GET", "/permissions");
    assert.deepEqual(over2.json.sentinel.wechat, { read: true, write: false, exec: false });
    const ev = h.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'sentinel_permission_changed'")
      .get() as { n: number };
    assert.equal(ev.n, 1);

    const unknown = await call(h, "POST", "/permissions/sentinel", { service: "nope", write: false });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error, "unknown_service");
    const empty = await call(h, "POST", "/permissions/sentinel", { service: "wechat" });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.error, "bad_permission");
  } finally {
    await h.close();
  }
});

test("GET /triggers 列表；POST /triggers/<序号或名字>/state 暂停恢复（含无 id 的触发器），写盘并留事件", async () => {
  const h = await startHarness();
  try {
    const list = await call(h, "GET", "/triggers");
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.count, 2);
    assert.equal(list.json.enabled_count, 2);
    assert.equal(list.json.triggers[0].name, "每日体检");
    assert.equal(list.json.triggers[0].every_minutes, 1440);
    assert.equal(list.json.triggers[0].workspace, "D:/项目/t0");
    assert.equal(list.json.triggers[0].budget_tokens, 80000);
    assert.equal(list.json.triggers[1].id, null, "无 id 的手工触发器也能列出来");
    assert.equal(list.json.triggers[1].name, "AI 动态晨报");

    const pause2 = await call(h, "POST", "/triggers/2/state", { enabled: false });
    assert.equal(pause2.status, 200, JSON.stringify(pause2.json));
    assert.equal(pause2.json.trigger.name, "AI 动态晨报");
    assert.equal(pause2.json.trigger.enabled, false);
    assert.equal(pause2.json.changed, true);
    const saved = JSON.parse(readFileSync(h.triggersPath, "utf8")) as Array<{ enabled: boolean }>;
    assert.equal(saved[1]?.enabled, false);

    const pauseName = await call(h, "POST", `/triggers/${encodeURIComponent("每日体检")}/state`, { enabled: false });
    assert.equal(pauseName.status, 200, JSON.stringify(pauseName.json));
    assert.equal(pauseName.json.trigger.enabled, false);

    const resumeById = await call(h, "POST", "/triggers/trg_daily/state", { enabled: true });
    assert.equal(resumeById.status, 200, JSON.stringify(resumeById.json));
    assert.equal(resumeById.json.trigger.enabled, true);

    const resumeName = await call(
      h,
      "POST",
      `/triggers/${encodeURIComponent("AI 动态晨报")}/state`,
      { enabled: true },
    );
    assert.equal(resumeName.status, 200, JSON.stringify(resumeName.json));
    assert.equal(resumeName.json.changed, true);

    const bad = await call(h, "POST", "/triggers/1/state", {});
    assert.equal(bad.status, 400);
    const missing = await call(h, "POST", "/triggers/9/state", { enabled: false });
    assert.equal(missing.status, 404);
    const byMissingName = await call(h, "POST", `/triggers/${encodeURIComponent("不存在")}/state`, { enabled: false });
    assert.equal(byMissingName.status, 404);

    const ev = h.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'trigger_state_changed'")
      .get() as { n: number };
    assert.equal(ev.n, 4);
  } finally {
    await h.close();
  }
});

test("POST /triggers 带 type 支持全部触发器类型与条件（复用 trigger-admin 校验）", async () => {
  const h = await startHarness();
  try {
    const once = await call(h, "POST", "/triggers", {
      name: "盘前提醒",
      type: "schedule",
      once_at: "2026-12-26 09:00",
      task_template: "提醒看盘前",
    });
    assert.equal(once.status, 201, JSON.stringify(once.json));
    assert.equal(once.json.trigger.type, "schedule");

    const http = await call(h, "POST", "/triggers", {
      name: "站点监控",
      type: "http_watch",
      url: "https://example.com/health",
      expect_status: 200,
      task_template: "站点挂了",
    });
    assert.equal(http.status, 201, JSON.stringify(http.json));
    assert.equal(http.json.trigger.type, "http_watch");

    const saved = JSON.parse(readFileSync(h.triggersPath, "utf8")) as Array<Record<string, unknown>>;
    const onceRow = saved.find((t) => t.name === "盘前提醒");
    assert.deepEqual((onceRow?.condition as Record<string, unknown>).onceAt, "2026-12-26 09:00");
    const httpRow = saved.find((t) => t.name === "站点监控");
    assert.equal((httpRow?.condition as Record<string, unknown>).url, "https://example.com/health");
    assert.equal((httpRow?.condition as Record<string, unknown>).expectStatus, 200);

    const bad = await call(h, "POST", "/triggers", { name: "坏", type: "nope", task_template: "x" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, "bad_type");

    const dup = await call(h, "POST", "/triggers", { name: "每日体检", type: "task_failed", task_template: "x" });
    assert.equal(dup.status, 400);
    assert.equal(dup.json.error, "name_exists");

    const upd = await call(h, "POST", "/triggers", {
      key: "每日体检",
      type: "schedule",
      once_at: "2026-12-26 09:00",
      task_template: "x",
    });
    assert.equal(upd.status, 400);
    assert.equal(upd.json.error, "unsupported_update");
  } finally {
    await h.close();
  }
});

test("GET /memory?kinds=profile,user&limit=N 只回人物档案和偏好；不带参数照旧全量", async () => {
  const h = await startHarness();
  try {
    const store = new MemoryStore(h.memoryPath);
    store.add("task", "完成过某个任务");
    store.add("profile", "用户喜欢喝咖啡");
    store.add("user", "用户偏好简洁回复");
    store.add("profile", "用户是工程师");
    store.add("context", "某个临时上下文");

    const full = await call(h, "GET", "/memory");
    assert.equal(full.status, 200);
    assert.equal(full.json.memories.length, 5);
    assert.equal(full.json.composition.task, 1);
    assert.equal(full.json.composition.profile, 2);

    const filtered = await call(h, "GET", "/memory?kinds=profile,user&limit=2");
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.memories.length, 2);
    assert.deepEqual(
      filtered.json.memories.map((m: { kind: string }) => m.kind),
      ["profile", "user"],
    );
    assert.equal(filtered.json.memories[0].content, "用户喜欢喝咖啡");
    const onlyProfile = await call(h, "GET", "/memory?kinds=profile");
    assert.equal(onlyProfile.json.memories.length, 2);
    assert.ok(onlyProfile.json.memories.every((m: { kind: string }) => m.kind === "profile"));
  } finally {
    await h.close();
  }
});
