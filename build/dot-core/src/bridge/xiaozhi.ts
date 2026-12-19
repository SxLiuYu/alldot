/**
 * ESP32（xiaozhi v2.1.0 协议）语音肢体的桥接配置。
 *
 * 固件开机后先请求 OTA 地址拿 WebSocket 地址，再连 WS 发 hello 和 Opus 音频。
 * OTA 地址本身打补丁进固件：https://relay.sxliuyu.bond/dot/xz（Caddy 会剥掉 /dot）。
 * WS 地址由这里按公网入口拼出来并带一次性配置的 token，真正听音频的是
 * build/tools/xiaozhi_limb.py（Python sidecar，Opus 编解码 + VAD + 调大脑）。
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const XIAOZHI_TOKEN_FILENAME = "xiaozhi-token";
export const XIAOZHI_WS_PATH = "/ws/xiaozhi";
/** PC2 局域网代理向主电脑 8799 发心跳的路径（公网经 Caddy 剥掉 /dot 后到这里）。 */
export const XIAOZHI_LAN_HEARTBEAT_PATH = "/xiaozhi/lan-heartbeat";
/** /xz 判定局域网心跳新鲜的默认阈值（秒）。心跳每 ~20s 一次，80s 容忍约 4 次丢失。 */
export const DEFAULT_XIAOZHI_LAN_HEARTBEAT_MAX_AGE_SEC = 80;
/** 心跳时间戳比本机时间最多超前这么多毫秒仍算新鲜（容忍轻微时钟偏差）。 */
const HEARTBEAT_FUTURE_SKEW_MS = 60_000;

/** 把配置里的 ~ 展开成家目录（与 phone-mcp.ts 同一口径）。 */
function expandUserPath(path: string): string {
  const t = path.trim();
  if (t === "~") return homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return join(homedir(), t.slice(2));
  return t;
}

/** 读局域网代理的 token 文件；路径为空、读不到或内容为空都返回 null（调用方回落公网）。 */
export function readXiaozhiLanToken(tokenFile: string): string | null {
  const p = expandUserPath(tokenFile);
  if (p === "") return null;
  try {
    const token = readFileSync(p, "utf8").trim();
    return token === "" ? null : token;
  } catch {
    return null;
  }
}

export interface XiaozhiLanHeartbeat {
  updatedAt: string;
  epochMs: number;
}

/** 心跳文件路径：配置为空时用 <dotDir>/state/xiaozhi-lan-heartbeat.json。 */
export function resolveXiaozhiLanHeartbeatFile(
  configured: string | null | undefined,
  dotDir: string,
): string {
  const c = (configured ?? "").trim();
  if (c === "") return join(dotDir, "state", "xiaozhi-lan-heartbeat.json");
  return expandUserPath(c);
}

/** 读运行态心跳文件；不存在、JSON 坏、时间戳无法解析都返回 null。 */
export function readXiaozhiLanHeartbeat(file: string): XiaozhiLanHeartbeat | null {
  const p = expandUserPath(file);
  if (p === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const epochRaw = rec["updated_at_epoch_ms"];
  const isoRaw = rec["updated_at"];
  let epochMs = Number.NaN;
  if (typeof epochRaw === "number" && Number.isFinite(epochRaw)) {
    epochMs = epochRaw;
  } else if (typeof isoRaw === "string") {
    epochMs = Date.parse(isoRaw);
  }
  if (!Number.isFinite(epochMs)) return null;
  const updatedAt = typeof isoRaw === "string" && isoRaw !== "" ? isoRaw : new Date(epochMs).toISOString();
  return { updatedAt, epochMs };
}

/** 写运行态心跳时间戳（原子替换，不落任何 token）；返回写入内容。 */
export function writeXiaozhiLanHeartbeat(file: string, now: Date = new Date()): XiaozhiLanHeartbeat {
  const p = expandUserPath(file);
  if (p === "") throw new Error("心跳文件路径为空");
  const heartbeat: XiaozhiLanHeartbeat = {
    updatedAt: now.toISOString(),
    epochMs: now.getTime(),
  };
  const payload = {
    updated_at: heartbeat.updatedAt,
    updated_at_epoch_ms: heartbeat.epochMs,
  };
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(payload) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, p);
  return heartbeat;
}

export type XiaozhiLanFallbackReason =
  | "lan_disabled"
  | "device_mismatch"
  | "token_missing"
  | "heartbeat_missing"
  | "heartbeat_stale";

export interface XiaozhiOtaTargetOptions {
  /** 公网入口基地址（沿用 notify.approval_link_base）；为空时 build 阶段退回请求 Host。 */
  publicLinkBase?: string | null;
  /** 公网入口用的 token（readOrCreateXiaozhiToken 的结果）。 */
  publicToken: string;
  /** 局域网代理基地址（如 http://192.168.1.11:18811）；空串=不启用。 */
  lanBaseUrl?: string | null;
  /** 局域网 token 文件路径（支持 ~）；空串或读不到=回落公网。 */
  lanTokenFile?: string | null;
  /** 配置的设备过滤：非空时只给 Device-Id 匹配的请求下发局域网地址。 */
  deviceId?: string | null;
  /** 请求头里的 Device-Id。 */
  requestDeviceId?: string | null;
  /** 运行态心跳文件路径；空/未传=不检查心跳（兼容旧调用方）。服务端始终传默认路径。 */
  lanHeartbeatFile?: string | null;
  /** 心跳最大允许年龄（秒）；未传用默认 80s。 */
  lanHeartbeatMaxAgeSec?: number | null;
  /** 当前时间（毫秒），测试可注入。 */
  nowMs?: number;
}

