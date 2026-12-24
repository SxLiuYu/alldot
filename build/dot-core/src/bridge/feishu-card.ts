/**
 * src/bridge/feishu-card.ts —— 飞书审批卡片（interactive）与按钮回调。
 *
 * 为什么单独一个模块：卡片 JSON 的拼装、action.value 的解析、按钮按下后调桥的
 * 审批接口，这三件事在 push.ts（发卡）和 feishu-ws.mjs（收按钮回调）两边都要用，
 * 放一起保证「按钮里写的」和「回调里认的」永远是同一套字段。
 *
 * 按钮走 card.action.trigger 回调（长连接），action.value 带 { approvalId, decision }。
 * 回调落到桥的 POST /api/approvals/answer（server.ts），幂等由账本保证：
 * 已决的单回 already_decided，不重复记账。一键签名链接（/a/<id>）只出现在
 * 文本推送里（push.ts），卡片上不放链接行（2026-12-09 减负：卡片只留
 * 标题、事由、同意/拒绝按钮）。
 */

/** 按钮 value 的形状：飞书原样回传这个对象。 */
export interface CardActionValue {
  approvalId: string;
  decision: "agree" | "reject";
}

/** 飞书 interactive 卡片的 JSON（msg_type=interactive 的 content）。 */
export type FeishuCard = Record<string, unknown>;

/** 自我优化提案卡的正文素材（detail_json 的 why/proposedChange/risk）。 */
export interface ProposalDetail {
  why?: string;
  proposedChange?: string;
  risk?: string;
}

export interface ApprovalCardInput {
  approvalId: string;
  tier: number;
  /** 要批什么 / 事由，账本里给人看的一句话（问句或事由，正文「影响什么」用它）。 */
  summary: string;
  /** 「要干什么」标题（审批单 title，例如「要执行：npm test」）；不给就退回 summary。 */
  what?: string;
  /** 自我优化提案的正文素材；给了就按「想改什么/为什么/风险」拼正文（2026-12-11 用户：
   *  提案卡只有标题重复两遍），普通工具审批卡不给、走 summary 那条原路。 */
  proposal?: ProposalDetail | null;
}

function trunc(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** 提案卡正文：「想改什么/为什么/风险」各一行，空字段不占位。
 *  截断 120/80/80——拼完三行约 300 字，飞书 div 行数/字数都装得下。 */
export function proposalBodyLines(p: ProposalDetail): string[] {
  const lines: string[] = [];
  const change = (p.proposedChange ?? "").trim();
  const why = (p.why ?? "").trim();
  const risk = (p.risk ?? "").trim();
  if (change !== "") lines.push(`想改什么：${trunc(change, 120)}`);
  if (why !== "") lines.push(`为什么：${trunc(why, 80)}`);
  if (risk !== "") lines.push(`风险：${trunc(risk, 80)}`);
  return lines;
}

/** 问句前缀「允许这一步吗：」是给模型的请示话术，卡片上是废话——标题已写「想请你点头」。 */
function stripAskPrefix(text: string): string {
  return text.replace(/^允许这一步吗：\s*/, "").trim();
}

/** 审批卡：标题一行讲要干什么、正文一行讲影响什么，两个按钮带回调参数。
 *  2026-12-09 减负：卡片只保留标题、事由、同意/拒绝按钮——
 *  链接兜底行（「按钮点了没反应就用链接」）和批单/任务/有效至的 meta 行都删了。
 *  链接只走文本推送（push.ts），meta 进账本的审批详情里看。
 *  2026-12-11 说人话：标题用审批单 title（要干什么），正文用事由（影响什么），
 *  并剥掉「允许这一步吗：」这类请示前缀——不许出现「允许这一步吗：需要人工决定」的空话。
 *  同日：自我优化提案（proposal 带 why/proposedChange）正文改拼「想改什么/为什么/风险」，
 *  不再把标题当正文重复一遍；普通工具审批卡原路不动。 */
export function buildApprovalCard(input: ApprovalCardInput): FeishuCard {
  const what = stripAskPrefix((input.what ?? "").trim() !== "" ? (input.what as string) : input.summary);
  const why = stripAskPrefix(input.summary);
  const proposalLines = input.proposal != null ? proposalBodyLines(input.proposal) : [];
  const body = proposalLines.length > 0 ? proposalLines.join("\n") : why === "" ? what : why;
  const elements: unknown[] = [
    { tag: "div", text: { tag: "lark_md", content: body } },
    {
      tag: "action",
      actions: [
        {
          tag: "button",
          text: { tag: "plain_text", content: "同意" },
          type: "primary",
          value: { approvalId: input.approvalId, decision: "agree" } satisfies CardActionValue,
        },
        {
          tag: "button",
          text: { tag: "plain_text", content: "拒绝" },
          type: "danger",
          value: { approvalId: input.approvalId, decision: "reject" } satisfies CardActionValue,
        },
      ],
    },
  ];
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: `想请你点头：${trunc(what, 60)}` },
      template: "orange",
    },
    elements,
  };
}

