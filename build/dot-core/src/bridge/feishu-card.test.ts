/**
 * feishu-card.ts 的测试：审批卡的按钮参数、按钮回调认 value、
 * 调桥审批接口的幂等口径（already_decided 不重复执行）。
 *
 * 桥用假 fetch 模拟：POST /api/approvals/answer 的请求形状（id/answer/x-dot-bridge-token）
 * 也在这里锁住，免得两边悄悄漂移。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  answerApprovalViaBridge,
  buildApprovalCard,
  buildDecisionCard,
  createCardActionHandler,
  handleApprovalCardAction,
  parseCardActionValue,
  proposalBodyLines,
  type FeishuCard,
} from "./feishu-card.ts";

/** 取卡片 JSON 里所有按钮的 value，便于断言。 */
function buttonValues(card: FeishuCard): Array<Record<string, unknown>> {
  const elements = Array.isArray(card["elements"]) ? (card["elements"] as Array<Record<string, unknown>>) : [];
  const out: Array<Record<string, unknown>> = [];
  for (const el of elements) {
    if (el["tag"] !== "action") continue;
    const actions = Array.isArray(el["actions"]) ? (el["actions"] as Array<Record<string, unknown>>) : [];
    for (const a of actions) {
      if (a["tag"] === "button") out.push((a["value"] ?? {}) as Record<string, unknown>);
    }
  }
  return out;
}

test("buildApprovalCard：标题带事由、不露内部档位，同意/拒绝按钮的 value 带 approvalId+decision", () => {
  const card = buildApprovalCard({
    approvalId: "apv_x1",
    tier: 3,
    summary: "建日程《报送大讨论成果材料》需要批准",
  });
  const header = card["header"] as { title: { content: string } };
  assert.match(header.title.content, /想请你点头/);
  assert.equal(/第 \d+ 档/.test(header.title.content), false, "卡片标题不露内部档位");
  assert.match(header.title.content, /建日程/);
  const values = buttonValues(card);
  assert.equal(values.length, 2);
  assert.deepEqual(values[0], { approvalId: "apv_x1", decision: "agree" });
  assert.deepEqual(values[1], { approvalId: "apv_x1", decision: "reject" });
  // 没给链接就不放兜底链接，不编假 URL。
  assert.equal(JSON.stringify(card).includes("/a/"), false);
});

test("buildApprovalCard：卡片只保留标题、事由、同意/拒绝按钮（2026-12-09 减负，去链接行）", () => {
  const card = buildApprovalCard({
    approvalId: "apv_x2",
    tier: 1,
    summary: "s",
  });
  const elements = card["elements"] as Array<Record<string, unknown>>;
  // 只有两个元素：事由 div + 按钮 action。
  assert.equal(elements.length, 2);
  assert.equal(elements[0]?.["tag"], "div");
  assert.equal(elements[1]?.["tag"], "action");
  // 不再有 note 链接行，也不再有批单/任务/有效至的 meta 行。
  const json = JSON.stringify(card);
  assert.equal(json.includes("按钮点了没反应"), false);
  assert.equal(json.includes("批单 "), false);
  assert.equal(json.includes("有效至"), false);
  // 卡片上永远不出现链接（链接只走文本推送）。
  assert.equal(json.includes("/a/"), false);
  assert.equal(json.includes("http"), false);
});

test("buildApprovalCard：自我优化提案卡正文是「想改什么/为什么/风险」，不把标题当正文重复（2026-12-11）", () => {
  const card = buildApprovalCard({
    approvalId: "apv_p1",
    tier: 3,
    summary: "自我优化提案：email 步骤的重试策略提示词（环节名：email）",
    what: "自我优化提案：email 步骤的重试策略提示词（环节名：email）",
    proposal: {
      proposedChange: "把 email 步骤的重试提示词改成「换一种取信方式再试」",
      why: "邮件重试三次都用同一句提示词，失败后不换路子。",
      risk: "改提示词可能让正常路径变啰嗦",
    },
  });
  const header = card["header"] as { title: { content: string } };
  assert.match(header.title.content, /自我优化提案：email 步骤的重试策略提示词/);
  const elements = card["elements"] as Array<Record<string, unknown>>;
  assert.equal(elements.length, 2, "还是事由 div + 按钮 action 两个元素");
  const content = String((elements[0]?.["text"] as { content: string }).content);
  assert.equal(
    content,
    "想改什么：把 email 步骤的重试提示词改成「换一种取信方式再试」\n" +
      "为什么：邮件重试三次都用同一句提示词，失败后不换路子。\n" +
      "风险：改提示词可能让正常路径变啰嗦",
  );
  assert.equal(content.includes("自我优化提案"), false, "标题不许当正文重复第二遍");
  // 按钮照旧。
  const values = buttonValues(card);
  assert.equal(values.length, 2);
  assert.deepEqual(values[0], { approvalId: "apv_p1", decision: "agree" });
});

