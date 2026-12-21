/**
 * src/bridge/message-entry-types.ts —— 统一消息入口对外/对内共享的类型。
 */

import type { LedgerDb } from "../ledger/index.ts";
import type { ReplyFn } from "../reply/index.ts";

export interface InternalInvokeRequest {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
}
export interface InternalInvokeResult {
  status: number;
  body: Record<string, unknown>;
}
/** 路由层注入：在同一个桥路由 handler 里调用已有内部 handler（不经过网络）。 */
export type InternalInvoke = (req: InternalInvokeRequest) => Promise<InternalInvokeResult>;

export type UnifiedKind = "answer" | "task" | "command";

/** 语音入口建任务的唯一受理确认文案；飞书入口保持静默，不念这句。 */
export const VOICE_TASK_ACK_TEXT = "收到，办完在飞书告诉你";

export interface UnifiedMessageBody {
  ok: boolean;
  kind?: UnifiedKind;
  text: string;
  /** 这次处理刻意不说话（例如任务已受理、结果由出口另发）：入口适配器不要补任何兜底文案。 */
  silent?: boolean;
  task_id?: string;
  error?: string;
  message?: string;
}

/** 入站附件（飞书图片/文件只传 key 与文件名；大脑据此让飞书手读取/下载/发送）。 */
export interface UnifiedAttachment {
  type?: string;
  image_key?: string;
  file_key?: string;
  file_name?: string;
}

/** 共享近期对话存储的入口侧可见面（src/conversation/index.ts 实现）。 */
export interface ConversationContextStore {
  /** opts（可选）：按本次读取覆盖轮数/字数上限（语音通道用更小的值，省 prompt tokens）。 */
  context(userKey: string, opts?: { turns?: number; maxChars?: number }): string;
  append(userKey: string, userText: string, replyText: string): boolean;
}

export interface UnifiedMessageDeps {
  db: () => LedgerDb;
  reply?: ReplyFn;
  /** 共享近期对话：直答上下文读它、答完写它；任务从 source_ref 读同一份。 */
  conversation?: ConversationContextStore;
  invoke: InternalInvoke;
  /** 幂等状态文件（message_id → 已处理结果）。 */
  statePath: string;
  /** 当前 persona（名字/头像）；确定性身份问句短路时用名字。 */
  persona?: () => { name: string; avatar?: string } | null;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface UnifiedMessageResult {
  status: number;
  body: UnifiedMessageBody;
}
