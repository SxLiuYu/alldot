/**
 * src/trigger-admin.ts —— 触发器管理端（列表/新增/停启/删除）共用校验与落盘。
 *
 * 给工人手 proactive_triggers（对话里让 Charlie 建提醒/监控）使用。写的是 ~/.allbot/dot/triggers.json，
 * 监控每轮 tick 前都会重读该文件，所以改完不用重启；写前留一份 triggers.json.bak。
 * 校验只收已知字段，类型与条件参数写错直接返回可读错误；运行时状态字段（fired / seen / lastHash 等）不接受外部写入。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseDailyTimes, parseOnceAt, parseStockRules } from "./trigger-spec.ts";

export const ADMIN_TRIGGER_TYPES = [
  "schedule",
  "file_change",
  "web_change",
  "http_watch",
  "email",
  "port_watch",
  "process_watch",
  "calendar_soon",
  "stock_watch",
  "disk_watch",
  "task_failed",
] as const;
export type AdminTriggerType = (typeof ADMIN_TRIGGER_TYPES)[number];

export interface AdminTrigger {
  id: string;
  name: string;
  type: AdminTriggerType;
  enabled: boolean;
  condition: Record<string, unknown>;
  taskTemplate: string;
  cooldownSec: number;
  created_at: string;
  [key: string]: unknown;
}

export interface AdminTriggerSummary {
  index: number;
  id: string;
  name: string;
  type: string;
  enabled: boolean;
  condition: Record<string, unknown>;
  task_template: string;
  cooldown_sec: number;
  last_fired: string | null;
}

export interface AdminFail {
  ok: false;
  error: string;
  message: string;
}

export interface AdminOk<T> {
  ok: true;
  data: T;
}

type BuildResult = { ok: true; condition: Record<string, unknown> } | AdminFail;

function fail(error: string, message: string): AdminFail {
  return { ok: false, error, message };
}

function strOf(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/** 参数里按别名顺序取第一个非空字符串。 */
export function pickStr(params: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const s = strOf(params[key]);
    if (s !== "") return s;
  }
  return "";
}

function readNumber(params: Record<string, unknown>, keys: readonly string[]): { present: boolean; value: number | null } {
  for (const key of keys) {
    if (params[key] === undefined) continue;
    const n = params[key];
    return { present: true, value: typeof n === "number" && Number.isFinite(n) ? n : null };
  }
  return { present: false, value: null };
}

function optionalKeywords(params: Record<string, unknown>): { ok: true; keywords?: string[] } | AdminFail {
  const raw = params["keywords"];
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return fail("bad_keywords", "keywords 要是非空字符串数组（最多 20 个）");
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      return fail("bad_keywords", "keywords 里每项都要是非空字符串");
    }
    out.push(item.trim());
  }
  if (out.length > 20) return fail("bad_keywords", "keywords 最多 20 个");
  return out.length === 0 ? { ok: true } : { ok: true, keywords: out };
}

function conditionSchedule(params: Record<string, unknown>): BuildResult {
  const every = readNumber(params, ["every_minutes", "everyMinutes"]);
  const dailyRaw = params["daily_at"] ?? params["dailyAt"];
  const onceRaw = pickStr(params, ["once_at", "onceAt"]);
  let kinds = 0;
  if (every.present) kinds += 1;
  if (dailyRaw !== undefined) kinds += 1;
  if (onceRaw !== "") kinds += 1;
  if (kinds !== 1) return fail("bad_condition", "schedule 要给 every_minutes、daily_at、once_at 其中一种（只能一种）");
  if (onceRaw !== "") {
    if (parseOnceAt(onceRaw) === null) return fail("bad_once_at", "once_at 要像 2026-12-26 10:00 或带时区的 ISO 时间");
    return { ok: true, condition: { onceAt: onceRaw } };
  }
  if (dailyRaw !== undefined) {
    const times = parseDailyTimes(dailyRaw);
    if (times.length === 0) return fail("bad_daily_at", "daily_at 要是 HH:MM 数组，例如 [\"09:00\",\"21:00\"]");
    return { ok: true, condition: { dailyAt: times } };
  }
  const minutes = every.value;
  if (minutes === null || !Number.isInteger(minutes) || minutes < 10 || minutes > 43200) {
    return fail("bad_every_minutes", "every_minutes 要是 10..43200 的整数分钟");
  }
  return { ok: true, condition: { everyMinutes: minutes } };
}