/** 回调后把卡片换成的结果卡（不再有按钮，防重复点）。 */
export type CardOutcome =
  | "agreed" | "rejected" | "expired" | "already" | "not_found" | "bad_value" | "error"
  | "pending" | "deploy_ok" | "deploy_failed";

const OUTCOME_TEXT: Record<CardOutcome, { title: string; template: string }> = {
  agreed: { title: "已同意 ✓", template: "green" },
  rejected: { title: "已拒绝 ✗", template: "red" },
  expired: { title: "这张单已过期", template: "orange" },
  already: { title: "已经处理过了", template: "grey" },
  not_found: { title: "账本里没有这张单", template: "red" },
  bad_value: { title: "看不懂这个按钮", template: "grey" },
  error: { title: "没能记下", template: "red" },
  pending: { title: "已提交，等网关", template: "orange" },
  deploy_ok: { title: "已同意，补丁已上机", template: "green" },
  deploy_failed: { title: "上机失败", template: "red" },
};

export function buildDecisionCard(outcome: CardOutcome, detail: string): FeishuCard {
  const t = OUTCOME_TEXT[outcome];
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: "plain_text", content: t.title }, template: t.template },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: detail } },
      { tag: "note", elements: [{ tag: "plain_text", content: "有结果会再告诉你。" }] },
    ],
  };
}

/** 解析按钮回传的 value；认不出返回 null（不猜、不半解析）。 */
export function parseCardActionValue(raw: unknown): CardActionValue | null {
  let v: unknown = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const rec = v as Record<string, unknown>;
  const approvalId = typeof rec["approvalId"] === "string" ? rec["approvalId"].trim() : "";
  const decision = rec["decision"];
  if (approvalId === "" || (decision !== "agree" && decision !== "reject")) return null;
  return { approvalId, decision };
}

/** 调桥审批接口的结果。 */
export interface BridgeAnswerResult {
  outcome: CardOutcome;
  detail: string;
  /** 原单标题（桥响应带上，2026-12-13：结果卡要显示批的是什么）。 */
  title: string;
}

/**
 * 调桥的 POST /api/approvals/answer（server.ts:1235），body { id, answer }，
 * 鉴权头 x-dot-bridge-token（token.ts 的 tokenFromRequest 也认 Bearer / ?token=）。
 * 幂等：已决的单桥回 409 already_decided，这里照实报「已经处理过了」，不重试。
 */
