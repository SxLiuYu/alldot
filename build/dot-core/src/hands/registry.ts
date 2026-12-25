/**
 * src/hands/registry.ts —— 手注册表（候选③-1/③-2）：每只手只登记一次。
 *
 * 一份 HAND_REGISTRY 派生：
 *   - DOT_HAND_TOOL_NAMES（hand.ts 兼容导出）
 *   - IDENTITY_TRACKED_TOOLS（hands/index.ts）
 *   - HAND_CATALOG（catalog.ts）
 *   - dot-core/index.ts 的 addHand 注册
 *
 * 工具名字面量只在 tool-names.ts（手）/ reply/*.ts（query_*）/ context/recall-tool.ts（dot_recall）
 * 出现一次，注册对象只引用常量。
 */

import { statSync } from "node:fs";
import { dirname } from "node:path";

import type { DotCoreConfig } from "../config.ts";
import { RECALL_TOOL_DEFINITION, RECALL_TOOL_NAME } from "../context/recall-tool.ts";
import type { ReplyToolRunner } from "../reply/index.ts";
import { createPersonalTodoToolRunner, PERSONAL_TODO_TOOL_NAME, wecomLagDetail } from "../reply/todo-source.ts";
import { createScheduleToolRunner, SCHEDULE_TOOL_NAME } from "../reply/feishu-schedule.ts";
import {
  createFeishuImToolRunner,
  FEISHU_IM_TOOL_NAME,
  fetchFeishuImRecentMessages,
} from "../reply/feishu-im.ts";
import { createWecomQueryToolRunner, WECOM_QUERY_TOOL_NAME } from "../reply/wecom-query.ts";
import {
  createEmailQueryToolRunner,
  EMAIL_QUERY_TOOL_NAME,
  listEmailMessages,
} from "../reply/email-query.ts";
import {
  createWechatQueryToolRunner,
  fetchWechatRecentMessages,
  WECHAT_QUERY_TOOL_NAME,
} from "../reply/wechat-query.ts";
import { createPhoneQueryToolRunner, PHONE_QUERY_TOOL_NAME } from "../reply/phone-query.ts";
import { createLedgerQueryToolRunner, LEDGER_QUERY_TOOL_NAME } from "../reply/ledger-query.ts";
import {
  COMPUTER_QUERY_TOOL_NAME,
  COMPUTER_READONLY_ACTIONS,
  createComputerQueryToolRunner,
} from "../reply/computer-query.ts";
import {
  ESP32_QUERY_TOOL_NAME,
  ESP32_READONLY_ACTIONS,
  createEsp32QueryToolRunner,
} from "../reply/esp32-query.ts";
import { WEB_QUERY_TOOL_NAME, WEB_READONLY_ACTIONS, createWebQueryToolRunner } from "../reply/web-query.ts";
import { WEATHER_QUERY_TOOL_NAME, WEATHER_READONLY_ACTIONS, createWeatherQueryToolRunner } from "../reply/weather.ts";

