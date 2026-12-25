/**
 * src/proactive/voice-announce.ts —— 定时语音播报 + 主动结果播报（ZHU-6）。
 *
 * 纯调度/状态层，不 import bridge（RULE-4）：真正的出声由构造参数 `speak` 注入
 * （主会话传 bridge 的 speakOnPc）；摘要由 `summaryProvider` 注入。
 *
 * 规则：
 * - 配置持久化在 <dotDir>/state/voice-announce.json（slots 最近 14 天、spoken 最近 500 个 taskId）；
 * - tick 在本地 HH:mm 命中 schedule_times 且该日该时段未处理过时播一次；
 * - 勿扰时段（默认 22:00–08:00，支持跨午夜）到点也标记 slot 已处理但不播，早上不补播；
 * - announceTaskResult 同一 taskId 只播一次，并发同 taskId 只播一次；
 * - speak 串行队列执行，失败捕获成 speak_error，绝不外抛。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface VoiceAnnounceConfig {
  enabled: boolean;
  schedule_times: string[];
  quiet_start: string;
  quiet_end: string;
  speak_proactive: boolean;
}

export interface AnnounceResult {
  spoke: boolean;
  reason: string;
  text?: string;
}

export interface VoiceAnnouncerStatus {
  enabled: boolean;
  running: boolean;
  lastReason: string;
  lastText: string;
  lastSpeakAt: string | null;
}

export interface VoiceAnnouncerDeps {
  dotDir: string;
  config?: Partial<VoiceAnnounceConfig>;
  speak: (text: string) => Promise<unknown>;
  summaryProvider?: () => Promise<string> | string;
  onResult?: (r: AnnounceResult) => void;
}

export interface VoiceAnnouncer {
  tick(nowMs?: number): Promise<AnnounceResult>;
  announceTaskResult(
    input: { taskId: string; text: string; source?: string; isError?: boolean },
    nowMs?: number,
  ): Promise<AnnounceResult>;
  getStatus(): VoiceAnnouncerStatus;
  updateConfig(patch: Partial<VoiceAnnounceConfig>): void;
}

const DEFAULTS: VoiceAnnounceConfig = {
  enabled: true,
  schedule_times: ["09:00", "21:00"],
  quiet_start: "22:00",
  quiet_end: "08:00",
  speak_proactive: true,
};

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_SPEAK_CHARS = 200;
const MAX_SLOT_DAYS = 14;
const MAX_SPOKEN = 500;

function validHHmm(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return HHMM_RE.test(trimmed) ? trimmed : null;
}

function toMinutes(value: string | number): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.floor(value) : null;
  const valid = validHHmm(value);
  if (valid === null) return null;
  const m = HHMM_RE.exec(valid);
  return Number(m![1]) * 60 + Number(m![2]);
}

export function normalizeVoiceAnnounceConfig(raw?: Partial<VoiceAnnounceConfig> | null): VoiceAnnounceConfig {
  const r = raw ?? {};
  let schedule: string[];
  if (Array.isArray(r.schedule_times)) {
    const set = new Set<string>();
    for (const item of r.schedule_times) {
      const valid = validHHmm(item);
      if (valid !== null) set.add(valid);
    }
    schedule = [...set].sort();
  } else {
    schedule = [...DEFAULTS.schedule_times];
  }
  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULTS.enabled,
    schedule_times: schedule,
    quiet_start: validHHmm(r.quiet_start) ?? DEFAULTS.quiet_start,
    quiet_end: validHHmm(r.quiet_end) ?? DEFAULTS.quiet_end,
    speak_proactive: typeof r.speak_proactive === "boolean" ? r.speak_proactive : DEFAULTS.speak_proactive,
  };
}

/**
 * 是否处于勿扰时段。入参可以是 "HH:mm" 或当天分钟数；start/end 为 "HH:mm"。
 * 支持跨午夜（如 22:00–08:00）；start === end 视为不开启勿扰；非法输入返回 false。
 */
export function isInQuietHours(hhmmOrMinutes: string | number, start: string, end: string): boolean {
  const m = toMinutes(hhmmOrMinutes);
  const s = toMinutes(start);
  const e = toMinutes(end);
  if (m === null || s === null || e === null) return false;
  if (s === e) return false;
  if (s < e) return m >= s && m < e;
  return m >= s || m < e;
}

interface AnnounceState {
  slots: Record<string, string>;
  spoken: Record<string, number>;
  lastReason: string;
  lastText: string;
  lastSpeakAt: string | null;
}

