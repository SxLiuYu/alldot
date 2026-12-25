/**
 * src/hands/goal-track.ts —— 长期目标跟踪手（goal_track）。
 *
 * 动作：list/get/report 只读 1 档；create/update 写本机状态 JSON 落 2 档。
 * 校验与落盘在 src/agenda/goals.ts；hands 不能静态 import agenda（模块图会新增环边），
 * 所以服务通过 globalThis 上的共享 provider（Symbol.for("dot.goalServiceProvider")，
 * 由 agenda/goals.ts 加载时注册）取得，测试/调用方也可用 opts.service 注入。
 */

import { homedir } from "node:os";
import { join } from "node:path";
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
import { GOAL_TRACK_TOOL_NAME } from "./tool-names.ts";

export { GOAL_TRACK_TOOL_NAME };

export const GOAL_TRACK_ACTIONS = ["list", "get", "create", "update", "report"] as const;
export type GoalTrackAction = (typeof GOAL_TRACK_ACTIONS)[number];

export const GOAL_TRACK_READONLY_ACTIONS: readonly string[] = ["list", "get", "report"];

export const GOAL_TRACK_TOOL_DESCRIPTION = [
  "goal_track：长期目标/项目跟踪。list 看目标清单（可带 params.status 过滤）；get 看单个目标详情（params.id）；",
  "create 建目标（params.title，可选 description/targetDate/milestones 字符串数组或逗号分隔）；",
  "update 更新（params.id，可选 note 进展、progress 0..100、status active/paused/done/archived、",
  "milestoneId+milestoneDone 标里程碑、linkTaskId 关联任务）；report 生成进度汇报与跨会话续接简报（params.id）。",
  "list/get/report 只读；create/update 只写本机状态文件 <dotDir>/state/goals.json。",
].join("");

export const GOAL_TRACK_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...GOAL_TRACK_ACTIONS], description: "list/get/create/update/report" },
    task_id: { type: "string", description: "任务号；仅直接调用用，工人会话里由 sessionKey 决定" },
    params: {
      type: "object",
      additionalProperties: true,
      description: "list: {status?}；get/report: {id}；create: {title, description?, targetDate?, milestones?}；update: {id, note?, progress?, status?, milestoneId?, milestoneDone?, linkTaskId?}",
    },
  },
};

class GoalTrackError extends Error {}

interface GoalMilestoneLike {
  id: string;
  title: string;
  done: boolean;
  doneAt: string | null;
}

interface GoalLike {
  id: string;
  title: string;
  description: string;
  status: string;
  progress: number;
  milestones: GoalMilestoneLike[];
  linkedTaskIds: string[];
  updates: Array<{ at: string; text: string; progress?: number }>;
  targetDate: string | null;
  createdAt: string;
  updatedAt: string;
}

interface GoalReportLike {
  report: string;
  contextBrief: string;
}

export interface GoalServiceLike {
  list(filter?: { status?: string }): GoalLike[];
  get(id: string): GoalLike | undefined;
  create(input: {
    title: string;
    description?: string;
    targetDate?: string;
    milestones?: string[];
  }): Promise<GoalLike>;
  update(input: {
    id: string;
    note?: string;
    progress?: number;
    status?: string;
    milestoneId?: string;
    milestoneDone?: boolean;
    linkTaskId?: string;
  }): Promise<GoalLike | undefined>;
  report(id: string): Promise<GoalReportLike | undefined>;
}

const GOAL_SERVICE_PROVIDER_KEY = Symbol.for("dot.goalServiceProvider");
type GoalServiceFactory = (dotDir: string) => GoalServiceLike;

function lookupGoalServiceFactory(): GoalServiceFactory | undefined {
  const value = (globalThis as Record<symbol, unknown>)[GOAL_SERVICE_PROVIDER_KEY];
  return typeof value === "function" ? (value as GoalServiceFactory) : undefined;
}

const MAX_GOAL_TITLE_CHARS = 200;
const GOAL_STATUSES = ["active", "paused", "done", "archived"] as const;
const STATUS_LABELS: Record<string, string> = {
  active: "进行中",
  paused: "暂停",
  done: "已完成",
  archived: "已归档",
};

function goalStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

function isGoalStatus(value: unknown): value is string {
  return typeof value === "string" && (GOAL_STATUSES as readonly string[]).includes(value);
}

function validateTitle(raw: unknown): string {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (title === "") throw new Error("title 不能为空");
  if (title.length > MAX_GOAL_TITLE_CHARS) throw new Error(`title 最多 ${MAX_GOAL_TITLE_CHARS} 字`);
  return title;
}

