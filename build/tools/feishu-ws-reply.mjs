// 飞书直答的会话历史（feishu-ws 的直答上下文，单独成文件是为了能测——feishu-ws.mjs 一 import 就挂长连接）。
//
// D13（直答多轮上下文，非 AC 增强项）：
// - 只对**单聊**（chat_type === "p2p"）累积；群聊不保留历史（群里一句问一句答，不串上下文）；
// - 每个会话只留最近 N 轮「用户原话 + 直答正文」，N 默认 3，`DOT_REPLY_HISTORY_TURNS=0` 关闭；
// - 只存用户原话与直答正文：不存工具原始输出、不存任何凭据、不落盘（进程内 Map）；
// - 总长受 REPLY_MAX_CONTEXT_CHARS（4000）约束，超长从最旧一轮开始丢；
// - Map 上限 200 个 chat_id，超过按最近使用淘汰最旧的（LRU）。
//
// 这里只有可测的纯函数：调用方（feishu-ws.mjs）自己建 Map 并传进来。

/** 默认保留轮数（设计 §8 U6：默认 3 轮，可设 0 关闭）。 */
export const REPLY_HISTORY_DEFAULT_TURNS = 3;
/** 上下文总长上限，与 reply/index.ts 的 REPLY_MAX_CONTEXT_CHARS 对齐。 */
export const REPLY_HISTORY_MAX_CONTEXT_CHARS = 4000;
/** 内存里最多记多少个会话（LRU）。 */
export const REPLY_HISTORY_MAX_CHATS = 200;

const HISTORY_HEADER = "最近几轮对话（同一会话，旧的在前）：";

/** 轮数从环境变量取；没设/非法都回默认值，0 表示关闭。 */
function turnsFromEnv(env) {
  const raw = env?.DOT_REPLY_HISTORY_TURNS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return REPLY_HISTORY_DEFAULT_TURNS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return REPLY_HISTORY_DEFAULT_TURNS;
  return n;
}

function resolveTurns(opts) {
  if (opts !== undefined && Number.isInteger(opts.turns)) return opts.turns;
  return turnsFromEnv(opts?.env ?? process.env);
}

/**
 * 记一轮「用户问 + 直答正文」。群聊/空文本/关闭历史时什么都不做，返回 false。
 * opts.turns 覆盖环境变量；opts.maxChats 覆盖会话上限（测试用）。
 */
export function appendHistoryTurn(store, chatId, chatType, userText, replyText, opts = {}) {
  if (chatType !== "p2p") return false;
  const turns = resolveTurns(opts);
  if (turns <= 0) return false;
  const chat = String(chatId ?? "");
  const user = String(userText ?? "").trim();
  const reply = String(replyText ?? "").trim();
  if (chat === "" || user === "" || reply === "") return false;

  const kept = store.get(chat) ?? [];
  kept.push({ user, reply });
  while (kept.length > turns) kept.shift();

  // LRU：先删再插，Map 的插入顺序就是最近使用顺序。
  store.delete(chat);
  store.set(chat, kept);
  const maxChats = Number.isInteger(opts.maxChats) ? opts.maxChats : REPLY_HISTORY_MAX_CHATS;
  while (store.size > maxChats) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
  return true;
}

function render(kept) {
  const lines = [];
  for (const turn of kept) {
    lines.push(`问：${turn.user}`);
    lines.push(`答：${turn.reply}`);
  }
  return lines.join("\n");
}

/**
 * 拼出要塞进 context 的历史文本；没有历史/关闭历史时返回空串。
 * 超过总长上限就从最旧一轮开始丢；只剩一轮还超长时保留尾部（最新内容）。
 */
