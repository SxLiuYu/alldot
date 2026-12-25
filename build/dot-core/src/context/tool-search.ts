/**
 * src/context/tool-search.ts —— 工具目录搜索（移植自 ZCode 的 ToolSearch 机制）。
 *
 * ZCode 的工具目录很大（46+），全量声明随每轮请求发送既费 token 又干扰选择；
 * ToolSearch 让模型按关键词检索工具，其余工具以「延迟声明」的形式挂起。
 *
 * charlie 当前工具面只有 ~10 个，全量声明更省事，所以这个机制做成**阈值门控**：
 * 工具数超过 TOOL_SEARCH_THRESHOLD 才把 tool_search 挂进父工人工具表
 * （local-worker.ts 接线处）。现在它是休眠件——机制与测试先落地，工具面涨上去
 * 之前不会改变任何行为。这与 ZCode 的 ToolSearch 语义一致：检索返回的是
 * 工具声明本身（名字/描述/参数），真正的执行仍走六档闸门与账本。
 */

export const TOOL_SEARCH_THRESHOLD = 30;

export interface ToolDeclarationLike {
  type?: string;
  function?: {
    name?: string;
    description?: string;
    parameters?: unknown;
  };
  name?: string;
  description?: string;
  parameters?: unknown;
}

export function shouldEnableToolSearch(toolNames: readonly string[], threshold: number = TOOL_SEARCH_THRESHOLD): boolean {
  return toolNames.length > Math.max(1, threshold);
}

export const TOOL_SEARCH_TOOL_NAME = "tool_search";

export const TOOL_SEARCH_DECL = {
  type: "function",
  function: {
    name: TOOL_SEARCH_TOOL_NAME,
    description:
      "按关键词检索可用工具，返回工具名、说明与参数结构。工具目录很大时用它先找到合适的工具，再正常调用。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "关键词（工具名或用途，例如「截图」「发消息」「跑测试」）" },
        limit: { type: "number", description: "最多返回几条，默认 8" },
      },
    },
  },
} as const;

function declarationName(decl: ToolDeclarationLike): string {
  return decl.function?.name ?? decl.name ?? "";
}

function declarationDescription(decl: ToolDeclarationLike): string {
  return decl.function?.description ?? decl.description ?? "";
}

function declarationParametersText(decl: ToolDeclarationLike): string {
  try {
    return JSON.stringify(decl.function?.parameters ?? decl.parameters ?? {});
  } catch {
    return "{}";
  }
}

/** 关键词检索：名字/描述/参数结构里逐词匹配，名字命中权重最高。 */
export function searchToolDeclarations<T extends ToolDeclarationLike>(decls: readonly T[], query: string, limit = 8): T[] {
  const keywords = query.trim().toLowerCase().split(/[\s,，、]+/).filter((word) => word !== "");
  if (keywords.length === 0) return [];
  const scored = decls.map((decl) => {
    const name = declarationName(decl).toLowerCase();
    const description = declarationDescription(decl).toLowerCase();
    const parameters = declarationParametersText(decl).toLowerCase();
    let score = 0;
    for (const word of keywords) {
      if (name.includes(word)) score += 3;
      if (description.includes(word)) score += 2;
      if (parameters.includes(word)) score += 1;
    }
    return { decl, score };
  });
  return scored
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((item) => item.decl);
}

/** 把命中结果渲染成给模型看的文本（名字 + 描述 + 参数结构）。 */
export function formatToolSearchResults(decls: readonly ToolDeclarationLike[]): string {
  if (decls.length === 0) return "没有匹配的工具。换个关键词，或直接用现有工具收尾。";
  return decls
    .map((decl) => {
      const name = declarationName(decl);
      const description = declarationDescription(decl);
      return `- ${name}：${description.slice(0, 200)}\n  参数：${declarationParametersText(decl).slice(0, 300)}`;
    })
    .join("\n");
}