export interface XiaozhiOtaTarget {
  linkBase: string | null;
  token: string;
  /** true=命中局域网代理；false=回落公网。 */
  lan: boolean;
  /** 回落公网的原因（仅 lan=false 时给，便于日志/排障）。 */
  fallbackReason?: XiaozhiLanFallbackReason;
}

/**
 * 选择 OTA 下发的入口：局域网配置齐全、token 文件能读到非空值（配了 device_id 时
 * Device-Id 还要匹配），且（传了心跳文件时）心跳在阈值内，才走局域网代理；
 * 否则原样回落公网入口。
 */
export function resolveXiaozhiOtaTarget(opts: XiaozhiOtaTargetOptions): XiaozhiOtaTarget {
  const publicTarget = (reason: XiaozhiLanFallbackReason): XiaozhiOtaTarget => ({
    linkBase: opts.publicLinkBase ?? "",
    token: opts.publicToken,
    lan: false,
    fallbackReason: reason,
  });
  const lanBase = (opts.lanBaseUrl ?? "").trim();
  const lanFile = (opts.lanTokenFile ?? "").trim();
  if (lanBase === "" || lanFile === "") return publicTarget("lan_disabled");
  const wantDevice = (opts.deviceId ?? "").trim();
  const gotDevice = (opts.requestDeviceId ?? "").trim();
  if (wantDevice !== "" && gotDevice !== wantDevice) return publicTarget("device_mismatch");
  const token = readXiaozhiLanToken(lanFile);
  if (token === null) return publicTarget("token_missing");
  const heartbeatFile = (opts.lanHeartbeatFile ?? "").trim();
  if (heartbeatFile !== "") {
    const heartbeat = readXiaozhiLanHeartbeat(heartbeatFile);
    if (heartbeat === null) return publicTarget("heartbeat_missing");
    const maxAgeSec =
      typeof opts.lanHeartbeatMaxAgeSec === "number" &&
      Number.isFinite(opts.lanHeartbeatMaxAgeSec) &&
      opts.lanHeartbeatMaxAgeSec > 0
        ? opts.lanHeartbeatMaxAgeSec
        : DEFAULT_XIAOZHI_LAN_HEARTBEAT_MAX_AGE_SEC;
    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const ageMs = nowMs - heartbeat.epochMs;
    if (ageMs > maxAgeSec * 1000 || ageMs < -HEARTBEAT_FUTURE_SKEW_MS) {
      return publicTarget("heartbeat_stale");
    }
  }
  return { linkBase: lanBase, token, lan: true };
}

/** 读 dot 目录下的 xiaozhi token；没有就生成一个随机 token 并落盘（0600，失败也不挡服务）。 */
export function readOrCreateXiaozhiToken(dotDir: string): string {
  const p = join(dotDir, XIAOZHI_TOKEN_FILENAME);
  try {
    const existing = readFileSync(p, "utf8").trim();
    if (existing !== "") return existing;
  } catch {
    /* 文件不存在/读不到：下面生成 */
  }
  const token = randomBytes(16).toString("hex");
  try {
    writeFileSync(p, token + "\n", { encoding: "utf8", mode: 0o600 });
  } catch {
    /* 写不进去也把 token 返回给本次 OTA；重启后换一把会连不上，日志由调用方打 */
  }
  return token;
}

export interface XiaozhiOtaOptions {
  /** 公网入口基地址（如 https://relay.sxliuyu.bond/dot）。为空时退回请求 Host 拼 ws://。 */
  linkBase?: string | null;
  /** 请求里的 Host 头（本地直连测试用）。 */
  host?: string | null;
  token: string;
  now?: Date;
}

/** 生成 xiaozhi 固件 OTA 响应（只保留它要的 websocket 与 server_time；不给 mqtt，避免固件走 MQTT）。 */
export function buildXiaozhiOtaResponse(opts: XiaozhiOtaOptions): Record<string, unknown> {
  const base = (opts.linkBase ?? "").trim();
  let wsUrl: string;
  if (base !== "") {
    let u: URL;
    try {
      u = new URL(base);
    } catch {
      throw new Error(`linkBase 不是合法 URL：${base}`);
    }
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = `${u.pathname.replace(/\/+$/, "")}${XIAOZHI_WS_PATH}`;
    u.search = "";
    u.hash = "";
    wsUrl = u.toString();
  } else {
    const host = (opts.host ?? "").trim() || "127.0.0.1:8799";
    wsUrl = `ws://${host}${XIAOZHI_WS_PATH}`;
  }
  wsUrl += `?token=${encodeURIComponent(opts.token)}`;
  const now = opts.now ?? new Date();
  return {
    websocket: { url: wsUrl, version: 1 },
    server_time: { timestamp: Math.floor(now.getTime() / 1000), timezone_offset: 480 },
  };
}
