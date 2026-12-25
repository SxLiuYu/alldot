/**
 * src/hands/hand-tool.ts —— 把电脑手 / 浏览器手包成 allbot 认识的插件工具。
 *
 * 与 tool.ts（练习手）分开是为了不动已经在用的文件：形状完全一致
 * （name / description / parameters / execute 四件套），参数同样是**扁平 JSON Schema**，
 * 不写顶层 anyOf（docs/plugins/building-plugins.md:123-144：小模型解析顶层 anyOf 不稳）。
 *
 * 参数约定（三只手一致）：
 *   - `action` 必填，枚举取自各自的动作表；
 *   - `task_id` 只在没有会话身份的直接调用里用（工人会话由 sessionKey 决定）；
 *   - 其余动作参数放 `params` 里原样交给 hand.ts，由各自的 filter*Params 白名单裁剪。
 *
 * 这里不判档、不记账、不锁——那是 hand.ts 的七步壳干的。
 */

import type { AgentToolLike, ToolResultLike } from "../plugin-api.ts";
import type { HandOutcome, HandRequest, HandRunOverrides } from "./shell.ts";
import { DESKTOP_ACTIONS } from "./desktop.ts";
import { BROWSER_ACTIONS } from "./browser.ts";

export {
  WECHAT_TOOL_NAME,
  WECOM_TOOL_NAME,
  PHONE_TOOL_NAME,
  PHONE_TASK_TOOL_NAME,
  LOCALMCP_TOOL_NAME,
  TMALL_TOOL_NAME,
  DEVICES_TOOL_NAME,
  DESKTOP_TOOL_NAME,
  LOGGED_BROWSER_TOOL_NAME,
  CLEAN_BROWSER_TOOL_NAME,
} from "./tool-names.ts";

export const DESKTOP_TOOL_DESCRIPTION = [
  "操作这台电脑的桌面：status 读状态、snapshot 读界面结构、screenshot 截图、app 切换/打开程序、",
  "click 点击、type 输入、key 按键、scroll 滚动、move 移动鼠标、wait 等待、waitfor 等元素出现、",
  "clipboard_get 读剪贴板（params.max_chars 可选，默认 2000）、clipboard_set 写剪贴板（params.text）、",
  "volume 调音量（params.delta 相对百分点，负=调小、正=调大；params.toggle_mute=true 切换静音）、",
  "media 发媒体键（params.key=play_pause/next/prev/stop）、",
  "window_manage 窗口管理（params.mode=minimize/restore/maximize/switch/move，可选 title 或 hwnd；move 要 x/y/width/height）、",
  "brightness 亮度（params.op=get/set，set 要 params.level 0..100）、notify 本机通知（params.title、params.message）。",
  "只读动作（含 clipboard_get、brightness get）直接做；点击、输入、切窗口、窗口管理、调亮度/音量、媒体键、本机通知这类按档位执行或出请示卡。",
  "人一动鼠标键盘，手立刻停下交还人手。",
  "微信不要用这只手点（自绘界面点不准）；要发/读微信走 wechat 那只手。",
].join("");

export const LOGGED_BROWSER_TOOL_DESCRIPTION = [
  "操作「已经登录过」的浏览器（带着你的登录态）：navigate 打开网址、click 点击、type 输入、fill_form 填表、",
  "press_key 按键、select_option 选择、tabs 切标签、snapshot 读页面、screenshot 截图、wait_for 等元素、",
  "handle_dialog 处理弹窗、evaluate 取页面数据。碰到验证码会停下来问你。提交前也会先问你。",
  "参数：navigate 要 url；snapshot 读页面并拿元素引用（像 e12 这种）；click 要 target（元素引用或选择器，可带 element 描述）；",
  "type 要 target 和 text；press_key 要 key；select_option 要 target 和 values 数组；tabs 要 action（list/new/close/select）；",
  "screenshot 可带 filename；evaluate 要 function（\"() => …\"）。",
  "公司邮箱不要用浏览器读：走 email 手（IMAP）。网页版兜底地址是 https://mail.company.example.com:32035",
  "（必须带 :32035 端口；不带端口的 mail.company.example.com 在本机 443 不通，开了必超时）。",
].join("");