test("proposalBodyLines：截断 120/80/80，空字段不占位", () => {
  const lines = proposalBodyLines({
    proposedChange: "x".repeat(150),
    why: "y".repeat(100),
    risk: "",
  });
  assert.equal(lines.length, 2, "空的 risk 不占位");
  assert.equal(lines[0], `想改什么：${"x".repeat(120)}…`);
  assert.equal(lines[1], `为什么：${"y".repeat(80)}…`);
  // 三个字段都缺时返回空数组，调用方走 summary 原路。
  assert.deepEqual(proposalBodyLines({}), []);
});

test("parseCardActionValue：对象/JSON 字符串都认；缺字段、乱值回 null", () => {
  assert.deepEqual(parseCardActionValue({ approvalId: "apv_1", decision: "agree" }), {
    approvalId: "apv_1",
    decision: "agree",
  });
  assert.deepEqual(parseCardActionValue('{"approvalId":"apv_2","decision":"reject"}'), {
    approvalId: "apv_2",
    decision: "reject",
  });
  assert.equal(parseCardActionValue({ approvalId: "", decision: "agree" }), null);
  assert.equal(parseCardActionValue({ approvalId: "apv_1", decision: "maybe" }), null);
  assert.equal(parseCardActionValue("不是 JSON"), null);
  assert.equal(parseCardActionValue(null), null);
});

test("answerApprovalViaBridge：请求形状是 POST /api/approvals/answer + x-dot-bridge-token", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fake = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('{"ok":true,"decision":"agree"}', { status: 200 });
  }) as unknown as typeof fetch;
  const r = await answerApprovalViaBridge({
    approvalId: "apv_9",
    decision: "agree",
    bridgeBase: "http://127.0.0.1:8799",
    token: "bridge-token-abc",
    fetchImpl: fake,
  });
  assert.equal(r.outcome, "agreed");
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, "http://127.0.0.1:8799/api/approvals/answer");
  assert.equal(String(call.init.method), "POST");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers["x-dot-bridge-token"], "bridge-token-abc");
  assert.deepEqual(JSON.parse(String(call.init.body)), { id: "apv_9", answer: "agree" });
});

test("answerApprovalViaBridge：already_decided 回「已经处理过了」，不重试不重复记账", async () => {
  const fake = (async () =>
    new Response('{"ok":false,"error":"already_decided","message":"批单 apv_9 已经是 approved，不重复记账"}', {
      status: 409,
    })) as unknown as typeof fetch;
  const r = await answerApprovalViaBridge({
    approvalId: "apv_9",
    decision: "reject",
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
  });
  assert.equal(r.outcome, "already");
  assert.match(r.detail, /已经处理过了|不重复记账/);
});

