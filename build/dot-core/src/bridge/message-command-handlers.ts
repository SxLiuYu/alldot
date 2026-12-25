/**
 * src/bridge/message-command-handlers.ts —— 统一消息入口里设置/个性化白话命令的处理与文案。
 *
 * 只做「命令 → 内部路由调用 → 中文回复」，不建任务、不调模型。
 */

import {
  listOpenApprovals,
  readTaskView,
  renderProgressCard,
  type LedgerDb,
} from "../ledger/index.ts";
import type { FeishuCommand, LocalTodoCommand, ProfileCommand } from "./message-commands.ts";
import {
  MAX_LOCAL_TODO_CHARS,
  addLocalTodo,
  completeLocalTodo,
  formatLocalTodoList,
  openLocalTodos,
} from "../hands/personal-todo-ops.ts";
import {
  CATEGORY_LABEL,
  DATA_CLASS_LABEL,
  DATA_CLASS_MODE,
  SETTINGS_HELP_TEXT,
  briefIntent,
  cleanOutgoingText,
  everyMinutesText,
  formatCostSummary,
  formatDataClasses,
  formatPermissions,
  formatTriggerList,
  serviceLabel,
  stateLabel,
} from "./message-format.ts";
import {
  findTaskByShort,
  listCancelCandidates,
  type ShortTaskRow,
} from "./message-tasks.ts";
import type { InternalInvoke } from "./message-entry-types.ts";
import { shortTaskId } from "./push.ts";

export interface CommandHandlerDeps {
  db: () => LedgerDb;
  invoke: InternalInvoke;
  log: (line: string) => void;
}

function bodyRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

async function handleCancelAmbiguous(
  deps: CommandHandlerDeps,
  cmd: Extract<FeishuCommand, { kind: "cancel_ambiguous" }>,
): Promise<string> {
  if (cmd.stopAll === true) return await stopAllActiveTasks(deps);
  try {
    const rows = deps
      .db()
      .prepare(
        "SELECT id, state, intent, parent_id FROM tasks WHERE parent_id IS NULL AND state IN ('queued','running','awaiting_approval','paused') ORDER BY updated_at DESC LIMIT 10",
      )
      .all() as unknown as ShortTaskRow[];
    return listCancelCandidates(rows);
  } catch {
    return "账本读不了，稍后再试";
  }
}

async function stopAllActiveTasks(deps: CommandHandlerDeps): Promise<string> {
  let rows: Array<{ id?: unknown }> = [];
  try {
    rows = deps
      .db()
      .prepare(
        "SELECT id FROM tasks WHERE parent_id IS NULL AND state IN ('queued','running','awaiting_approval','paused') ORDER BY updated_at DESC LIMIT 50",
      )
      .all() as unknown as Array<{ id?: unknown }>;
  } catch {
    return "账本读不了，稍后再试";
  }
  const ids = rows.map((r) => String(r.id ?? "")).filter((id) => id !== "");
  if (ids.length === 0) return "现在没有正在跑的任务。";
  const stopped: string[] = [];
  for (const id of ids) {
    const r = await deps.invoke({ method: "POST", path: `/tasks/${encodeURIComponent(id)}/cancel`, body: { reason: "user_stop" } });
    if (r.status === 200) stopped.push(id);
  }
  if (stopped.length === 0) return "没停成：任务状态刚变了，稍后再试。";
  const tags = stopped.slice(0, 6).map((id) => `#${shortTaskId(id)}`).join("、");
  const more = stopped.length > 6 ? ` 等 ${stopped.length} 件` : "";
  return `已叫停 ${stopped.length} 件任务（${tags}${more}）；当前这一步跑完就停，子任务和待批单也一并撤掉。`;
}

export async function handleLocalTodoCommand(
  deps: CommandHandlerDeps,
  cmd: LocalTodoCommand,
): Promise<string> {
  try {
    const db = deps.db();
    if (cmd.kind === "todo_list") return formatLocalTodoList(openLocalTodos(db));
    if (cmd.kind === "todo_add") {
      if (cmd.text.length > MAX_LOCAL_TODO_CHARS) return `待办内容最多 ${MAX_LOCAL_TODO_CHARS} 字`;
      return addLocalTodo(db, cmd.text).message;
    }
    return completeLocalTodo(db, cmd.key).message;
  } catch (err) {
    deps.log(`本机待办命令失败：${String(err).slice(0, 120)}`);
    return "本机待办读写失败，稍后再试。";
  }
}