export const CLEAN_BROWSER_TOOL_DESCRIPTION = [
  "操作一台「干净」的浏览器（没有任何登录态，用独立 profile）：动作同 logged_browser。",
  "需要登录的站点别用这只手。",
].join("");

export { FEISHU_TOOL_NAME } from "./tool-names.ts";

export const FEISHU_TOOL_DESCRIPTION = [
  "飞书日历：calendars 看我有哪几个日历；events 看某个日历某段时间的日程（默认未来 7 天）；",
  "create 建一条日程（要 summary、start、end，可选 calendar_id、description）；cancel 取消一条（要 event_id，从 events 里拿）。",
  "飞书消息（只读）：chats 列机器人能看到的群/会话（不用参数）；messages 按时间读某个群的聊天记录",
  "（必填 chat_id——先跑 chats 拿 chat_id；可选 time_min/time_max、page_size、page_token、limit；默认最近 24 小时）。",
  "发给用户本人：send_image 把本地图片发到用户的飞书（要 path，支持 png/jpg/jpeg/webp/gif/bmp，≤10MB）；",
  "send_file 把本地文件发到用户的飞书（要 path，可选 file_name，≤30MB）。只发到配置的用户会话，不能指定别人。",
  "时间写 2026-11-26T15:00:00+08:00 或 2026-11-26 15:00。只读动作直接做；建/取消日程、发图片/文件会先出请示卡。",
].join("");

export { EMAIL_TOOL_NAME } from "./tool-names.ts";

export const EMAIL_TOOL_DESCRIPTION = [
  "邮箱：accounts 列出已配置的多个邮箱账号（不连接邮箱）；list 列邮件（可选 account、folder、limit、unread_only、since、before；since/before 用 YYYY-MM-DD）；",
  "read 按 uid 读正文并返回附件文件名/大小/类型（默认标已读，peek=true 不标）；send 发纯文本邮件（要 to、subject、body，只发一个收件人）。",
  "每个动作都能带 account（账号键/provider/label），不写用默认账号。",
  "读直接做；发邮件先出请示卡等人同意。凭据读 ~/.allbot/dot/email.json，读写分开设；没配就说未配置。",
  "公司邮箱（work@example.com）读邮件只走这只手（IMAP），不要开浏览器进网页版；",
  "邮箱一时超时就等一等再重试一次（它是亿邮，短时间反复登录会被限流卡死），不要换语法连续重试。",
  "网页版只作人工兜底：https://mail.company.example.com:32035（必须带 :32035 端口；不带端口的 mail.company.example.com 在本机 443 不通）。",
].join("");

export const EMAIL_TOOL_PARAMETERS = parametersFor(
  ["accounts", "list", "read", "send"],
  "accounts/list/read 只读；send 发邮件（要人点）",
);

export const WECHAT_TOOL_DESCRIPTION = [
  "操作这台电脑上的微信（真实微信窗口，靠界面自动化）：list 列当前可见会话；",
  "chats 列历史库里的全部会话（只读，不用参数，第一步就用它）；",
  "messages 读当前会话正文；read 按名字读某个会话；",
  "history 按名字读历史记录（先跑 chats 拿名字；必填 name，可选 since/until——ISO 时间或秒级时间戳，limit 默认 200）；",
  "open 按名字打开会话；send 发一条文字（要 text，可选 to）；commit 把输入框里现成的草稿发出去；screenshot 截微信窗口；",
  "status 是排错用的（要翻遍每个桌面找微信，实测 150 秒），不要拿它当第一步。",
  "chats/history 走解密历史库，需要已解锁的密钥，没解锁会如实报错误；读的动作直接做；发消息会先出请示卡等人点同意。",
].join("");

