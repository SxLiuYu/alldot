/**
 * ESP32（xiaozhi v2.1.0 协议）语音肢体的桥接配置。
 *
 * 固件开机后先请求 OTA 地址拿 WebSocket 地址，再连 WS 发 hello 和 Opus 音频。
 * OTA 地址本身打补丁进固件：https://relay.sxliuyu.bond/dot/xz（Caddy 会剥掉 /dot）。
 * WS 地址由这里按公网入口拼出来并带一次性配置的 token，真正听音频的是
 * build/tools/xiaozhi_limb.py（Python sidecar，Opus 编解码 + VAD + 调大脑）。
 */

import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const XIAOZHI_TOKEN_FILENAME = "xiaozhi-token";
export const XIAOZHI_WS_PATH = "/ws/xiaozhi";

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
