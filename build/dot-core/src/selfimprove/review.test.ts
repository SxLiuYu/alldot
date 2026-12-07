/**
 * src/selfimprove/review.test.ts —— 独立审查提示词与解析的验收（不跑真模型）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { buildReviewPrompt, parseReview, reviewPatch } from "./review.ts";

const PATCH = [
  "--- a/build/dot-core/src/demo/thing.ts",
  "+++ b/build/dot-core/src/demo/thing.ts",
  "@@ -1,3 +1,3 @@",
  " export function hello(): string {",
  '-  return "hi";',
  '+  return "hello";',
  " }",
  "",
].join("\n");

test("parseReview：三档 verdict 都能解析", () => {
  for (const verdict of ["pass", "concerns", "reject"] as const) {
    const raw = JSON.stringify({ verdict, summary: `${verdict} 摘要`, findings: [{ severity: "warn", point: "改了边界" }] });
    const parsed = parseReview(raw);
    assert.deepEqual(parsed, {
      verdict,
      summary: `${verdict} 摘要`,
      findings: [{ severity: "warn", point: "改了边界" }],
    });
  }
});

test("parseReview：容忍 ```json 围栏和前后废话", () => {
  const raw = [
    "好的，以下是我的独立审查结论：",
    "```json",
    '{"verdict":"concerns","summary":"看着像有疑虑","findings":[{"severity":"info","point":"排序变了"}]}',
    "```",
    "以上。",
  ].join("\n");
  assert.deepEqual(parseReview(raw), {
    verdict: "concerns",
    summary: "看着像有疑虑",
    findings: [{ severity: "info", point: "排序变了" }],
  });
});

test("parseReview：坏 JSON / 非法 verdict → null", () => {
  assert.equal(parseReview("这不是 JSON"), null);
  assert.equal(parseReview("{\"verdict\":\"pass\",\"summary\": 坏掉了"), null);
  assert.equal(parseReview('{"verdict":"maybe","summary":"不在三档里","findings":[]}'), null);
  assert.deepEqual(parseReview('{"verdict":"pass"}'), { verdict: "pass", summary: "", findings: [] }, "缺字段按空值宽容处理");
  assert.equal(parseReview('{"summary":"没有 verdict","findings":[]}'), null);
  assert.equal(parseReview(""), null);
});

test("parseReview：findings 过滤非法项、最多 8 条", () => {
  const findings = Array.from({ length: 12 }, (_, i) => ({ severity: i % 3 === 0 ? "block" : "warn", point: `第 ${i} 条` }));
  findings.push({ severity: "bogus", point: "非法 severity" } as never);
  findings.push({ severity: "warn", point: "" } as never);
  findings.push({ severity: "warn" } as never);
  const raw = JSON.stringify({ verdict: "reject", summary: "多条问题", findings });
  const parsed = parseReview(raw);
  assert.notEqual(parsed, null);
  assert.equal(parsed!.verdict, "reject");
  assert.equal(parsed!.findings.length, 8);
  assert.ok(parsed!.findings.every((f) => ["info", "warn", "block"].includes(f.severity)));
  assert.ok(parsed!.findings.every((f) => f.point !== ""));
});

test("buildReviewPrompt：只给文件/diff/检查，不给提案理由，且有明确三问", () => {
  const prompt = buildReviewPrompt({
    target: "build/dot-core/src/demo/thing.ts",
    fileText: 'export function hello(): string {\n  return "hi";\n}\n',
    patch: PATCH,
    checks: "测试：假检查通过",
  });
  assert.ok(prompt.includes("独立审查"));
  assert.ok(prompt.includes("目标文件全文"));
  assert.ok(prompt.includes('return "hi";'));
  assert.ok(prompt.includes('return "hello";'));
  assert.ok(prompt.includes("测试：假检查通过"));
  assert.match(prompt, /不要假设测试覆盖充分/);
  assert.match(prompt, /补丁可能故意迎合检查/);
  assert.match(prompt, /排序.*比较.*边界.*错误处理.*超时.*重试/);
  assert.match(prompt, /```json/);
  assert.match(prompt, /"verdict":"pass\|concerns\|reject"/);
  // 提案的理由/建议/推理一句都不能漏进去。
  assert.ok(!prompt.includes("为什么要改"));
  assert.ok(!prompt.includes("建议："));
  assert.ok(!prompt.includes("expectedGain"));
});

test("reviewPatch：模型抛错/解析失败 → ok:false 且不抛出", async () => {
  const input = {
    target: "build/dot-core/src/demo/thing.ts",
    fileText: "const a = 1;",
    patch: PATCH,
    checks: "绿",
  };
  const thrown = await reviewPatch({ ...input, complete: async () => { throw new Error("模型挂了"); } });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.review, null);
  assert.match(thrown.error, /^审查没跑成：模型挂了/);

  const bad = await reviewPatch({ ...input, complete: async () => "没有 JSON" });
  assert.equal(bad.ok, false);
  assert.equal(bad.review, null);
  assert.match(bad.error, /^审查没跑成：/);
});

test("reviewPatch：正常返回解析后的结论", async () => {
  const result = await reviewPatch({
    complete: async () => '```json\n{"verdict":"pass","summary":"没问题","findings":[]}\n```',
    target: "build/dot-core/src/demo/thing.ts",
    fileText: "const a = 1;",
    patch: PATCH,
    checks: "绿",
  });
  assert.deepEqual(result, {
    ok: true,
    review: { verdict: "pass", summary: "没问题", findings: [] },
    error: "",
  });
});