function conditionFileChange(params: Record<string, unknown>): BuildResult {
  const path = pickStr(params, ["path"]);
  if (path === "") return fail("bad_path", "file_change 要给 path（要盯的文件或目录路径）");
  return { ok: true, condition: { path } };
}

function conditionWebChange(params: Record<string, unknown>): BuildResult {
  const url = pickStr(params, ["url"]);
  if (!/^https?:\/\//i.test(url)) return fail("bad_url", "web_change 要给 http:// 或 https:// 开头的 url");
  const kw = optionalKeywords(params);
  if (!kw.ok) return kw;
  return { ok: true, condition: { url, ...(kw.keywords === undefined ? {} : { keywords: kw.keywords }) } };
}

function conditionHttpWatch(params: Record<string, unknown>): BuildResult {
  const url = pickStr(params, ["url"]);
  if (!/^https?:\/\//i.test(url)) return fail("bad_url", "http_watch 要给 http:// 或 https:// 开头的 url");
  const cond: Record<string, unknown> = { url };
  const expect = readNumber(params, ["expect_status", "expectStatus"]);
  if (expect.present) {
    if (expect.value === null || !Number.isInteger(expect.value) || expect.value < 100 || expect.value > 599) {
      return fail("bad_expect_status", "expect_status 要是 100..599 的整数状态码");
    }
    cond["expectStatus"] = expect.value;
  }
  return { ok: true, condition: cond };
}

function conditionEmail(params: Record<string, unknown>): BuildResult {
  const kw = optionalKeywords(params);
  if (!kw.ok) return kw;
  const folder = pickStr(params, ["folder"]);
  const cond: Record<string, unknown> = {};
  if (kw.keywords !== undefined) cond["keywords"] = kw.keywords;
  if (folder !== "") cond["folder"] = folder;
  return { ok: true, condition: cond };
}

function conditionPortWatch(params: Record<string, unknown>): BuildResult {
  const port = readNumber(params, ["port"]);
  if (!port.present || port.value === null || !Number.isInteger(port.value) || port.value < 1 || port.value > 65535) {
    return fail("bad_port", "port_watch 要给 1..65535 的整数 port");
  }
  const cond: Record<string, unknown> = { port: port.value };
  const host = pickStr(params, ["host"]);
  if (host !== "") cond["host"] = host;
  const expect = pickStr(params, ["expect"]);
  if (expect !== "") {
    if (expect !== "open" && expect !== "closed") return fail("bad_expect", "port_watch 的 expect 只能是 open / closed");
    cond["expect"] = expect;
  }
  return { ok: true, condition: cond };
}

function conditionProcessWatch(params: Record<string, unknown>): BuildResult {
  const process = pickStr(params, ["process"]);
  if (process === "") return fail("bad_process", "process_watch 要给 process（进程名，如 notepad.exe）");
  const cond: Record<string, unknown> = { process };
  const expect = pickStr(params, ["expect"]);
  if (expect !== "") {
    if (expect !== "running" && expect !== "stopped") return fail("bad_expect", "process_watch 的 expect 只能是 running / stopped");
    cond["expect"] = expect;
  }
  return { ok: true, condition: cond };
}

function conditionCalendarSoon(params: Record<string, unknown>): BuildResult {
  const lead = readNumber(params, ["lead_minutes", "leadMinutes"]);
  const cond: Record<string, unknown> = {};
  if (lead.present) {
    if (lead.value === null || !Number.isInteger(lead.value) || lead.value < 1 || lead.value > 240) {
      return fail("bad_lead_minutes", "lead_minutes 要是 1..240 的整数分钟");
    }
    cond["leadMinutes"] = lead.value;
  }
  return { ok: true, condition: cond };
}

function conditionStockWatch(params: Record<string, unknown>): BuildResult {
  const raw = params["rules"];
  const rules = parseStockRules(raw);
  if (!Array.isArray(raw) || rules.length === 0 || rules.length !== raw.length || rules.length > 30) {
    return fail(
      "bad_rules",
      "stock_watch 要给 1..30 条 rules：[{symbol:\"sh000001\", above?, below?, changePctAbs?}]，每条至少一个阈值",
    );
  }
  return { ok: true, condition: { rules } };
}

function conditionDiskWatch(params: Record<string, unknown>): BuildResult {
  const cond: Record<string, unknown> = {};
  const diskPath = pickStr(params, ["disk_path", "diskPath"]);
  if (diskPath !== "") cond["diskPath"] = diskPath;
  const min = readNumber(params, ["min_free_gb", "minFreeGb"]);
  if (min.present) {
    if (min.value === null || min.value <= 0) return fail("bad_min_free_gb", "min_free_gb 要是正数（GB）");
    cond["minFreeGb"] = min.value;
  }
  return { ok: true, condition: cond };
}

function conditionTaskFailed(): BuildResult {
  return { ok: true, condition: {} };
}

const CONDITION_BUILDERS: Record<AdminTriggerType, (params: Record<string, unknown>) => BuildResult> = {
  schedule: conditionSchedule,
  file_change: conditionFileChange,
  web_change: conditionWebChange,
  http_watch: conditionHttpWatch,
  email: conditionEmail,
  port_watch: conditionPortWatch,
  process_watch: conditionProcessWatch,
  calendar_soon: conditionCalendarSoon,
  stock_watch: conditionStockWatch,
  disk_watch: conditionDiskWatch,
  task_failed: conditionTaskFailed,
};

function applyAllowedTools(out: Record<string, unknown>, params: Record<string, unknown>): AdminFail | null {
  const raw = params["allowed_tools"] ?? params["allowedTools"];
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== "string" || x.trim() === "")) {
    return fail("bad_allowed_tools", "allowed_tools 要是非空字符串数组");
  }
  out["allowedTools"] = (raw as string[]).map((x) => x.trim());
  return null;
}

