#!/usr/bin/env node
/**
 * 架构边界检查（新人接手认知成本第 3 步 A）：4 条规则 + ratchet 基线。
 *
 * 规则：
 *   RULE-1 手/工具名只许在 src/hands/tool-names.ts 定义一次，其他文件只 import 不定义。
 *   RULE-2 src/outbox/ 之外禁止直接调飞书 SDK / 发外网（fetch、http(s).request、WebSocket 等）。
 *   RULE-3 只有 src/ledger/ 写任务状态表（INSERT / UPDATE / DELETE / REPLACE）；
 *          其他目录只能调 ledger 导出的写函数。
 *   RULE-4 依赖方向：hands 不依赖 dispatch；proactive 不直连 bridge；
 *          maintenance 只依赖 ledger（不依赖其他业务模块）；模块依赖图无新增环。
 *
 * ratchet：首次运行把当前存量违规写进基线（允许清单），之后只拦新增；
 * 存量减少时自动收紧基线（只减不增）。基线位置：
 *   build/tools/guardrails/boundaries-baseline.json（随仓库提交，首次用 --update-baseline 生成）
 *
 * 用法：
 *   node build/tools/check-boundaries.mjs [--json] [--update-baseline] [--self-test]
 * 退出码：0 无新增违规 / 1 有新增违规 / 2 参数错误
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const DEFAULT_SRC_DIR = join(REPO_ROOT, "build", "dot-core", "src");
const DEFAULT_BASELINE_PATH = join(REPO_ROOT, "build", "tools", "guardrails", "boundaries-baseline.json");
// 允许写手/工具名字面量的定义点（唯一来源文件）：tool-names.ts（catalog.ts 已改为 HAND_REGISTRY 派生，不再定义名字面量）。
const NAME_DEF_FILES = new Set(["hands/tool-names.ts"]);

// RULE-1 已知手/工具名（_TOOL_NAME 常量清单），用来识别 name: "xxx" 形式的重复定义。
const CORE_TOOL_NAMES = [
  "feishu", "wecom", "email", "wechat", "phone", "phone_task", "localmcp", "tmall",
  "devices", "desktop", "logged_browser", "clean_browser", "personal_todo", "dot_recall",
  "computer", "esp32", "web", "weather", "practice", "files", "exec", "bash", "todo_rules",
];
const TASK_STATE_TABLES_FALLBACK = [
  "tasks", "milestones", "plans", "steps", "approvals", "decisions", "locks", "workers",
  "snapshots", "artifacts", "events", "spend_ledger", "todo_items",
  "agenda_extraction_budget", "agenda_extraction_retry", "agenda_cleanup_state",
  "agenda_sources", "agenda_proposals",
];

function normPath(p) {
  return p.split(sep).join("/");
}

export function listSourceFiles(srcDir) {
  const out = [];
  if (!existsSync(srcDir)) return out;
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (
        ent.name.endsWith(".ts") &&
        !ent.name.endsWith(".d.ts") &&
        !ent.name.includes(".test.")
      ) {
        out.push(full);
      }
    }
  };
  walk(srcDir);
  return out.sort();
}

/**
 * 统一源码扫描器（输出与输入等长，索引可对齐）：
 *   opts.blankLiterals=false → 只把行注释和块注释替换成空格（给 import / SQL 检测用）；
 *   opts.blankLiterals=true  → 注释 + 字符串/模板/正则内容都替换成空格，只留代码骨架（给复杂度用）。
 * 模板字符串的插值表达式按代码处理，支持模板嵌套，避免嵌套反引号把后文吞掉。
 */
