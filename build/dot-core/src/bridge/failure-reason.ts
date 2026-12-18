/**
 * src/bridge/failure-reason.ts —— 失败推送「原因」的唯一入口：分类 + 脱敏 + 一句人话。
 *
 * 失败原因只取结构化失败分类加一句事实，不取工人结论自由文本：
 * - 分类覆盖模型不可用 / 模型网关限流 / 工具被拒 / 步数用尽 / 无步骤 / 被中断 / 未知；
 * - 脱敏清洗工作区与临时目录路径、模型池错误 JSON、环境变量名、内部 id；
 * - 工人确认语（「收到。」「好，那就不动。」这类）和空原因不拿来当原因。
 */

export type FailureKind =
  | "model_unavailable"
  | "model_rate_limited"
  | "tool_rejected"
  | "step_limit"
  | "no_steps"
  | "interrupted"
  | "unknown";

export const FAILURE_KIND_LABEL: Record<FailureKind, string> = {
  model_unavailable: "模型不可用",
  model_rate_limited: "模型网关限流",
  tool_rejected: "工具被拒",
  step_limit: "步数用尽",
  no_steps: "无步骤",
  interrupted: "被中断",
  unknown: "原因不明",
};

function asText(value: string | null | undefined): string {
  return typeof value === "string" ? value : "";
}

/** 文本 → 结构化失败分类。纯函数，只按失败事实的关键词判优先级。 */
export function classifyFailureKind(text: string | null | undefined): FailureKind {
  const t = asText(text).trim();
  if (t === "") return "unknown";
  // 限流先于模型不可用：429 也是模型池报错，但用户看到的是「限流」。
  if (/429|rate[_ -]?limit|too many requests|限流|配额用尽|\bquota\b/i.test(t)) return "model_rate_limited";
  if (
    /模型调用失败|模型池回了\s*(?:4\d\d|5\d\d)|模型已在网关中关闭|模型不可用|model_not_found|invalid_api_key|model[_ ]?error|模型报错/i.test(t)
  ) {
    return "model_unavailable";
  }
  if (/已被调度器取消|已被取消|被中断|被停止|killed|interrupted|user-control|worker-crash|取消请求|aborted/i.test(t)) {
    return "interrupted";
  }
  if (
    /工具被拒|工具.*被拒|这一步做不了|权限策略不允许|策略不允许|被拒绝|denied|forbidden|not[_ ]?allowed|human_required|unauthorized|被驳回/i.test(t)
  ) {
    return "tool_rejected";
  }
  if (/到\s*\d+\s*步还没收工|步数.*(?:用尽|上限)|max[_ ]?steps|超过.*步/i.test(t)) return "step_limit";
  if (/一步都没做|no_steps|零步骤|没调工具/i.test(t)) return "no_steps";
  return "unknown";
}

/** 把平衡的 JSON 花括号块（通常含 error/code/message）整段剥掉，截断的双引号脏 JSON 也挡掉。 */
function stripJsonErrorBlocks(input: string): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input[i] !== "{") {
      out += input[i];
      i += 1;
      continue;
    }
    let depth = 0;
    let inStr = false;
    let esc = false;
    let j = i;
    let closed = false;
    for (; j < input.length; j += 1) {
      const ch = input[j]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closed = true;
          break;
        }
      }
    }
    const block = input.slice(i, closed ? j + 1 : input.length);
    if (/"error"\s*:|"code"\s*:|"message"\s*:/.test(block)) {
      // 截断的 JSON 错误块（没闭合）一直剥到结尾，别把半个对象留在原因里。
      i = closed ? j + 1 : input.length;
      out += " ";
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

/** 失败原因脱敏：路径、模型池错误 JSON、环境变量名、内部 id 统一清洗。 */
export function redactFailureText(text: string): string {
  let s = asText(text);
  s = stripJsonErrorBlocks(s);
  // 剥掉残留在 JSON 之外的 "key": "value" 碎片与裸错误码。
  s = s.replace(/"[A-Za-z0-9_]+"\s*:\s*(?:"(?:\\.|[^"])*"|[^,}\s]+)/g, " ");
  s = s.replace(/\b(?:model_not_found|rate_limit\w*|insufficient_quota|invalid_api_key|context_length_exceeded)\b/gi, " ");
  // 环境变量名：全大写带下划线的标识符。
  s = s.replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, "环境变量");
  // 内部 id：task_ / step_ / apv_ / run_ / ms_ / spend_ / subj_ / call_ / child_。
  s = s.replace(/\b(?:task|step|apv|run|ms|spend|subj|call|child)_[A-Za-z0-9_]+\b/g, "内部编号");
  // 绝对路径（Windows 盘符、UNC、常见 POSIX 根目录）整段替换成占位。
  s = s.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+\\)[^\s"'，。；、（）()【】\r\n]*/g, "<路径>");
  s = s.replace(/(?:\/(?:Users|home|tmp|private|var|opt|mnt)\/)[^\s"'，。；、（）()【】\r\n]*/g, "<路径>");
  return tidyText(s);
}

function tidyText(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s+([，。；：、）)])/g, "$1")
    .replace(/：\s*：/g, "：")
    .replace(/^[：:，,；;\s]+/g, "")
    .replace(/\s*[：:]\s*$/g, "")
    .trim();
}