function applyAuxCalls(out: Record<string, unknown>, params: Record<string, unknown>): AdminFail | null {
  const raw = params["aux_calls"] ?? params["auxCalls"];
  if (raw === undefined) return null;
  if (typeof raw !== "boolean") return fail("bad_aux_calls", "aux_calls 要是 true 或 false");
  out["auxCalls"] = raw;
  return null;
}

function applyCollector(out: Record<string, unknown>, params: Record<string, unknown>): AdminFail | null {
  const collector = pickStr(params, ["collector"]);
  if (collector === "") return null;
  if (collector.length > 40) return fail("bad_collector", "collector 要 ≤40 字");
  out["collector"] = collector;
  return null;
}

function applyBudget(out: Record<string, unknown>, params: Record<string, unknown>): AdminFail | null {
  const budget = readNumber(params, ["budget_tokens", "budgetTokens"]);
  if (!budget.present) return null;
  if (budget.value === null || !Number.isInteger(budget.value) || budget.value < 1000) {
    return fail("bad_budget_tokens", "budget_tokens 要是 ≥1000 的整数");
  }
  out["budgetTokens"] = budget.value;
  return null;
}

const COMMON_APPLIERS = [applyAllowedTools, applyAuxCalls, applyCollector, applyBudget];

function applyCommonCondition(cond: Record<string, unknown>, params: Record<string, unknown>): BuildResult {
  const out: Record<string, unknown> = { ...cond };
  const workspace = pickStr(params, ["workspace"]);
  if (workspace !== "") out["workspace"] = workspace;
  for (const apply of COMMON_APPLIERS) {
    const err = apply(out, params);
    if (err !== null) return err;
  }
  return { ok: true, condition: out };
}