export async function answerApprovalViaBridge(input: {
  approvalId: string;
  decision: "agree" | "reject";
  /** 桥地址，如 http://127.0.0.1:8799 。 */
  bridgeBase: string;
  /** 桥 token；null = 没得调，直接报错。 */
  token: string | null;
  /** 调用方身份；飞书卡片回调传 feishu，其余入口不传（桥按 dsbot 记）。 */
  by?: string;
  fetchImpl?: typeof fetch;
}): Promise<BridgeAnswerResult> {
  if (input.token === null || input.token === "") {
    return { outcome: "error", title: "", detail: "桥 token 没配，这个批准没落账。" };
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${input.bridgeBase.replace(/\/+$/, "")}/api/approvals/answer`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-dot-bridge-token": input.token },
      body: JSON.stringify({ id: input.approvalId, answer: input.decision, ...(input.by === undefined ? {} : { by: input.by }) }),
    });
  } catch (err) {
    return { outcome: "error", title: "", detail: `没联系上 Charlie，稍后再点一次（${(err as Error).message}）。` };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const rec = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  // 原单标题：桥的响应里带（answerApproval 从账本 approvals.title 读出）。
  const title = typeof rec["title"] === "string" ? (rec["title"] as string).trim() : "";
  if (rec["ok"] === true) {
    if (rec["pending"] === true) {
      return { outcome: "pending", title, detail: "已提交，网关正在处理；有结果会告诉你。" };
    }
    const decision = rec["decision"];
    if (rec["deployed"] === true) {
      return { outcome: "deploy_ok", title, detail: "已同意，补丁已上机。" };
    }
    if (decision === "agree")
      return {
        outcome: "agreed",
        title,
        detail: rec["fallback"] === true
          ? "已记下：同意，网关起来后才会继续。"
          : "已记下：同意。Charlie 接着往下做，做完会再推一条结果。",
      };
    if (decision === "reject")
      return { outcome: "rejected", title, detail: "已记下：拒绝。这一步不会执行。" };
    return { outcome: "expired", title, detail: "这张单已经超时，按拒绝记了。要继续就重新发起。" };
  }
  const error = typeof rec["error"] === "string" ? rec["error"] : "";
  const message = typeof rec["message"] === "string" ? rec["message"] : `HTTP ${res.status}`;
  if (error === "deploy_failed") return { outcome: "deploy_failed", title, detail: `补丁上机失败：${message}` };
  if (error === "already_decided") return { outcome: "already", title, detail: `${message}。不重复记账。` };
  if (error === "expired") return { outcome: "expired", title, detail: message };
  if (error === "not_found") return { outcome: "not_found", title, detail: message };
  if (error === "approval_forward_disabled" || error === "gateway_error") {
    return { outcome: "error", title, detail: message };
  }
  return { outcome: "error", title, detail: `桥回了：${message}` };
}

/** 按钮回调的完整处理：认 value → 调桥 → 出结果卡。 */
export async function handleApprovalCardAction(input: {
  value: unknown;
  bridgeBase: string;
  token: string | null;
  fetchImpl?: typeof fetch;
  /** 给结果卡带上原事由；不给就只有结论。 */
  summary?: string;
  /** 调用方身份；飞书卡片回调传 feishu。 */
  by?: string;
}): Promise<{ value: CardActionValue | null; result: BridgeAnswerResult; card: FeishuCard }> {
  const value = parseCardActionValue(input.value);
  if (value === null) {
    const result: BridgeAnswerResult = { outcome: "bad_value", title: "", detail: "按钮参数不对，没敢动账本。回一句要批哪张单。" };
    return { value: null, result, card: buildDecisionCard(result.outcome, result.detail) };
  }
  const result = await answerApprovalViaBridge({
    approvalId: value.approvalId,
    decision: value.decision,
    bridgeBase: input.bridgeBase,
    token: input.token,
    ...(input.by === undefined ? {} : { by: input.by }),
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
  });
  // 结果卡先亮原单标题再下结论（2026-12-13 用户：同意之后看不到批的是什么）。
  // 桥没带回 title（旧版桥/网络失败）时退回调用方给的 summary，再没有就只有结论。
  const what = result.title !== "" ? trunc(result.title, 120) : input.summary !== undefined && input.summary !== "" ? trunc(input.summary, 60) : "";
  const head = what !== "" ? `${what}\n` : "";
  return { value, result, card: buildDecisionCard(result.outcome, `${head}${result.detail}`) };
}

/** 把卡片 JSON 包成**卡片回调（v2）的响应体**。
 *
 *  为什么必须包（dotd 2026-10-27 两次实测踩平的坑，原样抄口径）：
 *  飞书 v2 的 card.action.trigger 回调，响应体格式是
 *    `{ "toast"?: {...}, "card": { "type": "raw", "data": <卡片JSON> } }`
 *  顶层直接放卡片 JSON 是无效结构：飞书解析不到卡片，就按「用户点击那一刻」的
 *  版本落定这张卡——服务端 message.patch 刷好的结果卡被冲掉，客户端先闪一下
 *  「已同意」又变回审批中的按钮（真机报的正是这个）。handler 返回 void 同理。
 *  我们发出去的是 1.0 结构卡片（顶层 config/header/elements），所以 data 里
 *  原样放 1.0 JSON——飞书要求 data 的版本与发卡时一致。 */
export interface CardCallbackResponse {
  card: { type: "raw"; data: FeishuCard };
}

export function toCardCallbackResponse(card: FeishuCard): CardCallbackResponse {
  return { card: { type: "raw", data: card } };
}

/** card.action.trigger 的 handler（feishu-ws.mjs 注册到 EventDispatcher 用）。
 *  返回值 = 这张卡的落定状态，必须是 toCardCallbackResponse 的形状（见上）。 */
export function createCardActionHandler(ctx: {
  /** 桥地址，如 http://127.0.0.1:8799 。 */
  bridgeBase: string;
  /** 每次现读桥 token（token 会轮换）；实现不得把 token 打进日志。 */
  readToken: () => string | null;
  /** 把结果卡写回原消息；失败由 handler 吞掉——审批已落账，卡片没刷不影响账。 */
  updateCard?: (messageId: string, card: FeishuCard) => Promise<unknown>;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  /** 飞书长连接固定传 feishu；不传时桥按 dsbot 记。 */
  by?: string;
}): (data: unknown) => Promise<CardCallbackResponse> {
  return async (data: unknown): Promise<CardCallbackResponse> => {
    const rec = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    // v2 事件 parse 后 event 字段摊平在顶层：context.open_message_id / open_message_id 两种形状都认。
    const context = rec["context"] !== null && typeof rec["context"] === "object" && !Array.isArray(rec["context"])
      ? (rec["context"] as Record<string, unknown>)
      : {};
    const messageId =
      typeof context["open_message_id"] === "string" ? context["open_message_id"]
      : typeof rec["open_message_id"] === "string" ? (rec["open_message_id"] as string)
      : "";
    const action = rec["action"] !== null && typeof rec["action"] === "object" && !Array.isArray(rec["action"])
      ? (rec["action"] as Record<string, unknown>)
      : {};
    const out = await handleApprovalCardAction({
      value: action["value"],
      bridgeBase: ctx.bridgeBase,
      token: ctx.readToken(),
      ...(ctx.by === undefined ? {} : { by: ctx.by }),
      ...(ctx.fetchImpl === undefined ? {} : { fetchImpl: ctx.fetchImpl }),
    });
    ctx.log?.(
      `卡片按钮：${out.value === null ? "value 认不出" : `${out.value.approvalId} ${out.value.decision}`} → ${out.result.outcome}`,
    );
    if (messageId !== "" && ctx.updateCard !== undefined) {
      try {
        await ctx.updateCard(messageId, out.card);
      } catch (err) {
        ctx.log?.(`更新卡片失败（审批已落账，不影响）：${(err as Error).message}`);
      }
    }
    // 返回值交给飞书：长连接把 handler 返回值作为卡片的「落定状态」写进回包。
    // 必须包 toCardCallbackResponse——裸卡/空返回会让飞书按点击时的版本落定，
    // 把上面 updateCard 的结果卡冲回审批中（dotd 2026-10-27 实测）。
    return toCardCallbackResponse(out.card);
  };
}
