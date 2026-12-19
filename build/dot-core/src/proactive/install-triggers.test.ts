/**
 * install-triggers.test.ts —— 工单 08：幂等安装四条主动触发器。
 *
 * 验收口径：
 * - 空 triggers 文件/缺失文件跑一次安装，得到四条触发器
 *   （交易时段行情监控、盘前外围行情、AI 领域巡检、早晚提醒（用药提醒））；
 * - 重复运行按名字幂等，不重复建、不覆盖已有同名配置；
 * - 支持传状态目录或完整 triggers.json 路径，不写死本机绝对路径。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PROACTIVE_TRIGGER_NAMES,
  buildProactiveTriggerTemplates,
  installProactiveTriggers,
  resolveTriggersPath,
} from "./install-triggers.ts";

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "proactive-install-"));
  return { dir, cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

test("触发器安装：空文件下跑一次得到四条触发器，模板非空且启用", () => {
  const t = tempDir();
  try {
    const workspace = join(t.dir, "工作区");
    const result = installProactiveTriggers({
      triggersPath: join(t.dir, "triggers.json"),
      workspace,
      now: new Date("2026-12-18T00:00:00.000Z"),
    });

    assert.equal(result.created.length, 4);
    assert.equal(result.skipped.length, 0);
    const list = JSON.parse(readFileSync(join(t.dir, "triggers.json"), "utf8")) as Array<Record<string, unknown>>;
    assert.equal(list.length, 4);
    assert.deepEqual(list.map((x) => x["name"]), [...PROACTIVE_TRIGGER_NAMES]);
    assert.deepEqual(
      [...PROACTIVE_TRIGGER_NAMES],
      ["交易时段行情监控", "盘前外围行情", "AI 领域巡检", "早晚提醒（用药提醒）"],
    );
    const ids = new Set(list.map((x) => x["id"]));
    assert.equal(ids.size, 4, "每条触发器 id 唯一");
    for (const item of list) {
      assert.equal(item["enabled"], true);
      assert.equal(item["type"], "schedule");
      assert.equal(typeof item["taskTemplate"], "string");
      assert.ok(String(item["taskTemplate"]).trim().length > 0, `${String(item["name"])} 的任务模板不能为空`);
      assert.ok(Number(item["cooldownSec"]) >= 0);
      const condition = item["condition"] as Record<string, unknown>;
      assert.ok(Number(condition["everyMinutes"]) >= 10, "schedule 最短间隔至少 10 分钟");
      assert.equal(condition["workspace"], workspace, "工作区来自参数，不写死");
    }
  } finally {
    t.cleanup();
  }
});

test("触发器安装：重复运行按名字幂等，文件里仍只有四条", () => {
  const t = tempDir();
  try {
    const path = join(t.dir, "triggers.json");
    const first = installProactiveTriggers({ triggersPath: path, workspace: t.dir });
    assert.equal(first.created.length, 4);
    const before = readFileSync(path, "utf8");

    const second = installProactiveTriggers({ triggersPath: path, workspace: t.dir });
    assert.equal(second.created.length, 0);
    assert.equal(second.skipped.length, 4);
    assert.equal(readFileSync(path, "utf8"), before, "重复运行不改文件");
    const list = JSON.parse(readFileSync(path, "utf8")) as unknown[];
    assert.equal(list.length, 4);
  } finally {
    t.cleanup();
  }
});

test("触发器安装：已有自定义触发器保留，同名的不覆盖，只补缺的", () => {
  const t = tempDir();
  try {
    const path = join(t.dir, "triggers.json");
    const existing = [
      { id: "trg_custom", name: "我的自定义", type: "schedule", enabled: true, condition: { everyMinutes: 60 }, taskTemplate: "自定义", cooldownSec: 60, created_at: "2026-01-01T00:00:00.000Z" },
      { id: "trg_keep", name: "AI 领域巡检", type: "schedule", enabled: false, condition: { everyMinutes: 999 }, taskTemplate: "人工改过的模板", cooldownSec: 0, created_at: "2026-01-01T00:00:00.000Z" },
    ];
    writeFileSync(path, JSON.stringify(existing, null, 2), "utf8");

    const result = installProactiveTriggers({ triggersPath: path, workspace: t.dir });
    assert.equal(result.created.length, 3);
    assert.equal(result.skipped.includes("AI 领域巡检"), true);
    const list = JSON.parse(readFileSync(path, "utf8")) as Array<{ id: string; name: string; taskTemplate: string; enabled: boolean }>;
    assert.equal(list.length, 5);
    const kept = list.find((x) => x.id === "trg_keep");
    assert.equal(kept?.taskTemplate, "人工改过的模板", "同名已有配置保持原样");
    assert.equal(kept?.enabled, false);
  } finally {
    t.cleanup();
  }
});

test("触发器安装：坏 JSON 报错且不覆盖原文件", () => {
  const t = tempDir();
  try {
    const path = join(t.dir, "triggers.json");
    writeFileSync(path, "{ 坏掉的 json", "utf8");
    assert.throws(() => installProactiveTriggers({ triggersPath: path, workspace: t.dir }), /解析|triggers/);
    assert.equal(readFileSync(path, "utf8"), "{ 坏掉的 json");
  } finally {
    t.cleanup();
  }
});

test("触发器安装：传目录写到 triggers.json，传完整路径原样用", () => {
  const t = tempDir();
  try {
    const dir = join(t.dir, "state");
    assert.equal(resolveTriggersPath(dir), join(dir, "triggers.json"));
    const full = join(t.dir, "custom-triggers.json");
    assert.equal(resolveTriggersPath(full), full);

    const result = installProactiveTriggers({ target: dir, workspace: t.dir });
    assert.equal(result.created.length, 4);
    assert.equal(existsSync(join(dir, "triggers.json")), true);
  } finally {
    t.cleanup();
  }
});

test("触发器安装：交易/盘前带 timeWindow 与 auxCalls=false，用药只关附加调用", async () => {
  const { checkTimeWindow, parseTimeWindow } = await import("./time-window.ts");
  const byName = new Map(buildProactiveTriggerTemplates({ workspace: "X:/ws" }).map((t) => [t.name, t]));

  const trade = byName.get("交易时段行情监控");
  const premarket = byName.get("盘前外围行情");
  const med = byName.get("早晚提醒（用药提醒）");
  const ai = byName.get("AI 领域巡检");
  assert.ok(trade && premarket && med && ai);

  assert.equal(trade.condition.auxCalls, false);
  assert.equal(premarket.condition.auxCalls, false);
  assert.equal(med.condition.auxCalls, false);
  assert.equal(ai.condition.auxCalls, undefined, "AI 领域巡检不在本次改动范围");
  assert.equal(ai.condition.timeWindow, undefined);

  const tradeParsed = parseTimeWindow(trade.condition.timeWindow);
  assert.equal(tradeParsed.ok, true);
  assert.equal(checkTimeWindow(trade.condition.timeWindow, new Date("2026-12-21T02:00:00.000Z")).allowed, true, "周一 10:00 北京在交易窗口");
  assert.equal(checkTimeWindow(trade.condition.timeWindow, new Date("2026-12-19T02:00:00.000Z")).allowed, false, "周六不进交易窗口");

  const pre5 = new Date("2026-12-20T00:15:00.000Z"); // 北京 12-20 08:15
  assert.equal(checkTimeWindow(premarket.condition.timeWindow, pre5).allowed, true);
  assert.equal(checkTimeWindow(premarket.condition.timeWindow, new Date("2026-12-20T02:00:00.000Z")).allowed, false, "北京 10:00 已过盘前窗口");
});

test("触发器安装：模板不包含写死的本机绝对路径", () => {
  const workspace = "X:/test-workspace";
  const templates = buildProactiveTriggerTemplates({ workspace });
  const blob = JSON.stringify(templates);
  assert.equal(blob.includes("C:/Users/1"), false);
  assert.equal(blob.includes("C:\\Users\\1"), false);
  assert.equal(blob.includes("C:/Users/user"), false);
  assert.equal(/[A-Za-z]:\\\\Users\\\\[^\\"]+/i.test(blob), false, "模板里不应出现写死的用户目录");
  for (const item of templates) {
    assert.equal(item.condition.workspace, workspace);
  }
  const source = readFileSync(new URL("./install-triggers.ts", import.meta.url), "utf8");
  assert.equal(/[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9_.-]+/i.test(source), false, "源码不写死本机用户目录");
});
