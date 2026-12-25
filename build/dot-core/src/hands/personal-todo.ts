/**
 * src/hands/personal-todo.ts —— 本机个人待办手（记 / 看 / 完成）。
 *
 * 只读写 ledger todo_items 里 source=local 的记录；邮件/微信/企微/飞书来源仍由
 * reply/todo-source.ts 的 query_personal_todo 读取。本机待办接进 query_personal_todo 后，
 * 「我的待办」和三态回答会一起带上它们。
 */

import { createHandTool } from "./hand-tool.ts";
import {
  addLocalTodo,
  completeLocalTodo,
  findLocalTodoTarget,
  formatLocalTodoList,
  MAX_LOCAL_TODO_CHARS,
  openLocalTodos,
} from "./personal-todo-ops.ts";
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
import { PERSONAL_TODO_HAND_NAME } from "./tool-names.ts";

export { PERSONAL_TODO_HAND_NAME };

const TODO_ACTIONS = ["list", "add", "done"] as const;
type TodoAction = (typeof TODO_ACTIONS)[number];

export const PERSONAL_TODO_TOOL_DESCRIPTION = [
  "personal_todo：本机个人待办。list 看待办（只读）；add 记一条（params.text 或 params.title，最多 200 字）；",
  "done 标记完成（params.id 或 params.key；key 可写序号 1 起或标题片段）。",
].join("");

export const PERSONAL_TODO_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...TODO_ACTIONS], description: "list/add/done" },
    task_id: { type: "string", description: "任务号；仅直接调用用，工人会话里由 sessionKey 决定" },
    params: {
      type: "object",
      additionalProperties: true,
      description: "add: {text}；done: {id} 或 {key}；list 无参数",
    },
  },
};

class PersonalTodoError extends Error {}

interface TodoContext {
  db: HandDeps["db"];
  action: TodoAction;
  params: Record<string, unknown>;
  text: string;
  targetId: string;
  summary: string;
}

function bad(text: string): HandPrepareResult<TodoContext> {
  return { ok: false, code: "denied", text };
}

