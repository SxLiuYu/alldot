/**
 * src/hands/proactive-triggers.ts —— 主动触发器管理手（对话里让 Charlie 建提醒/监控）。
 *
 * 动作：list 只读；add 新建；toggle 启停；remove 删除。写动作永远出请示卡（approvalPolicy always），
 * 批准后才落 ~/.allbot/dot/triggers.json（写前备份 .bak，监控下一轮重读磁盘自动生效）。
 * 子任务不许改触发器；校验与落盘在 src/proactive/trigger-admin.ts，本文件只处理手壳协议。
 */

import {
  addAdminTrigger,
  buildAdminTrigger,
  formatAdminTriggerList,
  listAdminTriggers,
  matchTriggerIndices,
  pickStr,
  readAdminTriggers,
  removeAdminTrigger,
  toggleAdminTrigger,
  type AdminTriggerSummary,
} from "../trigger-admin.ts";
import { createHandTool } from "./hand-tool.ts";
import {
  runHandShell,
  type HandActResult,
  type HandApprovalCard,
  type HandData,
  type HandDeps,
  type HandOutcome,
  type HandPrepareResult,
  type HandRequest,
  type HandResultExtra,
  type HandRunOverrides,
  type HandSpec,
} from "./shell.ts";
import type { TierVerdict } from "../gate/types.ts";
import { PROACTIVE_TRIGGERS_TOOL_NAME } from "./tool-names.ts";

export { PROACTIVE_TRIGGERS_TOOL_NAME };

const TRIGGER_ACTIONS = ["list", "add", "toggle", "remove"] as const;
type TriggerAction = (typeof TRIGGER_ACTIONS)[number];

export const PROACTIVE_TRIGGERS_TOOL_DESCRIPTION = [
  "管理 Charlie 的主动触发器（triggers.json）：list 看现有触发器（只读）；",
  "add 新建；toggle 启停；remove 删除。add/toggle/remove 会先出请示卡等人点同意，批准后才写入。",
  "add 的 params：type 选 schedule（every_minutes 每 N 分钟，daily_at 如 [\"09:00\",\"21:00\"]，once_at 如 \"2026-12-26 10:00\" 一次性提醒，三选一）、",
  "email（keywords 可选）、http_watch（url，可选 expect_status）、web_change（url，可选 keywords）、",
  "file_change（path）、port_watch（port，可选 host/expect open|closed）、process_watch（process，可选 expect running|stopped）、",
  "calendar_soon（可选 lead_minutes）、stock_watch（rules: [{symbol:\"sh000001\",above?,below?,changePctAbs?}]）、",
  "disk_watch（可选 disk_path/min_free_gb）、task_failed（无必填条件）；",
  "都还要 name 和 task_template（触发后建任务的描述，可含 {{hits}}/{{time}}/{{date}}）；可选 cooldown_sec、enabled、workspace、allowed_tools、aux_calls、budget_tokens。",
  "toggle/remove 的 params.key 可写序号（1 起）、id、全名或 id 前缀；toggle 可带 enabled=true/false。",
  "典型：明天 10 点提醒 → type=schedule, once_at=\"明天日期 10:00\", task_template=\"提醒我交电费\"；",
  "重要邮件先告诉我 → type=email, keywords=[\"合同\",\"发票\"], task_template=\"读一下新到的重要邮件并告诉我要点\"。",
].join("");

export const PROACTIVE_TRIGGERS_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...TRIGGER_ACTIONS], description: "list/add/toggle/remove" },
    task_id: { type: "string", description: "任务号；仅直接调用用，工人会话里由 sessionKey 决定" },
    params: {
      type: "object",
      additionalProperties: true,
      description: "动作参数：add 见工具说明；toggle/remove 用 params.key",
    },
  },
};

class TriggerAdminError extends Error {}

interface TriggerAdminContext {
  triggersPath: string;
  action: TriggerAction;
  params: Record<string, unknown>;
  targetKey: string;
  preview: string;
  listText: string;
  now: () => Date;
}

function bad(text: string): HandPrepareResult<TriggerAdminContext> {
  return { ok: false, code: "denied", text };
}

function previewOfList(triggers: readonly AdminTriggerSummary[]): string {
  return formatAdminTriggerList(triggers);
}

function prepareList(triggersPath: string, now: () => Date): HandPrepareResult<TriggerAdminContext> {
  const rows = listAdminTriggers(triggersPath);
  const listText = previewOfList(rows);
  return {
    ok: true,
    ctx: {
      triggersPath,
      action: "list",
      params: {},
      targetKey: "",
      preview: listText,
      listText,
      now,
    },
  };
}