export const WECOM_TOOL_DESCRIPTION = [
  "读这台电脑上的企业微信消息（只读，数据来自本地解密副本，不是官方 API）：",
  "status 先用它确认库在哪、有多少条、覆盖到什么时候；chats 列会话（按最近活跃排序）；",
  "read 读某个会话最近的消息（要 name 或 conversation_id；可选 limit/since/until）；",
  "history 按时间范围读某个会话的历史（先跑 chats 拿名字；limit 默认 200）；",
  "search 在最近 N 天（默认 30）消息里按关键词找（要 keyword；可选 name/conversation_id、days、limit）。",
  "库是解密快照：status 说「源库比解密库新」时，意思是客户端之后又收过消息，要重新解密才能看到最新。",
  "全部是读操作，直接做，不用审批。",
].join("");

export const PHONE_TOOL_DESCRIPTION = [
  "读手机上的数据（只读，走言出 APK 的 MCP，不操作手机）：",
  "status 设备状态（亮屏/锁屏/已解锁/助手是否可用）；",
  "device_status 设备详情（电量与充电、内存、存储、网络、亮度、音量与勿扰、热点、手电、前台应用）；",
  "files 共享目录文件列表（必填 path，如 /storage/emulated/0/Download；可选 limit 1..200 默认 100）；",
  "screen 当前屏幕文字（可带 ocr=true 走 OCR，elements=true 取界面元素，max_chars 200..20000 默认 8000）；",
  "apps 已装应用（可带 query 过滤，limit 1..500 默认 200）；",
  "notifications 最近通知（内存里最多 50 条，limit 1..50 默认 20，可带 since_ms）；",
  "notification_history 本机通知历史（最新在前；可按 since_ms/until_ms 时间窗、package 精确包名、keyword 关键词过滤，limit 1..50 默认 20，offset 0..1000 分页；结果已裁剪；手机需开启通知使用权，否则报 permission_required 并给系统授权页指引）；",
  "app_usage 应用使用记录（按 since_ms/until_ms 时间窗、package 精确包名过滤，limit 1..50 默认 20；返回各应用前台时长与最近使用时刻、最近前台活动，结果已裁剪；手机需开启使用情况访问权限，否则报 permission_required 并给系统授权页指引）；calls 通话状态。",
  "全部只读，直接做，不用审批。需要把言出 USB 连接信息里的 token 写到 ~/.allbot/dot/phone-mcp-token；",
  "没连上言出 APK、没配 token 或 MCP 报错时会如实说干不了，不假装读到手机数据，也不会把 token 回给你。",
].join("");

export const PHONE_TASK_TOOL_DESCRIPTION = [
  "把事交给手机上的言出（Mika）去做，并跟进它：",
  "list 列最近任务（可带 limit 1..50 默认 10）；status 看一个任务（要 task_id）；",
  "wait 等任务变化（要 task_id，timeout_s 1..8 默认 8，最多等 8 秒；没变化就先回话，稍后再查）；",
  "run 下发任务（要 goal，一句话说清做什么；可选 conversation 接着之前的对话）；",
  "answer 回答它在任务里的提问（要 task_id、text）；steer 给运行中的任务补要求（要 task_id、text）；",
  "cancel 取消任务（要 task_id）。",
  "确定性写动作一次调言出 MCP 做完并读回核验：set_volume（value 0..100 百分比，可选 stream music/ring/notification/alarm/voice_call/system）；",
  "set_brightness（value 0..10000）；set_auto_brightness（true/false）；set_sound_mode（normal/vibrate/silent）；set_dnd（true/false）；",
  "set_hotspot（true/false）；set_flashlight（true/false）；set_screen_timeout（毫秒 5000..3600000）；",
  "media_control（play/pause/play_pause/next/previous/stop）；set_alarm（hour 0..23、minute 0..59，可选 label/days/vibrate）；",
  "set_timer（seconds 1..86400，可选 label）。",
  "list/status/wait 只读，直接做；run/answer/steer/cancel 先过模型审批员：安全且非不可逆就自动同意并记账，",
  "不可逆、影响大、模型没结论或审批不可用时出请示卡等人同意；确定性写动作走同一套模型审批员。",
  "手机上付款、确认、交接本人的步骤永远留在手机上（状态 waiting_on_phone），远程不能批准；如实转述，不要假装同意。",
  "只读手机数据（屏幕/应用/通知/应用使用记录/通话/设备状态）用 phone 手，不要用这只手。",
].join("");

