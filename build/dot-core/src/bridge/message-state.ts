/**
 * src/bridge/message-state.ts —— 统一消息入口的幂等状态落盘（message_id → 已处理结果）。
 */

import { readFileSync } from "node:fs";

import { writeJsonAtomic } from "../fs/atomic-write.ts";
import type { UnifiedMessageBody } from "./message-entry-types.ts";

export const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const STATE_MAX_ENTRIES = 5000;

export interface StoredEntry {
  at: number;
  status: number;
  body: UnifiedMessageBody;
}

export function readState(path: string, log?: (line: string) => void): Record<string, StoredEntry> {
  try {
    const raw = readFileSync(path, "utf8");
    if (raw.trim() === "") return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries = (parsed as { entries?: unknown }).entries;
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) return {};
    const out: Record<string, StoredEntry> = {};
    for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const v = value as Record<string, unknown>;
      if (
        typeof v.at === "number" &&
        Number.isFinite(v.at) &&
        typeof v.status === "number" &&
        v.body !== null &&
        typeof v.body === "object" &&
        !Array.isArray(v.body) &&
        typeof (v.body as Record<string, unknown>).text === "string"
      ) {
        out[key] = { at: v.at, status: v.status, body: v.body as UnifiedMessageBody };
      }
    }
    return out;
  } catch (err) {
    if ((err as { code?: string })?.code !== "ENOENT") {
      log?.(`统一消息入口：幂等状态读不了，当空处理（${String(err).slice(0, 120)}）`);
    }
    return {};
  }
}

export function writeState(path: string, entries: Record<string, StoredEntry>, log?: (line: string) => void): void {
  try {
    const nowMs = Date.now();
    const keys = Object.keys(entries);
    for (const key of keys) {
      const e = entries[key];
      if (e === undefined || nowMs - e.at >= STATE_TTL_MS) delete entries[key];
    }
    const kept = Object.keys(entries)
      .sort((a, b) => (entries[a]?.at ?? 0) - (entries[b]?.at ?? 0))
      .slice(-STATE_MAX_ENTRIES);
    const pruned: Record<string, StoredEntry> = {};
    for (const key of kept) {
      const e = entries[key];
      if (e !== undefined) pruned[key] = e;
    }
    const result = writeJsonAtomic(
      path,
      { version: 1, entries: pruned },
      { log, logPrefix: "统一消息入口：" },
    );
    if (!result.ok) {
      log?.(`统一消息入口：幂等状态写不了（${String(result.error ?? "未知错误").slice(0, 120)}）`);
    }
  } catch (err) {
    log?.(`统一消息入口：幂等状态写不了（${String(err).slice(0, 120)}）`);
  }
}