function prepareAdd(triggersPath: string, now: () => Date, params: Record<string, unknown>): HandPrepareResult<TriggerAdminContext> {
  const built = buildAdminTrigger(params, now());
  if (!built.ok) return bad(built.message);
  const t = built.trigger;
  const existing = readAdminTriggers(triggersPath);
  if (existing.some((row) => String(row["name"] ?? "").trim().toLowerCase() === t.name.toLowerCase())) {
    return bad(`已有同名触发器「${t.name}」，换一个 name 或先删掉旧触发器`);
  }
  const preview =
    `新建触发器「${t.name}」（${t.type}，冷却 ${t.cooldownSec}s）：${t.taskTemplate.slice(0, 120)}。\n` +
    `条件：${JSON.stringify(t.condition).slice(0, 300)}`;
  return {
    ok: true,
    ctx: { triggersPath, action: "add", params, targetKey: "", preview, listText: "", now },
  };
}

function prepareTargetAction(
  triggersPath: string,
  now: () => Date,
  action: "toggle" | "remove",
  params: Record<string, unknown>,
): HandPrepareResult<TriggerAdminContext> {
  const key = pickStr(params, ["key", "name", "target", "id"]);
  if (key === "") return bad(`${action} 要给 params.key（触发器序号、名字或 id）`);
  const list = readAdminTriggers(triggersPath);
  const matches = matchTriggerIndices(list, key);
  if (matches.length === 0) return bad(`没找到触发器「${key}」，先 list 看现有触发器`);
  if (matches.length > 1) return bad(`「${key}」对上了多个触发器，请说序号或全名`);
  const row = list[matches[0]!]!;
  const name = String(row["name"] ?? row["id"] ?? key);
  const want = typeof params["enabled"] === "boolean" ? params["enabled"] : undefined;
  const preview =
    action === "remove"
      ? `删除触发器「${name}」（${String(row["type"] ?? "")}）`
      : `${want === undefined ? (row["enabled"] === true ? "停用" : "启用") : want ? "启用" : "停用"}触发器「${name}」`;
  return {
    ok: true,
    ctx: { triggersPath, action, params, targetKey: key, preview, listText: "", now },
  };
}

function prepareTriggerAdmin(
  deps: HandDeps,
  opts: { triggersPath: string; now?: () => Date },
  task: { parent_id?: string | null },
  action: TriggerAction,
  req: HandRequest,
): HandPrepareResult<TriggerAdminContext> {
  const now = opts.now ?? deps.now ?? (() => new Date());
  const params = req.params ?? {};
  const isSub = task.parent_id !== null && task.parent_id !== undefined && task.parent_id !== "";
  if (action === "list") return prepareList(opts.triggersPath, now);
  if (isSub) return bad("子任务不能改主动触发器，只许 list。");
  if (action === "add") return prepareAdd(opts.triggersPath, now, params);
  return prepareTargetAction(opts.triggersPath, now, action, params);
}

function summaryOfMutation(result: {
  trigger?: AdminTriggerSummary;
  triggers: AdminTriggerSummary[];
  message: string;
}): string {
  const tail = previewOfList(result.triggers);
  return `${result.message}\n${tail}`;
}

