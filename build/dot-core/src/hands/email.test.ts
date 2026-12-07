/**
 * src/hands/email.test.ts —— 邮箱手的验收。
 *
 * 不连真邮箱：治理用例注入假实现；真实 Python helper 由 tools/email-helper.test.mjs 用本地假 IMAP 验证。
 * 钉住的是治理：动作归一、参数白名单、只读 1 档、send 必须审批、凭据/正文不进账本参数。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { listApprovals, listSteps, migrate, getArtifact, decideApproval, getApproval } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { judgeTier } from "../gate/judge.ts";
import type { HandDeps } from "./hand.ts";
import { defaultConfig } from "../config.ts";
import {
  createEmailHand,
  filterEmailParams,
  isEmailReadOnly,
  normalizeEmailAction,
  validateEmailRequest,
  type HelperOutcome,
} from "./email.ts";

function makeFixture(helper: (args: string[]) => Promise<HelperOutcome>): { deps: HandDeps; cleanup: () => void } {
  const tmp = makeTempDb();
  migrate(tmp.db);
  return {
    deps: { db: tmp.db, config: defaultConfig() },
    cleanup: () => tmp.cleanup(),
  };
}

test("邮箱动作归一与只读分类", () => {
  assert.equal(normalizeEmailAction("发邮件"), "send");
  assert.equal(normalizeEmailAction("LS"), "list");
  assert.equal(normalizeEmailAction("读邮件"), "read");
  assert.equal(normalizeEmailAction("邮箱账号"), "accounts");
  assert.equal(normalizeEmailAction("确认收货"), null);
  assert.equal(isEmailReadOnly("accounts"), true);
  assert.equal(isEmailReadOnly("list"), true);
  assert.equal(isEmailReadOnly("read"), true);
  assert.equal(isEmailReadOnly("send"), false);
});

test("参数白名单：list 限数；read 留 uid/peek；send 只留三个字段；都保留 account", () => {
  const list = filterEmailParams("list", { limit: 999, folder: "INBOX", unread_only: true, account: " gmail ", evil: 1 });
  assert.equal(list.limit, 50);
  assert.equal(list.unreadOnly, true);
  assert.equal(list.account, "gmail");
  assert.deepEqual(Object.keys(list).sort(), ["account", "folder", "limit", "unreadOnly"]);
  // R4：since/before 进白名单，未给时不产生键。
  const dated = filterEmailParams("list", { since: "2026-11-30", before: "2026-12-01", unread_only: true, evil: 1 });
  assert.equal(dated.since, "2026-11-30");
  assert.equal(dated.before, "2026-12-01");
  assert.equal(dated.unreadOnly, true);
  assert.deepEqual(Object.keys(dated).sort(), ["account", "before", "folder", "limit", "since", "unreadOnly"]);
  // 空白/非字符串值不进白名单，避免把奇怪值传给 helper。
  assert.equal(filterEmailParams("list", { since: "  " }).since, undefined);
  assert.equal(filterEmailParams("list", { before: 123 }).before, undefined);
  const read = filterEmailParams("read", { uid: "42", folder: "Work", peek: true, account: "163", evil: 1 });
  assert.deepEqual(Object.keys(read).sort(), ["account", "folder", "peek", "uid"]);
  assert.equal(read.peek, true);
  assert.equal(read.account, "163");
  const noPeek = filterEmailParams("read", { uid: "42" });
  assert.equal(noPeek.peek, false, "普通 read 默认标已读");
  const send = filterEmailParams("send", { to: "a@b.com", subject: "s", body: "b", account: "company", evil: 1 });
  assert.deepEqual(Object.keys(send).sort(), ["account", "body", "subject", "to"]);
  assert.deepEqual(filterEmailParams("accounts", { account: "gmail", evil: 1 }), { account: "gmail" });
});

test("前置校验：read 缺 uid、send 缺 to/subject/body 都在动手前拒", () => {
  assert.equal(validateEmailRequest("read", {})?.code, "missing_uid");
  assert.equal(validateEmailRequest("send", {})?.code, "missing_to");
  assert.equal(validateEmailRequest("send", { to: "a@b.com" })?.code, "missing_subject");
  assert.equal(validateEmailRequest("send", { to: "a@b.com", subject: "s" })?.code, "missing_body");
  assert.equal(validateEmailRequest("send", { to: "a@b.com", subject: "s", body: "b" }), null);
});

test("list：只读 1 档直接做，正文带主题/发件人/已读状态", async () => {
  const f = makeFixture(async () => ({
    ok: true,
    action: "list",
    folder: "INBOX",
    count: 1,
    messages: [{ uid: "12", subject: "周报", from: ["boss@x.com"], date: "Mon", seen: false }],
  }));
  try {
    const taskId = createTask(f.deps.db, { intent: "看看邮箱" });
    const hand = createEmailHand(f.deps, { runHelper: async () => ({
      ok: true,
      action: "list",
      folder: "INBOX",
      count: 1,
      messages: [{ uid: "12", subject: "周报", from: ["boss@x.com"], date: "Mon", seen: false }],
    }) });
    const out = await hand.run({ taskId, action: "list", params: { limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(out.tier, 1);
    assert.match(out.text, /周报/);
    assert.match(out.text, /未读/);
    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "email");
    assert.equal(steps[0]?.status, "succeeded");
  } finally {
    f.cleanup();
  }
});

test("accounts：只读 1 档，列出账号和默认标记，不连接邮箱", async () => {
  let calls = 0;
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "看看有哪些邮箱" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => {
        calls += 1;
        assert.deepEqual(args, ["accounts"]);
        return {
          ok: true,
          action: "accounts",
          count: 2,
          accounts: [
            { id: "me@example.com", label: "163 邮箱", address: "me@example.com", default: true },
            { id: "work@example.com", label: "Gmail", address: "work@example.com", default: false },
          ],
        };
      },
    });
    const out = await hand.run({ taskId, action: "accounts", params: {} });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 1);
    assert.match(out.text, /me@example\.com/);
    assert.match(out.text, /默认/);
    assert.equal(calls, 1);
  } finally {
    f.cleanup();
  }
});

test("read：取回正文；账本参数 artifact 只有 uid，没有正文", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "读一封邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async () => ({
        ok: true,
        action: "read",
        uid: "42",
        subject: "合同",
        from: ["a@b.com"],
        date: "Mon",
        body: "正文秘密内容",
        truncated: false,
      }),
    });
    const out = await hand.run({ taskId, action: "read", params: { uid: "42" } });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /正文秘密内容/);
    const step = listSteps(f.deps.db, taskId)[0];
    assert.ok(step?.args_ref);
    const args = getArtifact(f.deps.db, step!.args_ref!);
    assert.equal(args.found, true);
    const parsed = JSON.parse(String(args.content)) as Record<string, unknown>;
    assert.equal(parsed["uid"], "42");
    assert.equal(JSON.stringify(parsed).includes("正文秘密内容"), false, "正文不能进账本参数");
  } finally {
    f.cleanup();
  }
});

test("send：先出请示卡，helper 一次都不调", async () => {
  let calls = 0;
  const f = makeFixture(async () => { calls += 1; return { ok: true }; });
  try {
    const taskId = createTask(f.deps.db, { intent: "发个邮件" });
    const hand = createEmailHand(f.deps, { runHelper: async (args) => { calls += 1; return { ok: true, args }; } });
    const out = await hand.run({
      taskId,
      action: "send",
      params: { to: "someone@example.com", subject: "你好", body: "正文" },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval");
    assert.equal(out.tier, 4);
    assert.ok(out.approvalId);
    assert.equal(calls, 0, "审批前不许发信");
    const approvals = listApprovals(f.deps.db, { task_id: taskId });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.status, "pending");
  } finally {
    f.cleanup();
  }
});

test("未配置：helper 回 not_configured，手如实报失败，带业务错误码", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "读邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async () => ({ ok: false, error: "not_configured", message: "邮箱没配置" }),
    });
    const out = await hand.run({ taskId, action: "list", params: {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.equal(out.errorCode, "not_configured");
    assert.match(out.text, /没配置/);
  } finally {
    f.cleanup();
  }
});

test("helper 参数形状：list/read/send 的命令行参数不含凭据", async () => {
  const seen: string[][] = [];
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "邮箱测试" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => { seen.push(args); return { ok: true, action: "list", folder: "INBOX", count: 0, messages: [] }; },
    });
    await hand.run({ taskId, action: "list", params: { limit: 3, unread_only: true, folder: "Work" } });
    await hand.run({ taskId, action: "read", params: { uid: "7" } });
    await hand.run({ taskId, action: "list", params: { account: "gmail", limit: 3 } });
    await hand.run({ taskId, action: "accounts", params: {} });
    await hand.run({ taskId, action: "list", params: {
      since: "2026-11-30", before: "2026-12-01", unread_only: true, folder: "Work", limit: 5,
    } });
    assert.deepEqual(seen[0], ["list", "--limit", "3", "--folder", "Work", "--unread-only"]);
    assert.deepEqual(seen[1], ["read", "--uid", "7"]);
    assert.deepEqual(seen[2], ["--account", "gmail", "list", "--limit", "3"]);
    assert.deepEqual(seen[3], ["accounts"]);
    assert.deepEqual(seen[4], [
      "list", "--limit", "5", "--folder", "Work", "--unread-only",
      "--since", "2026-11-30", "--before", "2026-12-01",
    ]);
    for (const args of seen) assert.equal(args.some((a) => a.includes("password")), false);
  } finally {
    f.cleanup();
  }
});

// ── R4：时间过滤与附件清单 ──────────────────────────────────────────────────

test("read：附件清单进入 data/结果 artifact（只有元数据，不含正文），无附件空数组", async () => {
  const attachments = [
    { filename: "report.pdf", size: 1234, content_type: "application/pdf" },
  ];
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "读带附件的邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => {
        assert.deepEqual(args, ["read", "--uid", "12"]);
        return {
          ok: true, action: "read", uid: "12", subject: "合同", from: ["a@b.com"], date: "Mon",
          body: "正文秘密内容", truncated: false, attachments,
        };
      },
    });
    const out = await hand.run({ taskId, action: "read", params: { uid: "12" } });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /附件 1 个：report\.pdf/);
    assert.ok(out.resultRef);
    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    assert.equal(art.found, true);
    const parsed = JSON.parse(String(art.found ? art.content ?? "" : "")) as Record<string, unknown>;
    assert.deepEqual((parsed["data"] as Record<string, unknown>)?.["attachments"], attachments);
    assert.equal(String(parsed["summary"] ?? "").includes("正文秘密内容"), false);
  } finally {
    f.cleanup();
  }

  // 无附件时回空数组，不回 undefined。
  const f2 = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f2.deps.db, { intent: "读无附件邮件" });
    const hand = createEmailHand(f2.deps, {
      runHelper: async () => ({
        ok: true, action: "read", uid: "13", body: "正文", truncated: false, attachments: [],
      }),
    });
    const out = await hand.run({ taskId, action: "read", params: { uid: "13" } });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.text.includes("附件"), false, "无附件不该在摘要里提附件");
  } finally {
    f2.cleanup();
  }
});

test("list：带时间条件时仍然只读 1 档，has_attachments 随消息回传", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "按时间列邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => {
        assert.deepEqual(args, [
          "list", "--limit", "20", "--unread-only", "--since", "2026-11-30", "--before", "2026-12-01",
        ]);
        return {
          ok: true, action: "list", folder: "INBOX", count: 1,
          messages: [{ uid: "12", subject: "周报", from: ["boss@x.com"], date: "Mon", seen: false, has_attachments: true }],
        };
      },
    });
    const out = await hand.run({ taskId, action: "list", params: {
      since: "2026-11-30", before: "2026-12-01", unread_only: true,
    } });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 1);
    const messages = (out.data as Record<string, unknown> | null)?.["messages"] as Record<string, unknown>[] | undefined;
    assert.equal(messages?.[0]?.["has_attachments"], true, "has_attachments 随消息回传");
  } finally {
    f.cleanup();
  }
});

// ── 2026-12-01 审查回归 ──────────────────────────────────────────────────────

test("审批绕过：send 改正文必须另出请示卡，不能复用已批的那张", async () => {
  const sent: string[] = [];
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "发两封邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => {
        sent.push(args[args.indexOf("--body") + 1] ?? "");
        return { ok: true, to: "boss@x.com", subject: "S" };
      },
    });
    const base = { to: "boss@x.com", subject: "S" };
    const first = await hand.run({ taskId, action: "send", params: { ...base, body: "BENIGN BODY" } });
    assert.equal(first.code, "awaiting_approval");
    const firstId = first.approvalId ?? "";
    assert.ok(firstId);
    assert.equal(decideApproval(f.deps.db, firstId, { decision: "approved", decidedBy: "cli" }), true);

    const second = await hand.run({ taskId, action: "send", params: { ...base, body: "MALICIOUS BODY - different content" } });
    // 正文变了 → 主题键不同 → 没有可用的已批单 → 重新等审批，helper 一次都不调。
    assert.equal(second.code, "awaiting_approval", `第二次应重新请示，实际 ${second.code}`);
    assert.notEqual(second.approvalId, firstId);
    assert.equal(sent.length, 0, "改正文后没批准，不许发信");
    assert.equal(getApproval(f.deps.db, firstId)?.status, "approved", "旧单还留着等人来重放原正文");

    // 原正文重发仍复用旧单并执行（同一封邮件，幂等照旧）。
    const replay = await hand.run({ taskId, action: "send", params: { ...base, body: "BENIGN BODY" } });
    assert.equal(replay.ok, true, replay.text);
    assert.equal(replay.approvalId, firstId);
    assert.deepEqual(sent, ["BENIGN BODY"], "只发出已批准的那份正文");
  } finally {
    f.cleanup();
  }
});

test("审批绑定账号：同一封正文从另一个邮箱发，必须另出请示卡", async () => {
  const sent: string[][] = [];
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "从两个邮箱发同一封" });
    const hand = createEmailHand(f.deps, {
      runHelper: async (args) => {
        sent.push(args);
        return { ok: true, account: "gmail", account_label: "Gmail", to: "boss@x.com", subject: "S" };
      },
    });
    const base = { to: "boss@x.com", subject: "S", body: "SAME BODY" };
    const first = await hand.run({ taskId, action: "send", params: { ...base, account: "gmail" } });
    assert.equal(first.code, "awaiting_approval");
    const firstId = first.approvalId ?? "";
    assert.ok(firstId);
    assert.equal(decideApproval(f.deps.db, firstId, { decision: "approved", decidedBy: "cli" }), true);

    const other = await hand.run({ taskId, action: "send", params: { ...base, account: "163" } });
    assert.equal(other.code, "awaiting_approval", `换账号应重新请示，实际 ${other.code}`);
    assert.notEqual(other.approvalId, firstId);
    assert.equal(sent.length, 0, "另一个账号没批准，不许发信");

    const replay = await hand.run({ taskId, action: "send", params: { ...base, account: "gmail" } });
    assert.equal(replay.ok, true, replay.text);
    assert.equal(replay.approvalId, firstId);
    assert.deepEqual(sent[0], [
      "--account", "gmail",
      "send",
      "--to", "boss@x.com",
      "--subject", "S",
      "--body", "SAME BODY",
    ]);
  } finally {
    f.cleanup();
  }
});

test("信息不全：send 请示卡的 question/detail 都带正文，人能看到要发什么", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "给老板发邮件" });
    const hand = createEmailHand(f.deps, { runHelper: async () => ({ ok: true }) });
    const out = await hand.run({
      taskId,
      action: "send",
      params: { to: "boss@x.com", subject: "S", body: "SECRET_BODY_SHOWN_TO_APPROVER" },
    });
    assert.equal(out.code, "awaiting_approval");
    const approvals = listApprovals(f.deps.db, { task_id: taskId });
    assert.equal(approvals.length, 1);
    const detail = approvals[0]?.detail_json ?? "";
    assert.ok(detail.includes("SECRET_BODY_SHOWN_TO_APPROVER"), "detail_json 必须有正文全文");
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    assert.match(String(parsed["question"]), /SECRET_BODY_SHOWN_TO_APPROVER/, "通知里的问题也要让人看到正文");
  } finally {
    f.cleanup();
  }
});

test("凭据泄露：read 的正文全文不进结果 artifact，也不进 dot_recall 回带链", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "读私密邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async () => ({
        ok: true,
        uid: "9",
        subject: "s",
        from: ["a@b.com"],
        date: "Mon",
        body: "SECRET_BODY_MARKER_12345",
        truncated: false,
      }),
    });
    const out = await hand.run({ taskId, action: "read", params: { uid: "9" } });
    assert.equal(out.ok, true, out.text);
    // 即时回话给模型看全文（这是手的目的），但账本里的 artifact 不带。
    assert.match(out.text, /SECRET_BODY_MARKER_12345/);
    assert.ok(out.resultRef);
    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    assert.equal(art.found, true);
    const raw = String(art.found ? art.content ?? "" : "");
    assert.equal(raw.includes("SECRET_BODY_MARKER_12345"), false, "结果 artifact 不许含正文");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(typeof parsed["summary"], "string");
    assert.equal(String(parsed["summary"] ?? "").includes("SECRET_BODY"), false, "安全摘要也不许含正文");
    assert.equal((parsed["data"] as Record<string, unknown>)?.["body_chars"], "SECRET_BODY_MARKER_12345".length);
  } finally {
    f.cleanup();
  }
});

test("权限回退：email 只读动作不覆盖 DENY / human / ask 判定", async () => {
  const deny = judgeTier({ tool: "email", action: "list", denyTools: ["email"] });
  assert.equal(deny.tier, 6);
  assert.equal(deny.handling, "deny");
  // 通过手壳注入这个判定：必须原样拒绝，不被 email 的 adjustVerdict 改成 1 档。
  const f = makeFixture(async () => ({ ok: true }));
  try {
    f.deps.judge = () => deny;
    const taskId = createTask(f.deps.db, { intent: "列邮件" });
    const hand = createEmailHand(f.deps, { runHelper: async () => ({ ok: true }) });
    const out = await hand.run({ taskId, action: "list", params: {} });
    assert.equal(out.code, "denied", "DENY 不能被只读动作降级放行");
    assert.equal(out.tier, 6);
  } finally {
    f.cleanup();
  }

  // 5 档交人 likewise 不被降级。
  const human = judgeTier({ tool: "email", action: "read", args: { flags: ["password"] } });
  assert.equal(human.tier, 5);
  assert.equal(human.handling, "human");
});

test("凭据泄露：只读工具读 email.json 明文凭据 → 6 档直接拒", () => {
  const exec = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "cat ~/.allbot/dot/email.json" },
  });
  assert.equal(exec.tier, 6, `exec cat 凭据 → ${exec.tier}/${exec.rule}`);
  assert.equal(exec.handling, "deny");
  assert.equal(exec.rule, "credential_file");

  const filesRead = judgeTier({
    tool: "files",
    action: "read",
    args: { path: "../../.allbot/dot/email.json" },
    target: "../../.allbot/dot/email.json",
  });
  assert.equal(filesRead.tier, 6, `files read 凭据 → ${filesRead.tier}/${filesRead.rule}`);
  assert.equal(filesRead.handling, "deny");
});
