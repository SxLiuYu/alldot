/**
 * src/bridge/bridge-voice-lifecycle.ts —— 8799 桥进程的语音唤醒 + 语音播报统一生命周期。
 *
 * 把唤醒 controller 懒创建、TTS 通知、唤醒 HTTP 路由处理、播报宿主启停从 server.ts 的
 * 巨型函数里收拢出来，保证 server.ts 的 createBridgeService / handleRequest / stop 复杂度不涨。
 */

import { readJsonBody, HttpError, sendEmpty, sendJson } from "./http.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createWakeController, handleWakeHttp, type WakeController } from "./wake-controller.ts";

/** 外部注入的语音播报句柄（由 build/dot-bridge/index.mjs 组装并注入，避免 bridge→proactive 依赖边）。 */
export interface VoiceAnnounceHandleLike {
  start(): void;
  announceResult(info: { taskId: string; text: string }): void;
  stop(): void;
}

export interface BridgeVoiceLifecycleOptions {
  dotDir: string;
  voiceAnnounce?: VoiceAnnounceHandleLike;
  wakeController?: WakeController;
  logger: (line: string) => void;
}

export interface BridgeVoiceLifecycle {
  currentWakeController(): WakeController;
  notifyTts(phase: "start" | "end"): void;
  startAnnounce(): void;
  announceResult(info: { taskId: string; text: string }): void;
  stopAll(): Promise<void>;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createBridgeVoiceLifecycle(opts: BridgeVoiceLifecycleOptions): BridgeVoiceLifecycle {
  let wake: WakeController | null = opts.wakeController ?? null;

  function currentWakeController(): WakeController {
    if (wake === null) wake = createWakeController({ dotDir: opts.dotDir });
    return wake;
  }

  return {
    currentWakeController,
    notifyTts(phase) {
      // 只有已经创建过唤醒实例才联动 TTS 状态，避免没开唤醒时被 TTS 触发建实例。
      wake?.notifyTts(phase);
    },
    startAnnounce() {
      opts.voiceAnnounce?.start();
    },
    announceResult(info) {
      opts.voiceAnnounce?.announceResult(info);
    },
    stopAll() {
      try {
        opts.voiceAnnounce?.stop();
      } catch {
        /* 停语音播报失败不挡关服务 */
      }
      return wake === null ? Promise.resolve() : wake.stop().catch(() => undefined);
    },
  };
}

/** 处理 /api/voice/wake/{status,config,events}；非这三条路径返回 false。 */
export async function handleWakeVoiceHttp(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  query: URLSearchParams,
  life: BridgeVoiceLifecycle,
): Promise<boolean> {
  if (path !== "/api/voice/wake/status" && path !== "/api/voice/wake/config" && path !== "/api/voice/wake/events") {
    return false;
  }
  const sub = path.slice("/api/voice/wake".length);
  const expectsPost = sub === "/config";
  if (expectsPost ? method !== "POST" : method !== "GET") {
    sendEmpty(res, 405, { Allow: expectsPost ? "POST" : "GET" });
    return true;
  }
  let body: unknown = null;
  if (method === "POST") {
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof HttpError ? err.code : "bad_json",
        message: `请求体不是合法 JSON：${errorText(err)}`,
      });
      return true;
    }
  }
  const result = await handleWakeHttp({
    method,
    sub,
    query,
    body,
    controller: life.currentWakeController(),
  });
  sendJson(res, result.status, result.body);
  return true;
}