function transformSource(text, opts = {}) {
  const blankMode = Boolean(opts.blankLiterals);
  const out = text.split("");
  const n = text.length;
  let i = 0;
  let prevSig = "";
  let prevWord = "";
  const frames = [{ kind: "code", interp: false, braceDepth: 0 }];
  const isRegexPrefix = (ch, word) => {
    if (["return", "typeof", "instanceof", "in", "of", "case", "delete", "void", "throw", "new", "else", "do", "yield", "await"].includes(word)) return true;
    return word === "" && (ch === "" || "(,=:[!&|?{};+-*%<>~^".includes(ch));
  };
  const putBlank = (idx) => {
    out[idx] = text[idx] === "\n" ? "\n" : " ";
  };
  const emitLiteral = (idx, ch) => {
    if (blankMode) putBlank(idx);
    else out[idx] = ch;
  };
  while (i < n) {
    const top = frames[frames.length - 1];
    const c = text[i];
    if (top.kind === "template") {
      if (c === "\\") {
        emitLiteral(i, c);
        if (i + 1 < n) emitLiteral(i + 1, text[i + 1]);
        i += 2;
        continue;
      }
      if (c === "`") {
        emitLiteral(i, c);
        i += 1;
        frames.pop();
        prevSig = "S";
        prevWord = "";
        continue;
      }
      if (c === "$" && text[i + 1] === "{") {
        out[i] = "$";
        out[i + 1] = "{";
        i += 2;
        frames.push({ kind: "code", interp: true, braceDepth: 0 });
        prevSig = "{";
        prevWord = "";
        continue;
      }
      emitLiteral(i, c);
      i += 1;
      continue;
    }
    const d = text[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && text[i] !== "\n") {
        putBlank(i);
        i += 1;
      }
      continue;
    }
    if (c === "/" && d === "*") {
      putBlank(i);
      putBlank(i + 1);
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        putBlank(i);
        i += 1;
      }
      if (i < n) {
        putBlank(i);
        putBlank(i + 1);
        i += 2;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      emitLiteral(i, c);
      i += 1;
      while (i < n) {
        const ch = text[i];
        if (ch === "\\") {
          emitLiteral(i, ch);
          if (i + 1 < n) {
            emitLiteral(i + 1, text[i + 1]);
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
        emitLiteral(i, ch);
        i += 1;
        if (ch === q || ch === "\n") break;
      }
      prevSig = "S";
      prevWord = "";
      continue;
    }
    if (c === "`") {
      emitLiteral(i, c);
      i += 1;
      frames.push({ kind: "template" });
      prevSig = "S";
      prevWord = "";
      continue;
    }
    if (c === "/" && isRegexPrefix(prevSig, prevWord)) {
      emitLiteral(i, c);
      i += 1;
      let inClass = false;
      while (i < n) {
        const ch = text[i];
        if (ch === "\\") {
          emitLiteral(i, ch);
          if (i + 1 < n) {
            emitLiteral(i + 1, text[i + 1]);
            i += 2;
            continue;
          }
          i += 1;
          continue;
        }
        emitLiteral(i, ch);
        i += 1;
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) break;
        else if (ch === "\n") break;
      }
      prevSig = "R";
      prevWord = "";
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(text[j])) j += 1;
      prevWord = text.slice(i, j);
      prevSig = text[j - 1];
      i = j;
      continue;
    }
    if (c === "{") {
      if (top.interp) top.braceDepth += 1;
      prevSig = c;
      prevWord = "";
      i += 1;
      continue;
    }
    if (c === "}") {
      if (top.interp && top.braceDepth === 0) {
        frames.pop();
      } else if (top.interp) {
        top.braceDepth -= 1;
      }
      prevSig = c;
      prevWord = "";
      i += 1;
      continue;
    }
    if (!/\s/.test(c)) {
      prevSig = c;
      prevWord = "";
    }
    i += 1;
  }
  return out.join("");
}

function stripComments(text) {
  return transformSource(text, { blankLiterals: false });
}

function blankLiterals(text) {
  return transformSource(text, { blankLiterals: true });
}

