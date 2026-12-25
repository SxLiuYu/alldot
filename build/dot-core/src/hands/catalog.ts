/**
 * src/hands/catalog.ts —— 大脑手目录（单一来源，工单 04）。
 *
 * 工人（dispatch/local-worker）与直答（reply）都从这里取：
 *   - 可用手清单：每只手的工具名、只读动作、直答可挂的只读查询工具；
 *   - 系统提示裁剪：clipHands(scope, mountedNames) 按实际挂上的手/工具过滤，
 *     直答永远只看得到只读手（写手 replyTools 为空，挂不上也不进提示词）；
 *   - 身份注入：identityInjection(scope, persona) 统一生成「你是 …」身份句。
 *
 * HAND_CATALOG 由 hands/registry.ts 的 HAND_REGISTRY 派生，不再手写字面量。
 * 写动作（send/create/cancel/…）不进入 replyTools.actions；写操作仍走工人任务 + 审批。
 */

import type { DotCoreConfig } from "../config.ts";
import type { LedgerDb } from "../ledger/index.ts";
import type { PersonaSegments } from "../personalize/index.ts";
import type { ReplyToolRunner } from "../reply/index.ts";
import type { FeishuCreds } from "./feishu.ts";
import type { HandDeps } from "./shell.ts";
import { HAND_REGISTRY, toCatalogEntry } from "./registry.ts";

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

/**
 * 大脑全部手的目录。顺序：先列只读查询能力（展示顺序由 order 定），再列写手。
 * 条目全部来自 hands/registry.ts 的 HAND_REGISTRY。
 */
export const HAND_CATALOG: readonly HandCatalogEntry[] = Object.freeze(HAND_REGISTRY.map(toCatalogEntry));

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

const IDENTITY_TAIL = "飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。";

/** 直答身份句：默认/Charlie 直接叫 Charlie；用户另起了名字就说「也就是 Charlie」。 */
function replyIdentityLine(persona?: PersonaSegments | null): string {
  if (persona === undefined || persona === null) return `你是 Charlie，${IDENTITY_TAIL}`;
  const named = persona.name.trim().toLowerCase();
  if (named === "" || named === "charlie" || named === "charlie") {
    return `你是 Charlie（${persona.avatar}），${IDENTITY_TAIL}`;
  }
  return `你是 ${persona.name}（${persona.avatar}），也就是 Charlie；${IDENTITY_TAIL}`;
}

/** 提示词里的身份句注入（直答与工人共用；persona 的名字/头像合进各自角色句）。 */
export function identityInjection(scope: HandScope, persona?: PersonaSegments | null): string[] {
  if (scope === "reply") {
    // 2026-12-19：飞书/语音/手机共用这一句身份，承认是 Charlie，别只绑飞书或自降成聊天助手。
    const line = replyIdentityLine(persona);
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
