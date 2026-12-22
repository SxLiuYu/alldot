/**
 * src/hands/catalog.ts —— 大脑手目录（单一来源，工单 04）。
 *
 * 工人（dispatch/local-worker）与直答（reply）都从这里取：
 *   - 可用手清单：每只手的工具名、只读动作、直答可挂的只读查询工具；
 *   - 系统提示裁剪：clipHands(scope, mountedNames) 按实际挂上的手/工具过滤，
 *     直答永远只看得到只读手（写手 replyTools 为空，挂不上也不进提示词）；
 *   - 身份注入：identityInjection(scope, persona) 统一生成「你是 …」身份句。
 *
 * 新增一只只读手只在这里加一条目录（带 readOnlyActions + replyTools + 构造器）：
 * 直答的提示词、工具清单和挂载自动带上它，不需要在 reply 和 dispatch 各登记一次。
 * 写动作（send/create/cancel/…）不进入 replyTools.actions；写操作仍走工人任务 + 审批。
 */

import { statSync } from "node:fs";

import type { DotCoreConfig } from "../config.ts";
import type { LedgerDb } from "../ledger/index.ts";
import type { PersonaSegments } from "../personalize/index.ts";
import type { ReplyToolRunner } from "../reply/index.ts";
import { createPersonalTodoToolRunner, wecomLagDetail } from "../reply/todo-source.ts";
import { createScheduleToolRunner } from "../reply/feishu-schedule.ts";
import { createFeishuImToolRunner, fetchFeishuImRecentMessages } from "../reply/feishu-im.ts";
import { createWecomQueryToolRunner } from "../reply/wecom-query.ts";
import { createEmailQueryToolRunner, listEmailMessages } from "../reply/email-query.ts";
import { createWechatQueryToolRunner, fetchWechatRecentMessages } from "../reply/wechat-query.ts";
import { createPhoneQueryToolRunner } from "../reply/phone-query.ts";
import { createLedgerQueryToolRunner } from "../reply/ledger-query.ts";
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
import {
  WEB_QUERY_TOOL_NAME,
  WEB_READONLY_ACTIONS,
  createWebQueryToolRunner,
} from "../reply/web-query.ts";
import {
  WEATHER_QUERY_TOOL_NAME,
  WEATHER_READONLY_ACTIONS,
  createWeatherQueryToolRunner,
} from "../reply/weather.ts";
import type { FeishuCreds } from "./feishu.ts";
import { FEISHU_READONLY_ACTIONS } from "./feishu.ts";
import { EMAIL_READONLY_ACTIONS } from "./email.ts";
import { WECOM_READONLY_ACTIONS, resolveWecomPaths, readRecentMessages, wecomStaleness } from "./wecom.ts";
import { WECHAT_READONLY_ACTIONS } from "./wechat.ts";
import { PHONE_READONLY_ACTIONS } from "./phone.ts";
import { PHONE_TASK_READONLY_ACTIONS } from "./phone-task.ts";
import { LOCALMCP_READONLY_ACTIONS } from "./localmcp.ts";
import { TMALL_READONLY_ACTIONS } from "./tmall.ts";
import { DEVICES_READONLY_ACTIONS } from "./devices.ts";
import { DESKTOP_READONLY_ACTIONS } from "./desktop.ts";
import type { HandDeps } from "./hand.ts";
import { PRACTICE_TOOL_NAME } from "./hand.ts";
import {
  CLEAN_BROWSER_TOOL_NAME,
  DESKTOP_TOOL_NAME,
  EMAIL_TOOL_NAME,
  FEISHU_TOOL_NAME,
  FILES_TOOL_NAME,
  LOCALMCP_TOOL_NAME,
  LOGGED_BROWSER_TOOL_NAME,
  TMALL_TOOL_NAME,
  DEVICES_TOOL_NAME,
  PHONE_TASK_TOOL_NAME,
  PHONE_TOOL_NAME,
  WECHAT_TOOL_NAME,
  WECOM_TOOL_NAME,
} from "./hand-tool.ts";
import { EXEC_TOOL_NAME } from "./exec.ts";
import { BASH_TOOL_NAME } from "./bash.ts";
import { TODO_RULES_TOOL_NAME } from "./todo-rules.ts";

