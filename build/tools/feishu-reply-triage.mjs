// 飞书消息分流（feishu-ws 的判定逻辑，单独成文件是为了能测——feishu-ws.mjs 一 import 就挂长连接）。
//
// 判定顺序（动手词必须先于查询词：「帮我安排明天的会」是活，不是查询）：
//   1) 状态词表 → 读账本秒回（replyStatus），沿用 feishu-ws 原有那条，先于一切新分流；
//   2) 动手词 → 建任务（现有路径，一个字不动）；
//   3) 其余普通非命令消息 → 默认直答（2026-12-15 AC1；用户口径「照 muse 做，模型自己判断」：
//      不分长短都先交给同一个直答模型判断是聊、是答还是办事），不再默认建任务。
//      直答模型识别出【要办】时打回建任务（isTaskHandoff），活不丢。
//
// 词表取向：动手词放宽（误判的代价只是多建一个任务），查询词收紧（误判会把活答丢）。
// 词表列举不完中文动词（「调整」「排」都漏判过），漏判靠直答模型的【要办】协议语义兜底：
// 模型识别出是要办的事就以【要办】开头打回（isTaskHandoff），dispatchFeishuText 改走建任务，活不丢。
// 第四轮拍板（2026-12-11）：企微/微信/邮箱/飞书四家都由直答通道自己挂只读查询工具查（一个大脑一套工具），
// 所以数据源词（企微/微信/邮件/邮箱/群消息）归查询侧判 direct；上一版把它们塞进动手词表判 task 是错方向，已还原。
// 动手词仍先于查询词：「发邮件给老板」「帮我发个企微消息」照样判 task。

// 命令先于一切旧分流：认出来的 kind 只走对应 handler，没接线也不退回建任务。
import { parseFeishuCommand } from "./feishu-task-commands.mjs";
import { parseProfileCommand } from "./feishu-profile-commands.mjs";
// 词表/判定与大脑统一消息入口同源（build/dot-core/src/bridge/message-intent.ts），
// 这里只 re-export；旧调用方与测试不变。
import {
  ACTION_RE,
  CORRECTION_NOTICE_TEXT,
  CORRECTION_RE,
  DATA_SOURCE_RE,
  PERSONAL_TODO_RE,
  QUERY_RE,
  SELF_TASK_RE,
  STATEMENT_IMPERATIVE_RE,
  STATEMENT_MAX_CHARS,
  STATEMENT_NOTICE_TEXT,
  STATUS_RE,
  TASK_HANDOFF_PREFIX,
  isDataSourceStatusQuestion,
  isDirectThinkingRequest,
  isReadOnlyDataQuestion,
  looksLikeStatement,
} from "../dot-core/src/bridge/message-intent.ts";
export {
  ACTION_RE,
  CORRECTION_NOTICE_TEXT,
  CORRECTION_RE,
  DATA_SOURCE_RE,
  PERSONAL_TODO_RE,
  QUERY_RE,
  SELF_TASK_RE,
  STATEMENT_IMPERATIVE_RE,
  STATEMENT_MAX_CHARS,
  STATEMENT_NOTICE_TEXT,
  STATUS_RE,
  TASK_HANDOFF_PREFIX,
  isDataSourceStatusQuestion,
  isReadOnlyDataQuestion,
  looksLikeStatement,
};

/**
 * 下午那批权限/触发器/记忆白话命令（2026-12-15）：「保留但不部署」。
 * 默认不接线，这些命令按普通消息走直答；只有显式传 opts.enableSettingsCommands === true
 * （feishu-ws 用 DOT_FEISHU_SETTINGS_COMMANDS=1 打开）才分流到 profile / 设置命令 handler。
 */
export const SETTINGS_COMMAND_KINDS = new Set([
  "triggers",
  "trigger_pause",
  "trigger_resume",
  "trigger_update",
  "trigger_create",
  "trigger_delete",
  "permissions",
  "auto_approve_set",
  "auto_approve_help",
  "sentinel_set",
  "cost",
  "help",
  "data_classes",
  "data_class_set",
]);

/**
 * 「要办」协议标记：
 * 直答模型识别出这句话不是查询、是要动手办的事（改东西/发消息/建日程/整理文件等）时，
 * 回复以【要办】开头（与大脑 message-intent.ts 同源）。
 */
/** 直答模型回的文本以【要办】开头 → 是要办的事，调用方走建任务（intent 用用户原话），不把说明文转给用户。 */
export function isTaskHandoff(reply) {
  return String(reply ?? "").trim().startsWith(TASK_HANDOFF_PREFIX);
}

/**
 * "status"=读账本秒回 / "direct"=直答 / "task"=建任务 / "correction"=纠正语短路。
 * U2 2026-12-15 拍板「都做」后默认开：opts.enableCorrectionShortCircuit 只在显式
 * 传 false 时才关（保留测试与应急关闭的口子）。命中纠正语且不是动作/查询才短路。
 */
