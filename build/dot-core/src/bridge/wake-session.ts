/**
 * src/bridge/wake-session.ts —— 离线唤醒 / 播报打断的纯状态机（ZAI-6）。
 *
 * 零 IO、零时间隐式依赖：所有时间都从参数传入，方便单测钉死每条规则。
 * 子进程只报转写文本，唤醒词/打断词判断统一在 TS 这一层做（keyword 归一化后子串匹配）。
 *
 * 状态：
 *   listening         正常监听，等唤醒词
 *   awaiting_command  刚唤醒，等下一句指令（默认 15s 窗口，超时产 wake_timeout）
 *   speaking          正在播报 TTS；打断词或唤醒词 → bargein；普通说话不打断
 */

export type WakeState = "listening" | "awaiting_command" | "speaking";

export interface WakeEvent {
  seq: number;
  type: "wake" | "command" | "bargein" | "wake_timeout";
  text?: string;
  at: number;
}

export interface WakeSessionOptions {
  keywords?: string[];
  bargeInEnabled?: boolean;
  commandWindowMs?: number;
  /** speaking 状态最长停留（防止 TTS 结束事件丢失卡死在 speaking）；默认 60000。 */
  maxSegmentWaitMs?: number;
}

export const DEFAULT_WAKE_KEYWORDS = ["你好查理", "嗨查理", "查理", "charlie", "小查"];
export const DEFAULT_BARGEIN_KEYWORDS = [
  "停一下",
  "别说了",
  "停止播放",
  "停止朗读",
  "打断",
  "安静",
  "别念了",
  "别讲了",
];