export const PHONE_TASK_TOOL_PARAMETERS = parametersFor(
  [
    "list",
    "status",
    "wait",
    "run",
    "answer",
    "steer",
    "cancel",
    "set_volume",
    "set_brightness",
    "set_auto_brightness",
    "set_sound_mode",
    "set_dnd",
    "set_hotspot",
    "set_flashlight",
    "set_screen_timeout",
    "media_control",
    "set_alarm",
    "set_timer",
  ],
  "list/status/wait 只读；run 要 goal（可选 conversation）；answer/steer 要 task_id 和 text；cancel 要 task_id；" +
    "确定性写动作在 params 里给 target 值或对应字段（set_volume/set_brightness/set_auto_brightness/set_sound_mode/set_dnd/" +
    "set_hotspot/set_flashlight/set_screen_timeout 用 value，可带 stream；media_control 用 value；set_alarm 用 hour/minute，" +
    "可选 label/days/vibrate；set_timer 用 seconds，可选 label）；写动作先过模型审批员，不可逆/影响大或没结论时出请示卡",
);

export const LOCALMCP_TOOL_DESCRIPTION = [
  "把编码任务派给本机 LocalMCP 上的本地 AI 引擎（如 ZCode）并取回结果：",
  "agents 看本机有哪些可用引擎和最近会话（可带 engine、query、limit 1..30 默认 10）；",
  "dispatch 派活（要 prompt，说清要做什么；可选 cwd、title、session——已有会话 id 续跑、wait_seconds 0..20、engine 默认 zcode）；",
  "result 查任务进度和结果（要 task_id，可带 max_chars 200..32000 默认 4000）；",
  "cancel 取消任务（要 task_id，可带 message）。",
  "agents/result 只读，直接做；dispatch/cancel 是写操作，按现有审批规则处理（模型审批员同意就做，不可逆或说不清才出请示卡）。",
].join("");

export const LOCALMCP_TOOL_PARAMETERS = parametersFor(
  ["agents", "result", "dispatch", "cancel"],
  "agents/result 只读；dispatch 要 prompt（可选 cwd/title/session/wait_seconds/engine）；result/cancel 要 task_id；写动作按审批规则处理",
);

/** 三只手共用的参数表骨架；动作枚举各自不同。extra 追加各自的可选字段（如浏览器的 why）。 */
function parametersFor(
  actions: readonly string[],
  actionHint: string,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: { type: "string", enum: [...actions], description: actionHint },
      task_id: {
        type: "string",
        description: "任务号（账本里 tasks.id）；仅直接调用用，工人会话里由 sessionKey 决定，传了必须一致",
      },
      params: {
        type: "object",
        description: "该动作的具体参数（浏览器 navigate 要 url、click/type 要 target；桌面 click 要 x/y；微信 send 要 text），原样交给这只手",
        additionalProperties: true,
      },
      ...(extra ?? {}),
    },
  };
}

export const TMALL_TOOL_DESCRIPTION = [
  "让天猫精灵主动播报或建提醒（阿里云 AliGenie IAP 1.0）：notify 主动播报（要 text，可选 openId）；",
  "remind 建提醒（要 text、time——HH:MM 或 YYYY-MM-DDTHH:MM，可选 openId）。",
  "需要 ~/.allbot/dot/tmall.json 里的 accessKeyId/accessKeySecret/skillId/templateId，以及用户 openId；",
  "缺凭据会如实说取不到。两个动作都会先出请示卡等人同意。",
].join("");