const spec: HandSpec<TriggerAdminContext> = {
  toolName: PROACTIVE_TRIGGERS_TOOL_NAME,
  gateTool: PROACTIVE_TRIGGERS_TOOL_NAME,
  normalize: (req) => {
    const action = typeof req.action === "string" ? req.action.trim().toLowerCase() : "";
    return (TRIGGER_ACTIONS as readonly string[]).includes(action) ? action : null;
  },
  badActionText: "action 只支持 list / add / toggle / remove",
  prepare: (deps, task, action, req) => {
    const opts =
      (deps as HandDeps & { proactiveTriggers?: ProactiveTriggersHandOptions }).proactiveTriggers ??
      { triggersPath: "" };
    return prepareTriggerAdmin(deps, opts, task, action as TriggerAction, req);
  },
  gateInput: (action, _req, ctx) => ({ tool: PROACTIVE_TRIGGERS_TOOL_NAME, action, args: { params: ctx.params } }),
  adjustVerdict: (verdict, action) => {
    if (action === "list") {
      return {
        tier: 1,
        rule: "proactive_triggers_list",
        reason: "只读查看主动触发器",
        handling: "allow",
        sideEffect: "safe",
        judgeNeeded: false,
      };
    }
    // 关键词闸门会把 remove/toggle 当「dangerous」直接拒；这只手改的是自己的触发器配置，
    // 统一抬成第 4 档请示卡由人点（不做自动同意，approvalPolicy=always）。
    return {
      tier: 4,
      rule: "proactive_triggers_requires_approval",
      reason: "改主动触发器必须先批准",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: false,
    };
  },
  approvalPolicy: (action) => (action === "list" ? { mode: "auto" } : { mode: "always" }),
  subjectParams: (_action, _req, ctx) => (ctx.action === "list" ? { action: "list" } : { action: ctx.action, params: ctx.params }),
  snapshotTarget: () => null,
  validate: (_action, _req, ctx) => (ctx.triggersPath === "" ? { code: "denied", text: "这只手没有配触发器文件路径，不能用。" } : null),
  async act(action, _req, ctx): Promise<HandActResult> {
    if (action === "list") {
      const triggers = listAdminTriggers(ctx.triggersPath);
      const text = previewOfList(triggers);
      return { data: { action, triggers } as unknown as HandData, summary: text };
    }
    if (action === "add") {
      const r = addAdminTrigger(ctx.triggersPath, ctx.params, ctx.now());
      if (!r.ok) throw new TriggerAdminError(r.message);
      return {
        data: { action, trigger: r.data.trigger, triggers: r.data.triggers, backup: r.data.backup } as unknown as HandData,
        summary: summaryOfMutation(r.data),
      };
    }
    if (action === "remove") {
      const r = removeAdminTrigger(ctx.triggersPath, ctx.targetKey);
      if (!r.ok) throw new TriggerAdminError(r.message);
      return {
        data: { action, removed: r.data.removed, triggers: r.data.triggers, backup: r.data.backup } as unknown as HandData,
        summary: summaryOfMutation(r.data),
      };
    }
    const want = typeof ctx.params["enabled"] === "boolean" ? ctx.params["enabled"] : undefined;
    const r = toggleAdminTrigger(ctx.triggersPath, ctx.targetKey, want);
    if (!r.ok) throw new TriggerAdminError(r.message);
    return {
      data: { action, trigger: r.data.trigger, triggers: r.data.triggers, backup: r.data.backup } as unknown as HandData,
      summary: summaryOfMutation(r.data),
    };
  },
  errorCode: () => "proactive_triggers_failed",
  approvalCard(action, _req, ctx): HandApprovalCard {
    return {
      args: { action, params: ctx.params },
      title: "主动触发器改动需要批准",
      detail: {
        question: `${ctx.preview}\n批准后写入 triggers.json（先备份 .bak），监控下一轮生效。`,
        options: ["同意", "拒绝"],
        detail: JSON.stringify(ctx.params, null, 2).slice(0, 800),
        args: { action, params: ctx.params },
      },
    };
  },
  stepArgs(action, _req, ctx, extra): unknown {
    return {
      action,
      task_id: extra.taskId,
      approval_id: extra.approvalId,
      ...(ctx.targetKey === "" ? {} : { key: ctx.targetKey }),
      ...(action === "add" ? { params: ctx.params } : {}),
    };
  },
  resultArtifact(action, _req, _ctx, extra: HandResultExtra): unknown {
    const data = extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
    return { ok: true, tool: PROACTIVE_TRIGGERS_TOOL_NAME, action, data };
  },
  artifactIncludesSummary: false,
};

export interface ProactiveTriggersHandOptions {
  triggersPath: string;
  now?: () => Date;
}

export function createProactiveTriggersHand(
  deps: HandDeps,
  opts: ProactiveTriggersHandOptions,
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  const localDeps = { ...deps, proactiveTriggers: opts } as HandDeps & { proactiveTriggers: ProactiveTriggersHandOptions };
  return { run: (req, overrides) => runHandShell(localDeps, req, spec, overrides) };
}

export function createProactiveTriggersTool(
  deps: HandDeps,
  opts: ProactiveTriggersHandOptions,
): ReturnType<typeof createHandTool> {
  const hand = createProactiveTriggersHand(deps, opts);
  return createHandTool({
    name: PROACTIVE_TRIGGERS_TOOL_NAME,
    description: PROACTIVE_TRIGGERS_TOOL_DESCRIPTION,
    parameters: PROACTIVE_TRIGGERS_TOOL_PARAMETERS,
    run: (req, overrides) => hand.run(req, overrides),
  });
}