import { listTodoItems } from "../ledger/index.ts";
import type { HandCatalogEntry, ReplyHandMountEnv } from "./catalog.ts";
import {
  createPersonalTodoHand,
  PERSONAL_TODO_TOOL_DESCRIPTION,
  PERSONAL_TODO_TOOL_PARAMETERS,
} from "./personal-todo.ts";
import type { HandDeps } from "./shell.ts";
import { PRACTICE_TOOL_DESCRIPTION, PRACTICE_TOOL_PARAMETERS } from "./tool.ts";
import type { HandToolSpec } from "./hand-tool.ts";
import {
  BROWSER_TOOL_PARAMETERS,
  CLEAN_BROWSER_TOOL_DESCRIPTION,
  DESKTOP_TOOL_DESCRIPTION,
  DESKTOP_TOOL_PARAMETERS,
  DEVICES_TOOL_DESCRIPTION,
  DEVICES_TOOL_PARAMETERS,
  EMAIL_TOOL_DESCRIPTION,
  EMAIL_TOOL_PARAMETERS,
  FEISHU_TOOL_DESCRIPTION,
  FEISHU_TOOL_PARAMETERS,
  FILES_TOOL_DESCRIPTION,
  FILES_TOOL_PARAMETERS,
  LOCALMCP_TOOL_DESCRIPTION,
  LOCALMCP_TOOL_PARAMETERS,
  LOGGED_BROWSER_TOOL_DESCRIPTION,
  PHONE_TASK_TOOL_DESCRIPTION,
  PHONE_TASK_TOOL_PARAMETERS,
  PHONE_TOOL_DESCRIPTION,
  PHONE_TOOL_PARAMETERS,
  TMALL_TOOL_DESCRIPTION,
  TMALL_TOOL_PARAMETERS,
  WECHAT_TOOL_DESCRIPTION,
  WECHAT_TOOL_PARAMETERS,
  WECOM_TOOL_DESCRIPTION,
  WECOM_TOOL_PARAMETERS,
} from "./hand-tool.ts";
import {
  BASH_TOOL_NAME,
  CLEAN_BROWSER_TOOL_NAME,
  COMPUTER_TOOL_NAME,
  DESKTOP_TOOL_NAME,
  DEVICES_TOOL_NAME,
  EMAIL_TOOL_NAME,
  ESP32_TOOL_NAME,
  EXEC_TOOL_NAME,
  FEISHU_TOOL_NAME,
  FILES_TOOL_NAME,
  LOCALMCP_TOOL_NAME,
  LOGGED_BROWSER_TOOL_NAME,
  PERSONAL_TODO_HAND_NAME,
  PHONE_TASK_TOOL_NAME,
  PHONE_TOOL_NAME,
  PRACTICE_TOOL_NAME,
  TMALL_TOOL_NAME,
  TODO_RULES_TOOL_NAME,
  PROACTIVE_TRIGGERS_TOOL_NAME,
  GOAL_TRACK_TOOL_NAME,
  WECHAT_TOOL_NAME,
  WEATHER_TOOL_NAME,
  WEB_TOOL_NAME,
  WECOM_TOOL_NAME,
} from "./tool-names.ts";
import { FILES_ACTIONS, runFilesHand } from "./files.ts";
import { runExecHand, EXEC_TOOL_DESCRIPTION, EXEC_TOOL_PARAMETERS } from "./exec.ts";
import { BASH_TOOL_DESCRIPTION, BASH_TOOL_PARAMETERS, runBashHand } from "./bash.ts";
import { DESKTOP_ACTIONS, DESKTOP_READONLY_ACTIONS, createDesktopHand } from "./desktop.ts";
import { BROWSER_ACTIONS, createBrowserHand } from "./browser.ts";
import {
  createWechatHand,
  WECHAT_ACTIONS,
  WECHAT_READONLY_ACTIONS,
} from "./wechat.ts";
import {
  createWecomHand,
  readRecentMessages,
  resolveWecomPaths,
  WECOM_ACTIONS,
  WECOM_READONLY_ACTIONS,
  wecomStaleness,
} from "./wecom.ts";
import { createPhoneHand, PHONE_ACTIONS, PHONE_READONLY_ACTIONS } from "./phone.ts";
import {
  createPhoneTaskHand,
  PHONE_TASK_ACTIONS,
  PHONE_TASK_READONLY_ACTIONS,
} from "./phone-task.ts";
import {
  createLocalMcpHand,
  LOCALMCP_ACTIONS,
  LOCALMCP_READONLY_ACTIONS,
} from "./localmcp.ts";
import { createTmallHand, TMALL_ACTIONS, TMALL_READONLY_ACTIONS } from "./tmall.ts";
import { createDevicesHand, DEVICES_ACTIONS, DEVICES_READONLY_ACTIONS } from "./devices.ts";
import {
  createFeishuHand,
  FEISHU_ACTIONS,
  FEISHU_READONLY_ACTIONS,
  type FeishuCreds,
} from "./feishu.ts";
import { createEmailHand, EMAIL_ACTIONS, EMAIL_READONLY_ACTIONS } from "./email.ts";
import {
  createTodoRulesHand,
  TODO_RULES_TOOL_DESCRIPTION,
  TODO_RULES_TOOL_PARAMETERS,
} from "./todo-rules.ts";
import { createProactiveTriggersHand, PROACTIVE_TRIGGERS_TOOL_DESCRIPTION, PROACTIVE_TRIGGERS_TOOL_PARAMETERS } from "./proactive-triggers.ts";
import {
  createGoalTrackHand,
  GOAL_TRACK_ACTIONS,
  GOAL_TRACK_READONLY_ACTIONS,
  GOAL_TRACK_TOOL_DESCRIPTION,
  GOAL_TRACK_TOOL_PARAMETERS,
} from "./goal-track.ts";

/** 注册对象运行条件/构造工具时可见的环境（由 dot-core/index.ts 装配）。 */
export interface HandRegistrationEnv {
  config: DotCoreConfig;
  feishuCreds: FeishuCreds | null;
  todoRulesPath: string;
  triggersPath: string;
}

export interface HandRuntimeEnv extends HandRegistrationEnv {
  /** 手实例造好后写进这里（index.ts 用它拿飞书手实例给 agenda 复用）。 */
  captured?: Map<string, unknown>;
}

