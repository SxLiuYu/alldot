/**
 * src/proactive/source-event-store.ts —— 来源事件保存与去重。
 *
 * 第 0 期只做基础设施：把 ProactiveMonitor 的结构化事件存进账本 artifacts，
 * 用 events 记一条带哈希链的事件，按 triggerId+sourceKey+contentHash 去重。
 * 不建任务、不调飞书、不解析正文。提案与提取由后续 agenda 模块处理。
 */

import { createHash } from "node:crypto";
import {
  appendEvent,
  getArtifact,
  putArtifact,
  queryEvents,
  type LedgerDb,
} from "../ledger/index.ts";
import type { SourceEventInput } from "./index.ts";

export const SOURCE_EVENT_TYPE = "source_event_recorded";

export interface SourceEventRow {
  id: string;
  triggerId: string;
  kind: "email" | "web";
  sourceKey: string;
  contentHash: string;
  occurredAt: string;
  subject?: string;
  from?: string;
  url?: string;
  bodyHash: string;
  /** 完整原始正文的 artifact hash；网页变化时有，取回用 getFullBody。 */
  fullBodyHash?: string;
  previousBodyHash?: string;
  diffHash?: string;
  eventSeq: number;
}

export interface RecordResult {
  isNew: boolean;
  event: SourceEventRow;
}

function hashOfText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function compact(value: string | undefined, max: number): string {
  return (value ?? "").slice(0, max);
}

export class SourceEventStore {
  private readonly db: LedgerDb;

  constructor(db: LedgerDb) {
    this.db = db;
  }

  /**
   * 保存一次来源变化。同一 triggerId + sourceKey + contentHash 只记一次。
   * 原文按 hash 进 artifacts；事件行只存 hash 与引用，不把正文塞进 triggers.json。
   */
  record(input: SourceEventInput): RecordResult {
    const triggerId = compact(input.triggerId, 200);
    const sourceKey = compact(input.sourceKey, 1000);
    const body = compact(input.body, 200_000);
    const contentHash = hashOfText(JSON.stringify([input.kind, sourceKey, body, input.diff ?? ""]));

    const existing = queryEvents(this.db, { type: SOURCE_EVENT_TYPE, limit: 10_000 })
      .map((e) => {
        try {
          return JSON.parse(e.payload_json) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((p) => p !== null && p["triggerId"] === triggerId && p["sourceKey"] === sourceKey && p["contentHash"] === contentHash);

    if (existing !== null && existing !== undefined) {
      return { isNew: false, event: this.decode(existing) };
    }

    const bodyHash = putArtifact(this.db, body).hash;
    // 完整正文单独按 hash 存，不截断；提取仍用上面的 body，互不干扰。
    const fullBody = input.fullBody === undefined ? undefined : compact(input.fullBody, 5_000_000);
    const fullBodyHash = fullBody === undefined ? undefined : putArtifact(this.db, fullBody).hash;
    const previousBodyHash = input.previousBody === undefined
      ? undefined
      : putArtifact(this.db, compact(input.previousBody, 200_000)).hash;
    const diffHash = input.diff === undefined ? undefined : putArtifact(this.db, compact(input.diff, 100_000)).hash;
    const id = `sev_${contentHash.slice(0, 16)}`;
    const payload = {
      id,
      triggerId,
      kind: input.kind,
      sourceKey,
      contentHash,
      occurredAt: input.occurredAt,
      subject: input.subject === undefined ? undefined : compact(input.subject, 500),
      from: input.from === undefined ? undefined : compact(input.from, 500),
      url: input.url === undefined ? undefined : compact(input.url, 2000),
      bodyHash,
      fullBodyHash,
      previousBodyHash,
      diffHash,
    };
    const appended = appendEvent(this.db, { type: SOURCE_EVENT_TYPE, payload });
    return { isNew: true, event: this.decode({ ...payload, eventSeq: appended.seq }) };
  }

  /** 按事件 ID 取记录与正文；找不到或正文已回收返回 null。 */
  get(id: string): { event: SourceEventRow; body: string } | null {
    const event = this.findById(id);
    if (event === null) return null;
    const body = this.getBody(event.bodyHash);
    return body === null ? null : { event, body };
  }

  /** 按 artifact hash 取回原文；artifact 被回收时返回 null。 */
  getBody(hash: string): string | null {
    const found = getArtifact(this.db, hash);
    return found.found ? found.content : null;
  }

  /** 取回网页完整原始正文；没存或已回收返回 null。 */
  getFullBody(id: string): string | null {
    const event = this.findById(id);
    if (event === null || event.fullBodyHash === undefined) return null;
    return this.getBody(event.fullBodyHash);
  }

  /** 按来源事件 ID 找记录，供审批与查重复用。 */
  findById(id: string): SourceEventRow | null {
    const hit = queryEvents(this.db, { type: SOURCE_EVENT_TYPE, limit: 10_000 })
      .map((e) => {
        try {
          return { seq: e.seq, payload: JSON.parse(e.payload_json) as Record<string, unknown> };
        } catch {
          return null;
        }
      })
      .find((item) => item !== null && item.payload["id"] === id);
    return hit === null || hit === undefined
      ? null
      : this.decode({ ...hit.payload, eventSeq: hit.seq });
  }

  private decode(payload: Record<string, unknown>): SourceEventRow {
    return {
      id: String(payload["id"] ?? ""),
      triggerId: String(payload["triggerId"] ?? ""),
      kind: payload["kind"] === "web" ? "web" : "email",
      sourceKey: String(payload["sourceKey"] ?? ""),
      contentHash: String(payload["contentHash"] ?? ""),
      occurredAt: String(payload["occurredAt"] ?? ""),
      subject: typeof payload["subject"] === "string" ? payload["subject"] : undefined,
      from: typeof payload["from"] === "string" ? payload["from"] : undefined,
      url: typeof payload["url"] === "string" ? payload["url"] : undefined,
      bodyHash: String(payload["bodyHash"] ?? ""),
      fullBodyHash: typeof payload["fullBodyHash"] === "string" ? payload["fullBodyHash"] : undefined,
      previousBodyHash: typeof payload["previousBodyHash"] === "string" ? payload["previousBodyHash"] : undefined,
      diffHash: typeof payload["diffHash"] === "string" ? payload["diffHash"] : undefined,
      eventSeq: Number(payload["eventSeq"] ?? 0),
    };
  }
}

/** 计算内容 hash，供调用方预估去重键。 */
export function sourceEventHash(input: SourceEventInput): string {
  return hashOfText(JSON.stringify([input.kind, input.sourceKey, input.body, input.diff ?? ""]));
}
