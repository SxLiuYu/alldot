/**
 * src/selfimprove/review.ts —— 出「要不要上机」卡之前的独立语义审查。
 *
 * 前面的四道闸 + 全量测试只回答「补丁能不能打、机器检查绿不绿」，回答不了
 * 「有没有悄悄改了行为」。这里用**干净上下文**再问一次模型：提示词里只有目标文件全文、
 * unified diff 和检查结论，不带提案的 why/proposedChange，也不带生成补丁时的任何推理，
 * 避免模型被原提案的理由带着走。
 *
 * 结论只作为「给人看的额外信息」：pass 照常出卡；concerns（或审查没跑成）照常出卡但标明疑虑；
 * reject 才拦下来并删掉 pending 补丁。拦不拦由 pipeline.ts 决定，这一层只负责问与解析。
 */

export type ReviewVerdict = "pass" | "concerns" | "reject";

export interface ReviewFinding {
  severity: "info" | "warn" | "block";
  point: string;
}

export interface PatchReview {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
}

const VERDICTS: readonly ReviewVerdict[] = ["pass", "concerns", "reject"];
const SEVERITIES: readonly ReviewFinding["severity"][] = ["info", "warn", "block"];
const MAX_FINDINGS = 8;
const MAX_TEXT_CHARS = 2000;

function clip(text: string, limit = MAX_TEXT_CHARS): string {
  return text.length > limit ? text.slice(0, limit) : text;
}

/**
 * 审查提示词。只给目标文件全文、diff、检查结果——提案的理由/建议和生成时的推理一概不给。
 * 字面上带「独立审查」，方便调用方和测试识别这是第二次、干净的调用。
 */
export function buildReviewPrompt(input: {
  target: string;
  fileText: string;
  patch: string;
  checks: string;
}): string {
  return [
    "你是一次独立审查：前面生成补丁的模型已经说过它的理由，那些理由**不会**给你，也不要猜。",
    "只看下面的目标文件全文、unified diff 和检查结果，回答三个问题：",
    "① 有没有悄悄改变既有行为？重点看排序、比较方式、边界条件、错误处理、超时、重试；",
    "② 测试全绿是不是因为没覆盖到会出错的场景？**不要假设测试覆盖充分**；",
    "③ 有没有为了过检查而写的投机实现？**补丁可能故意迎合检查**，比如只对检查输入生效、绕过断言、吞掉异常。",
    "",
    "判断要基于 diff 本身；看不出问题不要编造，发现问题要指出具体行改动与后果。",
    "只回一个 JSON，放在 ```json 代码块里；代码块以外不要任何解释：",
    '{"verdict":"pass|concerns|reject","summary":"...","findings":[{"severity":"info|warn|block","point":"..."}]}',
    "verdict：pass=没看出问题；concerns=有疑虑但要人判断；reject=明确有害，不该上机。",
    "findings 最多 8 条；没有就给空数组。",
    "",
    `目标文件：${input.target}`,
    "检查结果：",
    input.checks === "" ? "（无）" : clip(input.checks),
    "",
    "目标文件全文：",
    "```",
    input.fileText,
    "```",
    "",
    "待审查的 unified diff：",
    "```diff",
    input.patch,
    "```",
  ].join("\n");
}

/** 从模型原文里抠出审查 JSON：容忍 ```json 围栏和前后废话；解析不出/verdict 非法回 null。 */
export function parseReview(raw: string): PatchReview | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "") return null;

  const candidates: string[] = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced !== null) candidates.push(fenced[1] ?? "");
  candidates.push(text);

  for (const body of candidates) {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start) continue;
    try {
      const value: unknown = JSON.parse(body.slice(start, end + 1));
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const obj = value as Record<string, unknown>;
      const verdict = typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : "";
      if (!VERDICTS.includes(verdict as ReviewVerdict)) continue;

      const findings: ReviewFinding[] = [];
      if (Array.isArray(obj.findings)) {
        for (const item of obj.findings) {
          if (findings.length >= MAX_FINDINGS) break;
          if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
          const record = item as Record<string, unknown>;
          const severity = typeof record.severity === "string" ? record.severity.trim().toLowerCase() : "";
          const point = typeof record.point === "string" ? record.point.trim() : "";
          if (!SEVERITIES.includes(severity as ReviewFinding["severity"]) || point === "") continue;
          findings.push({ severity: severity as ReviewFinding["severity"], point: clip(point, 500) });
        }
      }
      return {
        verdict: verdict as ReviewVerdict,
        summary: clip(typeof obj.summary === "string" ? obj.summary.trim() : "", 1000),
        findings,
      };
    } catch {
      // 这一段不是 JSON，继续试下一个候选。
    }
  }
  return null;
}

/** 跑一次独立审查。模型抛错 / 解析失败都不抛给调用方，按「审查没跑成」返回。 */
export async function reviewPatch(input: {
  complete: (prompt: string) => Promise<string>;
  target: string;
  fileText: string;
  patch: string;
  checks: string;
}): Promise<{ ok: boolean; review: PatchReview | null; error: string }> {
  let raw: string;
  try {
    raw = await input.complete(buildReviewPrompt(input));
  } catch (err) {
    return { ok: false, review: null, error: `审查没跑成：${(err as Error).message}` };
  }
  const review = parseReview(raw);
  if (review === null) {
    return { ok: false, review: null, error: "审查没跑成：模型没给出合法的审查 JSON" };
  }
  return { ok: true, review, error: "" };
}
