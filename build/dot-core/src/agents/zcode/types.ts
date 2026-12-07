export type ZCodeRuntimeKind = "node" | "electron" | "fixture";

export interface ZCodeCapability {
  available: boolean;
  status: "available" | "unavailable" | "not_installed";
  version: string | null;
  runtime: ZCodeRuntimeKind | null;
  command: string | null;
  args: string[];
  zcodeCjs: string | null;
  zcodeExe: string | null;
  reason: string;
  probedAt: string;
  attempts: Array<{ runtime: string; command: string; ok: boolean; detail: string }>;
}

export interface DelegationBudget {
  tokens?: number | null;
  timeMs?: number | null;
}

export interface DelegationContract {
  taskId: string;
  milestoneId: string;
  goal: string;
  workspace: string;
  allowedPaths: string[];
  repository?: string | null;
  branch?: string | null;
  doneWhen: string[];
  budget: DelegationBudget;
  acceptanceCommands: string[];
  skills?: string[];
  sessionKey?: string | null;
  /** 仅用于无模型离线验收/本地降级，不是 ZCode 协议的一部分。 */
  localActions?: Array<{
    tool: string;
    action?: string;
    args?: Record<string, unknown>;
    target?: string;
  }>;
}

export interface ZCodeUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost?: number | null;
  eventId?: string | null;
}

export interface ZCodeStructuredFinish {
  summary: string;
  files: string[];
  tests: Array<{ command: string; ok: boolean; output?: string }>;
  cost: { tokens: number; amount?: number | null };
  sessionId?: string | null;
}

export interface DelegationResult {
  ok: boolean;
  path: "zcode" | "local";
  taskId: string;
  milestoneId: string;
  sessionId: string | null;
  runId: string;
  summary: string;
  files: string[];
  tests: Array<{ command: string; ok: boolean; output?: string }>;
  cost: { tokens: number; amount?: number | null };
  stepIds: string[];
  timedOut: boolean;
  error: string | null;
  rawEvents?: unknown[];
  /** 预检发现钩子没生效（eventCount=0 或钩子配置形状无效）；工头据此报 unavailable。 */
  hookNotEffective?: boolean;
  /** 同一 delegationId 已成功收尾时，本次直接复用旧结果。 */
  reused?: boolean;
}

export interface ZCodeStreamEvent {
  type: string;
  sessionId: string | null;
  parentId: string | null;
  parentSessionId: string | null;
  toolName: string | null;
  toolCallId: string | null;
  payload: Record<string, unknown>;
  raw: Record<string, unknown>;
}