test("answerApprovalViaBridge：没桥 token 不发请求；连不上桥报 error", async () => {
  let called = 0;
  const fake = (async () => {
    called += 1;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const noToken = await answerApprovalViaBridge({
    approvalId: "apv_1",
    decision: "agree",
    bridgeBase: "http://127.0.0.1:8799",
    token: null,
    fetchImpl: fake,
  });
  assert.equal(noToken.outcome, "error");
  assert.equal(called, 0, "没 token 不许发请求");

  const boom = (async () => {
    throw new Error("ECONNREFUSED");
  }) as unknown as typeof fetch;
  const down = await answerApprovalViaBridge({
    approvalId: "apv_1",
    decision: "agree",
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: boom,
  });
  assert.equal(down.outcome, "error");
  assert.match(down.detail, /ECONNREFUSED/);
});

test("handleApprovalCardAction：value 乱的回 bad_value 结果卡，不碰桥", async () => {
  let called = 0;
  const fake = (async () => {
    called += 1;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const out = await handleApprovalCardAction({
    value: { garbage: 1 },
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
  });
  assert.equal(out.value, null);
  assert.equal(out.result.outcome, "bad_value");
  assert.equal(called, 0);
  assert.match(JSON.stringify(out.card), /看不懂这个按钮/);
});

test("handleApprovalCardAction：桥响应带 title → 结果卡先亮原单标题再下结论（2026-12-13 用户：同意之后看不到批的是什么）", async () => {
  const fake = (async () =>
    new Response('{"ok":true,"decision":"agree","title":"要执行：npm test（跑全量测试）"}', { status: 200 })) as unknown as typeof fetch;
  const out = await handleApprovalCardAction({
    value: { approvalId: "apv_title", decision: "agree" },
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
  });
  assert.equal(out.result.outcome, "agreed");
  assert.equal(out.result.title, "要执行：npm test（跑全量测试）");
  const text = JSON.stringify(out.card);
  assert.ok(text.includes("要执行：npm test（跑全量测试）"), `结果卡要带原单标题：${text}`);
  assert.ok(text.includes("已记下：同意"), `结论也要在：${text}`);
  // 标题在前、结论在后（先看到批的是什么，再看结论）。
  assert.ok(text.indexOf("要执行：npm test") < text.indexOf("已记下：同意"), "标题在前结论在后");
});

test("handleApprovalCardAction：桥没带回 title（旧桥）→ 退回调用方 summary；两个都没有 → 只有结论", async () => {
  const fake = (async () => new Response('{"ok":true,"decision":"agree"}', { status: 200 })) as unknown as typeof fetch;
  const withSummary = await handleApprovalCardAction({
    value: { approvalId: "apv_s", decision: "agree" },
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
    summary: "影响：会往仓库写文件",
  });
  assert.ok(JSON.stringify(withSummary.card).includes("影响：会往仓库写文件"), "退回 summary");
  const bare = await handleApprovalCardAction({
    value: { approvalId: "apv_b", decision: "agree" },
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
  });
  assert.ok(JSON.stringify(bare.card).includes("已记下：同意"), "没来源时至少有结论");
});

test("createCardActionHandler：点同意→调桥→卡片换成「已同意」；重复点→「已经处理过了」", async () => {
  const updated: Array<{ messageId: string; card: FeishuCard }> = [];
  let bridgeCalls = 0;
  const fake = (async (_url: string, init: RequestInit) => {
    bridgeCalls += 1;
    const body = JSON.parse(String(init.body)) as { id: string; answer: string };
    if (bridgeCalls === 1) {
      assert.equal(body.answer, "agree");
      return new Response('{"ok":true,"decision":"agree"}', { status: 200 });
    }
    return new Response('{"ok":false,"error":"already_decided","message":"不重复记账"}', { status: 409 });
  }) as unknown as typeof fetch;
  const handler = createCardActionHandler({
    bridgeBase: "http://127.0.0.1:8799",
    readToken: () => "bridge-token-abc",
    updateCard: async (messageId, card) => {
      updated.push({ messageId, card });
    },
    fetchImpl: fake,
  });

  const event = {
    operator: { open_id: "ou_1" },
    context: { open_message_id: "om_77", open_chat_id: "oc_1" },
    action: { tag: "button", value: { approvalId: "apv_5", decision: "agree" } },
  };
  const resp1 = await handler(event);
  assert.equal(bridgeCalls, 1);
  assert.equal(updated[0]?.messageId, "om_77");
  // updateCard（message.patch）拿到的是裸结果卡。
  assert.match(JSON.stringify(updated[0]?.card), /已同意/);
  // handler 返回值必须是 v2 回调响应形状 { card: { type: "raw", data: <卡> } }：
  // 裸卡/空返回会被飞书按「点击那一刻」的版本落定，把结果卡冲回审批中
  // （dotd 2026-10-27 实测；真机报的「刷回审批中」就是这个）。
  assert.equal(resp1.card?.type, "raw");
  assert.match(JSON.stringify(resp1.card?.data), /已同意/);

  // 同一个事件再来一次（用户重复点/飞书重投）：桥回 already_decided，卡显示已处理过。
  const resp2 = await handler(event);
  assert.equal(bridgeCalls, 2);
  assert.equal(resp2.card?.type, "raw");
  assert.match(JSON.stringify(resp2.card?.data), /已经处理过/);
  // 结果卡不再有按钮，防止继续点。
  assert.equal(JSON.stringify(resp1.card?.data).includes('"button"'), false);
});

test("createCardActionHandler：返回值形状锁死 { card: { type: \"raw\", data: <1.0 卡> } }", async () => {
  const fake = (async () =>
    new Response('{"ok":true,"decision":"agree"}', { status: 200 })) as unknown as typeof fetch;
  const handler = createCardActionHandler({
    bridgeBase: "http://127.0.0.1:8799",
    readToken: () => "t",
    fetchImpl: fake,
  });
  const resp = await handler({
    context: { open_message_id: "om_9" },
    action: { value: { approvalId: "apv_6", decision: "agree" } },
  });
  // 结构逐层对：card.type = raw，data 里原样放 1.0 卡（顶层 config/header/elements）。
  const data = resp.card.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(resp), ["card"]);
  assert.deepEqual(Object.keys(resp.card).sort(), ["data", "type"]);
  assert.equal(resp.card.type, "raw");
  assert.ok(data["header"], "data 里要有 1.0 卡的 header");
  assert.ok(Array.isArray(data["elements"]), "data 里要有 1.0 卡的 elements");
  // 没给 updateCard 也要照常返回结果卡（返回值是卡片的落定状态，不能缺）。
  assert.match(JSON.stringify(data), /已同意/);
});

test("answerApprovalViaBridge：by 只在传了时进请求体", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const fake = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response('{"ok":true,"decision":"agree"}', { status: 200 });
  }) as unknown as typeof fetch;
  await answerApprovalViaBridge({
    approvalId: "apv_by_1",
    decision: "agree",
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    fetchImpl: fake,
  });
  await answerApprovalViaBridge({
    approvalId: "apv_by_2",
    decision: "agree",
    bridgeBase: "http://127.0.0.1:8799",
    token: "t",
    by: "feishu",
    fetchImpl: fake,
  });
  assert.deepEqual(calls[0], { id: "apv_by_1", answer: "agree" });
  assert.deepEqual(calls[1], { id: "apv_by_2", answer: "agree", by: "feishu" });
});

