/**
 * src/bridge/message-intent.ts —— 统一消息入口的意图词表与判定（与飞书工具侧旧模块同源）。
 *
 * 判定顺序（动手词必须先于查询词：「帮我安排明天的会」是活，不是查询）：
 *   设置/状态命令 → 纠正语/纯告知短路 → 动手词（建任务）→ 查询词（直答）→ 默认直答；
 *   直答模型回【要办】仍建任务。
 */

export const STATUS_RE = /(还没|未完成|没做完|进度|状态|做了什么|干了什么|在干嘛|在做什么)/;
export const ACTION_RE =
  /(建个|建一|建任务|建个任务|发给|发个|发一|发我|发邮件|发消息|发文件|写个|写一|写份|写下|写入|整理|删掉|删了|删除|改个|改一|改成|改下|更新|调整|装个|装一|安装|跑个|跑一|打印|下载|上传|生成|提交|部署|查资料|做个|做一|安排个|安排一|安排下|定个|定一|订个|订一|约个|约一|提醒|加个|加一|订|发|取消|准备|交|催|(?<![什么的有些点看哪])安排|(?<!安)排|(?<!怎么|如何|怎样|为啥|为什么)(?:打开|开一下|关掉|关闭|关一下|开启|播放|暂停|停止|调大|调小|调高|调低|换台|切到|切换到|启动|关机|重启|发消息|打电话|打给|定闹钟|设闹钟)(?!了|吗|没))/;
export const QUERY_RE = /(日程|日历|几号|星期|礼拜|天气|几点|有没有|什么|吗|呢|？|\?|(?:的|有|哪)安排|企微|微信|邮件|邮箱|群消息|待办)/;
export const PERSONAL_TODO_RE = /(待办|todo)/i;
export const DATA_SOURCE_RE = /(企业微信|企微|微信|邮件|邮箱|群消息)/;
/** 设备/肢体词（电脑、手机、小智、蓝牙、局域网…）：问这些状态是查数据，不是查 charlie 任务进度。 */
export const DEVICE_LIMB_RE =
  /(电脑|本机|pc2|手机|小智|esp32|蓝牙|局域网|设备|服务|系统|进程|磁盘|目录|网卡|端口|电量|内存|网络)/i;
/** 只读查询口吻（查/看/列/发我/状态/开着吗/连上没有…）：配合 DEVICE_LIMB_RE 把「把蓝牙列表发我」判成数据查询，不建任务。 */
export const READ_ONLY_DATA_RE =
  /(查一下|查一查|查查|查下|看看|看一下|看下|列一下|列出|有什么|有哪些|有啥|状态|连上没有|连上没|连没连|开着没|开着吗|关着没|在线|离线|在哪|几个|多少|发我|发给我|告诉我|剩多少|什么设备|什么进程|什么区别)/;
export const SELF_TASK_RE = /(任务|charlie|charlie)/i;
export const CORRECTION_RE =
  /(不是我的活|不用你办|跟你无关|跟你说一下|没事了|不用管|^\s*(?:不用|不用了|算了|先这样|别管了|知道了|好的|ok)\s*$)/i;
export const CORRECTION_NOTICE_TEXT = "好，这句我不动。";
export const STATEMENT_NOTICE_TEXT = "收到了。";
export const STATEMENT_MAX_CHARS = 30;
export const STATEMENT_IMPERATIVE_RE =
  /把|给我|帮我|替我|为我|麻烦|请你|请把|要你|让你|之后|然后|顺便|记得|别忘|需要你|你得|你要|#|@|[A-Za-z]:[\\/]|\/\S+\/|\d{4,}/;
export const STATEMENT_FOLLOWUP_RE = /(之后|然后|顺便|你|帮我|给我)/;
export const TASK_HANDOFF_PREFIX = "【要办】";

/**
 * 否定/撤销提醒类句子（「不用提醒了」「别提醒我」「取消提醒」「不用管了」）：
 * 命中时不当动作词建任务。中间不允许跨过并/逗号等连接词，
 * 所以「取消明天的会议并提醒我」不算（既是取消又是新建，仍走任务）。
 */
export const NEGATED_ACTION_RE =
  /(?:不用|不要|别再|先别|取消|停掉|别)(?:再)?([^\s，,。！!？?；;：:并]{0,6}?)(提醒|通知|管)/;

export interface NegatedActionMatch {
  verb: "提醒" | "通知" | "管";
  /** 去掉整段否定短语后的剩余文本（用来判断是否还夹着别的动作词）。 */
  rest: string;
}

