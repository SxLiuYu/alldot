/**
 * src/proactive/install-triggers.ts —— 工单 08：幂等安装四条主动触发器。
 *
 * 11 月还能用的主动能力（行情监控、盘前外围、AI 领域巡检、早晚提醒）在 12 月没了。
 * 这里给一套可重复执行的安装：按名字幂等，已有同名触发器原样保留，只补缺的四条。
 * 接收状态目录或完整 triggers.json 路径；工作区由调用方传入（CLI 默认当前目录），
 * 不写死任何本机绝对路径。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Trigger } from "./index.ts";

/** 四条主动触发器的固定名字（幂等键）。 */
export const PROACTIVE_TRIGGER_NAMES = [
  "交易时段行情监控",
  "盘前外围行情",
  "AI 领域巡检",
  "早晚提醒（用药提醒）",
] as const;

export type ProactiveTriggerName = (typeof PROACTIVE_TRIGGER_NAMES)[number];

/** 可直接落盘的触发器模板（id/created_at 由安装时生成）。 */
export type ProactiveTriggerTemplate = Omit<Trigger, "id" | "created_at" | "lastFired">;

export interface ProactiveTemplateOptions {
  /** 主动任务工作区；缺省用 process.cwd()（动态路径，不是写死的本机路径）。 */
  workspace?: string;
}

export interface InstallTriggersOptions {
  /** triggers.json 完整路径；与 target 二选一。 */
  triggersPath?: string;
  /** 状态目录（写 <dir>/triggers.json）或完整 .json 路径。 */
  target?: string;
  /** 工作区，写进每条触发器的 condition.workspace。 */
  workspace?: string;
  /** 测试注入时钟。 */
  now?: Date;
}

export interface InstallTriggersResult {
  /** 最终写入/读取的 triggers.json 路径。 */
  path: string;
  /** 本次新建的触发器名字。 */
  created: string[];
  /** 已存在而跳过的触发器名字。 */
  skipped: string[];
  /** 文件里的触发器总数。 */
  total: number;
}

/** 状态目录 → <dir>/triggers.json；完整 .json 路径原样返回。 */
export function resolveTriggersPath(target: string): string {
  return target.toLowerCase().endsWith(".json") ? target : join(target, "triggers.json");
}

/** 四条触发器模板。工作区默认取当前目录，避免写死本机路径。 */
export function buildProactiveTriggerTemplates(options: ProactiveTemplateOptions = {}): ProactiveTriggerTemplate[] {
  const workspace = options.workspace ?? process.cwd();
  return [
    {
      name: PROACTIVE_TRIGGER_NAMES[0],
      type: "schedule",
      enabled: true,
      condition: {
        everyMinutes: 30,
        workspace,
        budgetTokens: 60000,
        auxCalls: false,
        // 2026-12-19 优化项 1：只在 A 股交易时段触发（工作日 09:30-11:30、13:00-15:00）。
        timeWindow: {
          days: [1, 2, 3, 4, 5],
          windows: [
            { start: "09:30", end: "11:30" },
            { start: "13:00", end: "15:00" },
          ],
        },
      },
      taskTemplate:
        "交易时段 A 股行情监控。先看当前北京时间：只在工作日 09:30-11:30、13:00-15:00 的交易时段做监控，" +
        "其他时段只回一句「【不推送】非交易时段」就直接收工。交易时段里查上证指数、深证成指、创业板指的涨跌和两市涨跌家数，" +
        "用两三句短句发给用户（指数点位和涨跌幅、涨跌家数、一句最值得注意的变化）。查不到行情就直说原因，不要编数字。",
      cooldownSec: 600,
    },
    {
      name: PROACTIVE_TRIGGER_NAMES[1],
      type: "schedule",
      enabled: true,
      condition: {
        everyMinutes: 1440,
        workspace,
        budgetTokens: 60000,
        auxCalls: false,
        // 2026-12-19 优化项 1：只在盘前窗口触发（每天北京时间 08:00-09:30）；
        // 非交易日由模板回「【不推送】非交易日」。
        timeWindow: { start: "08:00", end: "09:30" },
      },
      taskTemplate:
        "盘前外围行情。用两三句短句汇总隔夜外围市场：美股三大指数（道指、纳指、标普500）涨跌、" +
        "国际油价和黄金、美元兑人民币汇率。只在盘前或早间给一次；非交易日只回一句「【不推送】非交易日」直接收工。" +
        "查不到的数据写明没取到，不要编。",
      cooldownSec: 3600,
    },
    {
      name: PROACTIVE_TRIGGER_NAMES[2],
      type: "schedule",
      enabled: true,
      condition: {
        everyMinutes: 1440,
        workspace,
        budgetTokens: 120000,
      },
      taskTemplate:
        "AI 领域巡检：检查最近 24 到 48 小时 AI 领域的重要动态。优先找新模型或重要版本发布、agent/记忆/多模态方向的新论文或开源项目，" +
        "最多挑 3 条最有信息量的，每条用一句中文说清是什么、亮点是什么，附链接。总共不超过 12 行。" +
        "没有值得说的就只回一句「今天没有值得推送的 AI 动态」；取不到信息就直说原因，不要硬凑。",
      cooldownSec: 3600,
    },
    {
      name: PROACTIVE_TRIGGER_NAMES[3],
      type: "schedule",
      enabled: true,
      condition: {
        everyMinutes: 720,
        workspace,
        budgetTokens: 10000,
        auxCalls: false,
      },
      taskTemplate:
        "早晚用药提醒。看当前北京时间：早上 05:00-11:00 提醒「早上这一次药该吃了」，晚上 17:00-23:00 提醒「晚上这一次药该吃了」，" +
        "一句话说清即可。其他时段只回一句「【不推送】非提醒时段」直接收工，不要打扰用户。",
      cooldownSec: 3600,
    },
  ];
}

function readTriggerList(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  if (raw.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`triggers 文件解析失败（${path}）：${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`triggers 文件格式不对（${path}）：顶层要是数组`);
  }
  return parsed.filter(
    (x): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x),
  );
}

/**
 * 幂等安装四条主动触发器。
 * - 文件不存在/空数组：新建四条；
 * - 已有同名（按 name 精确匹配）：跳过，不覆盖用户改过的配置；
 * - 文件坏掉：抛错，不覆盖原文件。
 */
export function installProactiveTriggers(options: InstallTriggersOptions): InstallTriggersResult {
  const path = options.triggersPath ?? (options.target !== undefined ? resolveTriggersPath(options.target) : undefined);
  if (path === undefined || path.trim() === "") {
    throw new Error("installProactiveTriggers 需要 triggersPath 或 target");
  }
  const list = readTriggerList(path);
  const existingNames = new Set(
    list.map((t) => (typeof t["name"] === "string" ? t["name"] : "")).filter((name) => name !== ""),
  );
  const nowIso = (options.now ?? new Date()).toISOString();
  const created: string[] = [];
  const skipped: string[] = [];
  let seq = 0;
  for (const template of buildProactiveTriggerTemplates({ workspace: options.workspace })) {
    if (existingNames.has(template.name)) {
      skipped.push(template.name);
      continue;
    }
    seq += 1;
    const record: Trigger = {
      ...template,
      id: `trg_${Date.now()}_${seq}_${Math.random().toString(36).slice(2, 6)}`,
      created_at: nowIso,
    };
    list.push(record as unknown as Record<string, unknown>);
    existingNames.add(template.name);
    created.push(template.name);
  }
  if (created.length > 0) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(list, null, 2), "utf8");
  }
  return { path, created, skipped, total: list.length };
}