export interface ReplyRegistration {
  name: string;
  can: string;
  label: string;
  actions: readonly string[];
  order?: number;
}

export interface ReplyBlock {
  tools: readonly ReplyRegistration[];
  createRunners?: (env: ReplyHandMountEnv) => Array<ReplyToolRunner | undefined>;
}

export interface HandToolFactoryResult {
  run: HandToolSpec["run"];
  /** 需要被外部持有/复用的手实例（目前只有 feishu）。 */
  instance?: unknown;
}

export interface HandRegistration {
  /** 工具名（来自 tool-names.ts / reply 常量 / recall 常量，字面量不在这里重复写）。 */
  name: string;
  /** hand = 有 HandSpec 的工人手；reply-only = 只给直答的查询项目。 */
  kind: "hand" | "reply-only";
  summary: string;
  description?: string;
  parameters?: Record<string, unknown>;
  actions?: readonly string[];
  readOnlyActions: readonly string[];
  aliases?: readonly string[];
  compactable?: boolean;
  execLike?: boolean;
  identityTracked?: boolean;
  gateTool?: string;
  /** DOT_HAND_TOOL_NAMES 的展示顺序（保持迁移前的顺序）。 */
  handOrder?: number;
  /** 同组工具（目前只有 phone 组 = phone + phone_task）：哨兵读动作取并集、任务声明定向收窄用。 */
  group?: "phone";
  /** dot-core/index.ts 里 addHand 的注册顺序（保持迁移前的顺序；practice 不走 addHand）。 */
  registrationOrder?: number;
  reply?: ReplyBlock;
  available?(env: HandRegistrationEnv): boolean;
  /** 运行条件不满足时 index.ts 打的告警。 */
  warnWhenUnavailable?: string;
  createTool?(handDeps: HandDeps, env: HandRuntimeEnv): HandToolFactoryResult;
  workerHint?: string;
}

function createTodoRunner(env: ReplyHandMountEnv): ReplyToolRunner {
  const todoSinceDate = (): string => new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const todoSinceSec = (): number => Math.floor(Date.now() / 1000) - 7 * 86400;
  const wecomTodoPaths = resolveWecomPaths(env.handDeps);
  const wecomTodoDbPresent = (): boolean => {
    try {
      return statSync(wecomTodoPaths.dbPath).isFile();
    } catch {
      return false;
    }
  };
  return createPersonalTodoToolRunner({
    db: env.db,
    rulesPath: env.todoRulesPath,
    local: async () => ({
      ok: true as const,
      items: listTodoItems(env.db)
        .filter((r) => r.source === "local" && r.status === "open")
        .map((r) => ({ id: r.id, title: r.title, occurredAt: r.occurred_at })),
    }),
    email: () => listEmailMessages({ since: todoSinceDate(), limit: 50 }),
    wechat: () =>
      fetchWechatRecentMessages({
        enabled: env.config.wechat.enabled,
        mcpUrl: env.config.wechat.mcp_url,
        since: todoSinceDate(),
        maxChats: 5,
        perChat: 40,
      }),
    wecom: async () => {
      if (env.config.wecom.enabled === false) {
        return { ok: false as const, status: "not_configured" as const, detail: "企微开关关着" };
      }
      if (!wecomTodoDbPresent()) {
        return { ok: false as const, status: "not_configured" as const, detail: "企微解密库不在" };
      }
      const lagDetail = wecomLagDetail(wecomStaleness(wecomTodoPaths).lagSec);
      return {
        ok: true as const,
        items: readRecentMessages(wecomTodoPaths, { since: todoSinceSec(), limit: 40, conversations: 10 }),
        ...(lagDetail === undefined ? {} : { detail: lagDetail }),
      };
    },
    feishu: () =>
      fetchFeishuImRecentMessages({
        creds: env.feishuCreds,
        since: todoSinceDate(),
        maxChats: 10,
        perChat: 50,
      }),
  });
}

