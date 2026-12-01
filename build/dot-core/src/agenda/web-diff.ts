/**
 * src/agenda/web-diff.ts —— 网页 diff 归一化（第 1 期阶段 C）。
 *
 * 第一版不引 DOM 库：把常见噪声节点（nav/footer/.timestamp 等）按标签或 class
 * 从正文里剥掉，再去空白、计算行级 diff。复杂页面以后再换真选择器引擎。
 */

export interface NormalizeOptions {
  /** 忽略的选择器，如 nav / footer / .timestamp / #ads。 */
  ignoreSelectors?: string[];
  /** 正文上限，超过只留变化附近片段。 */
  maxChars?: number;
}

/** 剥掉一个选择器对应的标签块。只处理简单标签名、.class、#id。 */
function stripSelector(text: string, selector: string): string {
  const s = selector.trim().toLowerCase();
  if (s === "") return text;
  if (s.startsWith(".")) {
    const name = s.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text.replace(new RegExp(`<[^>]*class=["'][^"']*\\b${name}\\b[^"']*["'][^>]*>[\\s\\S]*?<\\/[^>]+>`, "gi"), " ");
  }
  if (s.startsWith("#")) {
    const name = s.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return text.replace(new RegExp(`<[^>]*id=["']${name}["'][^>]*>[\\s\\S]*?<\\/[^>]+>`, "gi"), " ");
  }
  const name = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`<${name}\\b[^>]*>[\\s\\S]*?<\\/${name}>`, "gi"), " ");
}

/** HTML 转有限纯文本；噪声节点先剥掉。 */
export function normalizeWebBody(body: string, opts: NormalizeOptions = {}): string {
  let text = body;
  for (const sel of opts.ignoreSelectors ?? []) text = stripSelector(text, sel);
  text = text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const max = opts.maxChars ?? 200_000;
  return text.length > max ? text.slice(0, max) : text;
}

/** 行级 diff：只输出新增/删除行，超长只保留前 200 行。 */
export function diffWeb(previous: string, current: string): string {
  const a = new Set(previous.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const b = new Set(current.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const added = [...b].filter((l) => !a.has(l)).slice(0, 200);
  const removed = [...a].filter((l) => !b.has(l)).slice(0, 200);
  return [
    added.length > 0 ? `+ ${added.join("\n+ ")}` : "",
    removed.length > 0 ? `- ${removed.join("\n- ")}` : "",
  ].filter(Boolean).join("\n");
}

/** 归一化后内容 hash，用于判断是否实质变化。 */
export function webContentHash(normalized: string): string {
  // 避免引入额外依赖，用简单的字符串 hash；只用于相等判断，不用于安全。
  let h = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    h ^= normalized.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