export async function handleUnifiedCommand(
  deps: CommandHandlerDeps,
  cmd: FeishuCommand,
): Promise<string> {
  if (cmd.kind === "todo_list" || cmd.kind === "todo_add" || cmd.kind === "todo_done") {
    return handleLocalTodoCommand(deps, cmd);
  }
  return handleFeishuCommand(deps, cmd);
}

export async function handleFeishuCommand(
  deps: CommandHandlerDeps,
  cmd: FeishuCommand,
): Promise<string> {
  const { invoke, log } = deps;
  switch (cmd.kind) {
    case "triggers": {
      const r = await invoke({ method: "GET", path: "/triggers" });
      if (r.status !== 200 || r.body.ok !== true) {
        log(`读触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "触发器读不了，稍后再试。";
      }
      return formatTriggerList(r.body);
    }
    case "trigger_pause":
    case "trigger_resume": {
      const wantEnabled = cmd.kind === "trigger_resume";
      const target = String(cmd.target ?? "").trim();
      if (target === "") {
        return `要${wantEnabled ? "恢复" : "暂停"}哪个触发器？先说「触发器」看列表，再说「${wantEnabled ? "恢复" : "暂停"}触发器 序号或名字」。`;
      }
      const r = await invoke({
        method: "POST",
        path: `/triggers/${encodeURIComponent(target)}/state`,
        body: { enabled: wantEnabled },
      });
      if (r.status === 200 && r.body.ok === true) {
        const trig = bodyRecord(r.body.trigger);
        const name = String(trig.name ?? target);
        if (r.body.changed === false) return `${name} 本来就是${wantEnabled ? "开着" : "暂停"}的。`;
        return `${name} 已${wantEnabled ? "恢复" : "暂停"}。`;
      }
      const list = Array.isArray(r.body.triggers) ? (r.body.triggers as Array<Record<string, unknown>>) : [];
      if (r.status === 404) {
        const names = list
          .slice(0, 10)
          .map((t) => `${String(t.index)}. ${String(t.name)}`)
          .join("、");
        return `没找到触发器「${target}」${names === "" ? "" : `。现有：${names}`}`;
      }
      if (r.status === 409) {
        const names = list.map((t) => `${String(t.index)}. ${String(t.name)}`).join("、");
        return `「${target}」对上了多个触发器：${names}。请说序号或全名。`;
      }
      log(`改触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没改成，稍后再试。";
    }
    case "permissions": {
      const r = await invoke({ method: "GET", path: "/permissions" });
      if (r.status !== 200 || r.body.ok !== true) {
        log(`读权限失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "权限读不了，稍后再试。";
      }
      return formatPermissions(r.body);
    }
    case "auto_approve_help":
      return "要开到几档？回「自动同意调到 4」（1~4，数字越大自动办的越多；0 是每件事都问你）。";
    case "auto_approve_set": {
      const tier = Number(cmd.tier);
      const r = await invoke({ method: "POST", path: "/settings", body: { auto_approve_max_tier: tier } });
      if (r.status === 200 && r.body.ok === true) {
        return tier === 0
          ? "好，自动同意已关：以后每件事都要你点头。"
          : `好，自动同意开到 ${tier} 档：${tier} 档及以下直接办，5 档身份/钱和 6 档危险还是会问你。`;
      }
      log(`改自动同意失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没改成，稍后再试。";
    }
    case "trigger_update": {
      const target = String(cmd.target ?? "").trim();
      if (target === "") return "要改哪个触发器？先说「触发器」看列表，再说「把触发器 名字 改成每 60 分钟」。";
      const r = await invoke({
        method: "POST",
        path: "/triggers",
        body: { key: target, every_minutes: Number(cmd.everyMinutes) },
      });
      if (r.status === 200 && r.body.ok === true) {
        const trig = bodyRecord(r.body.trigger);
        return `好，${String(trig.name ?? target)} 改成每 ${everyMinutesText(trig.every_minutes).replace(/^每 /, "")} 了。`;
      }
      if ((r.status === 404 || r.status === 409) && typeof r.body.message === "string") {
        return r.body.message.slice(0, 160);
      }
      log(`改触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没改成，稍后再试。";
    }
    case "trigger_create": {
      const r = await invoke({
        method: "POST",
        path: "/triggers",
        body: {
          name: String(cmd.name ?? "").trim(),
          every_minutes: Number(cmd.everyMinutes),
          task_template: String(cmd.taskTemplate ?? "").trim(),
          enabled: true,
        },
      });
      if ((r.status === 200 || r.status === 201) && r.body.ok === true) {
        const trig = bodyRecord(r.body.trigger);
        return `好，建了触发器「${String(trig.name ?? cmd.name)}」，每 ${everyMinutesText(trig.every_minutes).replace(/^每 /, "")} 跑一次。`;
      }
      if (r.status === 400 && typeof r.body.message === "string") return r.body.message.slice(0, 140);
      log(`建触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没建成，稍后再试。";
    }
    case "trigger_delete": {
      const target = String(cmd.target ?? "").trim();
      if (target === "") return "要删哪个触发器？先说「触发器」看列表，再说「删掉触发器 名字」。";
      const r = await invoke({ method: "DELETE", path: `/triggers/${encodeURIComponent(target)}` });
      if (r.status === 200 && r.body.ok === true) {
        const deleted = bodyRecord(r.body.deleted);
        return `删了触发器「${String(deleted.name ?? target)}」。`;
      }
      if ((r.status === 404 || r.status === 409) && typeof r.body.message === "string") {
        return r.body.message.slice(0, 160);
      }
      log(`删触发器失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没删成，稍后再试。";
    }
    case "cost": {
      const days = Math.max(1, Math.min(90, Number(cmd.days) || 7));
      const r = await invoke({ method: "GET", path: `/cost/summary?days=${days}` });
      if (r.status !== 200 || r.body.ok !== true) {
        log(`查成本失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "成本暂时查不了，稍后再试。";
      }
      return formatCostSummary(r.body);
    }
    case "help":
      return SETTINGS_HELP_TEXT;
    case "data_classes": {
      const r = await invoke({ method: "GET", path: "/data-classes" });
      if (r.status !== 200 || r.body.ok !== true) {
        log(`读数据开关失败 status=${r.status} error=${String(r.body.error ?? "")}`);
        return "数据开关读不了，稍后再试。";
      }
      return formatDataClasses(r.body);
    }
    case "data_class_set": {
      const cls = String(cmd.cls ?? "");
      const mode = String(cmd.mode ?? "");
      if (!cls || !mode) return "没听明白要改哪个数据开关。";
      const r = await invoke({ method: "POST", path: "/data-classes", body: { data_classes: { [cls]: mode } } });
      if (r.status === 200 && r.body.ok === true) {
        return `好，${DATA_CLASS_LABEL[cls] ?? cls}改成「${DATA_CLASS_MODE[mode] ?? mode}」了。`;
      }
      log(`改数据开关失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没改成，稍后再试。";
    }
    case "sentinel_set": {
      const service = String(cmd.service ?? "");
      const category = String(cmd.category ?? "");
      if (service === "" || !["read", "write", "exec"].includes(category)) return "没听明白要改哪个权限。";
      const r = await invoke({
        method: "POST",
        path: "/permissions/sentinel",
        body: { service, [category]: cmd.allowed === true },
      });
      if (r.status === 200 && r.body.ok === true) {
        return `好，已${cmd.allowed === true ? "允许" : "禁止"}「${serviceLabel(service)}」${CATEGORY_LABEL[category]}操作。`;
      }
      if (r.status === 400 && typeof r.body.message === "string") return r.body.message.slice(0, 140);
      log(`改工具权限失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "没改成，稍后再试。";
    }
    case "cancel": {
      let found: ReturnType<typeof findTaskByShort>;
      try {
        found = findTaskByShort(deps.db(), cmd.shortId);
      } catch {
        return "账本读不了，稍后再试";
      }
      if (!found.ok) return found.message;
      const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
      const r = await invoke({
        method: "POST",
        path: `/tasks/${encodeURIComponent(found.taskId)}/cancel`,
        body: { reason: "feishu_cancelled" },
      });
      if (r.status === 200) {
        const children = Number(r.body.child_count) || 0;
        return `已叫停 ${tag}（${briefIntent(found.row.intent)}）。当前这一步跑完就停；子任务 ${children} 个已一并停。`;
      }
      if (r.status === 409) {
        let st = r.body.state;
        if (st === undefined) {
          try {
            const row = deps.db().prepare("SELECT state FROM tasks WHERE id = ?").get(found.taskId) as
              | { state?: string }
              | undefined;
            st = row?.state;
          } catch {
            // 读不到就按未知
          }
        }
        return `${tag} 已经是 ${stateLabel(st)}，不用取消`;
      }
      if (r.status === 404) return "没这个任务号";
      return "没取消成：网关没响应，稍后再试";
    }
    case "cancel_ambiguous":
      return await handleCancelAmbiguous(deps, cmd);
    case "task_status": {
      let found: ReturnType<typeof findTaskByShort>;
      try {
        found = findTaskByShort(deps.db(), cmd.shortId);
      } catch {
        return "账本读不了，稍后再试";
      }
      if (!found.ok) return found.message;
      try {
        const view = readTaskView(deps.db(), found.taskId);
        const tag = `#${shortTaskId(found.taskId)}${found.isChild ? "（子任务）" : ""}`;
        const card = renderProgressCard(view);
        return cleanOutgoingText(`${tag} ${view.stateLabel}\n${card}`);
      } catch (err) {
        if ((err as { code?: string })?.code === "task_not_found") return `没找到 #${cmd.shortId}`;
        return "账本读不了，稍后再试";
      }
    }
    case "approvals": {
      try {
        const approvals = listOpenApprovals(deps.db());
        if (approvals.length === 0) return "现在没有要批的";
        const lines = approvals
          .slice(0, 10)
          .map((a) => `· ${String(a.title ?? "待批")}（${String(a.status)}）`)
          .join("\n");
        return `现在有 ${approvals.length} 张要批的：\n${lines}`;
      } catch {
        return "账本读不了，稍后再试";
      }
    }
    default:
      return "这个设置命令我还没学会。";
  }
}

export async function handleProfileCommand(
  deps: CommandHandlerDeps,
  cmd: ProfileCommand,
  channel: string,
): Promise<string> {
  const { invoke, log } = deps;
  if (cmd.kind === "memory_list" || cmd.kind === "memory_forget") {
    const r = await invoke({ method: "GET", path: "/memory?kinds=profile,user&limit=100" });
    if (r.status !== 200 || r.body.ok !== true) {
      log(`读记忆失败 status=${r.status} error=${String(r.body.error ?? "")}`);
      return "记忆读不了，稍后再试。";
    }
    const list = (Array.isArray(r.body.memories) ? (r.body.memories as Array<Record<string, unknown>>) : []).filter(
      (e) => e && typeof e === "object" && (e.status ?? "active") === "active" && typeof e.id === "string",
    );
    const lineOf = (e: Record<string, unknown>, i: number): string =>
      `${i + 1}. ${String(e.content ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
    if (cmd.kind === "memory_list") {
      if (list.length === 0) return "我还没记下关于你的长期信息。想让我记就说「记住…」或「以后叫我…」。";
      const shown = list.slice(0, 15).map(lineOf).join("\n");
      const more = list.length > 15 ? `\n…还有 ${list.length - 15} 条` : "";
      return `我记着这些关于你的：\n${shown}${more}\n不想留哪条就说「忘掉 内容里的一段」。`;
    }
    let matches: Array<Record<string, unknown>> = [];
    if (typeof cmd.index === "number" && Number.isInteger(cmd.index) && cmd.index >= 1) {
      matches = list[cmd.index - 1] === undefined ? [] : [list[cmd.index - 1]!];
    } else {
      const query = String(cmd.query ?? "").trim().toLowerCase();
      if (query === "") return "要忘掉哪条？先回「你记得我什么」看看，再说「忘掉 内容里的一段」。";
      matches = list.filter((e) => String(e.content ?? "").toLowerCase().includes(query));
    }
    if (matches.length === 0) {
      return cmd.query ? `没找到和「${String(cmd.query).slice(0, 30)}」有关的记忆。` : "没找到这条记忆。";
    }
    if (matches.length > 1) {
      const shown = matches.slice(0, 8).map(lineOf).join("\n");
      return `找到 ${matches.length} 条相关的，说得再具体点：\n${shown}`;
    }
    const target = matches[0]!;
    const del = await invoke({ method: "DELETE", path: `/memory/${encodeURIComponent(String(target.id))}` });
    if (del.status === 200 && del.body.ok === true) {
      log(`忘掉一条记忆 id=${String(target.id)}`);
      return `好，忘掉了这条：${String(target.content ?? "").replace(/\s+/g, " ").slice(0, 60)}`;
    }
    log(`删记忆失败 status=${del.status} error=${String(del.body.error ?? "")}`);
    return "没删掉，稍后再试。";
  }
  if (cmd.kind === "memory") {
    const r = await invoke({
      method: "POST",
      path: "/memory",
      body: { kind: "profile", content: cmd.content, source: channel === "" ? "feishu" : channel },
    });
    if (r.status === 200 && r.body.ok === true) return cmd.notice;
    log(`记住用户信息失败 status=${r.status} error=${String(r.body.error ?? "")}`);
    return "没记上，稍后再跟我说一遍。";
  }
  const r = await invoke({ method: "POST", path: "/profile", body: cmd.patch });
  if (r.status === 200 && r.body.ok === true) return cmd.notice;
  log(`改个性化失败 status=${r.status} error=${String(r.body.error ?? "")}`);
  return "没改成，稍后再试一次。";
}