/** 全部手 + 虚拟/直答项的注册表。顺序保持 HAND_CATALOG 的原有顺序。 */
export const HAND_REGISTRY: readonly HandRegistration[] = Object.freeze([
  {
    name: FEISHU_TOOL_NAME,
    kind: "hand",
    registrationOrder: 14,
    summary: "飞书日历与消息（只读查询 + 建/取消日程、发图/发文件）",
    description: FEISHU_TOOL_DESCRIPTION,
    parameters: FEISHU_TOOL_PARAMETERS,
    actions: FEISHU_ACTIONS,
    readOnlyActions: FEISHU_READONLY_ACTIONS,
    aliases: ["飞书", "feishu"],
    compactable: true,
    handOrder: 13,
    reply: {
      tools: [
        {
          name: SCHEDULE_TOOL_NAME,
          can: "飞书主日历今天/明天的日程",
          label: "日程",
          actions: ["calendars", "events"],
          order: 1,
        },
        {
          name: FEISHU_IM_TOOL_NAME,
          can: "飞书群的列表和群消息",
          label: "飞书",
          actions: ["chats", "messages"],
          order: 5,
        },
      ],
      createRunners: (env) => [
        env.feishuCreds === null ? undefined : createScheduleToolRunner({ creds: env.feishuCreds }),
        createFeishuImToolRunner({ creds: env.feishuCreds }),
      ],
    },
    available: (env) => env.feishuCreds !== null,
    warnWhenUnavailable: "飞书手没挂上：allbot.json 里没有 channels.feishu 的 appId/appSecret",
    createTool: (handDeps, env) => {
      const hand = createFeishuHand(handDeps, { creds: env.feishuCreds as FeishuCreds });
      return { run: (req, overrides) => hand.run(req, overrides), instance: hand };
    },
  },
  {
    name: WECOM_TOOL_NAME,
    kind: "hand",
    registrationOrder: 8,
    summary: "企业微信本地解密副本（只读查询）",
    description: WECOM_TOOL_DESCRIPTION,
    parameters: WECOM_TOOL_PARAMETERS,
    actions: WECOM_ACTIONS,
    readOnlyActions: WECOM_READONLY_ACTIONS,
    aliases: ["企微", "企业微信", "wecom"],
    compactable: true,
    handOrder: 7,
    reply: {
      tools: [
        {
          name: WECOM_QUERY_TOOL_NAME,
          can: "企业微信的会话和消息（本地解密快照，可能滞后）",
          label: "企业微信",
          actions: ["status", "chats", "read", "history", "search"],
          order: 2,
        },
      ],
      createRunners: (env) => [
        createWecomQueryToolRunner({
          paths: resolveWecomPaths(env.handDeps),
          enabled: env.config.wecom.enabled,
        }),
      ],
    },
    available: (env) => Boolean(env.config.wecom.enabled),
    createTool: (handDeps) => {
      const hand = createWecomHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: EMAIL_TOOL_NAME,
    kind: "hand",
    registrationOrder: 15,
    summary: "邮箱（账号/收件/正文只读 + 发邮件）",
    description: EMAIL_TOOL_DESCRIPTION,
    parameters: EMAIL_TOOL_PARAMETERS,
    actions: EMAIL_ACTIONS,
    readOnlyActions: EMAIL_READONLY_ACTIONS,
    aliases: ["邮箱", "邮件", "email"],
    compactable: true,
    handOrder: 14,
    reply: {
      tools: [
        {
          name: EMAIL_QUERY_TOOL_NAME,
          can: "邮箱的账号、收件列表和正文",
          label: "邮箱",
          actions: EMAIL_READONLY_ACTIONS,
          order: 3,
        },
      ],
      createRunners: () => [createEmailQueryToolRunner()],
    },
    createTool: (handDeps) => {
      const hand = createEmailHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: WECHAT_TOOL_NAME,
    kind: "hand",
    registrationOrder: 7,
    summary: "本机微信（只读历史库 + 界面自动化读写）",
    description: WECHAT_TOOL_DESCRIPTION,
    parameters: WECHAT_TOOL_PARAMETERS,
    actions: WECHAT_ACTIONS,
    readOnlyActions: WECHAT_READONLY_ACTIONS,
    aliases: ["微信", "wechat"],
    compactable: true,
    handOrder: 6,
    reply: {
      tools: [
        {
          name: WECHAT_QUERY_TOOL_NAME,
          can: "微信的会话和消息（本地历史库，只读；先 chats 再 history）",
          label: "微信",
          actions: ["chats", "history"],
          order: 4,
        },
      ],
      createRunners: (env) => [
        createWechatQueryToolRunner({ enabled: env.config.wechat.enabled, mcpUrl: env.config.wechat.mcp_url }),
      ],
    },
    available: (env) => Boolean(env.config.wechat.enabled),
    createTool: (handDeps) => {
      const hand = createWechatHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: PERSONAL_TODO_HAND_NAME,
    kind: "hand",
    registrationOrder: 18,
    summary: "个人待办（本机记/看/完成 + 邮箱/微信/企微/飞书只读）",
    description: PERSONAL_TODO_TOOL_DESCRIPTION,
    parameters: PERSONAL_TODO_TOOL_PARAMETERS,
    actions: ["list", "add", "done"],
    readOnlyActions: ["list", "query"],
    handOrder: 19,
    createTool: (handDeps) => {
      const hand = createPersonalTodoHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
    reply: {
      tools: [
        {
          name: PERSONAL_TODO_TOOL_NAME,
          can: "邮箱、微信、企业微信、飞书四个来源里的个人待办（三态口径）",
          label: "待办",
          actions: ["query"],
          order: 6,
        },
      ],
      createRunners: (env) => [createTodoRunner(env)],
    },
  },
  {
    name: GOAL_TRACK_TOOL_NAME,
    kind: "hand",
    registrationOrder: 19,
    summary: "长期目标/项目跟踪（list/get/create/update/report + 跨会话续接简报）",
    description: GOAL_TRACK_TOOL_DESCRIPTION,
    parameters: GOAL_TRACK_TOOL_PARAMETERS,
    actions: GOAL_TRACK_ACTIONS,
    readOnlyActions: GOAL_TRACK_READONLY_ACTIONS,
    handOrder: 20,
    createTool: (handDeps, env) => {
      // dotDir 从 triggersPath（<dotDir>/triggers.json）推导，与运行时 paths.dotDir 一致。
      const hand = createGoalTrackHand(handDeps, { dotDir: dirname(env.triggersPath) });
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: PHONE_TOOL_NAME,
    kind: "hand",
    registrationOrder: 9,
    summary: "手机只读数据（状态/设备详情/文件/屏幕/应用/通知/应用使用/通话）",
    description: PHONE_TOOL_DESCRIPTION,
    parameters: PHONE_TOOL_PARAMETERS,
    actions: PHONE_ACTIONS,
    readOnlyActions: PHONE_READONLY_ACTIONS,
    group: "phone",
    handOrder: 8,
    reply: {
      tools: [
        {
          name: PHONE_QUERY_TOOL_NAME,
          can: "手机上的状态与设备详情（电量/内存/存储/网络/显示/声音/热点/手电/前台）、共享目录文件列表、当前屏幕文字、已装应用、最近通知、本机通知历史（时间窗/App/关键词/分页，需通知使用权）、应用使用记录（时间窗/App 过滤，需使用情况访问权限）和通话状态（通过言出 APK，只读）",
          label: "手机",
          actions: PHONE_READONLY_ACTIONS,
          order: 7,
        },
      ],
      createRunners: (env) => [
        createPhoneQueryToolRunner({
          enabled: env.config.phone.enabled,
          mcpUrl: env.config.phone.mcp_url,
          tokenFile: env.config.phone.token_file,
        }),
      ],
    },
    available: (env) => Boolean(env.config.phone.enabled),
    createTool: (handDeps) => {
      const hand = createPhoneHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: RECALL_TOOL_NAME,
    kind: "reply-only",
    summary: "按编号取回步骤明细 / 快照说明（只读账本）",
    description: RECALL_TOOL_DEFINITION.description,
    parameters: RECALL_TOOL_DEFINITION.parameters as unknown as Record<string, unknown>,
    readOnlyActions: ["read", "tasks", "task"],
    identityTracked: true,
    reply: {
      tools: [
        {
          name: LEDGER_QUERY_TOOL_NAME,
          can: "账本里的最近任务和单个任务进度（只读）",
          label: "账本",
          actions: ["tasks", "task"],
          order: 8,
        },
      ],
      createRunners: (env) => [createLedgerQueryToolRunner({ db: env.db })],
    },
  },
  {
    name: COMPUTER_TOOL_NAME,
    kind: "reply-only",
    summary: "电脑/家里 PC2 状态与白名单目录（只读）",
    readOnlyActions: COMPUTER_READONLY_ACTIONS,
    reply: {
      tools: [
        {
          name: COMPUTER_QUERY_TOOL_NAME,
          can: "本机电脑和家里 PC2 的状态、蓝牙设备、局域网邻居、进程和白名单目录（只读）",
          label: "电脑",
          actions: COMPUTER_READONLY_ACTIONS,
          order: 9,
        },
      ],
      createRunners: () => [createComputerQueryToolRunner()],
    },
  },
  {
    name: ESP32_TOOL_NAME,
    kind: "reply-only",
    summary: "ESP32 小智语音肢体状态文件（只读）",
    readOnlyActions: ESP32_READONLY_ACTIONS,
    reply: {
      tools: [
        {
          name: ESP32_QUERY_TOOL_NAME,
          can: "ESP32 小智语音肢体的在线状态、最近连接/断开和最近一轮耗时（只读状态文件）",
          label: "小智",
          actions: ESP32_READONLY_ACTIONS,
          order: 10,
        },
      ],
      createRunners: (env) => [
        createEsp32QueryToolRunner(env.dotDir === undefined ? {} : { dotDir: env.dotDir }),
      ],
    },
  },
  {
    name: WEB_TOOL_NAME,
    kind: "reply-only",
    summary: "联网只读查询（搜索 + 读公网网页摘要）",
    readOnlyActions: WEB_READONLY_ACTIONS,
    reply: {
      tools: [
        {
          name: WEB_QUERY_TOOL_NAME,
          can: "联网只读查询：网页搜索（返回标题和摘要）和读取公网网页正文摘要（不登录不提交）",
          label: "联网",
          actions: WEB_READONLY_ACTIONS,
          order: 11,
        },
      ],
      createRunners: () => [createWebQueryToolRunner()],
    },
  },
  {
    name: WEATHER_TOOL_NAME,
    kind: "reply-only",
    summary: "中文城市当前天气和 1–3 天预报（只读）",
    readOnlyActions: WEATHER_READONLY_ACTIONS,
    reply: {
      tools: [
        {
          name: WEATHER_QUERY_TOOL_NAME,
          can: "中文城市的当前天气和 1–3 天预报（温度、体感、天气现象、湿度、风；只读，免 key）",
          label: "天气",
          actions: WEATHER_READONLY_ACTIONS,
          order: 12,
        },
      ],
      createRunners: () => [createWeatherQueryToolRunner()],
    },
  },
  // ── 以下是写手/不给直答的手：reply 为空 ──
  {
    name: PRACTICE_TOOL_NAME,
    kind: "hand",
    summary: "练习文件夹（list/read/mkdir/write，只在练习根内）",
    description: PRACTICE_TOOL_DESCRIPTION,
    parameters: PRACTICE_TOOL_PARAMETERS,
    readOnlyActions: ["list", "read"],
    aliases: ["练习", "practice"],
    compactable: true,
    handOrder: 1,
  },
  {
    name: FILES_TOOL_NAME,
    kind: "hand",
    registrationOrder: 1,
    summary: "任务声明的工作区文件（list/read/mkdir/write）",
    description: FILES_TOOL_DESCRIPTION,
    parameters: FILES_TOOL_PARAMETERS,
    actions: FILES_ACTIONS,
    readOnlyActions: ["list", "read"],
    aliases: ["文件", "files"],
    compactable: true,
    handOrder: 2,
    createTool: (handDeps) => ({
      run: (req, overrides) => runFilesHand(handDeps, req, overrides),
    }),
  },
  {
    name: EXEC_TOOL_NAME,
    kind: "hand",
    registrationOrder: 2,
    summary: "命令执行（白名单命令 + 工作区 cwd）",
    description: EXEC_TOOL_DESCRIPTION,
    parameters: EXEC_TOOL_PARAMETERS,
    readOnlyActions: [],
    aliases: ["命令", "执行", "exec"],
    compactable: true,
    execLike: true,
    handOrder: 15,
    createTool: (handDeps) => ({
      run: (req, overrides) => runExecHand(handDeps, req, overrides),
    }),
  },
  {
    name: BASH_TOOL_NAME,
    kind: "hand",
    registrationOrder: 3,
    summary: "完整 shell（工作区内 bash -lc）",
    description: BASH_TOOL_DESCRIPTION,
    parameters: BASH_TOOL_PARAMETERS,
    readOnlyActions: [],
    compactable: true,
    execLike: true,
    handOrder: 16,
    createTool: (handDeps) => ({
      run: (req, overrides) => runBashHand(handDeps, req, overrides),
    }),
  },
  {
    name: DESKTOP_TOOL_NAME,
    kind: "hand",
    registrationOrder: 4,
    summary: "操作本机桌面（Windows-MCP）",
    description: DESKTOP_TOOL_DESCRIPTION,
    parameters: DESKTOP_TOOL_PARAMETERS,
    actions: DESKTOP_ACTIONS,
    readOnlyActions: DESKTOP_READONLY_ACTIONS,
    aliases: ["桌面", "desktop"],
    compactable: true,
    handOrder: 3,
    createTool: (handDeps) => {
      // 20 秒（MCP 客户端默认）在复杂屏幕上不够：真机账本里 Snapshot/Screenshot 连续超时把任务打死。
      // 60 秒只影响单次调用，不是整个任务；真卡住时仍然会中止。
      const hand = createDesktopHand(handDeps, { timeoutMs: 60_000 });
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: LOGGED_BROWSER_TOOL_NAME,
    kind: "hand",
    registrationOrder: 5,
    summary: "已登录浏览器（Playwright MCP，带登录态）",
    description: LOGGED_BROWSER_TOOL_DESCRIPTION,
    parameters: BROWSER_TOOL_PARAMETERS,
    actions: BROWSER_ACTIONS,
    readOnlyActions: [],
    aliases: ["浏览器", "已登录浏览器", "logged_browser"],
    compactable: true,
    gateTool: "browser",
    handOrder: 4,
    createTool: (handDeps) => {
      const hand = createBrowserHand(handDeps, "logged_browser");
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: CLEAN_BROWSER_TOOL_NAME,
    kind: "hand",
    registrationOrder: 6,
    summary: "干净浏览器（独立 profile，无登录态）",
    description: CLEAN_BROWSER_TOOL_DESCRIPTION,
    parameters: BROWSER_TOOL_PARAMETERS,
    actions: BROWSER_ACTIONS,
    readOnlyActions: [],
    aliases: ["干净浏览器", "clean_browser"],
    compactable: true,
    gateTool: "browser",
    handOrder: 5,
    createTool: (handDeps) => {
      const hand = createBrowserHand(handDeps, "clean_browser");
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: PHONE_TASK_TOOL_NAME,
    kind: "hand",
    registrationOrder: 10,
    summary: "把事交给手机上的言出（Mika）去做并跟进",
    description: PHONE_TASK_TOOL_DESCRIPTION,
    parameters: PHONE_TASK_TOOL_PARAMETERS,
    actions: PHONE_TASK_ACTIONS,
    readOnlyActions: PHONE_TASK_READONLY_ACTIONS,
    group: "phone",
    handOrder: 9,
    available: (env) => Boolean(env.config.phone.enabled),
    createTool: (handDeps) => {
      const hand = createPhoneTaskHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: LOCALMCP_TOOL_NAME,
    kind: "hand",
    registrationOrder: 11,
    summary: "本机 LocalMCP 本地 AI 引擎任务派发",
    description: LOCALMCP_TOOL_DESCRIPTION,
    parameters: LOCALMCP_TOOL_PARAMETERS,
    actions: LOCALMCP_ACTIONS,
    readOnlyActions: LOCALMCP_READONLY_ACTIONS,
    handOrder: 10,
    createTool: (handDeps) => {
      const hand = createLocalMcpHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: TODO_RULES_TOOL_NAME,
    kind: "hand",
    registrationOrder: 16,
    summary: "待办口径文件（show/update）",
    description: TODO_RULES_TOOL_DESCRIPTION,
    parameters: TODO_RULES_TOOL_PARAMETERS,
    actions: ["show", "update"],
    readOnlyActions: ["show"],
    aliases: ["待办", "待办口径", "todo_rules"],
    handOrder: 17,
    createTool: (handDeps, env) => {
      const hand = createTodoRulesHand(handDeps, {
        // 与读取器 createPersonalTodoToolRunner 共用 todoRulesPath。
        rulesPath: env.todoRulesPath,
      });
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: PROACTIVE_TRIGGERS_TOOL_NAME,
    kind: "hand",
    registrationOrder: 17,
    summary: "主动触发器管理（list/add/toggle/remove，写要人点）",
    description: PROACTIVE_TRIGGERS_TOOL_DESCRIPTION,
    parameters: PROACTIVE_TRIGGERS_TOOL_PARAMETERS,
    readOnlyActions: ["list"],
    handOrder: 18,
    createTool: (handDeps, env) => {
      const hand = createProactiveTriggersHand(handDeps, { triggersPath: env.triggersPath });
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: TMALL_TOOL_NAME,
    kind: "hand",
    registrationOrder: 12,
    summary: "天猫精灵主动播报 / 建提醒",
    description: TMALL_TOOL_DESCRIPTION,
    parameters: TMALL_TOOL_PARAMETERS,
    actions: TMALL_ACTIONS,
    readOnlyActions: TMALL_READONLY_ACTIONS,
    handOrder: 11,
    createTool: (handDeps) => {
      const hand = createTmallHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
  {
    name: DEVICES_TOOL_NAME,
    kind: "hand",
    registrationOrder: 13,
    summary: "客厅设备出声/显示（电视 + 天猫精灵，经 PC2）",
    description: DEVICES_TOOL_DESCRIPTION,
    parameters: DEVICES_TOOL_PARAMETERS,
    actions: DEVICES_ACTIONS,
    readOnlyActions: DEVICES_READONLY_ACTIONS,
    handOrder: 12,
    createTool: (handDeps) => {
      const hand = createDevicesHand(handDeps);
      return { run: (req, overrides) => hand.run(req, overrides) };
    },
  },
]);

/** 注册对象 → 工具名。 */
export function toToolName(reg: HandRegistration): string {
  return reg.name;
}

/** 注册对象 → 手目录条目（HAND_CATALOG 的单项）。 */
export function toCatalogEntry(reg: HandRegistration): HandCatalogEntry {
  const replyTools = reg.reply?.tools ?? [];
  const createReplyRunners = reg.reply?.createRunners;
  return {
    name: reg.name,
    readOnlyActions: reg.readOnlyActions,
    replyTools,
    ...(replyTools.length > 0 && createReplyRunners !== undefined ? { createReplyRunners } : {}),
  };
}

/** 注册表 → DOT_HAND_TOOL_NAMES（只取工人手，保持迁移前顺序）。 */
export function toHandToolNames(registry: readonly HandRegistration[] = HAND_REGISTRY): readonly string[] {
  return Object.freeze(
    registry
      .filter((h) => h.kind === "hand")
      .slice()
      .sort((a, b) => (a.handOrder ?? 0) - (b.handOrder ?? 0))
      .map(toToolName),
  );
}

/** 注册表 → 身份钩子追踪的工具名集合（工人手 + 显式 identityTracked 的直答项）。 */
export function toIdentityTracked(registry: readonly HandRegistration[] = HAND_REGISTRY): Set<string> {
  const out = new Set<string>();
  for (const reg of registry) {
    if (reg.identityTracked ?? reg.kind === "hand") out.add(reg.name);
  }
  return out;
}

/** 注册表 → 微压缩要大结果清理的工具名（compactable 手，顺序按注册表声明）。 */
export function toCompactableTools(registry: readonly HandRegistration[] = HAND_REGISTRY): readonly string[] {
  return Object.freeze(registry.filter((h) => h.compactable === true).map(toToolName));
}

/** 注册表 → 白话命令别名（别名 → 工具名）；browser/terminal/snapshot 等非手别名由调用方另加。 */
export function toAliasMap(registry: readonly HandRegistration[] = HAND_REGISTRY): Map<string, string> {
  const out = new Map<string, string>();
  for (const reg of registry) {
    for (const alias of reg.aliases ?? []) out.set(alias, reg.name);
  }
  return out;
}

/** 注册表 → 某只手声明的只读动作集合。 */
export function readOnlyActionsOf(
  name: string,
  registry: readonly HandRegistration[] = HAND_REGISTRY,
): ReadonlySet<string> {
  const reg = registry.find((h) => h.name === name);
  return new Set(reg?.readOnlyActions ?? []);
}

/** 注册表 → 同组所有手的只读动作并集（phone + phone_task 在哨兵里共用一套只读动作）。 */
export function groupReadOnlyActions(
  group: string,
  registry: readonly HandRegistration[] = HAND_REGISTRY,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const reg of registry) {
    if (reg.group !== group) continue;
    for (const action of reg.readOnlyActions) out.add(action);
  }
  return out;
}

/** 注册表 → 某组的工具名（任务声明手机定向收窄用）。 */
export function groupToolNames(
  group: string,
  registry: readonly HandRegistration[] = HAND_REGISTRY,
): readonly string[] {
  return Object.freeze(registry.filter((h) => h.group === group).map(toToolName));
}

/** 注册对象 + 依赖 → HandToolSpec（name 不再第二处手写）。 */
export function toHandToolSpec(
  reg: HandRegistration,
  handDeps: HandDeps,
  env: HandRuntimeEnv,
): HandToolSpec {
  if (reg.createTool === undefined || reg.description === undefined || reg.parameters === undefined) {
    throw new Error(`${reg.name} 没有注册 createTool/description/parameters`);
  }
  const made = reg.createTool(handDeps, env);
  if (made.instance !== undefined) env.captured?.set(reg.name, made.instance);
  return {
    name: reg.name,
    description: reg.description,
    parameters: reg.parameters,
    run: made.run,
  };
}

/** 从注册表取工人手注册项（按形状给 addHand 用）。 */
export function handRegistrations(registry: readonly HandRegistration[] = HAND_REGISTRY): HandRegistration[] {
  return registry
    .filter((h) => h.kind === "hand" && h.createTool !== undefined)
    .slice()
    .sort((a, b) => (a.registrationOrder ?? 0) - (b.registrationOrder ?? 0));
}

/** 兼容导出：与 hand.ts 的 DOT_HAND_TOOL_NAMES 同一份。 */
export const DOT_HAND_TOOL_NAMES: readonly string[] = toHandToolNames();