function statePathOf(dotDir: string): string {
  return join(dotDir, "state", "voice-announce.json");
}

function loadState(path: string): AnnounceState {
  const empty: AnnounceState = { slots: {}, spoken: {}, lastReason: "", lastText: "", lastSpeakAt: null };
  try {
    const raw = JSON.parse(readFileText(path)) as Record<string, unknown>;
    return {
      slots: pickStringRecord(raw["slots"]),
      spoken: pickNumberRecord(raw["spoken"]),
      lastReason: typeof raw["lastReason"] === "string" ? raw["lastReason"] : "",
      lastText: typeof raw["lastText"] === "string" ? raw["lastText"] : "",
      lastSpeakAt: typeof raw["lastSpeakAt"] === "string" ? raw["lastSpeakAt"] : null,
    };
  } catch {
    return empty;
  }
}

function readFileText(path: string): string {
  return readFileSync(path, "utf8");
}

function pruneSlots(slots: Record<string, string>): Record<string, string> {
  const keys = Object.keys(slots).sort();
  if (keys.length === 0) return {};
  const dates: string[] = [];
  for (const k of keys) {
    const d = k.slice(0, 10);
    if (dates[dates.length - 1] !== d) dates.push(d);
  }
  if (dates.length <= MAX_SLOT_DAYS) return { ...slots };
  const keep = new Set(dates.slice(-MAX_SLOT_DAYS));
  const out: Record<string, string> = {};
  for (const k of keys) {
    if (keep.has(k.slice(0, 10))) out[k] = slots[k]!;
  }
  return out;
}

function pruneSpoken(spoken: Record<string, number>): Record<string, number> {
  const entries = Object.entries(spoken);
  if (entries.length <= MAX_SPOKEN) return { ...spoken };
  entries.sort((a, b) => a[1] - b[1]);
  return Object.fromEntries(entries.slice(-MAX_SPOKEN));
}

