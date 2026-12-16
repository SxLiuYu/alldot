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

/** 先拦「问 alldot 自己状态」的消息：直接读账本秒回，不建任务、不花模型 token。 */
export const STATUS_RE = /(还没|未完成|没做完|进度|状态|做了什么|干了什么|在干嘛|在做什么)/;

/** 动手词：命中一律走建任务。2026-12-15：把泛词「帮我」移出词表——「帮我看看邮箱」这类只读请求被它误判成任务；真正的动作靠后面的动词（删/发/订/写/安排）或直答模型回【要办】兜底。裸动词（订/发/取消/准备/交/催）2026-12-11 返工补上：覆盖「明天发周报给老板」这种日期在前、动词在后的语序；代价是「发现/发生」会被误伤成活，方向是多建任务，可接受。「安排」只收动词用法（前一个字不是 什/么/的/有/些/点/看/哪）：「明天有什么安排」是查询，不许误伤成活。「调整/排」第三轮顺手补：「下午把日程调整下」「明天日程排一下」上一轮漏判成直答；排带 (?<!安) 护栏，不然「有什么安排」里的排会把查询打成活。词表列举不完中文动词，漏判靠直答模型的【要办】协议兜底（isTaskHandoff）。 */
export const ACTION_RE =
  /(建个|建一|建任务|建个任务|发给|发个|发一|发我|发邮件|发消息|发文件|写个|写一|写份|写下|写入|整理|删掉|删了|删除|改个|改一|改成|改下|更新|调整|装个|装一|安装|跑个|跑一|打印|下载|上传|生成|提交|部署|查资料|做个|做一|安排个|安排一|安排下|定个|定一|订个|订一|约个|约一|提醒|加个|加一|订|发|取消|准备|交|催|(?<![什么的有些点看哪])安排|(?<!安)排)/;

/** 查询词：命中走直答（不分长短，模型自己判断）。日期词（今天/明天/后天）2026-12-11 返工拿掉：带日期的动手指令太多（「安排明天的会」），一收就把活答丢；天气/几点/几号靠上下文和模型常识答，日程靠 query_schedule 工具。问安排走问句形态（什么/吗/呢/？）或名词形态（的/有/哪 + 安排）。数据源词（企微/微信/邮件/邮箱/群消息）归这一侧：直答通道挂着 query_wecom/query_email/query_wechat/query_feishu_im，「企微有什么新消息」「查下邮箱」直答自己查，不回落建任务（第四轮拍板：两套人马别混）。 */
export const QUERY_RE = /(日程|日历|几号|星期|礼拜|天气|几点|有没有|什么|吗|呢|？|\?|(?:的|有|哪)安排|企微|微信|邮件|邮箱|群消息|待办)/;

/** 个人待办不能走 replyStatus：那条读的是 alldot 自己的执行任务，答不了用户个人待办。 */
export const PERSONAL_TODO_RE = /(待办|todo)/i;

/**
 * 数据源词（2026-12-15 09:00 真机：「企业微信解密还没做完吗」被 STATUS_RE 的「还没」截成查账本状态，
 * 答成「现在没有没做完的事」）。问企微/微信/邮箱/群消息的消息，只要没提「任务/alldot」这类指向自己的词，
 * 就不走 replyStatus，照常进动作/查询分流——直答通道自己挂着各数据源的只读查询工具。
 */
export const DATA_SOURCE_RE = /(企业微信|企微|微信|邮件|邮箱|群消息)/;
export const SELF_TASK_RE = /(任务|alldot)/i;
export function isDataSourceStatusQuestion(text) {
  return DATA_SOURCE_RE.test(text) && !SELF_TASK_RE.test(text);
}

/**
 * 纠正语短路（D2，U2 2026-12-15 用户拍板「都做」后默认开）：
 * 长说法（句子里含纠正短语）整句命中；短应答（不用/算了/先这样/知道了/好的/ok）
 * 只在整条消息就这几个字时才算——2026-12-14 22:16 真机：用户回「不用」两个字
 * 被兜底建了任务、模型还 404，第二天又推「没做成：不用」。开关本身保留
 * （opts.enableCorrectionShortCircuit），默认开的出处见 feishu-ws.mjs。
 */
export const CORRECTION_RE =
  /(不是我的活|不用你办|跟你无关|跟你说一下|没事了|不用管|^\s*(?:不用|不用了|算了|先这样|别管了|知道了|好的|ok)\s*$)/i;

/** 纠正语短路命中时的回执。 */
export const CORRECTION_NOTICE_TEXT = "好，这句我不动。";

/** 陈述句只回「收到」的上限：超过这个长度多半带着要办的事，仍建任务。 */
export const STATEMENT_MAX_CHARS = 30;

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
 * 陈述句短路（2026-12-15 08:12 真机）：用户说「模型我改了」，没有动作词也没有查询词，
 * 被兜底建了任务——工人跑去练习目录翻了 21 步、8.8 万 token，回「没找到模型配置」。
 * 用户只是在告知，不是在派活。判定取保守：短句、不是问句、没有动作词、没有查询词。
 * 带路径/编号/「把」「帮我」这类祈使信号的仍建任务，宁可多建不可把活答丢。
 */
export const STATEMENT_IMPERATIVE_RE =
  /把|给我|帮我|替我|为我|麻烦|请你|请把|要你|让你|之后|然后|顺便|记得|别忘|需要你|你得|你要|#|@|[A-Za-z]:[\\/]|\/\S+\/|\d{4,}/;
export const STATEMENT_NOTICE_TEXT = "收到了。";

/**
 * 「要办」协议标记（REPLY_SYSTEM_PROMPT 第 5 条）：直答模型识别出这句话不是查询、
 * 是要动手办的事（改东西/发消息/建日程/整理文件等）时，回复以【要办】开头。
 * 词表列举不完中文动词，漏判（「下午把日程调整下」被判直答）靠这个语义兜底：漏判 → 模型识别 → 打回建任务。
 */
export const TASK_HANDOFF_PREFIX = "【要办】";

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
  if (/整理(?:一下)?(?:思路|想法|头绪|语言|措辞)/.test(t)) return "direct";
  if (ACTION_RE.test(t)) return "task";
  if (QUERY_RE.test(t)) return "direct";
  if (opts.enableCorrectionShortCircuit !== false && looksLikeStatement(t)) return "statement";
  // 普通非命令消息默认走直答（AC1）：由同一个直答模型判断是聊、是答还是办事；
  // 模型识别出要动手办的事会回【要办】开头，由 isTaskHandoff 打回建任务，活不丢。
  return "direct";
}

/**
 * 告知句式：以「了」收尾的状态变化（模型我改了 / 网已经修好了 / 我到公司了 / 文件搞定了）。
 * 不枚举动词：动词枚举总有漏（「到了」对不上「我到公司了」），而「了」收尾是中文告知句的通式。
 */
const STATEMENT_RE = /了$/;
/** 告知句里仍然像派活的：「改了你重跑」有后续要求，不算纯告知。 */
const STATEMENT_FOLLOWUP_RE = /(之后|然后|顺便|你|帮我|给我)/;

/** 陈述句（纯告知）：短、不是问句、是告知句式、不带指派/路径/编号信号。 */
export function looksLikeStatement(text) {
  if (text.length > STATEMENT_MAX_CHARS) return false;
  if (/[?？]\s*$/.test(text)) return false;
  if (!STATEMENT_RE.test(text)) return false;
  if (STATEMENT_IMPERATIVE_RE.test(text)) return false;
  if (STATEMENT_FOLLOWUP_RE.test(text)) return false;
  return true;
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
