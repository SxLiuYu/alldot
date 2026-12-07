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
  scanEventsDesc,
  type LedgerDb,
} from "../ledger/index.ts";
import type { SourceEventInput } from "./index.ts";
import { fullBodySegmentHashes, loadFullBody, storeFullBody, truncateForExtraction } from "../agenda/long-text.ts";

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
  /** 提取用正文的原始字节数；截断标记本身写进 artifact 正文。 */
  rawBodyBytes?: number;
  /** 提取用正文是否带截断标记。 */
  rawBodyTruncated?: boolean;
  /** 完整原始正文的 artifact hash；分段时是索引 artifact，按序可取回。 */
  fullBodyHash?: string;
  /** 完整正文的原始字节数；超长被上限截断时也要写明。 */
  fullBodyBytes?: number;
  /** 完整正文按段存时的段数；1 表示单 artifact。 */
  fullBodySegments?: number;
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

    const existing = scanEventsDesc(this.db, {
      type: SOURCE_EVENT_TYPE,
      pageSize: 500,
      maxEvents: 100_000,
      match: (event) => {
        try {
          const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
          return payload["triggerId"] === triggerId
            && payload["sourceKey"] === sourceKey
            && payload["contentHash"] === contentHash
            ? payload
            : null;
        } catch {
          return null;
        }
      },
    });

    if (existing !== null) {
      return { isNew: false, event: this.decode(existing) };
    }

    const rawBody = truncateForExtraction(body);
    const bodyHash = putArtifact(this.db, rawBody.text).hash;
    // 完整正文单独按 hash 存；超限时分段存 artifact，getFullBody 按索引拼回，互不干扰。
    const fullBody = input.fullBody === undefined ? undefined : storeFullBody(this.db, input.fullBody);
    const fullBodyHash = fullBody?.hash;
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
      rawBodyBytes: rawBody.originalBytes,
      rawBodyTruncated: rawBody.truncated,
      fullBodyBytes: fullBody?.originalBytes ?? null,
      fullBodySegments: fullBody?.segments ?? null,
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

  /** 取回网页完整原始正文；没存或任一段已回收返回 null，不拼残缺文本。 */
  getFullBody(id: string): string | null {
    const event = this.findById(id);
    if (event === null || event.fullBodyHash === undefined) return null;
    const stored = loadFullBody(this.db, event.fullBodyHash);
    return stored === null ? null : stored;
  }

  /** 完整正文的分段 artifact hash（含索引），供保留清理整体回收。 */
  fullBodyHashesOf(id: string): string[] {
    const event = this.findById(id);
    return event?.fullBodyHash === undefined ? [] : fullBodySegmentHashes(this.db, event.fullBodyHash);
  }

  /** 按来源事件 ID 找记录，供审批与查重复用。 */
  findById(id: string): SourceEventRow | null {
    const hit = scanEventsDesc(this.db, {
      type: SOURCE_EVENT_TYPE,
      pageSize: 500,
      maxEvents: 100_000,
      match: (event) => {
        try {
          const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
          return payload["id"] === id
            ? this.decode({ ...payload, eventSeq: event.seq })
            : null;
        } catch {
          return null;
        }
      },
    });
    return hit;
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
      rawBodyBytes: typeof payload["rawBodyBytes"] === "number" ? payload["rawBodyBytes"] : undefined,
      rawBodyTruncated: typeof payload["rawBodyTruncated"] === "boolean" ? payload["rawBodyTruncated"] : undefined,
      fullBodyBytes: typeof payload["fullBodyBytes"] === "number" ? payload["fullBodyBytes"] : undefined,
      fullBodySegments: typeof payload["fullBodySegments"] === "number" ? payload["fullBodySegments"] : undefined,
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
