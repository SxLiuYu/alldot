/**
 * src/hands/tmall.test.ts —— 天猫精灵出口手的验收（假 transport，不真打阿里云）。
 *
 * 钉住：
 * 1. 请求构造：PushNotifications / CreateReminder 的路径、方法、字段；
 * 2. ACS3-HMAC-SHA256 签名可复现（固定 date/nonce 得到固定 Authorization）；
 * 3. 提醒时间解析（HH:MM 当天/次日，完整日期，非法返回 null）；
 * 4. 缺凭据 / 缺 text / 缺 openId / 非法时间：prepare 如实失败，不抛异常、不碰网络；
 * 5. 动作映射与 catalog 接线：tmall 进 DOT_HAND_TOOL_NAMES / 身份追踪表 / 手目录，
 *    不进直答 replyTools（播报是写动作）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { decideApproval, listApprovals, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { HAND_CATALOG } from "./catalog.ts";
import { DOT_HAND_TOOL_NAMES, type HandDeps } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import {
  buildCanonicalRequest,
  buildCreateReminderRequest,
  buildPushNotificationsRequest,
  createTmallHand,
  normalizeTmallAction,
  parseRemindTime,
  readTmallCreds,
  signTmallRequest,
  TMALL_READONLY_ACTIONS,
  TMALL_TOOL_NAME,
  type TmallCreds,
  type TmallHttpRequest,
  type TmallTransport,
} from "./tmall.ts";

const CREDS: TmallCreds = {
  accessKeyId: "test-ak",
  accessKeySecret: "test-sk-not-real",
  skillId: "12345",
  templateId: "tpl-1",
  openId: "openid-1",
  placeholderKey: "text",
  isDebug: true,
};

function makeFixture(opts: { creds?: TmallCreds | null; transport?: TmallTransport; now?: () => Date } = {}) {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
  const hand = createTmallHand(deps, {
    creds: opts.creds === undefined ? CREDS : opts.creds,
    transport: opts.transport,
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  return { deps, hand, cleanup: () => tmp.cleanup() };
}

test("PushNotifications 请求：PUT /v1.0/iap/notifications，字段按 SDK 模型", () => {
  const built = buildPushNotificationsRequest(CREDS, "水烧开了", undefined);
  assert.equal(built.method, "PUT");
  assert.equal(built.path, "/v1.0/iap/notifications");
  const unicast = built.body["NotificationUnicastRequest"] as Record<string, unknown>;
  assert.equal(unicast["EncodeType"], "SKILL_ID");
  assert.equal(unicast["EncodeKey"], "12345");
  assert.equal(unicast["MessageTemplateId"], "tpl-1");
  assert.equal(unicast["IsDebug"], true);
  assert.deepEqual(unicast["PlaceHolder"], { text: "水烧开了" });
  assert.deepEqual(unicast["SendTarget"], { TargetIdentity: "openid-1", TargetType: "USER_OPEN_ID" });
  assert.deepEqual(built.body["TenantInfo"], {});
  // 显式 openId 覆盖默认
  const custom = buildPushNotificationsRequest(CREDS, "hi", "openid-2");
  assert.equal(((custom.body["NotificationUnicastRequest"] as Record<string, unknown>)["SendTarget"] as Record<string, unknown>)["TargetIdentity"], "openid-2");
});

test("CreateReminder 请求：POST /v1.0/iap/reminder/create，ONCE 规则", () => {
  const time = parseRemindTime("2026-12-21T07:30", new Date(2026, 11, 20, 10, 0));
  assert.ok(time);
  const built = buildCreateReminderRequest(CREDS, "开会", time!, undefined);
  assert.equal(built.method, "POST");
  assert.equal(built.path, "/v1.0/iap/reminder/create");
  const payload = built.body["Payload"] as Record<string, unknown>;
  assert.equal(payload["Content"], "开会");
  const rule = payload["RecurrenceRule"] as Record<string, unknown>;
  assert.equal(rule["Freq"], "ONCE");
  assert.equal(rule["Hour"], 7);
  assert.equal(rule["Minute"], 30);
  assert.equal(rule["StartDateTime"], time!.startMs);
  assert.equal(rule["EndDateTime"], time!.startMs + 60_000);
  const device = built.body["DeviceInfo"] as Record<string, unknown>;
  assert.equal(device["EncodeType"], "SKILL_ID");
  assert.equal(device["Id"], "openid-1");
  assert.equal(device["IdType"], "USER_OPEN_ID");
});

test("ACS3 签名可复现：固定 date/nonce 得到固定 Authorization 与规范串", () => {
  const a = signTmallRequest({
    method: "PUT",
    path: "/v1.0/iap/notifications",
    body: { x: 1 },
    accessKeyId: "ak-test",
    accessKeySecret: "sk-test",
    action: "PushNotifications",
    date: "Sat, 20 Dec 2026 00:00:00 GMT",
    nonce: "fixed-nonce",
  });
  const b = signTmallRequest({
    method: "PUT",
    path: "/v1.0/iap/notifications",
    body: { x: 1 },
    accessKeyId: "ak-test",
    accessKeySecret: "sk-test",
    action: "PushNotifications",
    date: "Sat, 20 Dec 2026 00:00:00 GMT",
    nonce: "fixed-nonce",
  });
  assert.deepEqual(a, b, "同输入签名必须一致");
  assert.ok(a.headers["authorization"]?.startsWith("ACS3-HMAC-SHA256 Credential=ak-test,SignedHeaders="));
  assert.ok(a.headers["authorization"]?.includes(",Signature="));
  assert.equal(a.headers["x-acs-action"], "PushNotifications");
  assert.equal(a.headers["x-acs-version"], "iap_1.0");
  assert.equal(a.headers["x-acs-signature-nonce"], "fixed-nonce");
  // 改一个字段签名就变
  const c = signTmallRequest({
    method: "PUT",
    path: "/v1.0/iap/notifications",
    body: { x: 2 },
    accessKeyId: "ak-test",
    accessKeySecret: "sk-test",
    action: "PushNotifications",
    date: "Sat, 20 Dec 2026 00:00:00 GMT",
    nonce: "fixed-nonce",
  });
  assert.notEqual(c.headers["authorization"], a.headers["authorization"]);
  // 规范串里 signedHeaders 按名字排序、含 host/content-type/x-acs-*
  const { canonicalRequest, signedHeaders } = buildCanonicalRequest(
    "PUT",
    "/v1.0/iap/notifications",
    {},
    { "x-acs-action": "A", host: "openapi.aligenie.com", "content-type": "application/json" },
    "{}",
  );
  assert.equal(signedHeaders, "content-type;host;x-acs-action");
  assert.ok(canonicalRequest.startsWith("PUT\n/v1.0/iap/notifications\n\n"));
  assert.ok(canonicalRequest.endsWith("\ncontent-type;host;x-acs-action\n" + "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"));
});

test("提醒时间解析：HH:MM 当天/次日，完整日期，非法返回 null", () => {
  const now = new Date(2026, 11, 20, 10, 0);
  const later = parseRemindTime("15:30", now);
  assert.equal(later?.hour, 15);
  assert.equal(later?.minute, 30);
  assert.equal(new Date(later!.startMs).getDate(), 20);
  const passed = parseRemindTime("08:00", now);
  assert.equal(new Date(passed!.startMs).getDate(), 21, "已过的时间顺延到明天");
  const full = parseRemindTime("2026-12-25 09:15", now);
  assert.equal(full?.hour, 9);
  assert.equal(full?.minute, 15);
  assert.equal(parseRemindTime("25:00", now), null);
  assert.equal(parseRemindTime("明天早上", now), null);
  assert.equal(parseRemindTime("", now), null);
});

test("动作别名与只读表：notify/remind 都是写动作，只读表为空", () => {
  assert.equal(normalizeTmallAction("notify"), "notify");
  assert.equal(normalizeTmallAction("播报"), "notify");
  assert.equal(normalizeTmallAction("remind"), "remind");
  assert.equal(normalizeTmallAction("提醒"), "remind");
  assert.equal(normalizeTmallAction("delete"), null);
  assert.deepEqual(TMALL_READONLY_ACTIONS, []);
});

test("缺凭据：prepare 如实失败，不碰网络、不出卡", async () => {
  const calls: TmallHttpRequest[] = [];
  const f = makeFixture({ creds: null, transport: async (r) => { calls.push(r); return { status: 200, text: "{}" }; } });
  try {
    const taskId = createTask(f.deps.db, { intent: "让天猫精灵播报" });
    const out = await f.hand.run({ taskId, action: "notify", params: { text: "你好" } });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.ok(out.text.includes("凭据取不到"), out.text);
    assert.equal(calls.length, 0);
    assert.equal(listApprovals(f.deps.db, { task_id: taskId }).length, 0);
  } finally {
    f.cleanup();
  }
});

test("缺 text / 缺 openId / 非法时间：prepare 失败，不抛异常", async () => {
  const noOpen = { ...CREDS, openId: "" };
  const f = makeFixture({ creds: noOpen });
  try {
    const taskId = createTask(f.deps.db, { intent: "让天猫精灵播报" });
    const noText = await f.hand.run({ taskId, action: "notify", params: {} });
    assert.equal(noText.ok, false);
    assert.ok(noText.text.includes("缺 text"), noText.text);
    const noId = await f.hand.run({ taskId, action: "notify", params: { text: "你好" } });
    assert.equal(noId.ok, false);
    assert.ok(noId.text.includes("openId"), noId.text);
    const badAction = await f.hand.run({ taskId, action: "delete", params: { text: "你好" } });
    assert.equal(badAction.ok, false);
    assert.equal(badAction.code, "bad_action");
  } finally {
    f.cleanup();
  }
  const g = makeFixture();
  try {
    const taskId = createTask(g.deps.db, { intent: "让天猫精灵提醒我" });
    const badTime = await g.hand.run({ taskId, action: "remind", params: { text: "开会", time: "明天" } });
    assert.equal(badTime.ok, false);
    assert.ok(badTime.text.includes("time"), badTime.text);
  } finally {
    g.cleanup();
  }
});

test("notify 正常流程：先出请示卡，批准后发签名请求并回成功文案", async () => {
  const seen: TmallHttpRequest[] = [];
  const transport: TmallTransport = async (req) => {
    seen.push(req);
    return { status: 200, text: JSON.stringify({ Code: "OK" }) };
  };
  const f = makeFixture({ transport });
  try {
    const taskId = createTask(f.deps.db, { intent: "让天猫精灵播报水开了" });
    const pending = await f.hand.run({ taskId, action: "notify", params: { text: "水开了" } });
    assert.equal(pending.code, "awaiting_approval");
    assert.ok(pending.approvalId);
    assert.equal(seen.length, 0, "批准前不碰网络");
    assert.equal(decideApproval(f.deps.db, pending.approvalId!, { decision: "approved", decidedBy: "cli" }), true);
    const out = await f.hand.run({ taskId, action: "notify", params: { text: "水开了" } });
    assert.equal(out.ok, true, out.text);
    assert.ok(out.text.includes("已让天猫精灵播报"), out.text);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "PUT");
    assert.equal(seen[0]!.path, "/v1.0/iap/notifications");
    assert.ok(seen[0]!.headers["authorization"]?.startsWith("ACS3-HMAC-SHA256 "));
    assert.ok(seen[0]!.body.includes("水开了"));
    assert.equal(seen[0]!.body.includes("test-sk-not-real"), false, "密钥不能进请求体");
  } finally {
    f.cleanup();
  }
});

test("remind 接口报错：回明确失败文本，不抛异常", async () => {
  const transport: TmallTransport = async () => ({ status: 403, text: "forbidden" });
  const f = makeFixture({ transport, now: () => new Date(2026, 11, 20, 10, 0) });
  try {
    const taskId = createTask(f.deps.db, { intent: "让天猫精灵提醒我开会" });
    const pending = await f.hand.run({ taskId, action: "remind", params: { text: "开会", time: "15:30" } });
    assert.equal(pending.code, "awaiting_approval");
    assert.equal(decideApproval(f.deps.db, pending.approvalId!, { decision: "approved", decidedBy: "cli" }), true);
    const out = await f.hand.run({ taskId, action: "remind", params: { text: "开会", time: "15:30" } });
    assert.equal(out.ok, false);
    assert.ok(out.text.includes("HTTP 403"), out.text);
  } finally {
    f.cleanup();
  }
});

test("凭据读取：环境变量优先于配置文件；缺项返回 null", () => {
  const creds = readTmallCreds({
    env: {
      TMALL_ACCESS_KEY_ID: "ak",
      TMALL_ACCESS_KEY_SECRET: "sk",
      TMALL_SKILL_ID: "sid",
      TMALL_MESSAGE_TEMPLATE_ID: "tpl",
      TMALL_OPEN_ID: "oid",
    },
    configFile: "nonexistent-file-xyz.json",
  });
  assert.ok(creds);
  assert.equal(creds!.accessKeyId, "ak");
  assert.equal(creds!.openId, "oid");
  assert.equal(creds!.placeholderKey, "text");
  assert.equal(readTmallCreds({ env: { TMALL_ACCESS_KEY_ID: "ak" }, configFile: "nonexistent-file-xyz.json" }), null);
});

test("接线：tmall 进 DOT_HAND_TOOL_NAMES / 身份追踪表 / 手目录，不进直答 replyTools", () => {
  assert.ok(DOT_HAND_TOOL_NAMES.includes(TMALL_TOOL_NAME));
  assert.ok(IDENTITY_TRACKED_TOOLS.has(TMALL_TOOL_NAME));
  const entry = HAND_CATALOG.find((e) => e.name === TMALL_TOOL_NAME);
  assert.ok(entry, "手目录里要有 tmall");
  assert.deepEqual(entry!.replyTools, [], "播报是写动作，不能给直答");
  assert.deepEqual(entry!.readOnlyActions, []);
});
