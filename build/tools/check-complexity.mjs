#!/usr/bin/env node
/**
 * 认知复杂度棘轮（新人接手认知成本第 3 步 B）。
 *
 * 无依赖自写近似 SonarSource 认知复杂度：
 *   - if / for / while / do / switch / catch：+（当前嵌套层数 + 1），并加深一层嵌套；
 *   - else：+1；else if 的 if 按嵌套计分；
 *   - case：+1；三元 ?：+1；&& / || / ??：各 +1；
 *   - 嵌套函数/箭头函数单独计分，父函数不计其内部（拆小函数不涨父函数分）。
 *
 * 规则：
 *   - 新函数（不在基线里）复杂度上限 15；
 *   - 存量函数不得高于基线（只减不增，下降时自动收紧基线）；
 *   - dispatch/local-worker.ts 的 try 语句计数只减不增（首次基线冻结当前值）；
 *   - runLoop / registerDotCore / createLocalWorkerRuntime 的复杂度冻结为首次基线。
 *
 * 基线位置：build/tools/guardrails/complexity-baseline.json（随仓库提交，首次用 --update-baseline 生成）
 *
 * 用法：
 *   node build/tools/check-complexity.mjs [--json] [--update-baseline] [--self-test]
 * 退出码：0 无突破 / 1 有突破 / 2 参数错误
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const DEFAULT_SRC_DIR = join(REPO_ROOT, "build", "dot-core", "src");
const DEFAULT_BASELINE_PATH = join(REPO_ROOT, "build", "tools", "guardrails", "complexity-baseline.json");
const NEW_FUNCTION_MAX = 15;
const FROZEN_FUNCTIONS = ["runLoop", "registerDotCore", "createLocalWorkerRuntime"];
const TRY_FILE_REL = "dispatch/local-worker.ts";

const RESERVED_NOT_METHOD = new Set([
  "if", "for", "while", "switch", "catch", "with", "function", "return", "typeof", "void",
  "delete", "throw", "new", "await", "do", "else", "try", "case", "default", "yield", "in", "of",
]);

function normPath(p) {
  return p.split(sep).join("/");
}

function listSourceFiles(srcDir) {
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

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function lineOf(starts, idx) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function findMatchingForward(code, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingBackwards(code, closeIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i -= 1) {
    const ch = code[i];
    if (ch === closeCh) depth += 1;
    else if (ch === openCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 解析参数右括号之后的返回类型与函数体 `{...}`。返回 {bodyStart, bodyEnd(不含)} 或 null。 */
function findBodyAfterParams(code, closeParenIdx) {
  let i = closeParenIdx + 1;
  while (i < code.length && /\s/.test(code[i])) i += 1;
  if (code[i] === ":") {
    i += 1;
    let angle = 0;
    let paren = 0;
    let bracket = 0;
    let found = false;
    while (i < code.length) {
      const ch = code[i];
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "<") angle += 1;
      else if (ch === ">") angle = Math.max(0, angle - 1);
      else if (ch === "{" && paren === 0 && bracket === 0 && angle === 0) {
        let prev = i - 1;
        while (prev > closeParenIdx && /\s/.test(code[prev])) prev -= 1;
        const pc = code[prev];
        if (":|&<,(".includes(pc)) {
          // 返回类型是对象字面量类型 `{ ... }`，跳过整块
          const end = findMatchingForward(code, i, "{", "}");
          if (end < 0) return null;
          i = end + 1;
          continue;
        }
        found = true;
        break;
      } else if (ch === ";" && paren === 0 && bracket === 0 && angle === 0) {
        return null;
      }
      i += 1;
    }
    if (!found) {
      while (i < code.length && /\s/.test(code[i])) i += 1;
    }
  }
  if (code[i] !== "{") return null;
  const end = findMatchingForward(code, i, "{", "}");
  if (end < 0) return null;
  return { bodyStart: i, bodyEnd: end + 1 };
}