export const TMALL_TOOL_PARAMETERS = parametersFor(
  ["notify", "remind"],
  "notify 主动播报（params.text 必填，可选 params.openId）；remind 建提醒（params.text 和 params.time 必填）",
);

export const DEVICES_TOOL_DESCRIPTION = [
  "让客厅设备出声或显示（电视 + 天猫精灵音箱，网关经 HTTP 调 PC2）：",
  "tv_show 电视显示：params.text（中文文本，PC2 渲染成图后显示）或 params.name/imagePath（PC2 媒体目录里的文件名）或 params.url（http/https 直链）；",
  "tv_say 电视播报（params.text，PC2 TTS 合成后电视播）；genie_say 天猫精灵音箱播报（params.text，PC2 TTS 合成后本机播放，默认输出是方糖R）。",
  "PC2 缺端点/不可达/渲染或播放器缺失时会如实说干不了，不假装成功。三个动作都会先出请示卡等人同意。",
].join("");

export const DEVICES_TOOL_PARAMETERS = parametersFor(
  ["tv_show", "tv_say", "genie_say"],
  "tv_show 电视显示（params.text 或 params.name 或 params.url 三选一）；tv_say/genie_say 播报（params.text 必填）",
);

export { FILES_TOOL_NAME } from "./tool-names.ts";

export const FILES_TOOL_DESCRIPTION = [
  "在任务声明的那个真实文件夹里做事（例如「在桌面建个文件夹」就是桌面上做）：",
  "list 列目录、read 读文件内容、mkdir 建文件夹、write 写 utf8 文本文件。",
  "路径优先写相对根的形式（如 dot-验收/说明.txt）；给根内的绝对路径也会自动折算成相对。",
  "越界、绝对路径落在根外、符号链接一律拒绝；write 默认不覆盖，要覆盖传 overwrite=true。",
  "任务没写工作区时，原话点名了桌面 / 文档 / 下载 / 图片或现成路径，这只手就按那里做；都没点名才拒绝。",
].join("");

/** 与练习手同一套扁平参数（action / path / content / overwrite）。 */
export const FILES_TOOL_PARAMETERS: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["list", "read", "mkdir", "write"],
      description: "list=列目录，read=读文件内容，mkdir=建文件夹，write=写文本文件",
    },
    task_id: {
      type: "string",
      description: "任务号（账本里 tasks.id）；仅直接调用用，工人会话里由 sessionKey 决定，传了必须一致",
    },
    path: { type: "string", description: "相对工作区根的路径；list 省略表示根目录，read/mkdir/write 必填" },
    content: { type: "string", description: "write 的内容（utf8 文本）" },
    overwrite: { type: "boolean", description: "write 时是否允许覆盖已有文件，默认 false" },
    offset: {
      type: "number",
      description: "read 时从第几个字符开始读（默认 0）。文件太长被截断时，回复里会告诉你下次填多少",
    },
  },
};

