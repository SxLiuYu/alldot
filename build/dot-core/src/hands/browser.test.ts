/**
 * src/hands/browser.test.ts —— 两只浏览器手的验收（Playwright MCP 用假 transport）。
 *
 * 钉住五条：
 * 1. navigate 落第 3 档（可逆）放行并记账；
 * 2. 提交类（args.submit / reversible=false / click 目标像 submit）落第 4 档出单，不碰 MCP；
 * 3. snapshot 正文命中验证码关键词 → captcha_handoff，任务挂「等人」，之后不再调 click；
 * 4. logged 与 clean 用不同地址；clean 不许复用 logged 的地址；
 * 5. evaluate 分层（2026-12-10 三条规则）：只读脚本放行不弹卡；写类/判不出弹卡，
 *    auto_approve_max_tier=4 也压不住；同任务同类批过一次后免卡，跨任务不豁免；
 *    handle_dialog 永远弹卡（不吃「同类只问一次」）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { decideApproval, getTask, listApprovals, listSteps, migrate, setTaskState } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { toolResultText, type McpHttpResponse, type McpTransport } from "../mcp/client.ts";
import { createBrowserHand, isReadOnlyScript, scriptWriteHit, navigateReachabilityRefusal, NAVIGATE_PROBE_TIMEOUT_MS, toMcpArgs } from "./browser.ts";
import type { HandDeps } from "./hand.ts";
import { peekHandLock } from "./singleton.ts";

interface Fixture {
  deps: HandDeps;
  cleanup: () => void;
}

function makeFixture(overrides: Partial<HandDeps> = {}): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  mkdirSync(join(tmp.dir, "练习"), { recursive: true });
  const config = defaultConfig();
  config.practice.root = join(tmp.dir, "练习");
  const deps: HandDeps = { db: tmp.db, config, ...overrides };
  return { deps, cleanup: () => tmp.cleanup() };
}

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, result }),
  };
}

type BrowserReply = unknown | { __raw: McpHttpResponse };

function makeBrowserTransport(
  handler: (name: string, args: Record<string, unknown>) => BrowserReply | Promise<BrowserReply>,
): { transport: McpTransport; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const transport: McpTransport = {
    async post(body: string): Promise<McpHttpResponse> {
      const message = JSON.parse(body) as Record<string, unknown>;
      const method = message["method"];
      if (method === "initialize") return rpc(message["id"], { protocolVersion: "2025-06-18" });
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = message["params"] as { name: string; arguments?: Record<string, unknown> };
        const args = params.arguments ?? {};
        calls.push({ name: params.name, args });
        const reply = await handler(params.name, args);
        if (reply !== null && typeof reply === "object" && "__raw" in (reply as Record<string, unknown>)) {
          return (reply as { __raw: McpHttpResponse }).__raw;
        }
        return rpc(message["id"], reply);
      }
      return { status: 404, headers: {}, body: "" };
    },
  };
  return { transport, calls };
}

function textResult(text: string): unknown {
  return { content: [{ type: "text", text }] };
}

test("navigate：第 3 档放行、记账；MCP 工具名与参数正确", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "打开一个页面" });
    const { transport, calls } = makeBrowserTransport(() => textResult("Navigated to https://example.com/a"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const out = await hand.run({ action: "navigate", params: { url: "https://example.com/a" }, taskId });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 3);
    assert.equal(out.rule, "browser_reversible");
    assert.equal(out.sideEffect, "replayable");
    assert.equal(listApprovals(f.deps.db).length, 0);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "browser_navigate");
    assert.deepEqual(calls[0]?.args, { url: "https://example.com/a" });

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "logged_browser");
    assert.equal(steps[0]?.tier, 3);
    assert.equal(peekHandLock(f.deps.db, "hand:logged_browser"), null, "动作结束必须放锁");
  } finally {
    f.cleanup();
  }
});

test("navigate 只开 http(s)：file:// 与盘符路径当场拒，不碰 MCP、不记账", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "读一个本地文件" });
    const { transport, calls } = makeBrowserTransport(() => textResult("不该被调用"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    for (const url of ["file:///C:/tmp/a.md", "C:\\tmp\\a.md", "D:/项目/x.ts"]) {
      const out = await hand.run({ action: "navigate", params: { url }, taskId });
      assert.equal(out.ok, false, url);
      assert.equal(out.code, "bad_action");
      assert.match(out.text, /files 手的 read/);
    }
    assert.deepEqual(calls, [], "非 http(s) 地址不许进 MCP");
    assert.equal(listSteps(f.deps.db, taskId).length, 0, "拒了不记账：不能算成写类失败把任务判死");
  } finally {
    f.cleanup();
  }
});

test("toMcpArgs：click/type 的 ref/selector 转 target，evaluate 的 expression 转 function，截图补 scale，多余老键不传", () => {
  assert.deepEqual(toMcpArgs("click", { ref: "e12", element: "登录" }), { element: "登录", target: "e12" });
  assert.deepEqual(toMcpArgs("type", { target: "e3", text: "纸巾" }), { target: "e3", text: "纸巾" });
  assert.deepEqual(toMcpArgs("type", { selector: ".search input", text: "纸巾" }), { target: ".search input", text: "纸巾" });
  assert.deepEqual(toMcpArgs("evaluate", { expression: "() => document.title" }), { function: "() => document.title" });
  assert.deepEqual(toMcpArgs("evaluate", { target: "e1", function: "() => 1" }), { target: "e1", function: "() => 1" });
  assert.deepEqual(toMcpArgs("select_option", { selector: "#a", value: "x" }), { target: "#a", values: ["x"] });
  assert.deepEqual(toMcpArgs("screenshot", {}), { scale: "css" });
  assert.deepEqual(toMcpArgs("wait_for", { text: "完成", timeout: 5000 }), { text: "完成" });
  assert.deepEqual(toMcpArgs("navigate", { url: "https://example.com" }), { url: "https://example.com" });
});

test("真机回归：click/type 发给 MCP 的参数带 target（2026-12-15 真机报 expected string at target）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "点按钮并输入" });
    const { transport, calls } = makeBrowserTransport(() => textResult("ok"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });
    const clickOut = await hand.run({ action: "click", params: { ref: "e12", element: "搜索" }, taskId });
    assert.equal(clickOut.ok, true, clickOut.text);
    const clickCall = calls.find((c) => c.name === "browser_click");
    assert.ok(clickCall);
    assert.deepEqual(clickCall?.args, { element: "搜索", target: "e12" });
    const typeOut = await hand.run({ action: "type", params: { target: "e5", text: "纸巾" }, taskId });
    assert.equal(typeOut.ok, true, typeOut.text);
    const typeCall = calls.find((c) => c.name === "browser_type");
    assert.deepEqual(typeCall?.args, { target: "e5", text: "纸巾" });
  } finally {
    f.cleanup();
  }
});

test("提交类 click：reversible=false → 第 4 档出单，不碰 MCP", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "提交表单" });
    const { transport, calls } = makeBrowserTransport(() => textResult("clicked"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const out = await hand.run({ action: "click", params: { ref: "submit-form" }, taskId });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(out.tier, 4);
    assert.equal(out.rule, "browser_submit");
    assert.equal(listApprovals(f.deps.db).length, 1);
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
});

test("handle_dialog 一律第 4 档；写类 evaluate 也第 4 档（只读 evaluate 见下一条）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "跑脚本" });
    const { transport, calls } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const evalOut = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'x' }" },
      taskId,
    });
    assert.equal(evalOut.code, "awaiting_approval");
    assert.equal(evalOut.tier, 4);

    const dialogOut = await hand.run({ action: "handle_dialog", params: { accept: true }, taskId });
    assert.equal(dialogOut.code, "awaiting_approval");
    assert.equal(dialogOut.tier, 4);

    assert.equal(listApprovals(f.deps.db).length, 2);
    assert.deepEqual(calls, []);
  } finally {
    f.cleanup();
  }
});

test("只读 evaluate 不弹卡（规则 1）：判得出只读 → 第 3 档放行；黑名单口径 fail-closed", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "读页面标题" });
    const { transport, calls } = makeBrowserTransport(() => textResult('"My Title"'));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const out = await hand.run({ action: "evaluate", params: { function: "() => document.title" }, taskId });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 3);
    assert.equal(out.rule, "browser_reversible");
    assert.equal(listApprovals(f.deps.db).length, 0, "只读不弹卡");
    assert.equal(calls[0]?.name, "browser_evaluate");
  } finally {
    f.cleanup();
  }

  // 黑名单口径（用户拍板清单 + 同类紧邻面）；空脚本 = 判不出 → 保持人工。
  for (const s of [
    "() => 1",
    "() => document.title",
    "() => document.body.innerText",
    "() => Array.from(document.querySelectorAll('a')).map((a) => a.href)",
  ]) {
    assert.equal(isReadOnlyScript(s), true, s);
    assert.equal(scriptWriteHit(s), null, s);
  }
  const writeScripts: Array<[string, string]> = [
    ["() => eval('1')", "脚本执行"],
    ["() => new Function('return 1')()", "脚本执行"],
    ["() => setTimeout('tick()', 10)", "脚本执行"],
    ["() => fetch('/api/x', { method: 'POST' })", "网络写"],
    ["async () => { await fetch('/api/x', { method: 'post', body: '{}' }) }", "网络写"],
    ["() => { const x = new XMLHttpRequest(); x.open('DELETE', '/a'); x.send() }", "网络写"],
    ["() => { localStorage.setItem('k', 'v') }", "存储"],
    ["() => { sessionStorage.token = 'x' }", "存储"],
    ["() => document.cookie", "凭据"],
    ["() => { el.innerHTML = '<b>x</b>' }", "DOM"],
    ["() => { el.outerHTML = '<b>x</b>' }", "DOM"],
    ["() => { el.insertAdjacentHTML('beforeend', '<b>x</b>') }", "DOM"],
    ["() => { document.write('x') }", "DOM"],
    ["() => { document.forms[0].submit() }", "DOM"],
    ["() => { el.click() }", "DOM"],
    ["() => { location.href = '/next' }", "跳转"],
    ["() => { location = '/next' }", "跳转"],
  ];
  for (const [s, kind] of writeScripts) {
    assert.equal(isReadOnlyScript(s), false, s);
    assert.ok((scriptWriteHit(s) ?? "").includes(kind), `${s} 应命中「${kind}」，实际 ${scriptWriteHit(s)}`);
  }
  assert.equal(isReadOnlyScript(""), false, "判不出（空脚本）→ 保持人工");
  assert.equal(isReadOnlyScript("   "), false);
});

test("带写 evaluate / handle_dialog 弹卡：auto_approve_max_tier=4 也不自动放行（规则 A/C）", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4; // 生产口径：tier≤4 已自动批
    const taskId = createTask(f.deps.db, { intent: "改页面再确认弹窗" });
    const { transport, calls } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const evalOut = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'x' }" },
      taskId,
    });
    assert.equal(evalOut.code, "awaiting_approval", "写类 evaluate：自动同意压不住");
    assert.equal(evalOut.tier, 4);

    const dialogOut = await hand.run({ action: "handle_dialog", params: { accept: true }, taskId });
    assert.equal(dialogOut.code, "awaiting_approval", "handle_dialog 每次出卡");
    assert.equal(dialogOut.tier, 4);

    const rows = listApprovals(f.deps.db);
    assert.equal(rows.length, 2);
    assert.equal(
      rows.every((r) => r.status === "pending"),
      true,
    );
    assert.deepEqual(calls, [], "没批不碰 MCP");
  } finally {
    f.cleanup();
  }
});

test("规则 2：写操作吃 tier 档位——auto_approve_max_tier=4 时提交类 click 自动批不弹卡", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const taskId = createTask(f.deps.db, { intent: "提交表单" });
    const { transport, calls } = makeBrowserTransport(() => textResult("clicked"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const out = await hand.run({ action: "click", params: { ref: "submit-form" }, taskId });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 4);
    assert.equal(out.rule, "browser_submit");
    const rows = listApprovals(f.deps.db);
    assert.equal(rows.length, 1, "自动同意也留账，但不等人");
    assert.equal(rows[0]?.decided_by, "system");
    assert.equal(rows[0]?.status, "executed");
    assert.equal(calls.length, 1);
  } finally {
    f.cleanup();
  }
});

test("规则 3：同任务同类只问一次——批过后续同类免卡（不同参数也不再弹卡）", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const taskId = createTask(f.deps.db, { intent: "连着改几处页面" });
    const { transport, calls } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const first = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId,
    });
    assert.equal(first.code, "awaiting_approval");
    const cardId = first.approvalId ?? "";
    assert.equal(decideApproval(f.deps.db, cardId, { decision: "approved", decidedBy: "cli" }), true);

    // 同类（同动作名）不同参数：批过一次就不再出卡，直接放行。
    const second = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.textContent = 'b' }" },
      taskId,
    });
    assert.equal(second.ok, true, second.text);
    assert.equal(second.code, "ok");
    assert.equal(second.approvalId, cardId, "免卡复用批过的那张");
    assert.equal(listApprovals(f.deps.db).length, 1, "第二次不新建卡");
    assert.equal(calls.length, 1, "第二次真执行了");

    // 还在 pending 的同类也不重复出卡：等第一张。
    const task2 = createTask(f.deps.db, { intent: "两个写脚本一起发" });
    const a = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'c' }" },
      taskId: task2,
    });
    assert.equal(a.code, "awaiting_approval");
    const b = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'd' }" },
      taskId: task2,
    });
    assert.equal(b.code, "awaiting_approval");
    assert.equal(b.approvalId, a.approvalId, "同类只问一次：等第一张卡，不另出");
    assert.equal(listApprovals(f.deps.db).length, 2);
  } finally {
    f.cleanup();
  }
});

test("规则 3：跨任务不豁免——别的任务批过，本任务第一回仍出卡", async () => {
  const f = makeFixture();
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    const { transport, calls } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const taskA = createTask(f.deps.db, { intent: "任务甲" });
    const a = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId: taskA,
    });
    assert.equal(a.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, a.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const retry = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId: taskA,
    });
    assert.equal(retry.ok, true, retry.text);

    const taskB = createTask(f.deps.db, { intent: "任务乙" });
    const b = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'b' }" },
      taskId: taskB,
    });
    assert.equal(b.code, "awaiting_approval", "跨任务不豁免");
    const rows = listApprovals(f.deps.db).filter((r) => r.task_id === taskB);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "pending");
    assert.equal(calls.length, 1, "只有任务甲那次真执行");
  } finally {
    f.cleanup();
  }
});

test("规则 3 fail-closed：人工拒绝后同类重新出卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "改页面但人拒了" });
    const { transport } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const first = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId,
    });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "rejected", decidedBy: "cli" }), true);

    const second = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'b' }" },
      taskId,
    });
    assert.equal(second.code, "awaiting_approval", "人说了不，就重新问");
    assert.notEqual(second.approvalId, first.approvalId);
    assert.equal(listApprovals(f.deps.db).length, 2);
  } finally {
    f.cleanup();
  }
});

test("规则 C：handle_dialog 不吃「同类只问一次」——批过、执行过，下一次仍出卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "连续确认弹窗" });
    const { transport, calls } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const first = await hand.run({ action: "handle_dialog", params: { accept: true }, taskId });
    assert.equal(first.code, "awaiting_approval");
    const cardId = first.approvalId ?? "";
    assert.equal(decideApproval(f.deps.db, cardId, { decision: "approved", decidedBy: "cli" }), true);
    // 同一动作重发：沿用已批的那张单执行（subject_key 幂等），把它消耗掉。
    const retry = await hand.run({ action: "handle_dialog", params: { accept: true }, taskId });
    assert.equal(retry.ok, true, retry.text);

    const second = await hand.run({ action: "handle_dialog", params: { accept: true }, taskId });
    assert.equal(second.code, "awaiting_approval", "弹窗每次都确认");
    assert.notEqual(second.approvalId, cardId, "不复用旧卡");
    assert.equal(listApprovals(f.deps.db).length, 2);
    assert.equal(calls.length, 1);
  } finally {
    f.cleanup();
  }
});

test("规则 3：验证码交接后同类重新出卡（「人工接过手再问一次」）", async () => {
  const f = makeFixture();
  try {
    let body = "页面标题：搜索";
    const taskId = createTask(f.deps.db, { intent: "改页面时撞上验证码" });
    const { transport } = makeBrowserTransport((name) => {
      if (name === "browser_snapshot") return textResult(body);
      return textResult("{}");
    });
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const first = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId,
    });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "cli" }), true);
    const retry = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'a' }" },
      taskId,
    });
    assert.equal(retry.ok, true, retry.text);

    body = "请完成滑块验证码后人机验证";
    const snap = await hand.run({ action: "snapshot", taskId });
    assert.equal(snap.code, "captcha_handoff");
    setTaskState(f.deps.db, taskId, "running", { reason: "人处理完验证码，继续" });

    const second = await hand.run({
      action: "evaluate",
      params: { function: "() => { el.innerHTML = 'b' }" },
      taskId,
    });
    assert.equal(second.code, "awaiting_approval", "交接后同类重新出卡，不豁免");
    assert.notEqual(second.approvalId, first.approvalId);
  } finally {
    f.cleanup();
  }
});

test("审批卡事由说人话：why 第一行、操作原文截 200 字放后面；没填 why 退回任务意图（2026-12-09）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "把页面标题取回来" });
    const { transport } = makeBrowserTransport(() => textResult("{}"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    // 带 why：事由第一行是人话，操作原文只作核对且截到 200 字（why/参数原文都长）。
    // 脚本带写特征（innerHTML 赋值），保证走审批卡路径（只读脚本不弹卡）。
    const longFn = `() => { el.innerHTML = '${"x".repeat(300)}' }`;
    const out = await hand.run({
      action: "evaluate",
      params: { function: longFn, why: "读一下当前页面标题" },
      taskId,
    });
    assert.equal(out.code, "awaiting_approval");
    const rows = listApprovals(f.deps.db);
    assert.equal(rows.length, 1);
    const detail = JSON.parse(rows[0]!.detail_json) as { question?: string };
    const q = detail.question ?? "";
    assert.equal(q.split("\n")[0], "读一下当前页面标题", "事由第一行是工人填的人话");
    const opLine = q.split("\n")[1] ?? "";
    assert.match(opLine, /^操作：evaluate \{/, "第二行是操作原文，供核对");
    assert.ok(opLine.length <= 210, `操作原文要截到 200 字左右：${opLine.length}`);
    assert.match(opLine, /…$/, "截断要有省略号");
    assert.equal(q.includes(longFn), false, "人话区不许整段贴脚本原文");
    assert.match(rows[0]!.title, /浏览器操作：读一下当前页面标题/, "标题也用人话");
    assert.equal((q.match(/读一下当前页面标题/g) ?? []).length, 1, "why 不该在第二行重复出现");

    // 没填 why：退回任务意图，不编人话。
    const task2 = createTask(f.deps.db, { intent: "取页面价格" });
    const out2 = await hand.run({
      action: "evaluate",
      params: { function: "() => { document.forms[0].submit() }" },
      taskId: task2,
    });
    assert.equal(out2.code, "awaiting_approval");
    const row2 = listApprovals(f.deps.db).find((r) => r.task_id === task2);
    assert.ok(row2);
    const detail2 = JSON.parse(row2.detail_json) as { question?: string };
    assert.match(detail2.question ?? "", /^任务：取页面价格\n操作：evaluate/);
  } finally {
    f.cleanup();
  }
});

test("验证码：snapshot 正文命中关键词 → captcha_handoff，不再调 click", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看清楚页面" });
    let body = "页面标题：搜索";
    const { transport, calls } = makeBrowserTransport((name) => {
      if (name === "browser_navigate") return textResult("Navigated to https://example.com/search");
      if (name === "browser_snapshot") return textResult(body);
      if (name === "browser_click") return textResult("clicked");
      return textResult("");
    });
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const nav = await hand.run({ action: "navigate", params: { url: "https://example.com/search" }, taskId });
    assert.equal(nav.ok, true, nav.text);

    body = "请完成滑块验证码后人机验证";
    const snap = await hand.run({ action: "snapshot", taskId });
    assert.equal(snap.ok, false);
    assert.equal(snap.code, "captcha_handoff");
    assert.match(snap.text, /验证码/);
    assert.match(snap.text, /https:\/\/example\.com\/search/);
    assert.equal(getTask(f.deps.db, taskId)?.state, "paused");

    const after = await hand.run({ action: "click", params: { ref: "submit" }, taskId });
    assert.equal(after.code, "task_paused");
    assert.equal(calls.some((c) => c.name === "browser_click"), false, "验证码出现后不许再点");
    assert.equal(calls.at(-1)?.name, "browser_snapshot");
    assert.equal(toolResultText({ content: [{ type: "text", text: body }] }), body);
  } finally {
    f.cleanup();
  }
});

test("clean 与 logged 用不同地址；clean 不许复用已登录地址", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "干净浏览器里开个页面" });
    const { transport, calls } = makeBrowserTransport(() => textResult("ok"));

    const logged = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });
    const clean = createBrowserHand(f.deps, "clean_browser", { transport, tcpProbe: async () => true });

    assert.equal(logged.mcpUrl, f.deps.config.browser.logged_mcp_url);
    assert.equal(clean.mcpUrl, f.deps.config.browser.clean_mcp_url);
    assert.notEqual(logged.mcpUrl, clean.mcpUrl);
    assert.equal(clean.profile, null, "默认 --isolated：不留任何状态");

    assert.throws(
      () =>
        createBrowserHand(f.deps, "clean_browser", {
          transport,
          mcpUrl: f.deps.config.browser.logged_mcp_url,
        }),
      /不许复用/,
    );

    const out = await clean.run({ action: "navigate", params: { url: "https://example.org" }, taskId });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 3);
    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps[0]?.tool, "clean_browser");
    assert.equal(peekHandLock(f.deps.db, "hand:clean_browser"), null);
    assert.equal(calls[0]?.name, "browser_navigate");
  } finally {
    f.cleanup();
  }
});

test("验证码不只扫 snapshot：navigate 正文里出现也会停手", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "打开一个要验证的页面" });
    const { transport } = makeBrowserTransport((name) =>
      name === "browser_navigate" ? textResult("https://x.test → 请先完成人机验证") : textResult(""),
    );
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const out = await hand.run({ action: "navigate", params: { url: "https://x.test" }, taskId });
    assert.equal(out.code, "captcha_handoff");
    assert.equal(getTask(f.deps.db, taskId)?.state, "paused");
  } finally {
    f.cleanup();
  }
});

test("验证码第 3 次不再默默挂起：出确认单问「还要不要继续」", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "反复被验证码挡" });
    const { transport } = makeBrowserTransport(() => textResult("验证码"));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    for (let i = 1; i <= 2; i += 1) {
      const out = await hand.run({ action: "snapshot", taskId });
      assert.equal(out.code, "captcha_handoff", `第 ${i} 次应交接`);
      assert.match(out.text, new RegExp(`第 ${i}/2 次`));
      setTaskState(f.deps.db, taskId, "running", { reason: "人处理完验证码，继续" });
    }

    const third = await hand.run({ action: "snapshot", taskId });
    assert.equal(third.code, "awaiting_approval");
    assert.ok(third.approvalId !== null);
    assert.equal(getTask(f.deps.db, taskId)?.state, "awaiting_approval");
    assert.equal(listApprovals(f.deps.db).length, 1);
    assert.match(third.text, /交还 2 次/);
  } finally {
    f.cleanup();
  }
});

test("交接之后同一条提交要重新出单（不复活旧卡）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "提交两次" });
    const { transport } = makeBrowserTransport((name) =>
      name === "browser_snapshot" ? textResult("滑块验证码") : textResult("clicked"),
    );
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });
    const params = { ref: "submit-order" };

    const first = await hand.run({ action: "click", params, taskId });
    assert.equal(first.code, "awaiting_approval");
    const firstId = first.approvalId ?? "";

    const captcha = await hand.run({ action: "snapshot", taskId });
    assert.equal(captcha.code, "captcha_handoff");
    setTaskState(f.deps.db, taskId, "running", { reason: "人处理完验证码，继续" });

    const second = await hand.run({ action: "click", params, taskId });
    assert.equal(second.code, "awaiting_approval");
    assert.notEqual(second.approvalId, firstId, "交接后要出新的卡，不能复用旧卡");
    assert.equal(listApprovals(f.deps.db).length, 2);
  } finally {
    f.cleanup();
  }
});

/** 走到「第 3 次验证码 → 确认单」的公共步骤。 */
async function reachThirdCaptcha(
  f: Fixture,
  hand: ReturnType<typeof createBrowserHand>,
  taskId: string,
): Promise<{ code: string; approvalId: string | null }> {
  for (let i = 1; i <= 2; i += 1) {
    const out = await hand.run({ action: "snapshot", taskId });
    assert.equal(out.code, "captcha_handoff");
    setTaskState(f.deps.db, taskId, "running", { reason: "人处理完验证码，继续" });
  }
  const third = await hand.run({ action: "snapshot", taskId });
  return { code: third.code, approvalId: third.approvalId };
}

