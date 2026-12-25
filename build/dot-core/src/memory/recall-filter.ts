/**
 * src/memory/recall-filter.ts —— DONG-5 按人/项目/话题/时间窗召回 + 结构化元数据推断。
 *
 * 纯函数模块：不读写磁盘、不依赖 index.ts（避免相互引用），老数据没有新字段时保守回退。
 */

export interface MemoryMetaFilter {
  person?: string;
  project?: string;
  topic?: string;
  from?: string;
  to?: string;
  query?: string;
}

const DAY_MS = 86_400_000;

// ── 日期工具 ──────────────────────────────────────────────────────────────────

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function startOfUtcDay(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function utcWeekdayIndex(ms: number): number {
  // 周一 = 0 … 周日 = 6
  return (new Date(ms).getUTCDay() + 6) % 7;
}

/**
 * 解析自然语言时间范围 / 起止日期，返回 ISO 日期/时间边界。
 * 「近7天」含今天在内共 7 天；日期边界闭区间由过滤方负责。
 */
export function parseMemoryTimeRange(text: string, nowMs: number = Date.now()): { from?: string; to?: string } {
  const s = (text ?? "").trim();
  if (s === "") return {};

  // 近 N 天 / 最近 N 天 / 过去 N 天
  const recent = /(?:近|最近|过去)\s*(\d{1,4})\s*天/.exec(s);
  if (recent !== null) {
    const n = Math.max(1, Number(recent[1]));
    return { from: isoDate(startOfUtcDay(nowMs) - (n - 1) * DAY_MS), to: isoDate(nowMs) };
  }

  // 显式起止：2026-12-20～2026-12-22 / 到 / 至 / ~ / .. / 空格连字符
  const range = /(\d{4}-\d{2}-\d{2}(?:[T ][0-9:.Z+-]+)?)\s*(?:～|~|至|到|—|\.\.|\s+-\s+)\s*(\d{4}-\d{2}-\d{2}(?:[T ][0-9:.Z+-]+)?)/.exec(s);
  if (range !== null) return { from: range[1], to: range[2] };
  // 单边起止：2026-12-20～（from）/ ～2026-12-22（to）
  const openFrom = /^(\d{4}-\d{2}-\d{2}(?:[T ][0-9:.Z+-]+)?)\s*(?:～|~|至|到|—|\.\.|\+)$/.exec(s);
  if (openFrom !== null) return { from: openFrom[1] };

  // 单个日期/时刻
  const single = /(\d{4}-\d{2}-\d{2}(?:[T ][0-9:.Z+-]+)?)/.exec(s);
  if (single !== null) return { from: single[1], to: single[1] };

  // 关键词：今天/昨天/前天/本周/上周
  if (s.includes("今天")) return { from: isoDate(nowMs), to: isoDate(nowMs) };
  if (s.includes("昨天")) {
    const d = isoDate(startOfUtcDay(nowMs) - DAY_MS);
    return { from: d, to: d };
  }
  if (s.includes("前天")) {
    const d = isoDate(startOfUtcDay(nowMs) - 2 * DAY_MS);
    return { from: d, to: d };
  }
  if (s.includes("本周")) {
    const monday = startOfUtcDay(nowMs) - utcWeekdayIndex(nowMs) * DAY_MS;
    return { from: isoDate(monday), to: isoDate(nowMs) };
  }
  if (s.includes("上周")) {
    const monday = startOfUtcDay(nowMs) - utcWeekdayIndex(nowMs) * DAY_MS;
    return { from: isoDate(monday - 7 * DAY_MS), to: isoDate(monday - DAY_MS) };
  }

  return {};
}

// ── 元数据推断（保守高精度） ──────────────────────────────────────────────────

const PERSON_STOP_WORDS = new Set([
  "客户", "同事", "老板", "团队", "对方", "大家", "用户", "朋友", "同学", "家人",
  "老师", "领导", "员工", "他们", "她们", "我们", "你们", "自己", "别人", "有人",
]);

const PROJECT_STOP_WORDS = new Set([
  "进度", "管理", "计划", "总结", "复盘", "归档", "需求", "文档", "代码", "任务",
  "列表", "里", "中", "上", "的", "要", "完", "已", "进展", "情况", "内容", "相关",
]);

function matchPerson(s: string): string | undefined {
  const at = /@([\u4e00-\u9fff]{2,4}|[A-Za-z][A-Za-z0-9_-]{1,20})/.exec(s);
  if (at !== null) return at[1];
  const conj = /(?:和|跟|与)([\u4e00-\u9fff]{2,3})(?=聊|说|谈|确认|沟通|讨论|商量|开会|见面|对接|汇报|同步)/.exec(s);
  if (conj !== null) {
    const name = conj[1];
    if (!PERSON_STOP_WORDS.has(name)) return name;
  }
  return undefined;
}

function matchProject(s: string): string | undefined {
  // 先看「在 X 项目里」句式，避免把「项目里…」当成项目名
  const inProject = /在\s*([^\s，。；;,的]{1,20}?)\s*项目(?:里|中|上)?/.exec(s);
  if (inProject !== null && !PROJECT_STOP_WORDS.has(inProject[1])) return inProject[1];
  const named = /(?:「|『|《)?项目(?!里|中|上)[\s:：]*([A-Za-z0-9][A-Za-z0-9_.-]{0,19}|[\u4e00-\u9fff]{1,10})/.exec(s);
  if (named !== null) {
    const raw = named[1].replace(/[的里中上]+$/, "");
    if (raw !== "" && !PROJECT_STOP_WORDS.has(raw)) return raw;
  }
  return undefined;
}

function matchTopics(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/#([\u4e00-\u9fffA-Za-z0-9_-]{1,20})/g)) {
    if (m[1] !== undefined && !out.includes(m[1])) out.push(m[1]);
  }
  const explicit = /(?:主题|话题)[:：]\s*([^\s，。；,;]{1,20})/.exec(s);
  if (explicit !== null && !out.includes(explicit[1])) out.push(explicit[1]);
  return out;
}