function pickStr(params: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

type TodoDeps = HandDeps;

function prepareList(deps: TodoDeps): HandPrepareResult<TodoContext> {
  const open = openLocalTodos(deps.db);
  return {
    ok: true,
    ctx: {
      db: deps.db,
      action: "list",
      params: {},
      text: "",
      targetId: "",
      summary: formatLocalTodoList(open),
    },
  };
}

function prepareAdd(deps: TodoDeps, params: Record<string, unknown>): HandPrepareResult<TodoContext> {
  const text = pickStr(params, ["text", "title", "content"]);
  if (text === "") return bad("add 要给 params.text（待办内容）");
  if (text.length > MAX_LOCAL_TODO_CHARS) return bad(`待办内容最多 ${MAX_LOCAL_TODO_CHARS} 字`);
  const open = openLocalTodos(deps.db).find((r) => r.title.toLowerCase() === text.toLowerCase());
  return {
    ok: true,
    ctx: {
      db: deps.db,
      action: "add",
      params,
      text,
      targetId: "",
      summary: open === undefined ? `记下待办：${text}` : `待办已在清单里：${open.title}`,
    },
  };
}

function prepareDone(deps: TodoDeps, params: Record<string, unknown>): HandPrepareResult<TodoContext> {
  const key = pickStr(params, ["id", "key", "title", "text"]);
  if (key === "") return bad("done 要给 params.id 或 params.key（序号或标题）");
  const hit = findLocalTodoTarget(openLocalTodos(deps.db), key);
  if (hit === "ambiguous") return bad(`「${key}」对上了多条本机待办，请说序号或完整标题`);
  if (hit === null) return bad(`本机待办里没找到「${key}」，先 list 看现有待办`);
  return {
    ok: true,
    ctx: {
      db: deps.db,
      action: "done",
      params,
      text: hit.title,
      targetId: hit.id,
      summary: `完成待办：${hit.title}`,
    },
  };
}

function prepareTodo(
  deps: TodoDeps,
  action: TodoAction,
  req: HandRequest,
): HandPrepareResult<TodoContext> {
  const params = req.params ?? {};
  if (action === "list") return prepareList(deps);
  if (action === "add") return prepareAdd(deps, params);
  return prepareDone(deps, params);
}

const spec: HandSpec<TodoContext> = {
  toolName: PERSONAL_TODO_HAND_NAME,
  gateTool: PERSONAL_TODO_HAND_NAME,
  normalize: (req) => {
    const action = typeof req.action === "string" ? req.action.trim().toLowerCase() : "";
    return (TODO_ACTIONS as readonly string[]).includes(action) ? action : null;
  },
  badActionText: "action 只支持 list / add / done",
  prepare: (deps, _task, action, req) => prepareTodo(deps, action as TodoAction, req),
  gateInput: (action, _req, ctx) => ({
    tool: PERSONAL_TODO_HAND_NAME,
    action,
    args: ctx.text === "" ? {} : { text: ctx.text },
  }),
  adjustVerdict: (verdict, action) => {
    if (action === "list") {
      return {
        tier: 1,
        rule: "personal_todo_list",
        reason: "只读查看本机待办",
        handling: "allow",
        sideEffect: "safe",
        judgeNeeded: false,
      };
    }
    return {
      tier: 2,
      rule: "personal_todo_write",
      reason: "记/完成本机待办（只写本地账本待办表）",
      handling: "allow",
      sideEffect: "unknown",
      judgeNeeded: false,
    };
  },
  approvalPolicy: () => ({ mode: "auto" }),
  subjectParams: (_action, _req, ctx) => ({
    action: ctx.action,
    ...(ctx.text === "" ? {} : { text: ctx.text }),
    ...(ctx.targetId === "" ? {} : { id: ctx.targetId }),
  }),
  snapshotTarget: () => null,
  validate: () => null,
  async act(action, _req, ctx): Promise<HandActResult> {
    if (action === "list") {
      const open = openLocalTodos(ctx.db);
      return { data: { action, items: open } as unknown as HandData, summary: formatLocalTodoList(open) };
    }
    if (action === "add") {
      const res = addLocalTodo(ctx.db, ctx.text);
      return {
        data: { action, item: res.row, created: res.created } as unknown as HandData,
        summary: res.message,
      };
    }
    const res = completeLocalTodo(ctx.db, ctx.targetId);
    if (!res.ok) throw new PersonalTodoError(res.message);
    return {
      data: { action, item: res.row, closed: true } as unknown as HandData,
      summary: res.message,
    };
  },
  errorCode: () => "personal_todo_failed",
  approvalCard(action, _req, ctx): HandApprovalCard {
    return {
      args: { action, params: ctx.params },
      title: "本机待办改动需要批准",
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
      ...(ctx.targetId === "" ? {} : { id: ctx.targetId }),
      ...(ctx.text === "" ? {} : { text: ctx.text }),
    };
  },
  resultArtifact(action, _req, _ctx, extra: HandResultExtra): unknown {
    const data =
      extra.data !== null && typeof extra.data === "object" ? (extra.data as Record<string, unknown>) : {};
    return { ok: true, tool: PERSONAL_TODO_HAND_NAME, action, data };
  },
  artifactIncludesSummary: false,
};

export interface PersonalTodoHandOptions {
  /** 测试可注入固定时钟。 */
  now?: () => Date;
}

export function createPersonalTodoHand(
  deps: HandDeps,
  _opts: PersonalTodoHandOptions = {},
): { run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome> } {
  return {
    run: (req, overrides) => runHandShell(deps, req, spec, overrides),
  };
}

export function createPersonalTodoTool(
  deps: HandDeps,
  opts: PersonalTodoHandOptions = {},
): ReturnType<typeof createHandTool> {
  const hand = createPersonalTodoHand(deps, opts);
  return createHandTool({
    name: PERSONAL_TODO_HAND_NAME,
    description: PERSONAL_TODO_TOOL_DESCRIPTION,
    parameters: PERSONAL_TODO_TOOL_PARAMETERS,
    run: (req, overrides) => hand.run(req, overrides),
  });
}
