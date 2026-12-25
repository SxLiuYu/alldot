/**
 * src/bridge/approval-link.ts —— 推送里的一键批准链接（签名 + 过期）。
 *
 * 为什么需要：飞书推的是纯文本卡片，点不了；用户得先找到 charlie 界面、打开「审批」
 * 抽屉才能批（2026-12-09 用户原话「现在飞书发的不是卡片，审批不了」）。
 * 这条链接把「批」这个动作变成点一下。
 *
 * 口径：
 * - 链接本身不带桥 token。签名用 HMAC-SHA256(桥 token, `id|decision|exp`)，
 *   桥 token 轮换后旧链接自动失效，不用另外管密钥文件。
 * - 只认 GET，点一下就落结论并跳一个结果页；重复点同一个链接是幂等的
 *   （批单已不是 pending 就回「已经处理过」），不会重复记账。
 * - 带过期时间（默认 24 小时），过期链接当无效处理，不当同意。
 * - 链接只授权「这一张单的这一个决定」，不能拿去批别的单、也不能读账本。
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type LinkDecision = "agree" | "reject";

/** 默认有效期：一天。批单本身另有 pending_until 过期，链接只是别无限期可用。 */
export const APPROVAL_LINK_TTL_MS = 24 * 60 * 60 * 1000;

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function sign(secret: string, approvalId: string, decision: LinkDecision, exp: number): string {
  return base64url(createHmac("sha256", secret).update(`${approvalId}|${decision}|${exp}`, "utf8").digest());
}

/** 生成一个链接的查询串部分（`?d=…&e=…&s=…`）；secret 为空就返回 null（不生成链接）。 */
export function approvalLinkQuery(input: {
  approvalId: string;
  decision: LinkDecision;
  secret: string | null;
  now: Date;
  ttlMs?: number;
}): string | null {
  if (input.secret === null || input.secret === "") return null;
  const exp = Math.floor(input.now.getTime() / 1000) + Math.floor((input.ttlMs ?? APPROVAL_LINK_TTL_MS) / 1000);
  const sig = sign(input.secret, input.approvalId, input.decision, exp);
  return `?d=${input.decision}&e=${exp}&s=${sig}`;
}

export type LinkVerdict =
  | { ok: true; decision: LinkDecision }
  | { ok: false; reason: "bad_params" | "expired" | "bad_signature" };

/** 校验一个链接：签名不对、过期、参数缺失都算无效。 */
export function verifyApprovalLink(input: {
  approvalId: string;
  decision: string | null;
  exp: string | null;
  sig: string | null;
  secret: string | null;
  now: Date;
}): LinkVerdict {
  if (input.secret === null || input.secret === "") return { ok: false, reason: "bad_params" };
  if (input.decision !== "agree" && input.decision !== "reject") return { ok: false, reason: "bad_params" };
  if (input.exp === null || input.sig === null || input.approvalId === "") return { ok: false, reason: "bad_params" };
  const exp = Number(input.exp);
  if (!Number.isFinite(exp) || exp <= 0) return { ok: false, reason: "bad_params" };
  if (Math.floor(input.now.getTime() / 1000) > exp) return { ok: false, reason: "expired" };
  const expected = sign(input.secret, input.approvalId, input.decision, exp);
  const a = Buffer.from(input.sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
  return { ok: true, decision: input.decision };
}

/** 结果页的 HTML：一句人话，不引外部资源。 */
export function approvalResultHtml(input: {
  ok: boolean;
  title: string;
  detail: string;
}): string {
  const esc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(input.title)}</title>
<style>body{margin:0;padding:32px 20px;font:16px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f6f7f9;color:#1f2329}
.box{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e5e8;border-radius:12px;padding:24px}
h1{margin:0 0 12px;font-size:20px} p{margin:0;color:#4e5969;white-space:pre-wrap}</style>
</head><body><div class="box"><h1>${esc(input.title)}</h1><p>${esc(input.detail)}</p></div></body></html>`;
}