export function classifyFeishuText(text, opts = {}) {
  const settingsEnabled = opts.enableSettingsCommands === true;
  const command = parseFeishuCommand(text);
  if (command !== null && (settingsEnabled || !SETTINGS_COMMAND_KINDS.has(command.kind))) return command.kind;
  const t = String(text ?? "").trim();
  if (t === "") return "task";
  // 飞书里说白话改个性化/记住用户信息（2026-12-15）：默认不接线（保留但不部署），
  // 只有显式打开 enableSettingsCommands 才分流；不接线路走普通消息。
  if (settingsEnabled && parseProfileCommand(t) !== null) return "profile";
  if (
    opts.enableCorrectionShortCircuit !== false &&
    CORRECTION_RE.test(t) &&
    !ACTION_RE.test(t) &&
    !QUERY_RE.test(t)
  ) {
    return "correction";
  }
  if (STATUS_RE.test(t) && !PERSONAL_TODO_RE.test(t) && !isDataSourceStatusQuestion(t)) return "status";
  // 「帮我整理一下思路」是聊天/梳理，不是派活；文件、日程类的整理仍走任务。
  if (isDirectThinkingRequest(t)) return "direct";
  // 设备只读查询（查电脑/蓝牙/局域网/手机/小智，即使带「发我」）走直答只读工具，不建任务。
  if (ACTION_RE.test(t)) return isReadOnlyDataQuestion(t) ? "direct" : "task";
  if (QUERY_RE.test(t)) return "direct";
  if (opts.enableCorrectionShortCircuit !== false && looksLikeStatement(t)) return "statement";
  // 普通非命令消息默认走直答（AC1）：由同一个直答模型判断是聊、是答还是办事；
  // 模型识别出要动手办的事会回【要办】开头，由 isTaskHandoff 打回建任务，活不丢。
  return "direct";
}

/**
 * 分流执行。handlers：status() / direct(text)→true|false|{fallback:true}|{failed:true,…} /
 * fallbackNotice(payload) / task(text) / correction()（可选）。
 * 查询失败（false / 抛错 / {failed:true}）只回一句没查到，**绝不自动建任务**：不能一句查询没答成就另起大活。
 * direct 回 { fallback: true } 是【要办】协议：模型识别出用户明确要求办的事，直接建任务，
 * 不回说明文、不说「没查到」（intent 用用户原话），回执由建任务发「好，我去办，办完在这儿说一声」那条。
 * direct 回 { failed: true, failedSources, attemptedSources, todoSources }（D12）时把来源清单
 * 原样交给 fallbackNotice，让它点名「哪些没查成」；老路径回 false 时给空对象（老文案不变）。
 * dispatch 内只把失败通知写在输出文本里：原始故障由通道记日志，不发内部编号或池错误给用户。
 * 返回 { route, fallback }：失败通知的 route 是 direct（没建任务）；模型打回办事的 route 是 task。
 */
export async function dispatchFeishuText(text, handlers, opts = {}) {
  const kind = classifyFeishuText(text, opts);
  if (["cancel", "cancel_ambiguous", "task_status", "approvals"].includes(kind)) {
    const command = parseFeishuCommand(text);
    if (typeof handlers[kind] === "function") {
      await handlers[kind](text, command);
      return { route: kind, fallback: false };
    }
    // 新入口没接线就明说没接，绝不静默退回建任务。
    if (typeof handlers.log === "function") handlers.log("这个入口还没接命令", kind);
    if (typeof handlers.commandNotReady === "function") await handlers.commandNotReady(kind, text);
    return { route: kind, fallback: false, unhandled: true };
  }
  if (kind === "profile") {
    const cmd = parseProfileCommand(text);
    if (typeof handlers.profile === "function") await handlers.profile(text, cmd);
    else if (typeof handlers.commandNotReady === "function") await handlers.commandNotReady(kind, text);
    return { route: "profile", fallback: false };
  }
  // 触发器/权限设置类命令（2026-12-15）：统一交给 handlers.command(kind, text, command)。
  if (SETTINGS_COMMAND_KINDS.has(kind)) {
    const command = parseFeishuCommand(text);
    if (typeof handlers.command === "function") await handlers.command(kind, text, command);
    else if (typeof handlers.commandNotReady === "function") await handlers.commandNotReady(kind, text);
    return { route: kind, fallback: false, ...(typeof handlers.command === "function" ? {} : { unhandled: true }) };
  }
  if (kind === "correction") {
    if (typeof handlers.correction === "function") await handlers.correction();
    return { route: "correction", fallback: false };
  }
  if (kind === "statement") {
    if (typeof handlers.statement === "function") await handlers.statement(text);
    return { route: "statement", fallback: false };
  }
  if (kind === "status") {
    await handlers.status();
    return { route: "status", fallback: false };
  }
  if (kind === "direct") {
    let result = false;
    try {
      result = await handlers.direct(text);
    } catch {
      result = false;
    }
    // 先认【要办】标志（{ fallback: true }）：这是主动打回，不是失败，不发「直答没成」。
    if (result !== null && typeof result === "object" && result.fallback === true) {
      await handlers.task(text);
      return { route: "task", fallback: true };
    }
    // D12：桥的失败响应带了来源清单，交给失败说明点名（仍然不建任务）。
    if (result !== null && typeof result === "object" && result.failed === true) {
      if (typeof handlers.fallbackNotice === "function") {
        await handlers.fallbackNotice({
          failedSources: result.failedSources,
          attemptedSources: result.attemptedSources,
          todoSources: result.todoSources,
        });
      }
      return { route: "direct", fallback: true };
    }
    if (result !== false) return { route: "direct", fallback: false };
    if (typeof handlers.fallbackNotice === "function") await handlers.fallbackNotice({});
    return { route: "direct", fallback: true };
  }
  await handlers.task(text);
  return { route: "task", fallback: false };
}