/** 去空白标点转小写，用于子串匹配。 */
export function normalizeSpeechText(text: string): string {
  let out = "";
  for (const ch of text.toLowerCase()) {
    if (/[\p{L}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}

interface KeywordHit {
  keyword: string;
  index: number;
}

/** 在归一化文本里找最早出现的关键词；同一起点取最长（「你好查理」优先于「查理」）。 */
function findEarliestKeyword(norm: string, keywords: string[]): KeywordHit | null {
  let best: KeywordHit | null = null;
  for (const raw of keywords) {
    const kw = normalizeSpeechText(raw);
    if (kw === "") continue;
    const idx = norm.indexOf(kw);
    if (idx < 0) continue;
    if (best === null || idx < best.index || (idx === best.index && kw.length > best.keyword.length)) {
      best = { keyword: kw, index: idx };
    }
  }
  return best;
}

function matchAnyKeyword(norm: string, keywords: string[]): string | null {
  for (const raw of keywords) {
    const kw = normalizeSpeechText(raw);
    if (kw !== "" && norm.includes(kw)) return kw;
  }
  return null;
}

export function createWakeSession(
  opts: WakeSessionOptions & { nowMs?: number } = {},
): {
  getState(): WakeState;
  onTranscript(text: string, nowMs: number): WakeEvent[];
  onTtsStart(): void;
  onTtsEnd(): void;
  tick(nowMs: number): WakeEvent[];
  setBargeInEnabled(v: boolean): void;
} {
  const keywords = opts.keywords ?? DEFAULT_WAKE_KEYWORDS;
  const commandWindowMs = opts.commandWindowMs ?? 15_000;
  const maxSegmentWaitMs = opts.maxSegmentWaitMs ?? 60_000;
  let bargeInEnabled = opts.bargeInEnabled !== false;

  let state: WakeState = "listening";
  let seq = 0;
  let awaitingSince: number | null = null;
  let speakingSince: number | null = null;
  /** 进入 speaking 之前的状态（awaiting_command 或 listening），TTS 正常结束后恢复。 */
  let preSpeakingState: "listening" | "awaiting_command" = "listening";

  function emit(type: WakeEvent["type"], text: string | undefined, at: number): WakeEvent {
    seq += 1;
    const ev: WakeEvent = { seq, type, at };
    if (text !== undefined) ev.text = text;
    return ev;
  }

  function resetAwaiting(): void {
    awaitingSince = null;
  }

  /** awaiting_command 超时检查：超时产 wake_timeout 并回 listening。 */
  function checkAwaitingTimeout(nowMs: number, out: WakeEvent[]): void {
    if (state !== "awaiting_command") return;
    if (awaitingSince !== null && nowMs - awaitingSince > commandWindowMs) {
      out.push(emit("wake_timeout", undefined, nowMs));
      state = "listening";
      resetAwaiting();
    }
  }

  function handleListening(text: string, norm: string, nowMs: number, out: WakeEvent[]): void {
    if (norm === "") return;
    const hit = findEarliestKeyword(norm, keywords);
    if (hit === null) return;
    const remainder = norm.slice(hit.index + hit.keyword.length);
    out.push(emit("wake", remainder, nowMs));
    if (remainder !== "") {
      out.push(emit("command", remainder, nowMs));
      state = "listening";
      resetAwaiting();
    } else {
      state = "awaiting_command";
      awaitingSince = nowMs;
    }
  }

  function onTranscript(text: string, nowMs: number): WakeEvent[] {
    const trimmed = (text ?? "").trim();
    if (trimmed === "") return [];
    const norm = normalizeSpeechText(trimmed);
    if (norm === "") return [];
    const out: WakeEvent[] = [];

    if (state === "listening") {
      handleListening(trimmed, norm, nowMs, out);
      return out;
    }

    if (state === "awaiting_command") {
      // 先处理超时：超时后回到 listening，再按 listening 规则处理当前这句。
      checkAwaitingTimeout(nowMs, out);
      if ((state as WakeState) === "listening") {
        handleListening(trimmed, norm, nowMs, out);
        return out;
      }
      const hit = findEarliestKeyword(norm, keywords);
      if (hit !== null) {
        const remainder = norm.slice(hit.index + hit.keyword.length);
        if (remainder === "") {
          // 纯唤醒词重复：刷新窗口，不产 command。
          awaitingSince = nowMs;
          return out;
        }
        out.push(emit("command", remainder, nowMs));
        state = "listening";
        resetAwaiting();
        return out;
      }
      out.push(emit("command", trimmed, nowMs));
      state = "listening";
      resetAwaiting();
      return out;
    }

    // speaking
    if (!bargeInEnabled) return out;
    const barge = matchAnyKeyword(norm, DEFAULT_BARGEIN_KEYWORDS);
    const wake = findEarliestKeyword(norm, keywords);
    if (barge === null && wake === null) return out;
    out.push(emit("bargein", trimmed, nowMs));
    state = "awaiting_command";
    awaitingSince = nowMs;
    speakingSince = null;
    preSpeakingState = "listening";
    return out;
  }

  function onTtsStart(): void {
    if (state === "speaking") return;
    preSpeakingState = state === "awaiting_command" ? "awaiting_command" : "listening";
    state = "speaking";
    speakingSince = null;
  }

  function onTtsEnd(): void {
    if (state !== "speaking") return;
    speakingSince = null;
    state = preSpeakingState;
    if (state === "listening") resetAwaiting();
  }

  function tick(nowMs: number): WakeEvent[] {
    const out: WakeEvent[] = [];
    if (state === "awaiting_command") {
      checkAwaitingTimeout(nowMs, out);
      return out;
    }
    if (state === "speaking") {
      speakingSince ??= nowMs;
      if (maxSegmentWaitMs > 0 && nowMs - speakingSince >= maxSegmentWaitMs) {
        // TTS 结束事件一直没来（播放器卡死/页面关了）：别永远卡在 speaking。
        speakingSince = null;
        state = preSpeakingState;
        if (state === "awaiting_command" && awaitingSince !== null && nowMs - awaitingSince > commandWindowMs) {
          state = "listening";
          resetAwaiting();
        }
      }
    }
    return out;
  }

  function setBargeInEnabled(v: boolean): void {
    bargeInEnabled = v;
  }

  return {
    getState: () => state,
    onTranscript,
    onTtsStart,
    onTtsEnd,
    tick,
    setBargeInEnabled,
  };
}
