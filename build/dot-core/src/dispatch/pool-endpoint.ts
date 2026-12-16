/**
 * 读本机模型池（Agent2API）的地址与 key：默认 `~/.allbot/allbot.json` 的
 * `models.providers.local`。模型池客户端、启动自检、上线前脚本共用这一份口径。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_MODEL_ENDPOINT } from "./profile-models.ts";

export function readPoolEndpoint(
  configPath: string = join(homedir(), ".allbot", "allbot.json"),
): { baseUrl: string; apiKey: string } {
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as {
    models?: { providers?: { local?: { baseUrl?: string; apiKey?: string } } };
  };
  const local = raw.models?.providers?.local;
  const baseUrl = (local?.baseUrl ?? DEFAULT_MODEL_ENDPOINT).replace(/\/$/, "");
  const apiKey = local?.apiKey ?? "";
  if (apiKey === "" || apiKey === "local") {
    throw new Error("模型池的 key 还是占位符：跑 node build/tools/apply-allbot-config.mjs --api-key <key>");
  }
  return { baseUrl, apiKey };
}