export function historyContext(store, chatId, opts = {}) {
  const turns = resolveTurns(opts);
  if (turns <= 0) return "";
  const chat = String(chatId ?? "");
  const kept = store.get(chat);
  if (kept === undefined || kept.length === 0) return "";
  // LRU touch：读也算用过。
  store.delete(chat);
  store.set(chat, kept);

  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : REPLY_HISTORY_MAX_CONTEXT_CHARS;
  let slice = kept.slice();
  let text = `${HISTORY_HEADER}\n${render(slice)}`;
  while (text.length > maxChars && slice.length > 1) {
    slice = slice.slice(1);
    text = `${HISTORY_HEADER}\n${render(slice)}`;
  }
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
}

// ── D12：直答失败时给用户的一句（哪些来源没查成） ─────────────────────────────
//
// 桥的失败响应里会带 failed_sources / attempted_sources / todo_sources（D12）；
// 飞书通道原来只有一句固定文案，现在按来源点名说清「哪些没查成」，
// 但仍不改「查询失败不自动建任务」这条（dispatchFeishuText 的失败分支只发说明）。

const FALLBACK_NOTICE_BASE = "这次查询没成功，所以没有可靠结果；我没有另外建任务。你稍后再问一次。";

const TODO_STATUS_TEXT = {
  ok: "查过了",
  not_configured: "没接上",
  failed: "查询失败",
  timeout: "超时",
  unparsed: "查到了但认不出条目",
  partial: "只读到一部分",
};

function namesOf(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((s) => typeof s === "string" && s.trim() !== "").map((s) => s.trim());
}

/**
 * 失败说明（三种分支 + 待办来源点名）：
 * - 只有基础说明（桥没给出任何来源）；
 * - 没查成的工具点名（failedSources；有 attemptedSources 时补一句「这次试过」）；
 * - 个人待办各来源的状态点名（todoSources 里非 ok 的）。
 */
export function buildFallbackNoticeText(failedSources, attemptedSources, todoSources) {
  const lines = [FALLBACK_NOTICE_BASE];
  const failed = namesOf(failedSources);
  const tried = namesOf(attemptedSources);
  if (failed.length > 0) {
    lines.push(`没查成的是：${failed.join("、")}${tried.length > 0 ? `（这次试过：${tried.join("、")}）` : ""}。`);
  }
  const todo = Array.isArray(todoSources)
    ? todoSources.filter((s) => s !== null && typeof s === "object" && typeof s.source === "string")
    : [];
  const todoBad = todo.filter((s) => s.status !== "ok" && s.status !== "partial");
  if (todoBad.length > 0) {
    const parts = todoBad.map((s) => {
      const status = TODO_STATUS_TEXT[s.status] ?? String(s.status ?? "");
      const detail = typeof s.detail === "string" && s.detail !== "" ? `：${s.detail}` : "";
      return `${s.source}（${status}${detail}）`;
    });
    lines.push(`个人待办来源里没查成：${parts.join("、")}。`);
  }
  const todoPartial = todo.filter((s) => s.status === "partial");
  if (todoPartial.length > 0) {
    const parts = todoPartial.map((s) => {
      const status = TODO_STATUS_TEXT[s.status] ?? String(s.status ?? "");
      const detail = typeof s.detail === "string" && s.detail !== "" ? `：${s.detail}` : "";
      return `${s.source}（${status}${detail}）`;
    });
    lines.push(`个人待办来源里只读到一部分：${parts.join("、")}。`);
  }
  return lines.join("\n");
}


/**
 * 直答正文发飞书前清掉 Markdown 符号（2026-12-15 08:12 真机：回给用户的是
 * `**滞后约 67 分钟**` 和一串反引号，手机上就是一堆星号）。飞书文本消息不渲染
 * Markdown，推送那条线（push.ts 的 toPushBody）早就这么做了，直答这条线漏了。
 * 只去符号不改字：**粗体**、__粗体__、`代码`、行首 # 标题、行首 - / * 列表符换成「· 」。
 */
export function stripMarkdownForFeishu(text) {
  return String(text ?? "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^([ \t]*)[-*+][ \t]+/gm, "$1· ")
    .trim();
}
