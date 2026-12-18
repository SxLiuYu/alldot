// 飞书任务命令的纯逻辑：识别命令、短号解析、路径/档位解析、私聊限制。
// 这里不读凭据、不挂长连接、不 import feishu-ws.mjs；文件系统操作由调用方注入。

import { dirname } from "node:path";

// 设置/任务类白话命令解析已迁入大脑（build/dot-core/src/bridge/message-commands.ts）；
// 这里只 re-export，旧调用方与测试不变。
export { normalizeCommandText, parseFeishuCommand } from "../dot-core/src/bridge/message-commands.ts";

// 短号查任务/取消候选已与大脑统一消息入口同源（build/dot-core/src/bridge/message-tasks.ts）；
export { findTaskByShort, listCancelCandidates } from "../dot-core/src/bridge/message-tasks.ts";

const QUOTED_PATH_RE = /["“]([^"”]+)["”]/g;
const BARE_PATH_RE = /[A-Za-z]:[\\/][^\s"'“”，。；;、）)]+/;
// 引号里只有「开头就是绝对路径」才当路径：盘符、UNC、/ 或 ~ 开头。
// 句中带斜杠不够（"A/B 测试"、网址都会被误判成路径）。
const PATH_LIKE_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~)/;

function normalizedPath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 从整句话里提路径。引号优先；否则取 Windows 绝对路径，右边界排除空格与中文标点。
 * realpathSync / statSync 由调用方注入，测试不碰真文件。
 */
export function resolveWorkspaceFromText(text, deps = {}) {
  const quotes = [...text.matchAll(QUOTED_PATH_RE)].map((m) => String(m[1] ?? "").trim());
  const quoted = quotes.find((q) => q !== "" && PATH_LIKE_RE.test(q)) ?? "";
  const raw = quoted !== "" ? quoted : BARE_PATH_RE.exec(text)?.[0] ?? "";
  if (raw === "") return { found: false };

  let real;
  try {
    real = (deps.realpathSync ?? ((p) => p))(raw);
  } catch {
    return { found: true, ok: false, message: `没这个目录：${raw}，任务没建` };
  }
  let st;
  try {
    st = (deps.statSync ?? (() => ({ isDirectory: () => true, isFile: () => false })))(real);
  } catch {
    return { found: true, ok: false, message: `没这个目录：${raw}，任务没建` };
  }
  if (typeof st?.isFile === "function" && st.isFile()) real = dirname(real);

  const p = normalizedPath(real);
  const forbidden = [deps.homeDir, deps.appDataDir, deps.repoRoot]
    .filter((v) => typeof v === "string" && v.trim() !== "")
    .map(normalizedPath);
  if (forbidden.some((f) => p === f || p.startsWith(`${f}/`))) {
    return { found: true, ok: false, message: "这个目录不能当工作区" };
  }
  return { found: true, ok: true, workspace: real };
}

/** 建任务的 argv：始终走数组，不拼 shell 字符串。 */
export function buildDispatchArgs(intent, workspace, profile) {
  return ["build/tools/run-dispatcher.mjs", "dispatch", intent, "--workspace", workspace, "--profile", profile];
}

/** 档位只认显式说法：省钱档 / cheap 档、认真档 / strong 档；零散词不算。 */
export function parseProfileFromText(text) {
  const t = String(text ?? "").toLowerCase();
  if (/省钱档|cheap\s*档/.test(t)) return "cheap";
  if (/认真档|strong\s*档/.test(t)) return "strong";
  return "balanced";
}

/** 读私聊命令白名单：loadConfig 读同一份 dot 配置；失败时只读旧推送目标兜底。 */
export function readCommandChatIds(configPath, deps = {}) {
  try {
    const cfg = deps.loadConfig(configPath, { missingOk: true });
    const ids = Array.isArray(cfg?.feishu?.command_chat_ids)
      ? cfg.feishu.command_chat_ids.filter((v) => typeof v === "string" && v.trim() !== "").map((v) => v.trim())
      : [];
    if (ids.length > 0) return ids;
    const fallback = typeof cfg?.notify?.feishu_app_chat_id === "string" ? cfg.notify.feishu_app_chat_id.trim() : "";
    return fallback === "" ? [] : [fallback];
  } catch (err) {
    deps.log?.("读命令白名单失败，回落 notify.feishu_app_chat_id", String(err).slice(0, 160));
    try {
      const raw = JSON.parse(deps.readFileSync(configPath, "utf8"));
      const fallback = typeof raw?.notify?.feishu_app_chat_id === "string" ? raw.notify.feishu_app_chat_id.trim() : "";
      return fallback === "" ? [] : [fallback];
    } catch {
      return [];
    }
  }
}

export const PRIVATE_ONLY_TEXT = "这个命令只在私聊里用";

/** 命令和消息里的路径只在 p2p + 白名单会话里生效。 */
export function isPrivateCommandAllowed(msg, chatIds) {
  if (msg?.chat_type !== "p2p") return false;
  const id = typeof msg?.chat_id === "string" ? msg.chat_id : "";
  return Array.isArray(chatIds) && chatIds.includes(id);
}
