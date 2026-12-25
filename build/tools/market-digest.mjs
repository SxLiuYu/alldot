// charlie 行情快照推送（2026-12-09 从旧监控助手接管）。
// 数据源：新浪 hq.sinajs.cn（要带 Referer）。纯抓数，不花模型 token。
// 指数：上证 sh000001 / 深成 sz399001 / 创业板 sz399006 / 科创50 sh000688 / 沪深300 sh000300
//       国证算力 sz399363 / CSSW电子 sz399811
// 发送：走桥 v2 的事件提交端点（POST /dot/bridge/v2/outbox/events，notice 事件）。
// 凭据读 ~/.allbot/allbot.json 的 gateway.auth.token + ~/.allbot/dot/bridge-token；
// 会话读 ~/.allbot/dot/config.json 的 notify.feishu_app_chat_id（读不到报清晰错误，不硬编码）。
// 发送失败抛错、退出码 1，交给计划任务记录。
// 用法：node build/tools/market-digest.mjs [--push]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { submitOutboxEvent } from "./feishu-message-pipeline.mjs";

const INDICES = [
  { code: "sh000001", name: "上证" },
  { code: "sz399001", name: "深成指" },
  { code: "sz399006", name: "创业板" },
  { code: "sh000688", name: "科创50" },
  { code: "sh000300", name: "沪深300" },
  { code: "sz399363", name: "国证算力" },
  { code: "sz399811", name: "CSSW电子" },
];

function fmt(n) {
  return Number(n).toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

async function fetchQuotes(fetchImpl = fetch) {
  const list = INDICES.map((i) => i.code).join(",");
  const res = await fetchImpl(`https://hq.sinajs.cn/list=${list}`, {
    headers: { Referer: "https://finance.sina.com.cn" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`sina HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder("gbk").decode(buf);
  const out = [];
  for (const ind of INDICES) {
    const m = new RegExp(`hq_str_${ind.code}="([^"]*)"`).exec(text);
    if (m === null) throw new Error(`${ind.code} 没抓到`);
    const f = m[1].split(",");
    // 新浪字段：0 名称 1 今开 2 昨收 3 最新 4 最高 5 最低 …
    const last = Number(f[3]);
    const prev = Number(f[2]);
    if (!(last > 0) || !(prev > 0)) throw new Error(`${ind.code} 数据异常：${m[1].slice(0, 40)}`);
    const pct = ((last - prev) / prev) * 100;
    out.push({ name: ind.name, last, pct, time: f[30] ?? "" });
  }
  return out;
}

function compose(rows) {
  const lines = rows.map(
    (r) => `${r.name} ${fmt(r.last)} ${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(2)}%`,
  );
  const tech = rows.filter((r) => ["国证算力", "CSSW电子"].includes(r.name));
  const main = rows.filter((r) => ["上证", "创业板"].includes(r.name));
  const techMax = Math.max(...tech.map((r) => r.pct));
  const mainMax = Math.max(...main.map((r) => r.pct));
  const mood =
    techMax > mainMax * 2
      ? "科技明显强于大盘"
      : techMax < mainMax / 2
        ? "大盘强于科技"
        : "大盘与科技同向";
  const t = new Date();
  const hh = String(t.getHours()).padStart(2, "0");
  const mm = String(t.getMinutes()).padStart(2, "0");
  return `【Charlie 行情】A股快照 ${hh}:${mm}\n${lines.join("\n")}\n口径：${mood}（科技两指数 vs 上证/创业板）。数据：新浪实时。`;
}

/** 会话 id 从 dot 配置读；读不到报清晰错误，绝不硬编码真实 id。 */
export function readNotifyChatId({ homeDir = homedir(), readFile = readFileSync } = {}) {
  try {
    const dot = JSON.parse(readFile(join(homeDir, ".allbot", "dot", "config.json"), "utf8"));
    const chatId = dot?.notify?.feishu_app_chat_id;
    if (typeof chatId === "string" && chatId.trim() !== "") return chatId.trim();
  } catch {
    /* 下面统一报清晰错误 */
  }
  return "";
}

/** 提交一条 notice 事件到桥 v2；失败抛错，不静默。 */
export async function sendViaBridge(text, deps = {}) {
  const { homeDir = homedir(), readFile = readFileSync, fetchImpl = fetch, env = process.env } = deps;
  const chatId = readNotifyChatId({ homeDir, readFile });
  if (chatId === "") {
    throw new Error("没配 notify.feishu_app_chat_id：在 ~/.allbot/dot/config.json 的 notify.feishu_app_chat_id 里填会话 id");
  }
  await submitOutboxEvent(
    { kind: "notice", chatId, text },
    { homeDir, readFile, fetchImpl, env },
  );
  return chatId;
}

export async function main({ push = false, fetchImpl = fetch, homeDir = homedir(), readFile = readFileSync, env = process.env } = {}) {
  const rows = await fetchQuotes(fetchImpl);
  const text = compose(rows);
  console.log(text);
  if (push) {
    await sendViaBridge(text, { homeDir, readFile, fetchImpl, env });
    console.log("\n[pushed via bridge v2]");
  }
  return text;
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  await main({ push: process.argv.includes("--push") }).catch((err) => {
    console.error(`行情推送失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