/** 校验参数并生成新触发器；未知类型、缺必填项、类型/时间不合法都返回可读错误。 */
export function buildAdminTrigger(
  params: Record<string, unknown>,
  now: Date = new Date(),
): { ok: true; trigger: AdminTrigger } | AdminFail {
  const typeRaw = pickStr(params, ["type"]).toLowerCase();
  const builder = CONDITION_BUILDERS[typeRaw as AdminTriggerType];
  if (typeRaw === "" || builder === undefined) {
    return fail("bad_type", `type 要是 ${ADMIN_TRIGGER_TYPES.join(" / ")} 之一`);
  }
  const taskTemplate = pickStr(params, ["task_template", "taskTemplate"]);
  if (taskTemplate === "") return fail("bad_task_template", "要给 task_template（触发后建任务用的描述）");
  if (taskTemplate.length > 1000) return fail("bad_task_template", "task_template 最多 1000 字");
  const built = builder(params);
  if (!built.ok) return built;
  const common = applyCommonCondition(built.condition, params);
  if (!common.ok) return common;
  const cooldown = readNumber(params, ["cooldown_sec", "cooldownSec"]);
  if (cooldown.present && (cooldown.value === null || cooldown.value < 0)) {
    return fail("bad_cooldown", "cooldown_sec 要是 ≥0 的秒数");
  }
  const cooldownSec = cooldown.value === null ? 3600 : Math.floor(Math.min(cooldown.value, 604800));
  const name = (pickStr(params, ["name", "title"]) || taskTemplate).slice(0, 60);
  return {
    ok: true,
    trigger: {
      id: `trg_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      type: typeRaw as AdminTriggerType,
      enabled: params["enabled"] === false ? false : true,
      condition: common.condition,
      taskTemplate,
      cooldownSec,
      created_at: now.toISOString(),
    },
  };
}

const HIDDEN_CONDITION_KEYS = new Set([
  "firedEventIds",
  "firedAlertKeys",
  "seenFailedIds",
  "failedBaselined",
  "emailBaselined",
  "seenUids",
]);

function publicCondition(condition: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(condition)) {
    if (HIDDEN_CONDITION_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

export function summarizeTrigger(row: Record<string, unknown>, index: number): AdminTriggerSummary {
  const cond = row["condition"];
  return {
    index: index + 1,
    id: strOf(row["id"]),
    name: strOf(row["name"]),
    type: strOf(row["type"]),
    enabled: row["enabled"] === true,
    condition: publicCondition(cond !== null && typeof cond === "object" && !Array.isArray(cond) ? (cond as Record<string, unknown>) : {}),
    task_template: strOf(row["taskTemplate"]).slice(0, 120),
    cooldown_sec: typeof row["cooldownSec"] === "number" ? row["cooldownSec"] : 3600,
    last_fired: typeof row["lastFired"] === "string" ? row["lastFired"] : null,
  };
}

export function readAdminTriggers(triggersPath: string): Array<Record<string, unknown>> {
  if (!existsSync(triggersPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(triggersPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x));
  } catch {
    return [];
  }
}

function writeAdminTriggers(triggersPath: string, list: Array<Record<string, unknown>>): { ok: true; backup: string | null } | AdminFail {
  let backup: string | null = null;
  try {
    mkdirSync(dirname(triggersPath), { recursive: true });
    if (existsSync(triggersPath)) {
      backup = `${triggersPath}.bak`;
      copyFileSync(triggersPath, backup);
    }
    writeFileSync(triggersPath, JSON.stringify(list, null, 2), "utf8");
    return { ok: true, backup };
  } catch (err) {
    return fail("write_failed", `写不进 ${triggersPath}：${(err as Error).message}`);
  }
}

/** 按序号（1 起）/ id / 全名 / id 前缀找触发器下标。 */
export function matchTriggerIndices(list: Array<Record<string, unknown>>, rawKey: string): number[] {
  const raw = rawKey.trim();
  const numeric = /^#?(\d+)$/.exec(raw);
  if (numeric !== null) {
    const idx = Number(numeric[1]) - 1;
    return idx >= 0 && idx < list.length ? [idx] : [];
  }
  const lower = raw.toLowerCase();
  const out: number[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i]!;
    const id = strOf(row["id"]).toLowerCase();
    const name = strOf(row["name"]).toLowerCase();
    if (id === lower || name === lower || (lower !== "" && id.startsWith(lower))) out.push(i);
  }
  return out;
}

function summariesOf(list: Array<Record<string, unknown>>): AdminTriggerSummary[] {
  return list.map((row, i) => summarizeTrigger(row, i));
}

function locateOne(
  list: Array<Record<string, unknown>>,
  key: string,
): { ok: true; index: number } | AdminFail {
  const matches = matchTriggerIndices(list, key);
  if (matches.length === 0) return fail("trigger_not_found", `没找到触发器「${key.trim()}」`);
  if (matches.length > 1) return fail("trigger_ambiguous", `「${key.trim()}」对上了多个触发器，请说序号或全名`);
  return { ok: true, index: matches[0]! };
}

export interface TriggerMutationResult {
  trigger?: AdminTriggerSummary;
  removed?: string;
  triggers: AdminTriggerSummary[];
  backup: string | null;
  message: string;
}

export function listAdminTriggers(triggersPath: string): AdminTriggerSummary[] {
  return summariesOf(readAdminTriggers(triggersPath));
}

export function addAdminTrigger(
  triggersPath: string,
  params: Record<string, unknown>,
  now: Date = new Date(),
): AdminOk<TriggerMutationResult> | AdminFail {
  const list = readAdminTriggers(triggersPath);
  const built = buildAdminTrigger(params, now);
  if (!built.ok) return built;
  const dup = list.some((row) => strOf(row["name"]).toLowerCase() === built.trigger.name.toLowerCase());
  if (dup) return fail("name_exists", `已有同名触发器「${built.trigger.name}」，换一个 name 或先删掉旧触发器`);
  list.push(built.trigger as unknown as Record<string, unknown>);
  const wrote = writeAdminTriggers(triggersPath, list);
  if (!wrote.ok) return wrote;
  return {
    ok: true,
    data: {
      trigger: summarizeTrigger(built.trigger as unknown as Record<string, unknown>, list.length - 1),
      triggers: summariesOf(list),
      backup: wrote.backup,
      message: `已新建触发器「${built.trigger.name}」（${built.trigger.type}，${built.trigger.enabled ? "启用" : "停用"}）`,
    },
  };
}

export function removeAdminTrigger(triggersPath: string, key: string): AdminOk<TriggerMutationResult> | AdminFail {
  const list = readAdminTriggers(triggersPath);
  const loc = locateOne(list, key);
  if (!loc.ok) return loc;
  const removed = list[loc.index]!;
  list.splice(loc.index, 1);
  const wrote = writeAdminTriggers(triggersPath, list);
  if (!wrote.ok) return wrote;
  return {
    ok: true,
    data: {
      removed: strOf(removed["name"]) || strOf(removed["id"]),
      triggers: summariesOf(list),
      backup: wrote.backup,
      message: `已删除触发器「${strOf(removed["name"]) || strOf(removed["id"])}」`,
    },
  };
}

export function toggleAdminTrigger(triggersPath: string, key: string, enabled?: boolean): AdminOk<TriggerMutationResult> | AdminFail {
  const list = readAdminTriggers(triggersPath);
  const loc = locateOne(list, key);
  if (!loc.ok) return loc;
  const row = list[loc.index]!;
  const next = enabled === undefined ? row["enabled"] !== true : enabled;
  row["enabled"] = next;
  const wrote = writeAdminTriggers(triggersPath, list);
  if (!wrote.ok) return wrote;
  const name = strOf(row["name"]) || strOf(row["id"]);
  return {
    ok: true,
    data: {
      trigger: summarizeTrigger(row, loc.index),
      triggers: summariesOf(list),
      backup: wrote.backup,
      message: `已${next ? "启用" : "停用"}触发器「${name}」`,
    },
  };
}

/** 给模型看的简短清单（一行一条；空列表说清楚）。 */
export function formatAdminTriggerList(triggers: readonly AdminTriggerSummary[]): string {
  if (triggers.length === 0) return "现在没有触发器。";
  const lines = [`共 ${triggers.length} 个触发器：`];
  for (const t of triggers) {
    const state = t.enabled ? "启用" : "停用";
    lines.push(
      `- #${t.index} ${t.name}（${t.type}，${state}）${t.task_template === "" ? "" : ` → ${t.task_template}`}` +
        (t.last_fired === null ? "" : `（上次触发 ${t.last_fired.slice(0, 16)}）`),
    );
  }
  return lines.join("\n");
}
