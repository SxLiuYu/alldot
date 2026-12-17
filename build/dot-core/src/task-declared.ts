/**
 * src/task-declared.ts —— 任务声明（tasks.declared_json）里跟调度有关的两个开关（2026-12-16 优化）。
 *
 * 任务声明是 JSON 字符串，由派发器 / 触发器建任务时写进来。这里只读不改：
 *   · allowed_tools：任务允许用的工具名（手名 / 内置工具名）。写了就只给这些（工人工具表裁剪 +
 *     手壳再兜一层拒绝），没写或空数组 = 不限制。只读巡检在触发器里声明 ["wecom","email","files"]。
 *   · aux_calls：要不要做附加的模型调用（拆计划、阶段小结、跑偏裁判）。默认 true（旧行为不变）；
 *     false 时工人不调 autoPlan，结算后不压小结、不跑跑偏裁判。
 *
 * 两个字段都是「可选、缺省不改旧行为」，现有任务/触发器不受影响。
 *
 * 2026-12-17 提速：手机定向任务没显式声明 allowed_tools 时，自动只给 phone / phone_task
 * 两只手（工具表与系统提示词一起缩小），避免工人绕去 files / exec / 浏览器。
 */

/** 解析 declared_json；坏 JSON 或缺省一律当空对象。 */
export function parseTaskDeclared(task: { declared_json?: unknown }): Record<string, unknown> {
  const raw = task.declared_json;
  if (typeof raw !== "string" || raw.trim() === "") return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 手机定向任务自动收窄到的两只手（顺序不影响白名单判定）。 */
export const PHONE_ONLY_TOOL_NAMES = ["phone", "phone_task"] as const;

const PHONE_INTENT_RE = /手机|phone_task|\bphone\b|言出|\bmika\b/i;
const PHONE_ACTION_RE =
  /打开|启动|开启|关闭|返回|点击|点一下|点进|滑|滚|输入|打字|截屏|截图|屏幕|界面|应用|\bapp\b|设置|操作|控制|看看|看一下|看下|查看|状态|通知|任务/i;
/** 明确要跨去别的服务/电脑干活时不自动收窄（例如手机截图发飞书、手机照片传到电脑）。 */
const OTHER_SERVICE_RE = /飞书|企微|企业微信|邮件|邮箱|文档|表格|代码|仓库|浏览器|网页|桌面|电脑|日历|日程|待办|笔记|数据库|上传|下载|备份/i;

/** 任务是不是「只在手机上动手」：提手机/言出，有操作意图，且没点名别的服务或电脑。 */
export function isPhoneFocusedTask(task: { intent?: unknown; restated?: unknown }): boolean {
  const intent = typeof task.intent === "string" ? task.intent : "";
  const restated = typeof task.restated === "string" ? task.restated : "";
  const text = `${intent}\n${restated}`.trim();
  if (text === "") return false;
  return PHONE_INTENT_RE.test(text) && PHONE_ACTION_RE.test(text) && !OTHER_SERVICE_RE.test(text);
}

/**
 * 任务实际允许用的工具名：显式 allowed_tools 优先（空数组=不限制）；
 * 没声明时，手机定向任务只给 phone / phone_task；其余返回 null = 不限制。
 */
export function declaredAllowedTools(task: {
  declared_json?: unknown;
  intent?: unknown;
  restated?: unknown;
}): string[] | null {
  const declared = parseTaskDeclared(task);
  if (Object.prototype.hasOwnProperty.call(declared, "allowed_tools")) {
    const raw = declared["allowed_tools"];
    if (!Array.isArray(raw)) return null;
    const names = raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
    return names.length > 0 ? names : null;
  }
  if (isPhoneFocusedTask(task)) return [...PHONE_ONLY_TOOL_NAMES];
  return null;
}

/** 任务要不要做附加的模型调用（拆计划、阶段小结、跑偏裁判）。默认 true。 */
export function declaredAuxCalls(task: { declared_json?: unknown }): boolean {
  return parseTaskDeclared(task)["aux_calls"] !== false;
}

/** declared 里认作工作区的键（files.ts 与 hand.ts 共用这一份，别维护两份）。 */
const DECLARED_WORKSPACE_KEYS = ["workspace", "root", "workdir", "dir"] as const;

/**
 * 从 declared 对象里读工作区。2026-12-16 评估修：hand.ts 原来只认 workspace，
 * 用 root/workdir/dir/paths 声明的任务，脚本摘录与工作区快照都找不到根。
 */
export function declaredWorkspaceOfValue(declared: unknown): string | null {
  if (declared === null || typeof declared !== "object" || Array.isArray(declared)) return null;
  const obj = declared as Record<string, unknown>;
  for (const key of DECLARED_WORKSPACE_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  const paths = obj["paths"];
  if (Array.isArray(paths)) {
    const first = paths.find((p) => typeof p === "string" && p.trim() !== "");
    if (typeof first === "string") return first.trim();
  }
  return null;
}

/** 从任务的 declared_json 读工作区（与 files.ts 的 declaredWorkspaceOf 同一口径）。 */
export function declaredWorkspaceOfTask(task: { declared_json?: unknown }): string | null {
  return declaredWorkspaceOfValue(parseTaskDeclared(task));
}
