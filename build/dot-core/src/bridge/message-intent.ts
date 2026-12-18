/**
 * src/bridge/message-intent.ts —— 统一消息入口的意图词表与判定（与飞书工具侧旧模块同源）。
 *
 * 判定顺序（动手词必须先于查询词：「帮我安排明天的会」是活，不是查询）：
 *   设置/状态命令 → 纠正语/纯告知短路 → 动手词（建任务）→ 查询词（直答）→ 默认直答；
 *   直答模型回【要办】仍建任务。
 */

export const STATUS_RE = /(还没|未完成|没做完|进度|状态|做了什么|干了什么|在干嘛|在做什么)/;
export const ACTION_RE =
  /(建个|建一|建任务|建个任务|发给|发个|发一|发我|发邮件|发消息|发文件|写个|写一|写份|写下|写入|整理|删掉|删了|删除|改个|改一|改成|改下|更新|调整|装个|装一|安装|跑个|跑一|打印|下载|上传|生成|提交|部署|查资料|做个|做一|安排个|安排一|安排下|定个|定一|订个|订一|约个|约一|提醒|加个|加一|订|发|取消|准备|交|催|(?<![什么的有些点看哪])安排|(?<!安)排)/;
export const QUERY_RE = /(日程|日历|几号|星期|礼拜|天气|几点|有没有|什么|吗|呢|？|\?|(?:的|有|哪)安排|企微|微信|邮件|邮箱|群消息|待办)/;
export const PERSONAL_TODO_RE = /(待办|todo)/i;
export const DATA_SOURCE_RE = /(企业微信|企微|微信|邮件|邮箱|群消息)/;
export const SELF_TASK_RE = /(任务|alldot)/i;
export const CORRECTION_RE =
  /(不是我的活|不用你办|跟你无关|跟你说一下|没事了|不用管|^\s*(?:不用|不用了|算了|先这样|别管了|知道了|好的|ok)\s*$)/i;
export const CORRECTION_NOTICE_TEXT = "好，这句我不动。";
export const STATEMENT_NOTICE_TEXT = "收到了。";
export const STATEMENT_MAX_CHARS = 30;
export const STATEMENT_IMPERATIVE_RE =
  /把|给我|帮我|替我|为我|麻烦|请你|请把|要你|让你|之后|然后|顺便|记得|别忘|需要你|你得|你要|#|@|[A-Za-z]:[\\/]|\/\S+\/|\d{4,}/;
export const STATEMENT_FOLLOWUP_RE = /(之后|然后|顺便|你|帮我|给我)/;
export const TASK_HANDOFF_PREFIX = "【要办】";

export function isDataSourceStatusQuestion(text: string): boolean {
  return DATA_SOURCE_RE.test(text) && !SELF_TASK_RE.test(text);
}

export function looksLikeStatement(text: string): boolean {
  if (text.length > STATEMENT_MAX_CHARS) return false;
  if (/[?？]\s*$/.test(text)) return false;
  if (!/了$/.test(text)) return false;
  if (STATEMENT_IMPERATIVE_RE.test(text)) return false;
  if (STATEMENT_FOLLOWUP_RE.test(text)) return false;
  return true;
}

/** 「帮我整理一下思路」是聊天/梳理，不是派活；文件、日程类的整理仍走任务。 */
export function isDirectThinkingRequest(text: string): boolean {
  return /整理(?:一下)?(?:思路|想法|头绪|语言|措辞)/.test(text);
}