/** 从内容里保守提取 person/project/topics/occurred_at。普通文本不乱猜人名。 */
export function inferMemoryMeta(
  content: string,
  nowMs: number = Date.now(),
): { person?: string; project?: string; topics?: string[]; occurred_at?: string } {
  const s = (content ?? "").trim();
  const meta: { person?: string; project?: string; topics?: string[]; occurred_at?: string } = {};
  if (s === "") return meta;

  const person = matchPerson(s);
  if (person !== undefined) meta.person = person;
  const project = matchProject(s);
  if (project !== undefined) meta.project = project;
  const topics = matchTopics(s);
  if (topics.length > 0) meta.topics = topics;

  const range = parseMemoryTimeRange(s, nowMs);
  if (range.from !== undefined) meta.occurred_at = range.from;
  return meta;
}

// ── 过滤与排序 ────────────────────────────────────────────────────────────────

export interface FilterableMemory {
  content?: string;
  person?: string;
  project?: string;
  topics?: string[];
  scope?: string[];
  kind?: string;
  created_at?: string;
  occurred_at?: string;
}

function normName(v: string | undefined): string {
  return (v ?? "").trim().toLowerCase().replace(/^@/, "");
}

function itemDayMs(item: FilterableMemory): number | null {
  const raw = item.occurred_at ?? item.created_at;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function boundMs(bound: string, endOfDay: boolean): number | null {
  const b = bound.trim();
  if (b === "") return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(b);
  const ms = Date.parse(dateOnly ? `${b}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z` : b);
  return Number.isNaN(ms) ? null : ms;
}

const CJK_RUN = /[\u4e00-\u9fff]+/g;
const ALNUM_TOKEN = /[a-z0-9][a-z0-9_.+#-]*/g;

function tokenize(text: string, limit = 400): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const run of lower.match(CJK_RUN) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      out.add(run.slice(i, i + 2));
      if (out.size >= limit) return out;
    }
  }
  for (const word of lower.match(ALNUM_TOKEN) ?? []) {
    if (word.length >= 2) out.add(word);
    if (out.size >= limit) break;
  }
  return out;
}