export function extractImports(noComments) {
  const imports = [];
  const add = (spec, typeOnly) => imports.push({ spec, typeOnly });
  let m;
  const reFrom = /\b(import|export)\s+(type\s+)?([^;'"]*?)\bfrom\s*["']([^"']+)["']/g;
  while ((m = reFrom.exec(noComments))) add(m[4], Boolean(m[2]));
  const reSide = /\bimport\s+["']([^"']+)["']/g;
  while ((m = reSide.exec(noComments))) add(m[1], false);
  const reReq = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = reReq.exec(noComments))) add(m[1], false);
  const reDyn = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = reDyn.exec(noComments))) add(m[1], false);
  const seen = new Set();
  return imports.filter((imp) => {
    const k = `${imp.spec}::${imp.typeOnly}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function resolveRelative(srcDir, fileAbs, spec) {
  if (!spec.startsWith(".")) return null;
  const target = normPath(relative(srcDir, resolve(dirname(fileAbs), spec)));
  if (target.startsWith("..")) return null;
  return target;
}

function moduleOf(rel) {
  return rel.includes("/") ? rel.split("/")[0] : rel;
}

/** 规则 1：工具名定义位置。 */
function scanRule1(files, noCommentsByFile) {
  const definitions = [];
  const known = new Set(CORE_TOOL_NAMES.map((s) => s.toLowerCase()));
  for (const [rel, text] of noCommentsByFile) {
    const reConst = /\b(?:export\s+)?const\s+([A-Z][A-Z0-9_]*_TOOL_NAME)\s*(?::[^=;\n]+)?=\s*["']([^"']+)["']/g;
    let m;
    while ((m = reConst.exec(text))) {
      definitions.push({ rel, kind: "const", label: m[1], value: m[2] });
      known.add(m[2].toLowerCase());
    }
    if (NAME_DEF_FILES.has(rel)) {
      const reName = /\bname\s*:\s*["']([a-z][a-z0-9_]*)["']/g;
      while ((m = reName.exec(text))) known.add(m[1].toLowerCase());
    }
  }
  const result = new Map();
  const push = (rel, label, value) => {
    if (NAME_DEF_FILES.has(rel)) return;
    const key = `${rel}::${label}="${value}"`;
    result.set(key, {
      count: 1,
      file: rel,
      detail: `定义手/工具名 ${label}="${value}"（只许在 src/hands/tool-names.ts 定义，其他目录只 import）`,
    });
  };
  for (const d of definitions) {
    if (d.kind === "const") push(d.rel, d.label, d.value);
  }
  for (const [rel, text] of noCommentsByFile) {
    if (NAME_DEF_FILES.has(rel)) continue;
    const reName = /\bname\s*:\s*["']([a-z][a-z0-9_]*)["']/g;
    let m;
    while ((m = reName.exec(text))) {
      if (known.has(m[1].toLowerCase())) push(rel, "name", m[1]);
    }
  }
  void files;
  return result;
}

/** 规则 2：outbox 外直接外发/飞书 SDK。用 count ratchet。 */
function collectRule2(srcDir, files, noCommentsByFile, codeByFile) {
  const result = new Map();
  const add = (rel, kind, count, note) => {
    if (count <= 0) return;
    const key = `${rel}::${kind}`;
    const prev = result.get(key);
    result.set(key, {
      count: (prev?.count ?? 0) + count,
      file: rel,
      detail: (cur, allowed) =>
        `${note} 出现 ${cur} 处（基线允许 ${allowed} 处；外发应走 src/outbox/）`,
    });
  };
  for (const file of files) {
    const rel = normPath(relative(srcDir, file));
    if (rel.startsWith("outbox/")) continue;
    const noComments = noCommentsByFile.get(rel) ?? "";
    const code = codeByFile.get(rel) ?? "";
    const count = (re) => (code.match(re) ?? []).length;
    add(rel, "fetch", count(/(?<![.\w$])fetch\s*\(/g), "外网 fetch");
    add(rel, "http-request", count(/\b(?:https?|undici)\s*\.\s*(?:request|get|fetch)\s*\(/g), "http(s) 请求");
    add(rel, "websocket", count(/\bnew\s+WebSocket\s*\(/g), "WebSocket 连接");
    add(rel, "axios", count(/\baxios\s*[.(]/g), "axios 调用");
    const imports = extractImports(noComments);
    for (const imp of imports) {
      if (imp.spec.startsWith(".") || imp.spec.startsWith("node:")) continue;
      if (/lark|feishu/i.test(imp.spec)) add(rel, `feishu-sdk:${imp.spec}`, 1, `飞书 SDK 导入 ${imp.spec}`);
    }
    const hosts = noComments.match(/open\.(?:feishu\.cn|larksuite\.com)/g) ?? [];
    add(rel, "feishu-api-host", hosts.length, "飞书开放平台地址");
  }
  return result;
}

/** 规则 3：ledger 之外直接写任务状态表。 */
function collectRule3(srcDir, files, noCommentsByFile, tables) {
  const result = new Map();
  const re = /\b(INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+[`"'[]?([a-z_][a-z0-9_]*)\b/gi;
  for (const file of files) {
    const rel = normPath(relative(srcDir, file));
    if (rel.startsWith("ledger/")) continue;
    const text = noCommentsByFile.get(rel) ?? "";
    let m;
    while ((m = re.exec(text))) {
      const table = m[2].toLowerCase();
      if (!tables.has(table)) continue;
      const keyword = m[1].replace(/\s+/g, " ").toUpperCase();
      const key = `${rel}::${keyword} ${table}`;
      const prev = result.get(key);
      result.set(key, {
        count: (prev?.count ?? 0) + 1,
        file: rel,
        detail: (cur, allowed) =>
          `直接写任务状态表 ${table}（${keyword}，${cur} 处，基线允许 ${allowed} 处；应调 src/ledger/ 的写函数）`,
      });
    }
  }
  return result;
}

/** 规则 4：依赖方向 + 模块环。 */
function collectRule4(srcDir, files, noCommentsByFile) {
  const result = new Map();
  const add = (key, file, detail) => {
    if (result.has(key)) return;
    result.set(key, { count: 1, file, detail: (cur, allowed) => `${detail}（${cur} 处，基线允许 ${allowed} 处）` });
  };
  const edges = new Map(); // module -> Set(module)
  for (const file of files) {
    const rel = normPath(relative(srcDir, file));
    const text = noCommentsByFile.get(rel) ?? "";
    const fromMod = moduleOf(rel);
    for (const imp of extractImports(text)) {
      if (imp.typeOnly) continue;
      const target = resolveRelative(srcDir, file, imp.spec);
      if (target === null) continue;
      const toMod = moduleOf(target);
      if (toMod !== fromMod) {
        if (!edges.has(fromMod)) edges.set(fromMod, new Set());
        edges.get(fromMod).add(toMod);
      }
      if (rel.startsWith("hands/") && target.startsWith("dispatch/")) {
        add(`dir:hands->dispatch::${rel}->${target}`, rel, `hands 不得依赖 dispatch（${rel} → ${target}）`);
      }
      if (rel.startsWith("proactive/") && target.startsWith("bridge/")) {
        add(`dir:proactive->bridge::${rel}->${target}`, rel, `proactive 不得直连 bridge（${rel} → ${target}）`);
      }
      if (
        rel.startsWith("maintenance/") &&
        !target.startsWith("ledger/") &&
        !target.startsWith("maintenance/")
      ) {
        add(`dir:maintenance-only-ledger::${rel}->${target}`, rel, `maintenance 只能依赖 ledger（${rel} → ${target}）`);
      }
    }
  }
  // 找出参与环的模块依赖边（u → v 且 v 能走回 u）。按边冻结，
  // 这样在存量环内部新增一条边也能拦住（只看 SCC 会漏）。
  const canReach = (from, target) => {
    const seen = new Set();
    const queue = [from];
    while (queue.length > 0) {
      const cur = queue.pop();
      if (cur === target) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of edges.get(cur) ?? []) queue.push(next);
    }
    return false;
  };
  for (const [from, tos] of [...edges.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    for (const to of [...tos].sort()) {
      if (!canReach(to, from)) continue;
      const key = `cycle-edge:${from}->${to}`;
      if (result.has(key)) continue;
      result.set(key, {
        count: 1,
        file: `src/${from} → src/${to}`,
        detail: (cur, allowed) =>
          `模块依赖环边 ${from} → ${to}（该边参与环，${cur} 条，基线允许 ${allowed} 条；不允许新增环）`,
      });
    }
  }
  return result;
}

function loadBaseline(path) {
  if (!existsSync(path)) return null;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (data?.version !== 1) return null;
    return data;
  } catch {
    return null;
  }
}