test("验证码确认单批准后回到 running；拒绝则交还人手", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "第三次验证码" });
    let body = "验证码";
    const { transport } = makeBrowserTransport(() => textResult(body));
    const hand = createBrowserHand(f.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const third = await reachThirdCaptcha(f, hand, taskId);
    assert.equal(third.code, "awaiting_approval");
    const card = third.approvalId ?? "";
    assert.equal(decideApproval(f.deps.db, card, { decision: "approved", decidedBy: "cli" }), true);

    body = "页面正常";
    const resumed = await hand.run({ action: "snapshot", taskId });
    assert.equal(resumed.ok, true, resumed.text);
    assert.equal(getTask(f.deps.db, taskId)?.state, "running", "确认单批准后不能永远挂在 awaiting");
  } finally {
    f.cleanup();
  }

  const g = makeFixture();
  try {
    const taskId = createTask(g.deps.db, { intent: "第三次验证码选停下" });
    let body = "验证码";
    const { transport } = makeBrowserTransport(() => textResult(body));
    const hand = createBrowserHand(g.deps, "logged_browser", { transport, tcpProbe: async () => true });

    const third = await reachThirdCaptcha(g, hand, taskId);
    assert.equal(third.code, "awaiting_approval");
    assert.equal(decideApproval(g.deps.db, third.approvalId ?? "", { decision: "rejected", decidedBy: "cli" }), true);

    body = "页面正常";
    const stopped = await hand.run({ action: "snapshot", taskId });
    assert.equal(stopped.code, "human_required");
    assert.equal(getTask(g.deps.db, taskId)?.state, "paused");
  } finally {
    g.cleanup();
  }

  // 孤儿扫描把 question 单关成 failed 时也要交还人手，不能永远停在 awaiting_approval
  const h = makeFixture();
  try {
    const taskId = createTask(h.deps.db, { intent: "第三次验证码单变孤儿" });
    let body = "验证码";
    const { transport } = makeBrowserTransport(() => textResult(body));
    const hand = createBrowserHand(h.deps, "logged_browser", { transport, tcpProbe: async () => true });
    const third = await reachThirdCaptcha(h, hand, taskId);
    assert.equal(third.code, "awaiting_approval");
    h.deps.db.prepare("UPDATE approvals SET status = 'failed' WHERE id = ?").run(third.approvalId ?? "");

    body = "页面正常";
    const stopped = await hand.run({ action: "snapshot", taskId });
    assert.equal(stopped.code, "human_required");
    assert.equal(getTask(h.deps.db, taskId)?.state, "paused");
  } finally {
    h.cleanup();
  }
});