function matchesQueryText(item: FilterableMemory, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  const content = (item.content ?? "").toLowerCase();
  if (content.includes(q)) return true;
  const qTokens = tokenize(q);
  if (qTokens.size === 0) return false;
  const contentTokens = tokenize(content);
  let overlap = 0;
  for (const t of qTokens) if (contentTokens.has(t)) overlap++;
  // 至少命中一半查询词，避免只撞一个通用二元组就把无关条目带进来
  return overlap / qTokens.size >= 0.5;
}

function matchesDateRange(item: FilterableMemory, from?: string, to?: string): boolean {
  const fromMs = from !== undefined ? boundMs(from, false) : null;
  const toMs = to !== undefined ? boundMs(to, true) : null;
  if (fromMs === null && toMs === null) return true;
  const day = itemDayMs(item);
  if (day === null) return false;
  if (fromMs !== null && day < fromMs) return false;
  if (toMs !== null && day > toMs) return false;
  return true;
}

/** 按 person / project / topic / 时间窗 / query 过滤；纯函数，不改原数组和原对象。 */
export function filterMemoriesByMeta<T extends FilterableMemory>(
  items: T[],
  filter: MemoryMetaFilter,
  nowMs: number = Date.now(),
): T[] {
  // nowMs 保留在签名里供调用方统一基准（时间窗目前由 from/to 显式传入）。
  void nowMs;
  const person = normName(filter.person);
  const project = normName(filter.project);
  const topic = (filter.topic ?? "").trim().replace(/^#/, "").toLowerCase();
  const query = (filter.query ?? "").trim();
  const hasDate = (filter.from ?? "").trim() !== "" || (filter.to ?? "").trim() !== "";

  return items.filter((item) => {
    if (person !== "" && normName(item.person) !== person) return false;
    if (project !== "" && normName(item.project) !== project) return false;
    if (topic !== "") {
      const inTopics = Array.isArray(item.topics) && item.topics.some((t) => normName(t).replace(/^#/, "") === topic);
      const inContent = (item.content ?? "").toLowerCase().includes(`#${topic}`);
      if (!inTopics && !inContent) return false;
    }
    if (hasDate && !matchesDateRange(item, filter.from, filter.to)) return false;
    if (query !== "" && !matchesQueryText(item, query)) return false;
    return true;
  });
}

function relevanceScore(query: string, item: FilterableMemory): number {
  const q = query.toLowerCase();
  let score = 0;
  for (const scope of item.scope ?? []) {
    if (scope !== "" && q.includes(scope.toLowerCase())) score += 0.5;
  }
  const qTokens = tokenize(q);
  if (qTokens.size > 0) {
    const contentTokens = tokenize(item.content ?? "");
    let overlap = 0;
    for (const token of qTokens) if (contentTokens.has(token)) overlap++;
    if (overlap > 0) score += 0.6 * (overlap / qTokens.size);
  }
  if (item.kind === "user") score *= 1.3;
  return Math.min(score, 1);
}

function sortByCreatedDesc<T extends FilterableMemory>(items: T[]): T[] {
  return [...items].sort((a, b) => (Date.parse(b.created_at ?? "") || 0) - (Date.parse(a.created_at ?? "") || 0));
}

/** GET /memory 列表用：meta 过滤后，有 query 按相关性降序，否则按 created_at 倒序。 */
export function applyMemoryQueryFilter<T extends FilterableMemory>(
  items: T[],
  filter: MemoryMetaFilter,
  nowMs: number = Date.now(),
): T[] {
  const query = (filter.query ?? "").trim();
  const metaOnly = filterMemoriesByMeta(items, { ...filter, query: undefined }, nowMs);
  if (query === "") return sortByCreatedDesc(metaOnly);

  const scored = metaOnly
    .map((item) => ({ item, score: relevanceScore(query, item) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (Date.parse(b.item.created_at ?? "") || 0) - (Date.parse(a.item.created_at ?? "") || 0);
    });
  return scored.map((s) => s.item);
}
