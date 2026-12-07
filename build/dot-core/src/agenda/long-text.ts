/**
 * src/agenda/long-text.ts —— 阶段 E 的正文截断与完整正文分段存储。
 *
 * 规则：
 * - 提取用正文允许截断，但必须带明确标记和原始字节数，绝不声称是完整正文；
 * - 完整 HTML 超过单段上限时，按段分别存 artifact，由索引串连接，getFullBody
 *   能按序拼回；任一段被回收就明确报「正文已回收」，不静默返回残缺文本。
 */

import { createHash } from "node:crypto";
import { getArtifact, putArtifact, type LedgerDb } from "../ledger/index.ts";

/** 提取正文默认上限（字符），与现有 ingest 的 200_000 对齐。 */
export const DEFAULT_EXTRACT_LIMIT = 200_000;
/** 完整正文单 artifact 上限（字符），与现有 5_000_000 对齐。 */
export const DEFAULT_FULL_BODY_LIMIT = 5_000_000;
/** 超过这个长度的完整正文按段存；段上限保守取 1_000_000 字符。 */
export const FULL_BODY_SEGMENT_SIZE = 1_000_000;

export interface TruncatedBody {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** 截断提取正文并加显式标记；没截断则原样返回，标记字段仍带字节数。 */
export function truncateForExtraction(body: string, limit = DEFAULT_EXTRACT_LIMIT): TruncatedBody {
  const originalBytes = byteLength(body);
  if (body.length <= limit) return { text: body, truncated: false, originalBytes };
  const marker = `\n\n[已截断：原文 ${originalBytes} 字节，仅保留前 ${limit} 字符用于事项提取；完整正文另存 artifact]`;
  return { text: body.slice(0, limit) + marker, truncated: true, originalBytes };
}

export interface StoredFullBody {
  /** 单段 artifact hash；分段时是「idx:hash|idx:hash」索引串。 */
  hash: string;
  segments: number;
  originalBytes: number;
  truncatedByLimit: boolean;
}

/**
 * 存完整正文。超限部分不静默丢：若超过 maxChars 也明确标记；在 maxChars
 * 之内则按 FULL_BODY_SEGMENT_SIZE 分段存 artifact，段索引写进 hash 串。
 */
export function storeFullBody(
  db: LedgerDb,
  fullBody: string,
  maxChars = DEFAULT_FULL_BODY_LIMIT,
): StoredFullBody {
  const originalBytes = byteLength(fullBody);
  const truncatedByLimit = fullBody.length > maxChars;
  const text = truncatedByLimit
    ? fullBody.slice(0, maxChars) + `\n[已截断：原文 ${originalBytes} 字节，完整正文超出 ${maxChars} 字符上限]`
    : fullBody;
  if (text.length <= FULL_BODY_SEGMENT_SIZE) {
    return { hash: putArtifact(db, text).hash, segments: 1, originalBytes, truncatedByLimit };
  }
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += FULL_BODY_SEGMENT_SIZE) {
    const hash = putArtifact(db, text.slice(i, i + FULL_BODY_SEGMENT_SIZE)).hash;
    parts.push(`${parts.length}:${hash}`);
  }
  // 索引本身也是 artifact，取回时先读它；hash 字段仍可作为「fullBodyHash」引用。
  const indexHash = putArtifact(db, parts.join("|")).hash;
  return { hash: indexHash, segments: parts.length, originalBytes, truncatedByLimit };
}

/** 从 hash/索引串取回完整正文；任何分段缺失都返回 null（明确回收），不拼残缺文本。 */
export function loadFullBody(db: LedgerDb, hash: string): string | null {
  const first = getArtifact(db, hash);
  if (!first.found) return null;
  if (!/^\d+:[0-9a-f]{64}(\|\d+:[0-9a-f]{64})*$/.test(first.content)) return first.content;
  const entries = first.content.split("|").map((item) => {
    const [idx, segmentHash] = item.split(":");
    return { idx: Number(idx), hash: String(segmentHash) };
  });
  const ordered = [...entries].sort((a, b) => a.idx - b.idx);
  if (ordered.some((e, i) => e.idx !== i)) return null;
  const pieces: string[] = [];
  for (const entry of ordered) {
    const part = getArtifact(db, entry.hash);
    if (!part.found) return null;
    pieces.push(part.content);
  }
  return pieces.join("");
}

/** 分段 artifact 的 hash 清单，供保留清理一并回收，避免索引在段已删后成孤儿。 */
export function fullBodySegmentHashes(db: LedgerDb, hash: string): string[] {
  const index = getArtifact(db, hash);
  if (!index.found || !/^\d+:[0-9a-f]{64}(\|\d+:[0-9a-f]{64})*$/.test(index.content)) return [hash];
  return [hash, ...index.content.split("|").map((item) => String(item.split(":")[1]))];
}

/** 内容 hash 口径与 SourceEventStore.sourceEventHash 一致，供去重键复用。 */
export function longTextHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
