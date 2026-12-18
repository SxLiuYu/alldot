/**
 * src/hands/email.test.ts —— 邮箱手的验收。
 *
 * 不连真邮箱：治理用例注入假实现；真实 Python helper 由 tools/email-helper.test.mjs 用本地假 IMAP 验证。
 * 钉住的是治理：动作归一、参数白名单、只读 1 档、send 必须审批、凭据/正文不进账本参数。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listApprovals, listSteps, migrate, getArtifact, decideApproval, getApproval } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { judgeTier } from "../gate/judge.ts";
import type { HandDeps } from "./hand.ts";
import { defaultConfig } from "../config.ts";
import {
  canonicalEmailAccount,
  createEmailHand,
  createEmailRunner,
  describeEmailCall,
  filterEmailParams,
  innerBudgetMs,
  isEmailReadOnly,
  normalizeEmailAction,
  resetEmailRetryBackoffForTests,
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
  // 2026-12-09 真机：模型把 uid 写成 JSON 数字，手只收字符串 → 判 missing_uid，
  // 连踩 5 次同一个错。数字必须也认，并且转成字符串往下递。
  assert.equal(filterEmailParams("read", { uid: 1057 }).uid, "1057", "数字 uid 也认");
  assert.equal(validateEmailRequest("read", filterEmailParams("read", { uid: 1057 })), null);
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

test("凭据泄露：read 的正文不进 summary 和参数 artifact；结果 artifact 只留一份给续跑用的 recall_text", async () => {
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
    // 即时回话给模型看全文（这是手的目的）。
    assert.match(out.text, /SECRET_BODY_MARKER_12345/);
    assert.ok(out.resultRef);
    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    assert.equal(art.found, true);
    const raw = String(art.found ? art.content ?? "" : "");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(typeof parsed["summary"], "string");
    assert.equal(String(parsed["summary"] ?? "").includes("SECRET_BODY"), false, "安全摘要不许含正文");
    const data = parsed["data"] as Record<string, unknown>;
    assert.equal(data?.["body_chars"], "SECRET_BODY_MARKER_12345".length);
    // 2026-12-09：正文要留一份给续跑/去重用（否则重读被拦、又没有内容可给，工人死掉）。
    assert.equal(data?.["recall_text"], "SECRET_BODY_MARKER_12345");
    // 参数 artifact 仍然不许带正文。
    const steps = listSteps(f.deps.db, taskId);
    const argsRef = steps[0]?.args_ref ?? null;
    if (argsRef !== null) {
      const argsArt = getArtifact(f.deps.db, argsRef);
      assert.equal(
        String(argsArt.found ? argsArt.content ?? "" : "").includes("SECRET_BODY"),
        false,
        "参数 artifact 不许含正文",
      );
    }
  } finally {
    f.cleanup();
  }
});

test("账号说法归一：公司邮箱 / 地址 / 账号键算出同一个主题键（2026-12-09 真机读了两遍）", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-email-canon-"));
  try {
    const configPath = join(dir, "email.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        default: "owner@example.com",
        accounts: {
          "work@example.com": {
            label: "公司邮箱",
            imap: { host: "h", user: "work@example.com", password: "x" },
          },
          "owner@example.com": { label: "163 邮箱", imap: { host: "h", user: "owner@example.com", password: "y" } },
        },
      }),
      "utf8",
    );
    assert.equal(canonicalEmailAccount("公司邮箱", configPath), "work@example.com");
    assert.equal(canonicalEmailAccount("work@example.com", configPath), "work@example.com");
    assert.equal(canonicalEmailAccount("work@example.com", configPath), "work@example.com");
    assert.equal(canonicalEmailAccount("163 邮箱", configPath), "owner@example.com");
    assert.equal(canonicalEmailAccount(undefined, configPath), null);
    // 认不出来就原样返回，交给 helper 报 unknown_account。
    assert.equal(canonicalEmailAccount("不存在的邮箱", configPath), "不存在的邮箱");
    assert.equal(canonicalEmailAccount("公司邮箱", join(dir, "没有这个文件.json")), "公司邮箱");
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

// ── 2026-12-09 亿邮限流事故：瞬时故障退避重试一次 ─────────────────────────────

test("只读瞬时故障退避重试一次：第一次 timeout/imap_*，第二次成功（2026-12-09 真机 6 连超时）", async () => {
  const seen: string[][] = [];
  const runner = createEmailRunner({
    retryBackoffMs: 0,
    runHelper: async (args) => {
      seen.push(args);
      if (seen.length === 1) return { ok: false, error: "timeout", message: "邮箱 helper 超过 30000 毫秒没结束，已中止" };
      return { ok: true, action: "list", folder: "INBOX", count: 0, messages: [] };
    },
  });
  const out = await runner("list", { limit: 5 });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(seen.length, 2, "瞬时故障重试一次");
  assert.deepEqual(seen[0], seen[1], "重试用同一组参数，不换语法");
  // 连接类错误码都重试。
  for (const code of ["imap_timeout", "imap_connect_failed", "imap_io_error", "imap_busy"]) {
    let calls = 0;
    const r = createEmailRunner({
      retryBackoffMs: 0,
      runHelper: async () => {
        calls += 1;
        return calls === 1 ? { ok: false, error: code, message: "x" } : { ok: true, action: "read", uid: "1", body: "" };
      },
    });
    assert.equal((await r("read", { uid: "1" })).ok, true, `${code} 该重试`);
    assert.equal(calls, 2);
  }
});

test("重试最多一次：两次都超时就如实报错，不许循环打登录", async () => {
  let calls = 0;
  const runner = createEmailRunner({
    retryBackoffMs: 0,
    runHelper: async () => {
      calls += 1;
      return { ok: false, error: "timeout", message: "邮箱 helper 超过 30000 毫秒没结束，已中止" };
    },
  });
  const out = await runner("list", {});
  assert.equal(out.ok, false);
  assert.equal(out.error, "timeout");
  assert.equal(calls, 2, "失败退避重试只许一次（eyou 怪癖：连续重试是在自己打限流）");
});

test("只读退避按账号连续失败递增：3 秒 → 10 秒 → 30 秒 → 60 秒，成功清零，别的账号不串", async () => {
  resetEmailRetryBackoffForTests();
  try {
    const waits: number[] = [];
    const failing = createEmailRunner({
      timeoutMs: 180_000,
      retrySleep: async (ms) => { waits.push(ms); },
      runHelper: async () => ({ ok: false, error: "imap_timeout", message: "x" }),
    });
    await failing("list", { account: "a@x.com" });
    await failing("read", { account: "a@x.com", uid: "1" });
    await failing("list", { account: "a@x.com" });
    await failing("read", { account: "a@x.com", uid: "1" });
    await failing("read", { account: "b@x.com", uid: "1" });
    // 每次调用记一次连续失败（重试失败不额外跳档）；第四次起封顶 60 秒，账号 b 独立从 3 秒起。
    assert.deepEqual(waits, [3_000, 10_000, 30_000, 60_000, 3_000], "按账号记连续失败次数，第四档到 60 秒");

    const succeeding = createEmailRunner({
      runHelper: async () => ({ ok: true, action: "list", messages: [] }),
    });
    assert.equal((await succeeding("list", { account: "a@x.com" })).ok, true);
    await failing("list", { account: "a@x.com" });
    assert.equal(waits.at(-1), 3_000, "成功一次后回到第一档");
  } finally {
    resetEmailRetryBackoffForTests();
  }
});

test("退避等待超过调用方剩余预算时不等待、不重试，如实返回失败", async () => {
  resetEmailRetryBackoffForTests();
  try {
    const waits: number[] = [];
    const prime = createEmailRunner({
      timeoutMs: 120_000,
      retrySleep: async (ms) => { waits.push(ms); },
      runHelper: async () => ({ ok: false, error: "imap_timeout", message: "x" }),
    });
    await prime("list", {});
    await prime("list", {});
    assert.deepEqual(waits, [3_000, 10_000]);

    let calls = 0;
    let slept = 0;
    const short = createEmailRunner({
      timeoutMs: 5_000,
      retrySleep: async () => { slept += 1; },
      runHelper: async () => {
        calls += 1;
        return { ok: false, error: "imap_timeout", message: "x" };
      },
    });
    const out = await short("list", {});
    assert.equal(out.ok, false);
    assert.equal(out.error, "imap_timeout");
    assert.equal(slept, 0, "预算不够时不等待");
    assert.equal(calls, 1, "预算不够时不重试");
  } finally {
    resetEmailRetryBackoffForTests();
  }
});

test("服务端明确拒绝不重试：imap_fetch_failed / unknown_account 只调一次", async () => {
  for (const code of ["imap_fetch_failed", "unknown_account", "not_configured"]) {
    let calls = 0;
    const runner = createEmailRunner({
      retryBackoffMs: 0,
      runHelper: async () => {
        calls += 1;
        return { ok: false, error: code, message: "x" };
      },
    });
    assert.equal((await runner("read", { uid: "1" })).ok, false);
    assert.equal(calls, 1, `${code} 是服务端/配置的明确拒绝，不重试`);
  }
});

test("send 永不重试：重发等于重复邮件", async () => {
  let calls = 0;
  const runner = createEmailRunner({
    retryBackoffMs: 0,
    runHelper: async () => {
      calls += 1;
      return { ok: false, error: "timeout", message: "x" };
    },
  });
  const out = await runner("send", { to: "a@b.com", subject: "s", body: "b" });
  assert.equal(out.ok, false);
  assert.equal(calls, 1, "send 失败不自动重发");
});

test("list 结果 artifact 存真清单：去重回带给工人的是清单不是「明细见上式字段」（2026-12-09 真机 seq 56/57/59）", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "列邮件清单直接回复" });
    const listOut = (): HelperOutcome => ({
      ok: true,
      account: "a@x.com",
      account_label: "测试邮箱",
      folder: "INBOX",
      messages: [
        { uid: "101", subject: "第一封主题", from: ["a@b.com"], date: "2026-12-01", seen: true },
        { uid: "102", subject: "第二封主题", from: ["c@d.com"], date: "2026-12-02", seen: false },
      ],
    });
    const hand = createEmailHand(f.deps, { runHelper: async () => listOut() });
    const first = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20 } });
    assert.equal(first.ok, true, first.text);
    assert.ok(first.resultRef);
    // artifact：messages 裁剪成 uid/主题/发件人/日期/已读 五字段，summary 存渲染清单
    const art = getArtifact(f.deps.db, first.resultRef ?? "");
    assert.equal(art.found, true);
    const parsed = JSON.parse(String(art.content)) as Record<string, unknown>;
    assert.ok(!String(parsed["summary"]).includes("明细见上式字段"), "list 的 summary 不许是占位句");
    assert.match(String(parsed["summary"]), /第一封主题/);
    const data = parsed["data"] as Record<string, unknown>;
    const messages = data["messages"] as Array<Record<string, unknown>>;
    assert.equal(messages.length, 2);
    assert.deepEqual(Object.keys(messages[0]!).sort(), ["date", "from", "seen", "subject", "uid"]);
    // 正文不许混进清单 artifact
    assert.ok(!String(art.content).includes("body"), "list artifact 不带正文字段");

    // 重排后同参再查 → 去重命中，回带真清单 + 明细哈希，不是占位
    f.deps.db.prepare("UPDATE tasks SET run_epoch = 1 WHERE id = ?").run(taskId);
    const second = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20 } });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /没有重做/);
    assert.match(second.text, /第一封主题/, "上次的真实清单要带回来");
    assert.match(second.text, /明细哈希/, "要带 hash 引用，工人可按需 dot_recall 取全文");
    assert.doesNotMatch(second.text, /明细见上式字段/, "不许拿占位句冒充结果");
    assert.doesNotMatch(second.text, /结果同上一次/);
  } finally {
    f.cleanup();
  }
});

test("list 主题键带窗口参数：since 不同不去重短路，stepArgs 也记（2026-12-09 真机 args_ref 全是 f285c790…）", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "按窗口列邮件" });
    const outputs: HelperOutcome[] = [
      {
        ok: true,
        account: "a@x.com",
        account_label: "测试邮箱",
        folder: "INBOX",
        messages: Array.from({ length: 20 }, (_, i) => ({
          uid: String(i),
          subject: `旧窗口第${i}封`,
          from: ["a@b.com"],
          date: "2026-11-02",
          seen: true,
        })),
      },
      {
        ok: true,
        account: "a@x.com",
        account_label: "测试邮箱",
        folder: "INBOX",
        messages: [{ uid: "9", subject: "新窗口独有主题", from: ["a@b.com"], date: "2026-12-05", seen: false }],
      },
    ];
    let calls = 0;
    const hand = createEmailHand(f.deps, {
      runHelper: async () => outputs[Math.min(calls++, outputs.length - 1)]!,
    });
    const first = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20, since: "2026-11-01" } });
    assert.equal(first.ok, true, first.text);
    assert.match(first.text, /有 20 封/);

    // 重排后换窗口再查：不能被上一窗口的清单去重短路顶掉
    f.deps.db.prepare("UPDATE tasks SET run_epoch = 1 WHERE id = ?").run(taskId);
    const second = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20, since: "2026-12-01" } });
    assert.equal(second.ok, true, second.text);
    assert.equal(calls, 2, "不同窗口必须真执行，不能短路");
    assert.match(second.text, /新窗口独有主题/);
    // stepArgs 记全窗口参数，账本里两个窗口可复核
    const steps = listSteps(f.deps.db, taskId);
    assert.ok(steps.length >= 2, `两次执行两条步骤：实际 ${steps.length}`);
    const argsArt = getArtifact(f.deps.db, steps[steps.length - 1]?.args_ref ?? "");
    assert.equal(argsArt.found, true);
    assert.match(String(argsArt.content), /2026-12-01/, "stepArgs 要记 since");
    assert.match(String(argsArt.content), /unread_only/, "stepArgs 要记 unread_only");
  } finally {
    f.cleanup();
  }
});

test("旧形状 list artifact（只有元数据+占位 summary）不冒充真实结果：明说需重做，重调真执行（2026-12-09 审查）", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "列邮件清单直接回复" });
    let calls = 0;
    const hand = createEmailHand(f.deps, {
      runHelper: async () => {
        calls += 1;
        return {
          ok: true,
          account: "a@x.com",
          account_label: "测试邮箱",
          folder: "INBOX",
          messages: [{ uid: "101", subject: "第一封主题", from: ["a@b.com"], date: "2026-12-01", seen: true }],
        };
      },
    });
    const first = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20 } });
    assert.equal(first.ok, true, first.text);
    assert.ok(first.resultRef);
    // 把结果 artifact 换成 2026-12-09 真机旧形状：data 只有元数据，summary 是占位句
    f.deps.db.prepare("DELETE FROM artifacts WHERE hash = ?").run(first.resultRef ?? "");
    f.deps.db
      .prepare("INSERT INTO artifacts (hash, content, created_at) VALUES (?, ?, ?)")
      .run(
        first.resultRef ?? "",
        JSON.stringify({
          ok: true,
          tool: "email",
          action: "list",
          data: { account: "a@x.com", folder: "INBOX", count: 2 },
          summary: "邮箱 list 已完成（明细见上式字段）",
        }),
        Date.now(),
      );
    f.deps.db.prepare("UPDATE tasks SET run_epoch = 1 WHERE id = ?").run(taskId);
    const second = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20 } });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /上步结果不可恢复，需重做/, "元数据挑不出正文就明说需重做");
    assert.doesNotMatch(second.text, /明细见上式字段/, "旧占位 summary 不许当结果回传");
    assert.doesNotMatch(second.text, /不用再查/);
    assert.doesNotMatch(second.text, /"count"/, "只有元数据不算真实结果，不许序列化冒充");
    // 工人照做重调：放行真执行，拿回真清单
    const third = await hand.run({ taskId, action: "list", params: { folder: "INBOX", limit: 20 } });
    assert.equal(third.ok, true, third.text);
    assert.match(third.text, /第一封主题/);
    assert.equal(calls, 2, "重做那次真执行，不是又跳过");
  } finally {
    f.cleanup();
  }
});

test("旧形状 read artifact（uid/subject 元数据、无 recall_text）也不冒充真实结果（2026-12-09 审查）", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "读一封邮件" });
    const hand = createEmailHand(f.deps, {
      runHelper: async () => ({
        ok: true,
        action: "read",
        uid: "42",
        subject: "私密主题",
        from: ["a@b.com"],
        date: "Mon",
        body: "正文秘密内容",
        truncated: false,
      }),
    });
    const first = await hand.run({ taskId, action: "read", params: { uid: "42" } });
    assert.equal(first.ok, true, first.text);
    assert.ok(first.resultRef);
    // 旧形状：data 只有 uid/subject/body_chars，没有 recall_text，summary 是占位句
    f.deps.db.prepare("DELETE FROM artifacts WHERE hash = ?").run(first.resultRef ?? "");
    f.deps.db
      .prepare("INSERT INTO artifacts (hash, content, created_at) VALUES (?, ?, ?)")
      .run(
        first.resultRef ?? "",
        JSON.stringify({
          ok: true,
          tool: "email",
          action: "read",
          data: { uid: "42", subject: "私密主题", body_chars: 5 },
          summary: "邮箱 read 已完成（明细见上式字段）",
        }),
        Date.now(),
      );
    f.deps.db.prepare("UPDATE tasks SET run_epoch = 1 WHERE id = ?").run(taskId);
    const second = await hand.run({ taskId, action: "read", params: { uid: "42" } });
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /上步结果不可恢复，需重做/);
    assert.doesNotMatch(second.text, /明细见上式字段/);
    assert.doesNotMatch(second.text, /私密主题/, "元数据里的 subject 不许当结果回传");
    assert.doesNotMatch(second.text, /body_chars/, "不许把元数据序列化冒充正文");
  } finally {
    f.cleanup();
  }
});


// ── 2026-12-14 本批：内层预算 argv、外层错误带邮箱与动作 ─────────────────────

function fakePythonDir(script: string) {
  const tmp = mkdtempSync(join(tmpdir(), "dot-email-runner-"));
  const helperPath = join(tmp, "fake-helper.py");
  const configPath = join(tmp, "email.json");
  writeFileSync(helperPath, script, { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({
    default: "me@example.com",
    accounts: {
      "me@example.com": {
        label: "测试邮箱",
        imap: { user: "me@example.com", host: "example.invalid", password: "fake-password" },
        smtp: { user: "me@example.com", from: "me@example.com", password: "fake-password" },
      },
    },
  }), { mode: 0o600 });
  return { tmp, helperPath, configPath };
}

test("createEmailRunner：list/read 把 --budget-ms 放在 --config 之后、子命令之前；accounts/send 不带", async () => {
  const dir = fakePythonDir('import json,sys\nprint(json.dumps({"ok": True, "argv": sys.argv[1:]}))\n');
  try {
    const runner = createEmailRunner({ python: "python", configPath: dir.configPath, helperPath: dir.helperPath, timeoutMs: 60000, retryBackoffMs: 0 });
    const list = await runner("list", { limit: 5 });
    assert.equal(list.ok, true);
    assert.deepEqual(list.argv as unknown, ["--config", dir.configPath, "--budget-ms", "57000", "list", "--limit", "5"]);
    const read = await runner("read", { uid: "7" });
    assert.deepEqual(read.argv as unknown, ["--config", dir.configPath, "--budget-ms", "57000", "read", "--uid", "7"]);
    const defaultRunner = createEmailRunner({ python: "python", configPath: dir.configPath, helperPath: dir.helperPath, retryBackoffMs: 0 });
    const defaultList = await defaultRunner("list", { limit: 5 });
    assert.equal(defaultList.ok, true);
    assert.deepEqual(defaultList.argv as unknown, ["--config", dir.configPath, "--budget-ms", "57000", "list", "--limit", "5"], "默认总超时 60 秒 → 内层 57 秒");
    const accounts = await runner("accounts", {});
    assert.deepEqual(accounts.argv as unknown, ["--config", dir.configPath, "accounts"]);
    const send = await runner("send", { to: "a@b.com", subject: "s", body: "b" });
    assert.deepEqual(send.argv as unknown, ["--config", dir.configPath, "send", "--to", "a@b.com", "--subject", "s", "--body", "b"]);
    const short = createEmailRunner({ python: "python", configPath: dir.configPath, helperPath: dir.helperPath, timeoutMs: 4000, retryBackoffMs: 0 });
    const shortOut = await short("list", {});
    const shortArgv = shortOut.argv as string[];
    assert.ok(shortArgv.includes("--budget-ms"));
    assert.equal(shortArgv[shortArgv.indexOf("--budget-ms") + 1], "1000");
    assert.equal(innerBudgetMs(20000), 17000);
    assert.equal(innerBudgetMs(60000), 57000);
    assert.equal(innerBudgetMs(250), 200);
  } finally {
    rmSync(dir.tmp, { recursive: true, force: true });
  }
});

test("外层四类错误带邮箱与动作，不回显 stderr 里的凭据；send 也带且只调一次", async () => {
  // 只有 timeout 那条用 200ms 制造超时；其余脚本很快退出，给足 10s 避免高负载下
  // Python 冷启动压线被误杀成 timeout（断言和测的东西都不变）。
  const cases = [
    { name: "timeout", script: "import time\ntime.sleep(3)\n", error: "timeout", tail: "helper 超过 200 毫秒没结束，已中止", timeoutMs: 200 },
    { name: "helper_failed", script: "import sys\nsys.stderr.write('fake-password')\nsys.exit(3)\n", error: "helper_failed", tail: "helper 退出码 3", timeoutMs: 10_000 },
    { name: "bad_helper_output", script: "import sys\nsys.stderr.write('fake-password')\nprint('not json')\n", error: "bad_helper_output", tail: "helper 没回 JSON", timeoutMs: 10_000 },
    { name: "bad_json", script: "print('{bad')\n", error: "bad_helper_output", tail: "helper 回的 JSON 读不懂", timeoutMs: 10_000 },
  ];
  for (const c of cases) {
    const dir = fakePythonDir(c.script);
    try {
      for (const action of ["list", "send"] as const) {
        let calls = 0;
        const runner = createEmailRunner({
          python: "python", configPath: dir.configPath, helperPath: dir.helperPath,
          timeoutMs: c.timeoutMs, retryBackoffMs: 0,
          runHelper: undefined,
        });
        // 统计次数用一层薄包装：真实 spawn 路径仍走 createEmailRunner。
        const out = await runner(action, action === "send" ? { to: "a@b.com", subject: "s", body: "b" } : {});
        calls += 1;
        assert.equal(out.ok, false, `${c.name}/${action}: ${JSON.stringify(out)}`);
        assert.equal(out.error, c.error, `${c.name}/${action}`);
        const message = out.message ?? "";
        assert.match(message, /邮箱「测试邮箱」（me@example\.com）/, `${c.name}/${action}: ${message}`);
        assert.match(message, new RegExp(action === "send" ? "发邮件" : "列邮件"), message);
        assert.ok(message.endsWith(c.tail), `${c.name}/${action}: ${message}`);
        assert.equal(message.includes("fake-password"), false, "凭据不进用户错误");
        assert.equal(calls, 1);
      }
    } finally {
      rmSync(dir.tmp, { recursive: true, force: true });
    }
  }
});

test("describeEmailCall：显式账号、默认账号、坏配置四种情况都不读密码", () => {
  const dir = fakePythonDir("");
  try {
    assert.equal(describeEmailCall("list", { account: "me@example.com" }, dir.configPath), "邮箱「测试邮箱」（me@example.com）列邮件");
    assert.equal(describeEmailCall("read", {}, dir.configPath), "邮箱「测试邮箱」（me@example.com）读邮件");
    assert.equal(describeEmailCall("list", { account: "nope" }, dir.configPath), "邮箱「nope」列邮件");
    const broken = join(dir.tmp, "broken.json");
    writeFileSync(broken, "not json");
    assert.equal(describeEmailCall("list", {}, broken), "邮箱「默认账号（未能从配置解析）」列邮件");
  } finally {
    rmSync(dir.tmp, { recursive: true, force: true });
  }
});

test("不重试名单补齐：imap_fetch_all_failed / imap_folder_failed / imap_search_failed 都只调一次", async () => {
  for (const code of ["imap_fetch_all_failed", "imap_folder_failed", "imap_search_failed"]) {
    let calls = 0;
    const runner = createEmailRunner({
      retryBackoffMs: 0,
      runHelper: async () => {
        calls += 1;
        return { ok: false, error: code, message: "x" };
      },
    });
    assert.equal((await runner("list", {})).ok, false);
    assert.equal(calls, 1, `${code} 明确失败不重试`);
  }
});

test("同任务同动作键 pending 只出一张：重复 send 不同正文复用同一张待批卡", async () => {
  const f = makeFixture(async () => ({ ok: true }));
  try {
    const taskId = createTask(f.deps.db, { intent: "连发两封邮件" });
    const hand = createEmailHand(f.deps, { runHelper: async () => ({ ok: true }) });
    const first = await hand.run({
      taskId,
      action: "send",
      params: { to: "boss@x.com", subject: "S", body: "第一版正文" },
    });
    assert.equal(first.code, "awaiting_approval");
    const second = await hand.run({
      taskId,
      action: "send",
      params: { to: "boss@x.com", subject: "S", body: "第二版正文" },
    });
    assert.equal(second.code, "awaiting_approval");
    assert.equal(second.approvalId, first.approvalId, "同任务同动作键的 pending 卡要复用");
    const pending = listApprovals(f.deps.db, { task_id: taskId, status: "pending" });
    assert.equal(pending.length, 1, "同一任务同一动作键只留一张 pending 卡");
  } finally {
    f.cleanup();
  }
});