export function detectNegatedAction(text: string): NegatedActionMatch | null {
  const m = NEGATED_ACTION_RE.exec(text);
  if (m === null) return null;
  const middle = m[1] ?? "";
  // 连接词之后是新动作（「取消会议然后提醒我」），不是否定提醒本身。
  if (/(?:然后|顺便|同时|另外|还要|还有|再帮|再来)/.test(middle)) return null;
  const matched = m[0];
  const rest = `${text.slice(0, m.index)}${text.slice(m.index + matched.length)}`;
  return { verb: m[2] as NegatedActionMatch["verb"], rest };
}

/** 纯否定句：除了被否定的提醒/通知/管之外没有别的动作词。 */
export function isPureNegatedAction(text: string): boolean {
  const hit = detectNegatedAction(text);
  if (hit === null) return false;
  return !ACTION_RE.test(hit.rest);
}

export function negatedActionNotice(text: string): string {
  const hit = detectNegatedAction(text);
  return hit === null ? CORRECTION_NOTICE_TEXT : `好，这次不${hit.verb}了。`;
}

export function isDataSourceStatusQuestion(text: string): boolean {
  return (DATA_SOURCE_RE.test(text) || DEVICE_LIMB_RE.test(text)) && !SELF_TASK_RE.test(text);
}

/**
 * 只读数据查询（设备/肢体语境）：命中时不按 ACTION_RE 建任务，交给直答和只读查询工具。
 * 只有「设备词 + 查询口吻」同时出现才成立；「关掉电脑蓝牙」「帮我把手机通知清了」这类
 * 写操作没有查询口吻，仍走建任务/审批。
 */
export function isReadOnlyDataQuestion(text: string): boolean {
  return DEVICE_LIMB_RE.test(text) && READ_ONLY_DATA_RE.test(text);
}

export function looksLikeStatement(text: string): boolean {
  if (text.length > STATEMENT_MAX_CHARS) return false;
  if (/[?？]\s*$/.test(text)) return false;
  if (!/了$/.test(text)) return false;
  if (STATEMENT_IMPERATIVE_RE.test(text)) return false;
  if (STATEMENT_FOLLOWUP_RE.test(text)) return false;
  return true;
}

/**
 * 确定性问句（时间/日期/星期/身份）：整句只问一件事、不夹别的查询或动作时走短路直答。
 * 任何夹带（「现在几点，顺便看下日程」「今天几号，查一下手机状态」）都返回 null，照常走直答/工具/任务。
 */
export type DirectQuestionKind = "time" | "date" | "weekday" | "identity";

const DIRECT_PREFIX_RE = /^(?:请问|问一下|问下|我想知道|告诉我|喂)[，,：:\s]*/;
const DIRECT_TRAIL_RE = /(?:吗|呢|啊|呀|嘛|哈|啦|了)?[。.!！?？~～\s]*$/u;
const DIRECT_INNER_CLAUSE_RE = /[，,；;。！!？?]/;

export function detectDirectQuestion(text: string): DirectQuestionKind | null {
  const raw = text.trim();
  if (raw === "" || raw.length > 40) return null;
  // 尾助词可连续（「现在几点了呢？」），循环剥到稳定。
  let trimmed = raw;
  for (;;) {
    const next = trimmed.replace(DIRECT_TRAIL_RE, "");
    if (next === trimmed) break;
    trimmed = next;
  }
  // 先剥前缀再判内部分句：DIRECT_PREFIX_RE 允许前缀后带逗号（「请问，现在几点」），
  // 先判内部分句会把前缀自带的逗号误当成复合句。
  const s = trimmed.replace(DIRECT_PREFIX_RE, "").replace(/\s+/g, "");
  if (s === "" || DIRECT_INNER_CLAUSE_RE.test(s)) return null;
  if (/^(?:你|您)(?:是|叫)(?:谁|什么|啥|哪位|什么名字)$/.test(s)) return "identity";
  if (/^(?:现在|今天)?(?:是)?(?:几点(?:钟)?|什么时间)$/.test(s)) return "time";
  if (/^(?:今天|现在)?(?:是)?(?:几号|几月几号|几月几日|什么日期|日期)$/.test(s)) return "date";
  if (/^(?:今天|现在)?(?:是)?(?:星期几|礼拜几|周几)$/.test(s)) return "weekday";
  return null;
}

/** 「帮我整理一下思路」是聊天/梳理，不是派活；文件、日程类的整理仍走任务。 */
export function isDirectThinkingRequest(text: string): boolean {
  return /整理(?:一下)?(?:思路|想法|头绪|语言|措辞)/.test(text);
}