test("answerApprovalViaBridge：pending / deployed / deploy_failed 各有明确结果卡", async () => {
  const cases: Array<{ response: string; status: number; outcome: string; text: RegExp }> = [
    {
      response: '{"ok":true,"pending":true,"title":"补丁要上机"}',
      status: 200,
      outcome: "pending",
      text: /已提交，网关正在处理/,
    },
    {
      response: '{"ok":true,"deployed":true,"title":"补丁要上机"}',
      status: 200,
      outcome: "deploy_ok",
      text: /已同意，补丁已上机/,
    },
    {
      response: '{"ok":false,"error":"deploy_failed","message":"全量测试没过","title":"补丁要上机"}',
      status: 200,
      outcome: "deploy_failed",
      text: /补丁上机失败：全量测试没过/,
    },
  ];
  for (const c of cases) {
    const fake = (async () => new Response(c.response, { status: c.status })) as unknown as typeof fetch;
    const r = await answerApprovalViaBridge({
      approvalId: "apv_card",
      decision: "agree",
      bridgeBase: "http://127.0.0.1:8799",
      token: "t",
      fetchImpl: fake,
    });
    assert.equal(r.outcome, c.outcome);
    assert.match(r.detail, c.text);
  }
  assert.match(JSON.stringify(buildDecisionCard("deploy_failed", "上机失败")), /上机失败/);
});