// ── 2026-12-09：navigate 前 TCP 可达性探测 ───────────────────────────────────

test("navigate 目标不可达：当场拒、不碰 MCP、不记账，并给出网页版正确地址", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "开公司邮箱网页版" });
    const { transport, calls } = makeBrowserTransport(() => textResult("不该被调用"));
    // 2026-12-09 真机复现：mail.company.example.com 不带端口（:443）在本机不通，
    // 工人开浏览器挂满 20 秒 MCP 超时，唯一 fatal 步把任务判死。
    const hand = createBrowserHand(f.deps, "logged_browser", {
      transport,
      tcpProbe: async () => false,
    });

    const out = await hand.run({
      action: "navigate",
      params: { url: "https://mail.company.example.com" },
      taskId,
    });
    assert.equal(out.ok, false, out.text);
    assert.equal(out.code, "bad_action");
    assert.match(out.text, /连不上/);
    assert.match(out.text, /https:\/\/mail\.company\.example\.com:32035/, "要给出带端口的网页版地址");
    assert.match(out.text, /email 手/);
    assert.deepEqual(calls, [], "不可达不许进 MCP 白等超时");
    assert.equal(listSteps(f.deps.db, taskId).length, 0, "拒了不记账：不能算写类失败把任务判死");
  } finally {
    f.cleanup();
  }
});