function writeBaseline(path, baseline) {
  mkdirSync(dirname(path), { recursive: true });
  const sorted = { ...baseline, rules: {} };
  for (const rule of Object.keys(baseline.rules).sort()) {
    const entries = Object.entries(baseline.rules[rule] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    sorted.rules[rule] = Object.fromEntries(entries);
  }
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
}

function formatViolation(rule, file, detail) {
  return `RULE-${rule} 违规：${file} ${detail}（存量已允许，仅新增拦截）`;
}

/**
 * 跑 4 条边界规则。opts:
 *   srcDir / baselinePath / updateBaseline / writeBaselineOnMissing
 */
export function checkBoundaries(opts = {}) {
  const srcDir = opts.srcDir ?? DEFAULT_SRC_DIR;
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const errors = [];
  const warnings = [];
  if (!existsSync(srcDir)) {
    return { ok: false, errors: [`缺少源码目录 ${srcDir}`], warnings, baselinePath, baselineGenerated: false };
  }
  const files = listSourceFiles(srcDir);
  const noCommentsByFile = new Map();
  const codeByFile = new Map();
  for (const file of files) {
    const rel = normPath(relative(srcDir, file));
    const raw = readFileSync(file, "utf8");
    const noComments = stripComments(raw);
    noCommentsByFile.set(rel, noComments);
    codeByFile.set(rel, blankLiterals(noComments));
  }

  // 表名从 ledger/schema.ts 动态拿，避免硬编码漏表。
  const tables = new Set(TASK_STATE_TABLES_FALLBACK);
  const schemaRel = "ledger/schema.ts";
  if (noCommentsByFile.has(schemaRel)) {
    const schemaText = noCommentsByFile.get(schemaRel);
    for (const m of schemaText.matchAll(/CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-z_][a-z0-9_]*)/gi)) {
      tables.add(m[1].toLowerCase());
    }
  }

  const scans = {
    "1": scanRule1(files, noCommentsByFile),
    "2": collectRule2(srcDir, files, noCommentsByFile, codeByFile),
    "3": collectRule3(srcDir, files, noCommentsByFile, tables),
    "4": collectRule4(srcDir, files, noCommentsByFile),
  };

  const totalCurrent = Object.fromEntries(
    Object.entries(scans).map(([rule, map]) => [
      rule,
      [...map.values()].reduce((sum, v) => sum + v.count, 0),
    ]),
  );

  const existing = loadBaseline(baselinePath);
  if (existing === null && !opts.updateBaseline) {
    return {
      ok: false,
      errors: [
        `缺少边界基线 ${baselinePath}；首次请运行 --update-baseline 生成并提交基线后再跑（不自动生成，避免棘轮失效）`,
      ],
      warnings,
      baselinePath,
      baselineGenerated: false,
    };
  }
  if (existing === null || opts.updateBaseline) {
    const baseline = {
      version: 1,
      generatedAt: new Date().toISOString(),
      note: "架构边界存量基线：只允许减少，不允许新增；由 build/tools/check-boundaries.mjs 维护",
      rules: {},
    };
    for (const [rule, map] of Object.entries(scans)) {
      baseline.rules[rule] = Object.fromEntries(
        [...map.entries()].map(([key, v]) => [key, v.count]).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    writeBaseline(baselinePath, baseline);
    const total = Object.values(totalCurrent).reduce((a, b) => a + b, 0);
    warnings.push(
      `${existing === null ? "首次运行生成" : "已更新"}边界基线（存量冻结）：${total} 条存量违规 → ${baselinePath}`,
    );
    return {
      ok: true,
      errors,
      warnings,
      baselinePath,
      baselineGenerated: true,
      totals: totalCurrent,
    };
  }

  const tightened = [];
  const baselineChanged = { current: false };
  for (const [rule, map] of Object.entries(scans)) {
    const allowedMap = existing.rules[rule] ?? {};
    existing.rules[rule] = existing.rules[rule] ?? {};
    const keys = new Set([...Object.keys(allowedMap), ...map.keys()]);
    for (const key of [...keys].sort()) {
      const entry = map.get(key);
      const cur = entry?.count ?? 0;
      const allowed = allowedMap[key] ?? 0;
      if (cur > allowed) {
        const rawDetail = entry?.detail;
        const detail =
          typeof rawDetail === "function"
            ? rawDetail(cur, allowed)
            : rawDetail ?? `新增违规（基线允许 ${allowed} 处）`;
        errors.push(formatViolation(rule, entry?.file ?? key, detail));
      } else if (cur < allowed) {
        tightened.push(`${rule}:${key} ${allowed}→${cur}`);
        if (cur === 0) delete existing.rules[rule][key];
        else existing.rules[rule][key] = cur;
        baselineChanged.current = true;
      }
    }
  }
  if (baselineChanged.current) {
    existing.generatedAt = new Date().toISOString();
    writeBaseline(baselinePath, existing);
    warnings.push(`边界基线已自动收紧：${tightened.length} 项（${tightened.slice(0, 5).join("，")}${tightened.length > 5 ? "…" : ""}）`);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    baselinePath,
    baselineGenerated: false,
    tightened: tightened.length,
    totals: totalCurrent,
  };
}

/** 自测：临时目录造 4 类违规，验证基线冻结后新增违规被拦。不改仓库源码。 */
export function selfTestBoundaries() {
  const root = mkdtempSync(join(tmpdir(), "dot-boundaries-selftest-"));
  const srcDir = join(root, "src");
  const baselinePath = join(root, "baseline.json");
  const write = (rel, content) => {
    const full = join(srcDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  try {
    write("hands/catalog.ts", 'export const CATALOG = ["feishu"];\n');
    write("hands/feishu.ts", 'export const FEISHU_TOOL_NAME = "feishu";\n');
    write("bridge/sender.ts", 'export async function send() { return fetch("https://open.feishu.cn/open-apis/x"); }\n');
    write("dispatch/scheduler.ts", 'export function tick(db) { db.prepare("UPDATE tasks SET state = ?").run("done"); }\n');
    write("proactive/hook.ts", 'import { push } from "../bridge/sender.ts";\nexport function run() { push(); }\n');
    write("a/x.ts", 'import "./../b/y.ts";\nexport const a = 1;\n');
    write("b/y.ts", 'import "../c/z.ts";\nexport const b = 1;\n');
    write("c/z.ts", 'import "../a/x.ts";\nexport const c = 1;\n');

    const first = checkBoundaries({ srcDir, baselinePath, updateBaseline: true });
    if (!first.ok || !first.baselineGenerated) {
      return { ok: false, message: `首次生成基线失败：${first.errors.join("; ")}` };
    }
    const second = checkBoundaries({ srcDir, baselinePath });
    if (!second.ok || second.errors.length !== 0) {
      return { ok: false, message: `基线冻结后存量不应报错：${second.errors.join("; ")}` };
    }
    // 新增 4 类违规
    write("hands/new-hand.ts", 'export const EXTRA_TOOL_NAME = "extra";\n');
    write("bridge/new-sender.ts", 'export function send2() { return fetch("https://example.com/x"); }\n');
    write("reply/direct.ts", 'export function write(db) { db.prepare("INSERT INTO tasks (id) VALUES (?)").run("x"); }\n');
    write("disp2/p.ts", 'export const x = 1;\n');
    write("maintenance/bad.ts", 'import { thing } from "../hands/feishu.ts";\nexport const m = thing;\n');
    write("a/x.ts", 'import "./../b/y.ts";\nimport "../d/new.ts";\nexport const a = 1;\n');
    write("d/new.ts", 'import "../a/x.ts";\nexport const d = 1;\n');
    const third = checkBoundaries({ srcDir, baselinePath });
    const byRule = new Set();
    for (const e of third.errors) {
      const m = e.match(/^RULE-(\d) 违规：/);
      if (m) byRule.add(m[1]);
    }
    const caught = ["1", "2", "3", "4"].every((r) => byRule.has(r));
    if (!caught) {
      return { ok: false, message: `新增违规未全部拦到，命中规则：${[...byRule].join(",")}；错误：${third.errors.join(" | ")}` };
    }
    return { ok: true, message: `边界自测通过：冻结存量、拦到 RULE-1/2/3/4 新增（${third.errors.length} 条）` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function main() {
  const argv = process.argv.slice(2);
  const opts = { json: false, updateBaseline: false, selfTest: false };
  for (const arg of argv) {
    if (arg === "--json") opts.json = true;
    else if (arg === "--update-baseline") opts.updateBaseline = true;
    else if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--help") {
      console.log("用法: node build/tools/check-boundaries.mjs [--json] [--update-baseline] [--self-test]");
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  if (opts.selfTest) {
    const r = selfTestBoundaries();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  const r = checkBoundaries({ updateBaseline: opts.updateBaseline });
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const w of r.warnings) console.log(`REPORT  ${w}`);
    for (const e of r.errors) console.log(e);
    const total = Object.values(r.totals ?? {}).reduce((a, b) => a + b, 0);
    console.log(
      r.ok
        ? `边界检查通过：当前存量违规 ${total} 条（基线 ${r.baselinePath}，只拦新增）`
        : `边界检查失败：${r.errors.length} 条新增违规（存量已冻结）`,
    );
  }
  process.exitCode = r.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("check-boundaries.mjs")) main();