function normalizeMilestones(raw: unknown): string[] {
  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === "string") {
    items = raw.split(/[,，\n]/);
  } else {
    return [];
  }
  const out: string[] = [];
  for (const item of items) {
    const text = typeof item === "string" ? item.trim() : "";
    if (text !== "") out.push(text);
  }
  return out;
}

interface GoalTrackContext {
  dotDir: string;
  service: GoalServiceLike;
  action: GoalTrackAction;
  params: Record<string, unknown>;
  goalId: string;
  title: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface GoalTrackHandOptions {
  /** 默认 <DOT_CORE_DOT_DIR> 或 ~/.allbot/dot；registry 运行时从 triggersPath 所在目录注入。 */
  dotDir?: string;
  /** 测试/调用方可直接注入目标服务（不给就从共享 provider 取）。 */
  service?: GoalServiceLike;
  /** 测试可注入固定时钟。 */
  now?: () => Date;
}

function bad(text: string): HandPrepareResult<GoalTrackContext> {
  return { ok: false, code: "denied", text };
}

function pickStr(params: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

function resolveDotDir(opts: GoalTrackHandOptions): string {
  if (typeof opts.dotDir === "string" && opts.dotDir.trim() !== "") return opts.dotDir.trim();
  const fromEnv = process.env["DOT_CORE_DOT_DIR"];
  if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
  return join(homedir(), ".allbot", "dot");
}

function formatGoalLine(goal: GoalLike): string {
  const done = goal.milestones.filter((m) => m.done).length;
  const ms = goal.milestones.length > 0 ? `，里程碑 ${done}/${goal.milestones.length}` : "";
  return `${goal.id}｜${goal.title}｜${goalStatusLabel(goal.status)} ${goal.progress}%${ms}`;
}

function formatGoalDetail(goal: GoalLike): string {
  const lines: string[] = [
    formatGoalLine(goal),
    ...(goal.description !== "" ? [`说明：${goal.description}`] : []),
    ...(goal.targetDate !== null ? [`目标日期：${goal.targetDate}`] : []),
  ];
  if (goal.milestones.length > 0) {
    lines.push("里程碑：");
    for (const ms of goal.milestones) {
      lines.push(`- ${ms.done ? "[x]" : "[ ]"} ${ms.title}（${ms.id}）`);
    }
  }
  if (goal.linkedTaskIds.length > 0) lines.push(`关联任务：${goal.linkedTaskIds.join("、")}`);
  const recent = goal.updates.slice(-3);
  if (recent.length > 0) {
    lines.push("最近进展：");
    for (const u of recent) lines.push(`- ${u.at} ${u.text}`);
  }
  return lines.join("\n");
}

function prepareList(
  dotDir: string,
  service: GoalServiceLike,
  params: Record<string, unknown>,
): HandPrepareResult<GoalTrackContext> {
  const status = pickStr(params, ["status"]);
  const goals = service.list(status === "" ? undefined : { status });
  const summary =
    goals.length === 0
      ? "还没有长期目标，可用 create 新建"
      : `长期目标（${goals.length}）：\n${goals.map(formatGoalLine).join("\n")}`;
  return {
    ok: true,
    ctx: { dotDir, service, action: "list", params, goalId: "", title: "", summary, data: { goals } },
  };
}

function prepareGet(
  dotDir: string,
  service: GoalServiceLike,
  params: Record<string, unknown>,
): HandPrepareResult<GoalTrackContext> {
  const id = pickStr(params, ["id", "goal_id", "key"]);
  if (id === "") return bad("get 要给 params.id（目标编号）");
  const goal = service.get(id);
  if (goal === undefined) return bad(`没找到目标「${id}」，先 list 看现有目标`);
  return {
    ok: true,
    ctx: {
      dotDir,
      service,
      action: "get",
      params,
      goalId: goal.id,
      title: goal.title,
      summary: formatGoalDetail(goal),
      data: { goal },
    },
  };
}

function prepareCreate(
  dotDir: string,
  service: GoalServiceLike,
  params: Record<string, unknown>,
): HandPrepareResult<GoalTrackContext> {
  let title: string;
  try {
    title = validateTitle(params["title"]);
  } catch (err) {
    return bad(err instanceof Error ? err.message : String(err));
  }
  return {
    ok: true,
    ctx: {
      dotDir,
      service,
      action: "create",
      params,
      goalId: "",
      title,
      summary: `新建长期目标：${title}`,
      data: {},
    },
  };
}

function prepareUpdate(
  dotDir: string,
  service: GoalServiceLike,
  params: Record<string, unknown>,
): HandPrepareResult<GoalTrackContext> {
  const id = pickStr(params, ["id", "goal_id", "key"]);
  if (id === "") return bad("update 要给 params.id（目标编号）");
  const goal = service.get(id);
  if (goal === undefined) return bad(`没找到目标「${id}」，先 list 看现有目标`);
  const status = params["status"];
  if (status !== undefined && !isGoalStatus(status)) {
    return bad("status 只能是 active/paused/done/archived");
  }
  const progress = params["progress"];
  if (progress !== undefined && (typeof progress !== "number" || !Number.isFinite(progress))) {
    return bad("progress 要是 0..100 的数字");
  }
  const milestoneId = pickStr(params, ["milestoneId", "milestone_id"]);
  const milestoneDone = params["milestoneDone"] ?? params["milestone_done"];
  if (milestoneId !== "") {
    if (!goal.milestones.some((m) => m.id === milestoneId)) {
      return bad(`目标「${goal.title}」里没找到里程碑「${milestoneId}」`);
    }
    if (typeof milestoneDone !== "boolean") return bad("标里程碑要同时给 milestoneDone（true/false）");
  }
  return {
    ok: true,
    ctx: {
      dotDir,
      service,
      action: "update",
      params,
      goalId: goal.id,
      title: goal.title,
      summary: `更新长期目标：${goal.title}`,
      data: {},
    },
  };
}

function prepareReport(
  dotDir: string,
  service: GoalServiceLike,
  params: Record<string, unknown>,
): HandPrepareResult<GoalTrackContext> {
  const id = pickStr(params, ["id", "goal_id", "key"]);
  if (id === "") return bad("report 要给 params.id（目标编号）");
  const goal = service.get(id);
  if (goal === undefined) return bad(`没找到目标「${id}」，先 list 看现有目标`);
  return {
    ok: true,
    ctx: {
      dotDir,
      service,
      action: "report",
      params,
      goalId: goal.id,
      title: goal.title,
      summary: `生成进度汇报：${goal.title}`,
      data: {},
    },
  };
}

function prepareGoalTrack(
  dotDir: string,
  getService: (dir: string) => GoalServiceLike | null,
  action: GoalTrackAction,
  req: HandRequest,
): HandPrepareResult<GoalTrackContext> {
  const params = req.params ?? {};
  const service = getService(dotDir);
  if (service === null) return bad("目标服务未加载：先初始化 src/agenda/goals.ts");
  if (action === "list") return prepareList(dotDir, service, params);
  if (action === "get") return prepareGet(dotDir, service, params);
  if (action === "create") return prepareCreate(dotDir, service, params);
  if (action === "update") return prepareUpdate(dotDir, service, params);
  return prepareReport(dotDir, service, params);
}

function buildGoalTrackSpec(
  dotDir: string,
  getService: (dir: string) => GoalServiceLike | null,
): HandSpec<GoalTrackContext> {
  return {
    toolName: GOAL_TRACK_TOOL_NAME,
    gateTool: GOAL_TRACK_TOOL_NAME,
    normalize: (req) => {
      const action = typeof req.action === "string" ? req.action.trim().toLowerCase() : "";
      return (GOAL_TRACK_ACTIONS as readonly string[]).includes(action) ? action : null;
    },
    badActionText: "action 只支持 list / get / create / update / report",
    prepare: (_deps, _task, action, req) => prepareGoalTrack(dotDir, getService, action as GoalTrackAction, req),
    gateInput: (action, _req, ctx) => ({
      tool: GOAL_TRACK_TOOL_NAME,
      action,
      args: ctx.title === "" ? {} : { title: ctx.title },
    }),
    adjustVerdict: (verdict, action) => {
      if ((GOAL_TRACK_READONLY_ACTIONS as readonly string[]).includes(action)) {
        return {
          tier: 1,
          rule: "goal_track_read",
          reason: "只读查看长期目标",
          handling: "allow",
          sideEffect: "safe",
          judgeNeeded: false,
        };
      }
      return {
        tier: 2,
        rule: "goal_track_write",
        reason: "新建/更新长期目标（只写本机状态 JSON）",
        handling: "allow",
        sideEffect: "unknown",
        judgeNeeded: false,
      };
    },
    approvalPolicy: () => ({ mode: "auto" }),
    subjectParams: (action, _req, ctx) => ({
      action,
      ...(ctx.goalId === "" ? {} : { id: ctx.goalId }),
      ...(ctx.title === "" ? {} : { title: ctx.title }),
    }),
    snapshotTarget: () => null,
    validate: () => null,
    async act(action, _req, ctx): Promise<HandActResult> {
      try {
        return await dispatchGoalTrackAct(action, ctx);
      } catch (err) {
        if (err instanceof GoalTrackError) throw err;
        throw new GoalTrackError(err instanceof Error ? err.message : String(err));
      }
    },
    errorCode: () => "goal_track_failed",
    approvalCard(action, _req, ctx): HandApprovalCard {
      return {
        args: { action, params: ctx.params },
        title: "长期目标改动需要批准",
        detail: {
          question: ctx.summary,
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
        ...(ctx.goalId === "" ? {} : { id: ctx.goalId }),
        ...(ctx.title === "" ? {} : { title: ctx.title }),
      };
    },
    resultArtifact(action, _req, _ctx, extra: HandResultExtra): unknown {
      const data =
        extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
      return { ok: true, tool: GOAL_TRACK_TOOL_NAME, action, data };
    },
    artifactIncludesSummary: false,
  };
}

export function createGoalTrackHand(
  deps: HandDeps,
  opts: GoalTrackHandOptions = {},
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  const dotDir = resolveDotDir(opts);
  const injected = opts.service;
  const getService = (dir: string): GoalServiceLike | null => {
    if (injected !== undefined) return injected;
    const factory = lookupGoalServiceFactory();
    return factory === undefined ? null : factory(dir);
  };
  const spec = buildGoalTrackSpec(dotDir, getService);
  return {
    run: (req, overrides) => runHandShell(deps, req, spec, overrides),
  };
}

export function createGoalTrackTool(
  deps: HandDeps,
  opts: GoalTrackHandOptions = {},
): ReturnType<typeof createHandTool> {
  const hand = createGoalTrackHand(deps, opts);
  return createHandTool({
    name: GOAL_TRACK_TOOL_NAME,
    description: GOAL_TRACK_TOOL_DESCRIPTION,
    parameters: GOAL_TRACK_TOOL_PARAMETERS,
    run: (req, overrides) => hand.run(req, overrides),
  });
}

async function dispatchGoalTrackAct(action: string, ctx: GoalTrackContext): Promise<HandActResult> {
  if (action === "list") {
    return {
      data: { action, goals: ctx.data["goals"] ?? [] } as unknown as HandData,
      summary: ctx.summary,
    };
  }
  if (action === "get") {
    return {
      data: { action, goal: ctx.data["goal"] } as unknown as HandData,
      summary: ctx.summary,
    };
  }
  if (action === "create") return actGoalTrackCreate(action, ctx);
  if (action === "update") return actGoalTrackUpdate(action, ctx);
  return actGoalTrackReport(action, ctx);
}

async function actGoalTrackCreate(action: string, ctx: GoalTrackContext): Promise<HandActResult> {
  const goal = await ctx.service.create({
    title: String(ctx.params["title"] ?? ""),
    description: typeof ctx.params["description"] === "string" ? ctx.params["description"] : undefined,
    targetDate: typeof ctx.params["targetDate"] === "string" ? ctx.params["targetDate"] : undefined,
    milestones: normalizeMilestones(ctx.params["milestones"]),
  });
  return {
    data: { action, goal } as unknown as HandData,
    summary: `已新建长期目标：${goal.title}（${goal.id}）`,
  };
}

function pickGoalTrackLinkTaskId(params: Record<string, unknown>): string | undefined {
  if (typeof params["linkTaskId"] === "string") return params["linkTaskId"];
  if (typeof params["link_task_id"] === "string") return params["link_task_id"];
  return undefined;
}

async function actGoalTrackUpdate(action: string, ctx: GoalTrackContext): Promise<HandActResult> {
  const milestoneId = pickStr(ctx.params, ["milestoneId", "milestone_id"]);
  const milestoneDone = ctx.params["milestoneDone"] ?? ctx.params["milestone_done"];
  const goal = await ctx.service.update({
    id: ctx.goalId,
    note: typeof ctx.params["note"] === "string" ? ctx.params["note"] : undefined,
    progress: ctx.params["progress"] as number | undefined,
    status: typeof ctx.params["status"] === "string" ? ctx.params["status"] : undefined,
    milestoneId: milestoneId === "" ? undefined : milestoneId,
    milestoneDone: typeof milestoneDone === "boolean" ? milestoneDone : undefined,
    linkTaskId: pickGoalTrackLinkTaskId(ctx.params),
  });
  if (goal === undefined) throw new GoalTrackError(`没找到目标「${ctx.goalId}」`);
  return {
    data: { action, goal } as unknown as HandData,
    summary: `已更新目标：${goal.title}（${goalStatusLabel(goal.status)} ${goal.progress}%）`,
  };
}

async function actGoalTrackReport(action: string, ctx: GoalTrackContext): Promise<HandActResult> {
  const rep = await ctx.service.report(ctx.goalId);
  if (rep === undefined) throw new GoalTrackError(`没找到目标「${ctx.goalId}」`);
  return {
    data: { action, report: rep.report, contextBrief: rep.contextBrief } as unknown as HandData,
    summary: `${rep.report}\n\n跨会话续接简报：\n${rep.contextBrief}`,
  };
}