test("navigateReachabilityRefusal：可达回 null；不可达回拒不带网页版提示（非公司域名）", async () => {
  assert.equal(await navigateReachabilityRefusal("https://example.com/a", { probe: async () => true }), null);
  // 端口推断：https 默认 443、http 默认 80、显式端口优先。
  const seen: Array<[string, number]> = [];
  const record = async (host: string, port: number) => {
    seen.push([host, port]);
    return true;
  };
  await navigateReachabilityRefusal("https://example.com/a", { probe: record });
  await navigateReachabilityRefusal("http://example.com/a", { probe: record });
  await navigateReachabilityRefusal("https://mail.company.example.com:32035/", { probe: record });
  assert.deepEqual(seen, [["example.com", 443], ["example.com", 80], ["mail.company.example.com", 32035]]);

  const refused = await navigateReachabilityRefusal("https://example.com:8443/x", { probe: async () => false });
  assert.equal(refused?.code, "bad_action");
  assert.match(refused?.text ?? "", /example\.com:8443/);
  assert.doesNotMatch(refused?.text ?? "", /32035/, "非公司域名不带网页版提示");
  assert.match(refused?.text ?? "", /email 手/);
  // URL 都解析不了就不拦，交给 MCP 报错。
  assert.equal(await navigateReachabilityRefusal("https://", { probe: async () => false }), null);
  // 默认探测超时是 3 秒。
  assert.equal(NAVIGATE_PROBE_TIMEOUT_MS, 3000);
});

test("非 navigate 动作不做探测；探测可达时照常放行", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看页面" });
    const { transport, calls } = makeBrowserTransport(() => textResult("ok"));
    let probed = 0;
    const hand = createBrowserHand(f.deps, "logged_browser", {
      transport,
      tcpProbe: async () => {
        probed += 1;
        return true;
      },
    });
    await hand.run({ action: "snapshot", taskId });
    assert.equal(probed, 0, "snapshot 不探测");
    const nav = await hand.run({ action: "navigate", params: { url: "https://example.com" }, taskId });
    assert.equal(nav.ok, true, nav.text);
    assert.equal(probed, 1, "navigate 只探测一次");
    assert.deepEqual(
      calls.map((c) => c.name),
      ["browser_snapshot", "browser_navigate"],
      "探测可达时照常放行进 MCP",
    );
  } finally {
    f.cleanup();
  }
});