function inferAssignedName(code, startIdx) {
  const lineStart = Math.max(code.lastIndexOf("\n", startIdx - 1) + 1, 0);
  const linePrefix = code.slice(lineStart, startIdx).replace(/\s+$/, "");
  let m = linePrefix.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:async\s*)?$/);
  if (m) return m[1];
  m = linePrefix.match(/([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?$/);
  if (m) return m[1];
  m = linePrefix.match(/([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?$/);
  if (m) return m[1];
  return null;
}

function detectFunctions(code) {
  const candidates = [];
  const add = (c) => {
    if (!c || !c.bodyStart || !c.bodyEnd) return;
    if (c.bodyEnd <= c.bodyStart) return;
    candidates.push(c);
  };

  // 1) function 声明/表达式
  for (const m of code.matchAll(/\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^<>{}]*>)?\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingForward(code, openIdx, "(", ")");
    if (closeIdx < 0) continue;
    const body = findBodyAfterParams(code, closeIdx);
    if (!body) continue;
    const name = m[1] ?? inferAssignedName(code, m.index);
    add({ name, kind: name ? "function" : "anon", start: m.index, ...body });
  }

  // 2) 类 / 对象字面量方法、构造器
  for (const m of code.matchAll(
    /^[ \t]*((?:(?:public|private|protected|static|readonly|async|get|set|override|abstract)\s+)*)([A-Za-z_$][\w$]*)\s*(?:<[^<>{}()]*>)?\s*\(/gm,
  )) {
    const name = m[2];
    if (RESERVED_NOT_METHOD.has(name)) continue;
    const openIdx = m.index + m[0].length - 1;
    const closeIdx = findMatchingForward(code, openIdx, "(", ")");
    if (closeIdx < 0) continue;
    const body = findBodyAfterParams(code, closeIdx);
    if (!body) continue;
    add({ name, kind: "method", start: m.index, ...body });
  }

  // 3) 箭头函数（含赋名/匿名）
  for (const m of code.matchAll(/=>/g)) {
    const arrowIdx = m.index;
    let p = arrowIdx - 1;
    while (p >= 0 && /\s/.test(code[p])) p -= 1;
    if (p < 0) continue;
    let paramClose = -1;
    let paramStart = -1;
    if (code[p] === ")") {
      paramClose = p;
    } else if (/[\w$]/.test(code[p])) {
      // 单参数 x => ...
      let s = p;
      while (s >= 0 && /[\w$]/.test(code[s])) s -= 1;
      paramStart = s + 1;
    } else {
      // 带返回类型的箭头：(x): Promise<T> =>
      let q = p;
      while (q >= 0 && q > arrowIdx - 400) {
        const ch = code[q];
        if (ch === ")") {
          paramClose = q;
          break;
        }
        if (ch === ";" || ch === "{") break;
        q -= 1;
      }
    }
    if (paramClose >= 0) {
      paramStart = findMatchingBackwards(code, paramClose, "(", ")");
      if (paramStart < 0) continue;
    } else if (paramStart < 0) {
      continue;
    }
    let b = arrowIdx + 2;
    while (b < code.length && /\s/.test(code[b])) b += 1;
    if (b >= code.length) continue;
    let bodyStart;
    let bodyEnd;
    if (code[b] === "{") {
      bodyStart = b;
      const end = findMatchingForward(code, b, "{", "}");
      if (end < 0) continue;
      bodyEnd = end + 1;
    } else {
      bodyStart = b;
      let depth = 0;
      let i = b;
      for (; i < code.length; i += 1) {
        const ch = code[i];
        if ("([{".includes(ch)) depth += 1;
        else if (")]}".includes(ch)) {
          if (depth === 0) break;
          depth -= 1;
        } else if (ch === ";" && depth === 0) {
          i += 1;
          break;
        } else if (ch === "," && depth === 0) break;
      }
      bodyEnd = i;
    }
    const name = inferAssignedName(code, paramStart);
    add({ name, kind: name ? "arrow" : "anon", start: paramStart, bodyStart, bodyEnd });
  }

  // 去重：相同 body 区间只留一个（优先有名字的）
  const byRange = new Map();
  for (const c of candidates) {
    const key = `${c.bodyStart}:${c.bodyEnd}`;
    const prev = byRange.get(key);
    if (!prev || (!prev.name && c.name)) byRange.set(key, c);
  }
  return [...byRange.values()].sort((a, b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);
}

function findClassRanges(code) {
  const ranges = [];
  for (const m of code.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)[^{]*\{/g)) {
    const open = m.index + m[0].length - 1;
    const end = findMatchingForward(code, open, "{", "}");
    if (end < 0) continue;
    ranges.push({ name: m[1], start: open, end: end + 1 });
  }
  return ranges;
}

function scoreFunction(code, fn, directChildren) {
  let body = code.slice(fn.bodyStart, fn.bodyEnd);
  if (directChildren.length > 0) {
    const chars = body.split("");
    for (const child of directChildren) {
      const s = Math.max(0, child.bodyStart - fn.bodyStart);
      const e = Math.min(body.length, child.bodyEnd - fn.bodyStart);
      for (let i = s; i < e; i += 1) if (chars[i] !== "\n") chars[i] = " ";
    }
    body = chars.join("");
  }
  const tokens = body.match(/[A-Za-z_$][\w$]*|\?\?|\?\.|&&|\|\||=>|[{}()[\];:,?]|[^\s]/g) ?? [];
  let complexity = 0;
  let nesting = 0;
  let parenDepth = 0;
  let awaitBlock = false;
  let prevTok = "";
  const stack = [];
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    const isProp = prevTok === ".";
    if (tok === "(") {
      parenDepth += 1;
      prevTok = tok;
      continue;
    }
    if (tok === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      prevTok = tok;
      continue;
    }
    if (!isProp) {
      if (tok === "if" || tok === "for" || tok === "while" || tok === "switch" || tok === "catch") {
        complexity += nesting + 1;
        awaitBlock = true;
        prevTok = tok;
        continue;
      }
      if (tok === "do") {
        complexity += nesting + 1;
        awaitBlock = true;
        prevTok = tok;
        continue;
      }
      if (tok === "else") {
        complexity += 1;
        awaitBlock = true;
        prevTok = tok;
        continue;
      }
      if (tok === "case") {
        complexity += 1;
        prevTok = tok;
        continue;
      }
      if (tok === "?") {
        const next = tokens[t + 1] ?? "";
        if (![":", ",", ")", "]", "}", "="].includes(next)) complexity += 1;
        prevTok = tok;
        continue;
      }
      if (tok === "&&" || tok === "||" || tok === "??") {
        complexity += 1;
        prevTok = tok;
        continue;
      }
    }
    if (tok === "{") {
      if (awaitBlock && parenDepth === 0) {
        stack.push(true);
        nesting += 1;
        awaitBlock = false;
      } else {
        stack.push(false);
      }
      prevTok = tok;
      continue;
    }
    if (tok === "}") {
      const wasControl = stack.pop();
      if (wasControl) nesting = Math.max(0, nesting - 1);
      prevTok = tok;
      continue;
    }
    if (tok === ";" && awaitBlock) awaitBlock = false;
    prevTok = tok;
  }
  return complexity;
}

/** 分析单个文件，返回去重后的函数复杂度列表。 */
export function analyzeSourceFile(text) {
  const noComments = stripComments(text);
  const code = blankLiterals(noComments);
  const lineStarts = buildLineStarts(text);
  const functions = detectFunctions(code);
  const classRanges = findClassRanges(code);
  // 建包含树：父函数排除子函数体
  const stack = [];
  for (const fn of functions) {
    while (stack.length > 0 && stack[stack.length - 1].bodyEnd <= fn.bodyStart) stack.pop();
    fn.parent = stack.length > 0 ? stack[stack.length - 1] : null;
    stack.push(fn);
  }
  const childrenOf = new Map();
  for (const fn of functions) {
    if (fn.parent) {
      if (!childrenOf.has(fn.parent)) childrenOf.set(fn.parent, []);
      childrenOf.get(fn.parent).push(fn);
    }
  }
  const nameCounts = new Map();
  // 匿名函数按父函数作用域各自编号：在别的函数里增删箭头不会让后面所有匿名函数的键整体错位。
  const anonByParent = new Map();
  const results = [];
  for (const fn of functions) {
    let name = fn.name;
    if (name && fn.kind === "method") {
      let innermost = null;
      for (const cr of classRanges) {
        if (fn.start > cr.start && fn.start < cr.end) {
          if (!innermost || cr.start > innermost.start) innermost = cr;
        }
      }
      if (innermost) name = `${innermost.name}.${name}`;
    }
    if (!name) {
      const parent = fn.parent ?? null;
      const ord = (anonByParent.get(parent) ?? 0) + 1;
      anonByParent.set(parent, ord);
      name = parent === null ? `anon#${ord}` : `${parent.displayName ?? "anon"}/anon#${ord}`;
    }
    const seen = nameCounts.get(name) ?? 0;
    nameCounts.set(name, seen + 1);
    if (seen > 0) name = `${name}#${seen + 1}`;
    fn.displayName = name;
    const children = childrenOf.get(fn) ?? [];
    const complexity = scoreFunction(code, fn, children);
    results.push({
      name,
      complexity,
      line: lineOf(lineStarts, fn.start),
      bodyStart: fn.bodyStart,
      bodyEnd: fn.bodyEnd,
    });
  }
  results.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  return { functions: results, code };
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
  const clean = {
    version: 1,
    generatedAt: baseline.generatedAt,
    note: baseline.note,
    thresholds: { newFunctionMax: NEW_FUNCTION_MAX },
    functions: Object.fromEntries(
      Object.entries(baseline.functions).sort(([a], [b]) => a.localeCompare(b)),
    ),
    tryCounts: Object.fromEntries(
      Object.entries(baseline.tryCounts ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  writeFileSync(path, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
}

/** 检查复杂度棘轮。opts: { srcDir, baselinePath, updateBaseline } */
export function checkComplexity(opts = {}) {
  const srcDir = opts.srcDir ?? DEFAULT_SRC_DIR;
  const baselinePath = opts.baselinePath ?? DEFAULT_BASELINE_PATH;
  const errors = [];
  const warnings = [];
  if (!existsSync(srcDir)) {
    return { ok: false, errors: [`缺少源码目录 ${srcDir}`], warnings, baselinePath, baselineGenerated: false };
  }
  const files = listSourceFiles(srcDir);
  const fileEntries = files.map((file) => ({ abs: file, rel: normPath(relative(srcDir, file)) }));
  // registerDotCore 在 build/dot-core/index.ts（src 外层入口），特殊冻结函数要把它也纳入测量
  if (opts.includeEntryFile !== false) {
    const entryAbs = join(dirname(srcDir), "index.ts");
    if (existsSync(entryAbs)) fileEntries.push({ abs: entryAbs, rel: "../index.ts" });
  }
  const currentFunctions = new Map();
  const currentTry = new Map();
  const specialNow = {};
  for (const { abs: file, rel } of fileEntries) {
    const raw = readFileSync(file, "utf8");
    const { functions, code } = analyzeSourceFile(raw);
    for (const fn of functions) {
      const key = `${rel}::${fn.name}`;
      currentFunctions.set(key, { ...fn, rel });
      if (FROZEN_FUNCTIONS.includes(fn.name)) specialNow[fn.name] = fn.complexity;
    }
    if (rel === TRY_FILE_REL) {
      const tryCount = (code.match(/\btry\s*\{/g) ?? []).length;
      currentTry.set(rel, tryCount);
    }
  }

  const existing = loadBaseline(baselinePath);
  if (existing === null && !opts.updateBaseline) {
    return {
      ok: false,
      errors: [
        `缺少复杂度基线 ${baselinePath}；首次请运行 --update-baseline 生成并提交基线后再跑（不自动生成，避免棘轮失效）`,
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
      note: "认知复杂度存量基线：新函数 ≤15，存量函数不得高于基线（只减不增）；由 build/tools/check-complexity.mjs 维护",
      thresholds: { newFunctionMax: NEW_FUNCTION_MAX },
      functions: Object.fromEntries(
        [...currentFunctions.entries()].map(([key, v]) => [key, v.complexity]),
      ),
      tryCounts: Object.fromEntries([...currentTry.entries()].map(([rel, c]) => [rel, c])),
    };
    writeBaseline(baselinePath, baseline);
    const totalComplexity = [...currentFunctions.values()].reduce((s, v) => s + v.complexity, 0);
    warnings.push(
      `${existing === null ? "首次运行生成" : "已更新"}复杂度基线：${currentFunctions.size} 个函数（总复杂度 ${totalComplexity}）→ ${baselinePath}`,
    );
    return {
      ok: true,
      errors,
      warnings,
      baselinePath,
      baselineGenerated: true,
      functionCount: currentFunctions.size,
      totalComplexity,
      tryCounts: Object.fromEntries(currentTry),
      special: Object.fromEntries(
        Object.entries(specialNow).map(([name, value]) => [name, { baseline: value, current: value }]),
      ),
    };
  }

  existing.functions = existing.functions ?? {};
  existing.tryCounts = existing.tryCounts ?? {};
  let changed = false;
  const tightened = [];

  for (const [key, cur] of currentFunctions) {
    const allowed = existing.functions[key];
    if (allowed === undefined) {
      if (cur.complexity > NEW_FUNCTION_MAX) {
        errors.push(
          `COMPLEXITY 违规：${cur.rel}:${cur.line} ${cur.name} 认知复杂度 ${cur.complexity} 超过新函数上限 ${NEW_FUNCTION_MAX}（新增函数请拆小）`,
        );
      }
      existing.functions[key] = cur.complexity;
      changed = true;
    } else if (cur.complexity > allowed) {
      errors.push(
        `COMPLEXITY 违规：${cur.rel}:${cur.line} ${cur.name} 认知复杂度 ${cur.complexity} 高于基线 ${allowed}（只减不增）`,
      );
    } else if (cur.complexity < allowed) {
      tightened.push(`${key} ${allowed}→${cur.complexity}`);
      existing.functions[key] = cur.complexity;
      changed = true;
    }
  }
  // 文件已删除的基线项顺手清掉；文件还在但本次没解析到的项保留，避免解析器波动把基线洗掉
  const existingFiles = new Set(fileEntries.map((entry) => entry.rel));
  for (const key of Object.keys(existing.functions)) {
    const rel = key.split("::")[0];
    if (!existingFiles.has(rel)) {
      delete existing.functions[key];
      changed = true;
    }
  }
  // try 计数棘轮（local-worker.ts）
  if (!(TRY_FILE_REL in existing.tryCounts) && currentTry.has(TRY_FILE_REL)) {
    existing.tryCounts[TRY_FILE_REL] = currentTry.get(TRY_FILE_REL);
    changed = true;
  }
  for (const [rel, cur] of currentTry) {
    const allowed = existing.tryCounts[rel];
    if (allowed === undefined) continue;
    if (cur > allowed) {
      errors.push(`TRY 违规：${rel} try 语句 ${cur} 处高于基线 ${allowed}（只减不增）`);
    } else if (cur < allowed) {
      tightened.push(`try:${rel} ${allowed}→${cur}`);
      existing.tryCounts[rel] = cur;
      changed = true;
    }
  }
  if (changed) {
    existing.generatedAt = new Date().toISOString();
    writeBaseline(baselinePath, existing);
    if (tightened.length > 0) {
      warnings.push(`复杂度基线已自动收紧 ${tightened.length} 项：${tightened.slice(0, 3).join("，")}${tightened.length > 3 ? "…" : ""}`);
    }
  }

  const specialBaseline = {};
  for (const [key, v] of Object.entries(existing.functions)) {
    const fnName = key.slice(key.indexOf("::") + 2);
    if (FROZEN_FUNCTIONS.includes(fnName)) {
      specialBaseline[fnName] = { baseline: v, current: specialNow[fnName] ?? null };
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    baselinePath,
    baselineGenerated: false,
    tightened: tightened.length,
    functionCount: currentFunctions.size,
    tryCounts: Object.fromEntries(currentTry),
    special: specialBaseline,
  };
}

/** 自测：临时目录验证新函数超 15 被拦、存量上涨被拦、try 计数上涨被拦。不改仓库源码。 */
export function selfTestComplexity() {
  const root = mkdtempSync(join(tmpdir(), "dot-complexity-selftest-"));
  const srcDir = join(root, "src");
  const baselinePath = join(root, "baseline.json");
  const write = (rel, content) => {
    const full = join(srcDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  };
  const nestedIfs = (depth) => {
    let body = "return 1;";
    for (let i = 0; i < depth; i += 1) body = `if (x > ${i}) { ${body} }`;
    return body;
  };
  try {
    write("a.ts", `export function small(x: number) {\n  ${nestedIfs(2)}\n}\n`);
    write("big.ts", `export function existingBig(x: number) {\n  ${nestedIfs(3)}\n}\n`);
    write("dispatch/local-worker.ts", "export function w() {\n  try {\n    return 1;\n  } catch {\n    return 0;\n  }\n}\n");
    const first = checkComplexity({ srcDir, baselinePath, updateBaseline: true });
    if (!first.ok || !first.baselineGenerated) {
      return { ok: false, message: `首次生成基线失败：${first.errors.join("; ")}` };
    }
    const second = checkComplexity({ srcDir, baselinePath });
    if (!second.ok || second.errors.length !== 0) {
      return { ok: false, message: `基线冻结后存量不应报错：${second.errors.join("; ")}` };
    }
    // 新增一个高复杂度函数 + 存量函数变复杂 + try 变多
    write("new-big.ts", `export function brandNew(x: number) {\n  ${nestedIfs(6)}\n}\n`);
    write("big.ts", `export function existingBig(x: number) {\n  ${nestedIfs(5)}\n}\n`);
    write("dispatch/local-worker.ts", "export function w() {\n  try {\n    try {\n      return 1;\n    } catch {\n      return 0;\n    }\n  } catch {\n    return 0;\n  }\n}\n");
    const third = checkComplexity({ srcDir, baselinePath });
    const texts = third.errors.join(" | ");
    const caughtNew = /超过新函数上限 15/.test(texts);
    const caughtExisting = /高于基线/.test(texts);
    const caughtTry = /TRY 违规/.test(texts);
    if (!caughtNew || !caughtExisting || !caughtTry) {
      return {
        ok: false,
        message: `复杂度自测未全部拦到（新函数=${caughtNew}，存量=${caughtExisting}，try=${caughtTry}）：${texts}`,
      };
    }
    // 匿名函数键按父函数作用域编号：两个函数里各有一个匿名箭头，键应分别是 a/anon#1、b/anon#1。
    const scoped = analyzeSourceFile(
      [
        "export function a(x: number) { return [x].map((v) => { if (v) return 1; return 0; }); }",
        "export function b(x: number) { return [x].map((v) => { if (v) return 1; return 0; }); }",
      ].join("\n"),
    ).functions.map((f) => f.name);
    if (!scoped.includes("a/anon#1") || !scoped.includes("b/anon#1")) {
      return { ok: false, message: `复杂度自测：匿名函数键应按父函数作用域编号，实际 ${scoped.join(",")}` };
    }
    return { ok: true, message: `复杂度自测通过：新函数上限、存量只减不增、try 计数棘轮都拦到（${third.errors.length} 条）；匿名键按父作用域编号` };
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
      console.log("用法: node build/tools/check-complexity.mjs [--json] [--update-baseline] [--self-test]");
      process.exit(0);
    } else {
      console.error(`未知参数：${arg}`);
      process.exit(2);
    }
  }
  if (opts.selfTest) {
    const r = selfTestComplexity();
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
    return;
  }
  const r = checkComplexity({ updateBaseline: opts.updateBaseline });
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    for (const w of r.warnings) console.log(`REPORT  ${w}`);
    for (const e of r.errors) console.log(e);
    const specialLines = Object.entries(r.special ?? {})
      .map(([name, v]) => `${name}=${v.current ?? v.baseline}`)
      .join(" ");
    const tryLine = Object.entries(r.tryCounts ?? {})
      .map(([rel, n]) => `${rel} try=${n}`)
      .join(" ");
    console.log(
      r.ok
        ? `复杂度检查通过：${r.functionCount} 个函数，基线 ${r.baselinePath}` +
            `${specialLines ? `；冻结函数 ${specialLines}` : ""}${tryLine ? `；${tryLine}` : ""}`
        : `复杂度检查失败：${r.errors.length} 条突破基线`,
    );
  }
  process.exitCode = r.ok ? 0 : 1;
}

if (process.argv[1]?.endsWith("check-complexity.mjs")) main();
