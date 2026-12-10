/**
 * approval-link.ts 的验收：签名、过期、篡改、幂等口径。
 *
 * 钉住的是「这条链接只授权这一张单的这一个决定」：改了批单号、改了决定、
 * 改了过期时间、换了桥 token，签名都对不上。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  APPROVAL_LINK_TTL_MS,
  approvalLinkQuery,
  approvalResultHtml,
  verifyApprovalLink,
} from "./approval-link.ts";

const SECRET = "bridge-token-abc";
const NOW = new Date("2026-12-09T04:00:00.000Z");

function parseQuery(q: string): URLSearchParams {
  return new URLSearchParams(q.startsWith("?") ? q.slice(1) : q);
}

test("生成的链接能用：同密钥下校验通过，且决定与批单号原样还原", () => {
  const q = approvalLinkQuery({ approvalId: "apv_1", decision: "agree", secret: SECRET, now: NOW });
  assert.ok(q !== null);
  const p = parseQuery(q);
  const v = verifyApprovalLink({
    approvalId: "apv_1",
    decision: p.get("d"),
    exp: p.get("e"),
    sig: p.get("s"),
    secret: SECRET,
    now: NOW,
  });
  assert.deepEqual(v, { ok: true, decision: "agree" });
});

test("没配密钥就不生成链接（宁可只推文字，也不给一个假的按钮）", () => {
  assert.equal(approvalLinkQuery({ approvalId: "apv_1", decision: "agree", secret: null, now: NOW }), null);
  assert.equal(approvalLinkQuery({ approvalId: "apv_1", decision: "agree", secret: "", now: NOW }), null);
});

test("过期链接当无效，不当同意", () => {
  const q = approvalLinkQuery({ approvalId: "apv_1", decision: "agree", secret: SECRET, now: NOW });
  const p = parseQuery(q ?? "");
  const later = new Date(NOW.getTime() + APPROVAL_LINK_TTL_MS + 60_000);
  const v = verifyApprovalLink({
    approvalId: "apv_1",
    decision: p.get("d"),
    exp: p.get("e"),
    sig: p.get("s"),
    secret: SECRET,
    now: later,
  });
  assert.deepEqual(v, { ok: false, reason: "expired" });
});

test("签名只对「这张单的这个决定」有效：改单号、改决定、改过期时间、换密钥全拒", () => {
  const q = approvalLinkQuery({ approvalId: "apv_1", decision: "agree", secret: SECRET, now: NOW });
  const p = parseQuery(q ?? "");
  const base = {
    approvalId: "apv_1",
    decision: p.get("d"),
    exp: p.get("e"),
    sig: p.get("s"),
    secret: SECRET,
    now: NOW,
  };
  assert.deepEqual(verifyApprovalLink({ ...base, approvalId: "apv_2" }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyApprovalLink({ ...base, decision: "reject" }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(
    verifyApprovalLink({ ...base, exp: String(Number(base.exp) + 3600) }),
    { ok: false, reason: "bad_signature" },
  );
  assert.deepEqual(verifyApprovalLink({ ...base, secret: "another-token" }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyApprovalLink({ ...base, sig: "AAAA" }), { ok: false, reason: "bad_signature" });
});

test("参数缺失或决定不认识：bad_params，不抛错", () => {
  const base = { approvalId: "apv_1", secret: SECRET, now: NOW };
  assert.deepEqual(verifyApprovalLink({ ...base, decision: null, exp: "1", sig: "x" }), { ok: false, reason: "bad_params" });
  assert.deepEqual(verifyApprovalLink({ ...base, decision: "maybe", exp: "1", sig: "x" }), { ok: false, reason: "bad_params" });
  assert.deepEqual(verifyApprovalLink({ ...base, decision: "agree", exp: null, sig: "x" }), { ok: false, reason: "bad_params" });
  assert.deepEqual(verifyApprovalLink({ ...base, decision: "agree", exp: "1", sig: null }), { ok: false, reason: "bad_params" });
  assert.deepEqual(
    verifyApprovalLink({ ...base, decision: "agree", exp: "not-a-number", sig: "x" }),
    { ok: false, reason: "bad_params" },
  );
  assert.deepEqual(
    verifyApprovalLink({ ...base, approvalId: "", decision: "agree", exp: "1", sig: "x" }),
    { ok: false, reason: "bad_params" },
  );
  assert.deepEqual(
    verifyApprovalLink({ ...base, secret: null, decision: "agree", exp: "1", sig: "x" }),
    { ok: false, reason: "bad_params" },
  );
});

test("结果页把 HTML 特殊字符转义（批单标题是用户内容，不能当标签执行）", () => {
  const html = approvalResultHtml({ ok: true, title: '<b>已同意</b>', detail: 'a & "b"' });
  assert.equal(html.includes("<b>已同意</b>"), false, "标题里的标签必须被转义");
  assert.match(html, /&lt;b&gt;已同意/);
  assert.match(html, /a &amp; &quot;b&quot;/);
});