function saveState(path: string, state: AnnounceState): void {
  const pruned: AnnounceState = {
    slots: pruneSlots(state.slots),
    spoken: pruneSpoken(state.spoken),
    lastReason: state.lastReason,
    lastText: state.lastText,
    lastSpeakAt: state.lastSpeakAt,
  };
  state.slots = pruned.slots;
  state.spoken = pruned.spoken;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(pruned), "utf8");
    renameSync(tmp, path);
  } catch {
    /* 写盘失败不影响内存状态 */
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localHHmm(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function clipText(text: string): string {
  return text.length > MAX_SPEAK_CHARS ? text.slice(0, MAX_SPEAK_CHARS) : text;
}

function isQuietSummary(text: string): boolean {
  return text.startsWith("【不推送】") || text.startsWith("【无新增】");
}

function isQuietTaskText(text: string): boolean {
  return (
    text === "" ||
    text.includes("【不推送】") ||
    text.includes("【无新增】") ||
    text.includes("非交易时段")
  );
}

export function createVoiceAnnouncer(deps: VoiceAnnouncerDeps): VoiceAnnouncer {
  const path = statePathOf(deps.dotDir);
  let config: VoiceAnnounceConfig = normalizeVoiceAnnounceConfig(deps.config);
  const state: AnnounceState = loadState(path);
  let chain: Promise<unknown> = Promise.resolve();

  /** speak 串行队列：并发播报排队执行，避免多个 TTS 叠在一起。 */
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  function record(r: AnnounceResult, nowMs: number, persist: boolean): AnnounceResult {
    state.lastReason = r.reason;
    if (r.spoke && r.text !== undefined) {
      state.lastText = r.text;
      state.lastSpeakAt = new Date(nowMs).toISOString();
    }
    if (persist) saveState(path, state);
    try {
      deps.onResult?.(r);
    } catch {
      /* 回调异常不影响播报结果 */
    }
    return r;
  }

  async function tick(nowMs: number = Date.now()): Promise<AnnounceResult> {
    if (!config.enabled) return record({ spoke: false, reason: "disabled" }, nowMs, false);
    const hhmm = localHHmm(nowMs);
    if (!config.schedule_times.includes(hhmm)) {
      return record({ spoke: false, reason: "not_due" }, nowMs, false);
    }
    const slotKey = `${localDateKey(nowMs)} ${hhmm}`;
    if (state.slots[slotKey] !== undefined) {
      return record({ spoke: false, reason: "already_spoken" }, nowMs, false);
    }
    if (isInQuietHours(hhmm, config.quiet_start, config.quiet_end)) {
      // 勿扰到点也标记已处理：防 08:00 补播半夜这一条（不积压）。
      state.slots[slotKey] = "quiet_hours";
      return record({ spoke: false, reason: "quiet_hours" }, nowMs, true);
    }
    // 先占位并落盘，防并发重入重复播报。
    state.slots[slotKey] = "scheduled";
    saveState(path, state);

    if (deps.summaryProvider === undefined) {
      return record({ spoke: false, reason: "no_summary" }, nowMs, true);
    }
    let rawSummary: string;
    try {
      const value = await deps.summaryProvider();
      rawSummary = typeof value === "string" ? value : "";
    } catch {
      return record({ spoke: false, reason: "summary_error" }, nowMs, true);
    }
    const summary = rawSummary.trim();
    if (summary === "") return record({ spoke: false, reason: "no_summary" }, nowMs, true);
    if (isQuietSummary(summary)) return record({ spoke: false, reason: "quiet_text" }, nowMs, true);

    const text = clipText(summary);
    try {
      await enqueue(async () => {
        await deps.speak(text);
      });
    } catch {
      return record({ spoke: false, reason: "speak_error" }, nowMs, true);
    }
    return record({ spoke: true, reason: "scheduled", text }, nowMs, true);
  }

  async function announceTaskResult(
    input: { taskId: string; text: string; source?: string; isError?: boolean },
    nowMs: number = Date.now(),
  ): Promise<AnnounceResult> {
    if (!config.enabled) return record({ spoke: false, reason: "disabled" }, nowMs, false);
    if (!config.speak_proactive) {
      return record({ spoke: false, reason: "speak_proactive_off" }, nowMs, false);
    }
    const taskId = String(input?.taskId ?? "");
    if (taskId === "") return record({ spoke: false, reason: "bad_input" }, nowMs, false);
    if (state.spoken[taskId] !== undefined) {
      return record({ spoke: false, reason: "already_spoken" }, nowMs, false);
    }
    const raw = String(input?.text ?? "").trim();
    if (isQuietTaskText(raw)) {
      state.spoken[taskId] = nowMs;
      return record({ spoke: false, reason: "quiet_text" }, nowMs, true);
    }
    const hhmm = localHHmm(nowMs);
    if (isInQuietHours(hhmm, config.quiet_start, config.quiet_end)) {
      // 勿扰期间到点的主动结果直接跳过并记 spoken：不积压到早上连播。
      state.spoken[taskId] = nowMs;
      return record({ spoke: false, reason: "quiet_hours" }, nowMs, true);
    }
    // 先占位落盘防并发双播（同步检查 + 同步写入在第一个 await 之前完成）。
    state.spoken[taskId] = nowMs;
    saveState(path, state);

    const text = clipText(raw);
    try {
      await enqueue(async () => {
        await deps.speak(text);
      });
    } catch {
      return record({ spoke: false, reason: "speak_error" }, nowMs, true);
    }
    return record({ spoke: true, reason: "proactive_result", text }, nowMs, true);
  }

  function getStatus(): VoiceAnnouncerStatus {
    return {
      enabled: config.enabled,
      running: config.enabled,
      lastReason: state.lastReason,
      lastText: state.lastText,
      lastSpeakAt: state.lastSpeakAt,
    };
  }

  function updateConfig(patch: Partial<VoiceAnnounceConfig>): void {
    const merged: Partial<VoiceAnnounceConfig> = { ...config };
    if (patch.enabled !== undefined) merged.enabled = patch.enabled;
    if (patch.schedule_times !== undefined) merged.schedule_times = patch.schedule_times;
    if (patch.quiet_start !== undefined) merged.quiet_start = patch.quiet_start;
    if (patch.quiet_end !== undefined) merged.quiet_end = patch.quiet_end;
    if (patch.speak_proactive !== undefined) merged.speak_proactive = patch.speak_proactive;
    config = normalizeVoiceAnnounceConfig(merged);
  }

  return { tick, announceTaskResult, getStatus, updateConfig };
}

function asRecordOrNull(v: unknown): Record<string, unknown> | null {
  if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  return null;
}

function pickStringRecord(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const rec = asRecordOrNull(v);
  if (rec === null) return out;
  for (const [k, val] of Object.entries(rec)) {
    if (typeof val === "string") out[k] = val;
  }
  return out;
}

function pickNumberRecord(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const rec = asRecordOrNull(v);
  if (rec === null) return out;
  for (const [k, val] of Object.entries(rec)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return out;
}