const FAILURE_WORD_RE = /失败|错误|异常|超时|拒绝|不可用|没权限|不存在|不能|无法|做不了|取消|中断|没做成|error|failed/i;

/** 短确认话（收到 / 好的 / 好，那就不动 / 好的，记下了）：本身不是失败事实，也不该戴失败帽子。 */
export function looksLikeShortConfirmation(text: string): boolean {
  const t = asText(text).trim();
  if (t === "") return false;
  const bare = t.replace(/[\s。.!！，,~～…]+$/u, "");
  if (bare.length === 0 || bare.length > 24) return false;
  if (FAILURE_WORD_RE.test(bare)) return false;
  return /^(?:收到|好的?|嗯+|明白|知道了?|记下了|行|可以|ok|没问题|那就不动)(?:[，,。.!！\s].*)?$/iu.test(bare);
}

/** 整句就是一句确认/应答（可长可短），没有失败事实关键词：不能当失败原因。 */
function looksLikeConfirmationOnly(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (FAILURE_WORD_RE.test(t)) return false;
  return /^(?:收到|好的?|嗯+|明白|知道了?|记下了|行|可以|ok|没问题|那就不动)/iu.test(t);
}

/** 把 settle 写在最前面的任务原文（可能按 80 字截断过）连冒号剥掉，避免原因里重复任务原文。 */
function stripIntentPrefix(reason: string, intent: string): string {
  const trimmedIntent = intent.trim();
  if (trimmedIntent === "") return reason;
  const prefixes: string[] = [trimmedIntent];
  if (trimmedIntent.length > 80) prefixes.push(`${trimmedIntent.slice(0, 80)}…`);
  const flat = trimmedIntent.replace(/\s+/g, " ");
  if (flat !== trimmedIntent) {
    prefixes.push(flat);
    if (flat.length > 80) prefixes.push(`${flat.slice(0, 80)}…`);
  }
  prefixes.sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (!reason.startsWith(prefix)) continue;
    const rest = reason.slice(prefix.length);
    const colon = /^\s*[:：]\s*/u.exec(rest);
    if (colon !== null) return rest.slice(colon[0].length);
    return reason; // 没有冒号：不是「原文：原因」的形状，整句原样用
  }
  return reason;
}

/**
 * 拼失败原因（不含「原因：」前缀）。返回空串表示只剥出了任务原文、没有可写的原因，
 * 调用方应省掉原因行；返回「原因不明」表示没有可用的结构化事实。
 */
export function formatFailureReason(
  stateReason: string | null | undefined,
  intent = "",
): string {
  const raw = asText(stateReason).trim();
  if (raw === "") return "原因不明";
  const reason = stripIntentPrefix(raw, intent).trim();
  if (reason === "") return "";
  if (looksLikeConfirmationOnly(reason)) return "原因不明";

  const kind = classifyFailureKind(reason);
  const sanitized = redactFailureText(reason);
  const label = FAILURE_KIND_LABEL[kind];

  if (kind === "model_unavailable" || kind === "model_rate_limited") {
    const status = /模型池回了\s*(\d{3})/.exec(reason);
    const fact = status !== null ? `模型池回了 ${status[1]}` : sanitized;
    if (fact === "") return label;
    return fact.startsWith(label) ? fact : `${label}：${fact}`;
  }
  if (kind === "step_limit") {
    const m = /到\s*(\d+)\s*步还没收工/.exec(reason);
    const fact = m !== null ? `到 ${m[1]} 步还没收工` : sanitized;
    if (fact === "") return label;
    return fact.startsWith(label) ? fact : `${label}：${fact}`;
  }
  if (kind === "no_steps") {
    // settle 的 no_steps 事实句本身已经结构清楚，原样保留（现有推送文案不变）。
    if (/一步都没做|no_steps/.test(sanitized)) return sanitized;
    if (sanitized === "") return label;
    return sanitized.startsWith(label) ? sanitized : `${label}：${sanitized}`;
  }
  if (kind === "tool_rejected" || kind === "interrupted") {
    if (sanitized === "") return label;
    return sanitized.startsWith(label) ? sanitized : `${label}：${sanitized}`;
  }
  return sanitized === "" ? "原因不明" : sanitized;
}