export const DESKTOP_TOOL_PARAMETERS = parametersFor(
  DESKTOP_ACTIONS,
  "status/snapshot/screenshot/clipboard_get/brightness(get) 只读；app/click/type/key/scroll/move/clipboard_set/volume/media/window_manage/brightness(set)/notify 是动作；clipboard_get 可带 max_chars，clipboard_set 要 text，volume 用 delta 或 toggle_mute，media 用 key，window_manage 用 mode，brightness 用 op/level，notify 用 title/message",
);
export const WECHAT_TOOL_PARAMETERS = parametersFor(
  ["status", "list", "chats", "messages", "read", "history", "open", "send", "commit", "screenshot"],
  "status/list/chats/messages/read/history/screenshot 只读；chats 不用参数，history 必填 name（可选 since/until/limit）；open 打开会话；send/commit 会发消息（要人点）",
);
export const WECOM_TOOL_PARAMETERS = parametersFor(
  ["status", "chats", "read", "history", "search"],
  "status/chats/read/history/search 全是只读；read/history 要 name 或 conversation_id；search 要 keyword（可选 days/limit）",
);
export const PHONE_TOOL_PARAMETERS = parametersFor(
  ["status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls"],
  "全部只读：status 设备状态；device_status 设备详情（无参数）；files 共享目录文件列表（path/limit）；screen 当前屏幕文字（ocr/elements/max_chars）；apps 已装应用（query/limit）；notifications 最近通知（limit/since_ms）；notification_history 通知历史（package/keyword/since_ms/until_ms/limit/offset，需通知使用权）；app_usage 应用使用记录（package/since_ms/until_ms/limit，需使用情况访问权限）；calls 通话状态",
);
export const FEISHU_TOOL_PARAMETERS = parametersFor(
  ["calendars", "events", "chats", "messages", "create", "cancel", "send_image", "send_file"],
  "calendars/events/chats/messages 只读；messages 必填 chat_id；create 建日程、cancel 取消日程、send_image/send_file 发图片/文件给用户（都要人点；send_image/send_file 必填 path）",
);
export const BROWSER_TOOL_PARAMETERS = parametersFor(
  BROWSER_ACTIONS,
  "navigate/back/click/type/fill_form/press_key/select_option/tabs/snapshot/screenshot/wait_for/handle_dialog/evaluate",
  {
    // 说人话（2026-12-09 用户：卡片事由贴参数原文看不懂）：会请示的动作带一句「这步干什么」，
    // 审批卡事由第一行就是这句（browser.ts 的 approvalCard 渲染），参数原文只作核对。
    why: {
      type: "string",
      description:
        "这步干什么，一句中文（例如「在邮箱页搜索今天的邮件」）。会请示的动作（点击/输入/evaluate 等）建议填：审批卡事由第一行就是这句，参数原文只作核对。",
    },
  },
);

/** 一只手的工具化描述（注册成插件工具、或交给本机工人当 tool 都行）。 */
export interface HandToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
}

function asParams(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 把模型给的原始参数翻成 HandRequest（练手/电脑手/浏览器手都认这一套）。 */
export function handRequestFrom(rawParams: Record<string, unknown>, toolCallId?: string): HandRequest {
  const params = asParams(rawParams);
  const rest = asParams(params["params"]);
  return {
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    taskId: typeof params["task_id"] === "string" ? params["task_id"] : undefined,
    action: typeof params["action"] === "string" ? params["action"] : undefined,
    path: typeof params["path"] === "string" ? params["path"] : undefined,
    content: typeof params["content"] === "string" ? params["content"] : undefined,
    overwrite: params["overwrite"] === true,
    params: rest,
  };
}

/** 工具结果：正文给人看，details 给账本/审计看（与练习手同一套字段）。 */
export function toolResultFrom(outcome: HandOutcome): ToolResultLike {
  return {
    content: [{ type: "text", text: outcome.text }],
    isError: !outcome.ok,
    details: {
      code: outcome.code,
      task_id: outcome.taskId,
      step_id: outcome.stepId,
      approval_id: outcome.approvalId,
      tier: outcome.tier,
      rule: outcome.rule,
      side_effect: outcome.sideEffect,
      result_ref: outcome.resultRef,
    },
  };
}

/** 造工具对象。execute 里只做「翻译 + 交给 hand.ts」。 */
export function createHandTool(spec: HandToolSpec): AgentToolLike {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    async execute(toolCallId: string, rawParams: Record<string, unknown>): Promise<ToolResultLike> {
      const outcome = await spec.run(handRequestFrom(asParams(rawParams), toolCallId));
      return toolResultFrom(outcome);
    },
  };
}