const DOT_RECALL_TOOL_NAME = "dot_recall";

/** 直答能挂的一项只读查询工具（名字/能力描述/失败点名/只读动作白名单）。 */
export interface ReplyToolCapability {
  /** 直答工具名（query_*）。 */
  name: string;
  /** 提示词第 4 条里的能力描述。 */
  can: string;
  /** 失败点名的中文来源名。 */
  label: string;
  /** 直答只放行这些只读动作；写动作绝不能进来。 */
  actions: readonly string[];
  /** 提示词/清单里的展示顺序；缺省按声明顺序排在已知项后面。 */
  order?: number;
}

/** 给直答挂只读手时需要的依赖（由 index.ts 装配；测试可只给用到的字段）。 */
export interface ReplyHandMountEnv {
  db: LedgerDb;
  config: DotCoreConfig;
  handDeps: HandDeps;
  /** 待办口径文件路径（与 todo_rules 手共用）。 */
  todoRulesPath: string;
  /** 飞书凭据；null = 没配，飞书两路直答工具不挂。 */
  feishuCreds: FeishuCreds | null;
  /** ~/.allbot/dot 目录（ESP32 语音肢体状态文件在 <dotDir>/state/xiaozhi.json）。 */
  dotDir?: string;
}

/** 手目录条目。 */
export interface HandCatalogEntry {
  /** 工人手工具名（HandToolSpec.name / steps.tool）。 */
  name: string;
  /** 这只手的只读动作；直答工具的动作必须都在这里面。 */
  readOnlyActions: readonly string[];
  /** 直答可挂的只读查询工具；空数组 = 写手/不给直答。 */
  replyTools: readonly ReplyToolCapability[];
  /** 构造这只手的直答只读 runner（依赖不满足可返回 undefined）；只有 replyTools 非空才调用。 */
  createReplyRunners?: (env: ReplyHandMountEnv) => Array<ReplyToolRunner | undefined>;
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

/**
 * 大脑全部手的目录。顺序：先列只读查询能力（展示顺序由 order 定），再列写手。
 * 新增只读手只加一条；写手（replyTools 空）永远不会被直答挂上。
 */
export const HAND_CATALOG: readonly HandCatalogEntry[] = Object.freeze([
  {
    name: FEISHU_TOOL_NAME,
    readOnlyActions: FEISHU_READONLY_ACTIONS,
    replyTools: [
      {
        name: "query_schedule",
        can: "飞书主日历今天/明天的日程",
        label: "日程",
        actions: ["calendars", "events"],
        order: 1,
      },
      {
        name: "query_feishu_im",
        can: "飞书群的列表和群消息",
        label: "飞书",
        actions: ["chats", "messages"],
        order: 5,
      },
    ],
    createReplyRunners: (env) => [
      env.feishuCreds === null ? undefined : createScheduleToolRunner({ creds: env.feishuCreds }),
      createFeishuImToolRunner({ creds: env.feishuCreds }),
    ],
  },
  {
    name: WECOM_TOOL_NAME,
    readOnlyActions: WECOM_READONLY_ACTIONS,
    replyTools: [
      {
        name: "query_wecom",
        can: "企业微信的会话和消息（本地解密快照，可能滞后）",
        label: "企业微信",
        actions: ["status", "chats", "read", "history", "search"],
        order: 2,
      },
    ],
    createReplyRunners: (env) => [
      createWecomQueryToolRunner({
        paths: resolveWecomPaths(env.handDeps),
        enabled: env.config.wecom.enabled,
      }),
    ],
  },
  {
    name: EMAIL_TOOL_NAME,
    readOnlyActions: EMAIL_READONLY_ACTIONS,
    replyTools: [
      {
        name: "query_email",
        can: "邮箱的账号、收件列表和正文",
        label: "邮箱",
        actions: EMAIL_READONLY_ACTIONS,
        order: 3,
      },
    ],
    createReplyRunners: () => [createEmailQueryToolRunner()],
  },
  {
    name: WECHAT_TOOL_NAME,
    readOnlyActions: WECHAT_READONLY_ACTIONS,
    replyTools: [
      {
        name: "query_wechat",
        can: "微信的会话和消息（本地历史库，只读；先 chats 再 history）",
        label: "微信",
        actions: ["chats", "history"],
        order: 4,
      },
    ],
    createReplyRunners: (env) => [
      createWechatQueryToolRunner({ enabled: env.config.wechat.enabled, mcpUrl: env.config.wechat.mcp_url }),
    ],
  },
  {
    name: "personal_todo",
    readOnlyActions: ["query"],
    replyTools: [
      {
        name: "query_personal_todo",
        can: "邮箱、微信、企业微信、飞书四个来源里的个人待办（三态口径）",
        label: "待办",
        actions: ["query"],
        order: 6,
      },
    ],
    createReplyRunners: (env) => [createTodoRunner(env)],
  },
  {
    name: PHONE_TOOL_NAME,
    readOnlyActions: PHONE_READONLY_ACTIONS,
    replyTools: [
      {
        name: "query_phone",
        can: "手机上的状态与设备详情（电量/内存/存储/网络/显示/声音/热点/手电/前台）、共享目录文件列表、当前屏幕文字、已装应用、最近通知、本机通知历史（时间窗/App/关键词/分页，需通知使用权）、应用使用记录（时间窗/App 过滤，需使用情况访问权限）和通话状态（通过言出 APK，只读）",
        label: "手机",
        actions: PHONE_READONLY_ACTIONS,
        order: 7,
      },
    ],
    createReplyRunners: (env) => [
      createPhoneQueryToolRunner({
        enabled: env.config.phone.enabled,
        mcpUrl: env.config.phone.mcp_url,
        tokenFile: env.config.phone.token_file,
      }),
    ],
  },
  {
    name: DOT_RECALL_TOOL_NAME,
    readOnlyActions: ["read", "tasks", "task"],
    replyTools: [
      {
        name: "query_ledger",
        can: "账本里的最近任务和单个任务进度（只读）",
        label: "账本",
        actions: ["tasks", "task"],
        order: 8,
      },
    ],
    createReplyRunners: (env) => [createLedgerQueryToolRunner({ db: env.db })],
  },
  {
    name: "computer",
    readOnlyActions: COMPUTER_READONLY_ACTIONS,
    replyTools: [
      {
        name: COMPUTER_QUERY_TOOL_NAME,
        can: "本机电脑和家里 PC2 的状态、蓝牙设备、局域网邻居、进程和白名单目录（只读）",
        label: "电脑",
        actions: COMPUTER_READONLY_ACTIONS,
        order: 9,
      },
    ],
    createReplyRunners: () => [createComputerQueryToolRunner()],
  },
  {
    name: "esp32",
    readOnlyActions: ESP32_READONLY_ACTIONS,
    replyTools: [
      {
        name: ESP32_QUERY_TOOL_NAME,
        can: "ESP32 小智语音肢体的在线状态、最近连接/断开和最近一轮耗时（只读状态文件）",
        label: "小智",
        actions: ESP32_READONLY_ACTIONS,
        order: 10,
      },
    ],
    createReplyRunners: (env) => [
      createEsp32QueryToolRunner(env.dotDir === undefined ? {} : { dotDir: env.dotDir }),
    ],
  },
  {
    name: "web",
    readOnlyActions: WEB_READONLY_ACTIONS,
    replyTools: [
      {
        name: WEB_QUERY_TOOL_NAME,
        can: "联网只读查询：网页搜索（返回标题和摘要）和读取公网网页正文摘要（不登录不提交）",
        label: "联网",
        actions: WEB_READONLY_ACTIONS,
        order: 11,
      },
    ],
    createReplyRunners: () => [createWebQueryToolRunner()],
  },
  {
    name: "weather",
    readOnlyActions: WEATHER_READONLY_ACTIONS,
    replyTools: [
      {
        name: WEATHER_QUERY_TOOL_NAME,
        can: "中文城市的当前天气和 1–3 天预报（温度、体感、天气现象、湿度、风；只读，免 key）",
        label: "天气",
        actions: WEATHER_READONLY_ACTIONS,
        order: 12,
      },
    ],
    createReplyRunners: () => [createWeatherQueryToolRunner()],
  },
  // ── 下面的手可以读，但都有写动作或不在直答能力清单里：replyTools 为空 ──
  {
    name: PRACTICE_TOOL_NAME,
    readOnlyActions: ["list", "read"],
    replyTools: [],
  },
  {
    name: FILES_TOOL_NAME,
    readOnlyActions: ["list", "read"],
    replyTools: [],
  },
  {
    name: EXEC_TOOL_NAME,
    readOnlyActions: [],
    replyTools: [],
  },
  {
    name: BASH_TOOL_NAME,
    readOnlyActions: [],
    replyTools: [],
  },
  {
    name: DESKTOP_TOOL_NAME,
    readOnlyActions: DESKTOP_READONLY_ACTIONS,
    replyTools: [],
  },
  {
    name: LOGGED_BROWSER_TOOL_NAME,
    readOnlyActions: [],
    replyTools: [],
  },
  {
    name: CLEAN_BROWSER_TOOL_NAME,
    readOnlyActions: [],
    replyTools: [],
  },
  {
    name: PHONE_TASK_TOOL_NAME,
    readOnlyActions: PHONE_TASK_READONLY_ACTIONS,
    replyTools: [],
  },
  {
    name: LOCALMCP_TOOL_NAME,
    readOnlyActions: LOCALMCP_READONLY_ACTIONS,
    replyTools: [],
  },
  {
    name: TODO_RULES_TOOL_NAME,
    readOnlyActions: ["show"],
    replyTools: [],
  },
  {
    name: TMALL_TOOL_NAME,
    readOnlyActions: TMALL_READONLY_ACTIONS,
    replyTools: [],
  },
  {
    name: DEVICES_TOOL_NAME,
    readOnlyActions: DEVICES_READONLY_ACTIONS,
    replyTools: [],
  },
]);

/** 展平目录里的直答只读工具（按 order 排序，缺省排在最后），并带上所属手名。 */
export function listReplyTools(
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): Array<ReplyToolCapability & { hand: string }> {
  const out: Array<ReplyToolCapability & { hand: string }> = [];
  let seq = 0;
  for (const entry of catalog) {
    for (const tool of entry.replyTools) {
      out.push({ ...tool, hand: entry.name, order: tool.order ?? 1000 + seq });
      seq += 1;
    }
  }
  return out.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
}

export type HandScope = "worker" | "reply";

export interface ClippedHands {
  /** 按 scope 实际挂上的手。 */
  mountedHands: HandCatalogEntry[];
  /** 按 scope 能看见但没挂上的手。 */
  missingHands: HandCatalogEntry[];
  /** 直答挂上的只读工具（worker scope 恒空）。 */
  mountedReplyTools: Array<ReplyToolCapability & { hand: string }>;
  /** 直答能看见但没挂上的只读工具（worker scope 恒空）。 */
  missingReplyTools: Array<ReplyToolCapability & { hand: string }>;
}

/**
 * 系统提示裁剪的唯一实现：按 scope 取「可用手清单」里实际挂上的部分和缺失部分。
 * - worker：mountedNames 是工人工具表里的手名；
 * - reply：mountedNames 是直答挂上的 query_* 工具名，只读手才进入候选，写手永远不可见。
 */
export function clipHands(
  scope: HandScope,
  mountedToolNames: readonly string[],
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): ClippedHands {
  const mounted = new Set(mountedToolNames);
  if (scope === "reply") {
    const all = listReplyTools(catalog);
    const mountedReplyTools = all.filter((t) => mounted.has(t.name));
    const missingReplyTools = all.filter((t) => !mounted.has(t.name));
    const mountedHandNames = new Set(mountedReplyTools.map((t) => t.hand));
    const visibleHands = catalog.filter((h) => h.replyTools.length > 0);
    return {
      mountedHands: visibleHands.filter((h) => mountedHandNames.has(h.name)),
      missingHands: visibleHands.filter((h) => !mountedHandNames.has(h.name)),
      mountedReplyTools,
      missingReplyTools,
    };
  }
  return {
    mountedHands: catalog.filter((h) => mounted.has(h.name)),
    missingHands: catalog.filter((h) => !mounted.has(h.name)),
    mountedReplyTools: [],
    missingReplyTools: [],
  };
}

/** 直答能不能用某个只读工具做某个动作：工具在目录里、动作在工具白名单里、也在所属手只读动作里。 */
export function replyToolAllowed(
  toolName: string,
  action: string,
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): boolean {
  const tool = listReplyTools(catalog).find((t) => t.name === toolName);
  if (tool === undefined) return false;
  if (!tool.actions.includes(action)) return false;
  const hand = catalog.find((h) => h.name === tool.hand);
  return hand !== undefined && hand.readOnlyActions.includes(action);
}

/** 提示词里的身份句注入（直答与工人共用；persona 的名字/头像合进各自角色句）。 */
export function identityInjection(scope: HandScope, persona?: PersonaSegments | null): string[] {
  if (scope === "reply") {
    // 2026-12-19：飞书/语音/手机共用这一句身份，承认是 alldot，别只绑飞书或自降成聊天助手。
    const line =
      persona === undefined || persona === null
        ? "你是 alldot，飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。"
        : `你是 ${persona.name}（${persona.avatar}），也就是 alldot；飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。`;
    return persona === undefined || persona === null
      ? [line]
      : [...[line], ...persona.rest, "下面这些规矩优先于上面的风格要求，冲突时按规矩来。"];
  }
  return [
    persona === undefined || persona === null
      ? "你是 dot 的工人，只做当前这一个任务。"
      : `你是 ${persona.name}（${persona.avatar}），dot 的工人，只做当前这一个任务。`,
  ];
}

function declName(decl: unknown): string | null {
  const fn = (decl as { function?: { name?: unknown } } | null)?.function;
  return fn !== undefined && typeof fn.name === "string" ? fn.name : null;
}

/**
 * 按手目录装配直答的只读工具聚合 runner：
 * - 只遍历 replyTools 非空的手（写手/不可给的永远不进）；
 * - 每只手的工具声明只保留目录里声明的 query_* 名字，多出来的不挂；
 * - 无依赖返回 undefined 的手自动跳过；一个都没有返回 undefined。
 * run 永不抛（子 runner 抛错折成文本），待办工具的 collectionFor/lastCollection 照旧透出。
 */
export function createReplyHandsToolRunner(
  env: ReplyHandMountEnv,
  catalog: readonly HandCatalogEntry[] = HAND_CATALOG,
): ReplyToolRunner | undefined {
  const tools: unknown[] = [];
  const byName = new Map<string, ReplyToolRunner>();
  const ordered: ReplyToolRunner[] = [];
  for (const entry of catalog) {
    if (entry.replyTools.length === 0 || entry.createReplyRunners === undefined) continue;
    let runners: Array<ReplyToolRunner | undefined>;
    try {
      runners = entry.createReplyRunners(env);
    } catch {
      continue;
    }
    const allowed = new Set(entry.replyTools.map((t) => t.name));
    for (const runner of runners) {
      if (runner === undefined || runner === null) continue;
      ordered.push(runner);
      for (const decl of runner.tools) {
        const name = declName(decl);
        if (name === null || !allowed.has(name)) continue;
        if (!byName.has(name)) byName.set(name, runner);
        tools.push(decl);
      }
    }
  }
  if (ordered.length === 0) return undefined;
  const withCollection = ordered.find((r) => typeof r.collectionFor === "function");
  const withLast = ordered.find((r) => typeof r.lastCollection === "function");
  const failPrefix = (name: string): string => {
    const cap = listReplyTools(catalog).find((t) => t.name === name);
    return `${cap?.label ?? name}查询失败：`;
  };
  return {
    tools,
    async run(name: string, argumentsJson: string, token?: string): Promise<string> {
      const owner = byName.get(name);
      if (owner === undefined) return `没有这个工具：${name}`;
      try {
        return await owner.run(name, argumentsJson, token);
      } catch (err) {
        return `${failPrefix(name)}${err instanceof Error ? err.message : String(err)}`;
      }
    },
    ...(withCollection === undefined
      ? {}
      : {
          collectionFor: (token: string) =>
            (withCollection as ReplyToolRunner & { collectionFor?: (t: string) => unknown }).collectionFor?.(token) ?? null,
        }),
    ...(withLast === undefined
      ? {}
      : {
          lastCollection: () =>
            (withLast as ReplyToolRunner & { lastCollection?: () => unknown }).lastCollection?.() ?? null,
        }),
  } as ReplyToolRunner;
}
