/**
 * src/hands/feishu.test.ts —— 飞书手的验收。
 *
 * 不连真飞书：fetch 用注入的假实现（token、日历列表、日程列表、建日程各回一份固定 JSON）。
 * 钉住的是治理与参数：
 * 1. 凭据读法：allbot.json 的 channels.feishu，缺一个就 null；
 * 2. 时间解析：ISO 带时区、带空格的本地写法都认，认不出来是 null（不瞎猜）；
 * 3. 建日程缺 title/start/end 或 end ≤ start 在动手前拒；
 * 4. 只读动作 1 档直接做，正文带真实日历名；
 * 5. create 一定先出请示卡，且不碰网络。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decideApproval, getTask, listApprovals, listSteps, migrate, setTaskState } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import type { HandDeps } from "./hand.ts";
import {
  createFeishuHand,
  filterFeishuParams,
  isFeishuReadOnly,
  normalizeFeishuAction,
  parseWhen,
  readFeishuCreds,
  validateFeishuRequest,
  type FeishuCreds,
} from "./feishu.ts";
import { defaultConfig } from "../config.ts";

const CREDS: FeishuCreds = { appId: "cli_x", appSecret: "sec", domain: "feishu" };

type Reply = { code: number; msg?: string; data?: unknown; tenant_access_token?: string };

function fakeFetch(route: (url: string, init: { method?: string; body?: unknown }) => Reply): {
  impl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const impl = (async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = String(input);
    calls.push(`${init?.method ?? "GET"} ${url.replace("https://open.feishu.cn", "")}`);
    const reply = route(url, init ?? {});
    return { json: async () => reply } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

function makeFixture(): { deps: HandDeps; cleanup: () => void } {
  const tmp = makeTempDb();
  migrate(tmp.db);
  return { deps: { db: tmp.db, config: defaultConfig() }, cleanup: () => tmp.cleanup() };
}

const OK_TOKEN: Reply = { code: 0, tenant_access_token: "tok_1" };

test("凭据：allbot.json 的形状，缺 appId/appSecret 返回 null", () => {
  assert.deepEqual(readFeishuCreds({ channels: { feishu: { appId: "a", appSecret: "b" } } }), {
    appId: "a",
    appSecret: "b",
    domain: "feishu",
  });
  assert.equal(readFeishuCreds({ channels: { feishu: { appId: "a" } } }), null);
  assert.equal(readFeishuCreds({ channels: {} }), null);
  assert.equal(readFeishuCreds(null), null);
  assert.equal(readFeishuCreds({ channels: { feishu: { appId: "a", appSecret: "b", domain: "lark" } } })?.domain, "lark");
});

test("动作归一与只读分类", () => {
  assert.equal(normalizeFeishuAction("日历"), "calendars");
  assert.equal(normalizeFeishuAction("create_event"), "create");
  assert.equal(normalizeFeishuAction("remove"), "cancel");
  assert.equal(normalizeFeishuAction("delete"), "cancel", "语义叫取消，名字不能带 delete（闸门第 6 档直接拒）");
  assert.equal(normalizeFeishuAction("收件箱"), null);
  assert.equal(isFeishuReadOnly("events"), true);
  assert.equal(isFeishuReadOnly("create"), false);
});

test("时间解析：数字时间戳、ISO 带时区、带空格都认；垃圾输入是 null", () => {
  const a = parseWhen("2026-11-26T15:00:00+08:00");
  const b = parseWhen("2026-11-26 15:00");
  assert.equal(typeof a, "number");
  assert.equal(typeof b, "number");
  assert.ok((a as number) > 1_700_000_000);
  assert.equal(parseWhen(1_800_000_000), 1_800_000_000, "忙闲查询传的是秒级时间戳，不能丢");
  assert.equal(parseWhen("明天下午"), null);
  assert.equal(parseWhen(undefined), null);
});

test("参数裁剪：列日程默认看未来 7 天；分页参数收口；建日程只留认识的键", () => {
  const now = 1_800_000_000;
  const ev = filterFeishuParams("events", { evil: 1 }, now);
  assert.equal(ev.time_min, now);
  assert.equal(ev.time_max, now + 7 * 24 * 3600);
  const page = filterFeishuParams("events", { page_size: "1000", page_token: " tok_2 " }, now);
  assert.equal(page.page_size, 100, "页大小封顶 100");
  assert.equal(page.page_token, "tok_2");
  assert.equal(filterFeishuParams("events", { page_size: "abc" }, now).page_size, undefined, "非法页大小丢掉");
  const cr = filterFeishuParams("create", { summary: "开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00", evil: 1 }, now);
  assert.equal(cr.summary, "开会");
  assert.equal(typeof cr.start, "number");
  assert.deepEqual(Object.keys(cr).sort(), ["end", "start", "summary"], "多余的键不许往下递");
});

test("建日程的前置校验：缺三样和区间倒挂都在动手前拒", () => {
  assert.equal(validateFeishuRequest("create", {})?.code, "missing_summary");
  assert.equal(validateFeishuRequest("create", { summary: "x" })?.code, "missing_start");
  assert.equal(validateFeishuRequest("create", { summary: "x", start: 100 })?.code, "missing_end");
  assert.equal(validateFeishuRequest("create", { summary: "x", start: 100, end: 100 })?.code, "bad_range");
  assert.equal(validateFeishuRequest("create", { summary: "x", start: 100, end: 200 }), null);
  assert.equal(validateFeishuRequest("cancel", {})?.code, "missing_event_id");
  assert.equal(validateFeishuRequest("cancel", { event_id: "fs_1" }), null);
});

test("只读：列日历走完七步壳，落一步 succeeded，正文带日历名", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看我有几个飞书日历" });
    const { impl, calls } = fakeFetch((url) =>
      url.includes("tenant_access_token")
        ? OK_TOKEN
        : {
            code: 0,
            data: { calendar_list: [{ calendar_id: "cal_1", summary: "charlie", role: "owner", type: "primary" }] },
          },
    );
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });

    const out = await hand.run({ taskId, action: "calendars", params: {} });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /charlie/);
    assert.equal(calls.length, 2, `换 token + 列日历，实际 ${calls.join(" | ")}`);
    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "feishu");
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(steps[0]?.tier, 1);
  } finally {
    f.cleanup();
  }
});

test("只读：列日程把时间戳翻成可读时间，page_token 进 URL，分页游标回传", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看下周日程" });
    let eventsUrl = "";
    const { impl } = fakeFetch((url) =>
      url.includes("tenant_access_token")
        ? OK_TOKEN
        : url.includes("/events?")
          ? (() => {
              eventsUrl = url;
              return {
                code: 0,
                data: {
                  items: [
                    {
                      summary: "和查理开会",
                      start_time: { timestamp: "1800000000" },
                      end_time: { timestamp: "1800003600" },
                    },
                  ],
                  has_more: true,
                  page_token: "tok_next",
                },
              };
            })()
          : { code: 0, data: { calendar_id: "cal_primary" } },
    );
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({
      taskId,
      action: "events",
      params: { page_size: 100, page_token: "tok_2", time_min: 1800000000, time_max: 1800003600 },
    });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /和查理开会/);
    assert.match(eventsUrl, /page_size=100/);
    assert.match(eventsUrl, /page_token=tok_2/);
    assert.match(eventsUrl, /start_time=1800000000/);
    const data = (out as { data?: { has_more?: boolean; page_token?: string } }).data;
    assert.equal(data?.has_more, true);
    assert.equal(data?.page_token, "tok_next");
  } finally {
    f.cleanup();
  }
});

test("建日程：先出请示卡（第 4 档），一个网络请求都不发", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "明天下午三点和查理开会" });
    const { impl, calls } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });

    const out = await hand.run({
      taskId,
      action: "create",
      params: { summary: "和查理开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.notEqual(out.approvalId, null);
    assert.deepEqual(calls, [], "等批准时不许碰飞书");
    assert.equal(listApprovals(f.deps.db).length, 1);
    assert.equal(getTask(f.deps.db, taskId)?.state, "awaiting_approval");
    assert.equal(out.tier, 4);
  } finally {
    f.cleanup();
  }
});

test("审批卡：外部注入结构化字段时逐行显示，参数仍附上", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "建日程" });
    const { impl, calls } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({
      taskId,
      action: "create",
      params: { summary: "项目周会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
      approval_detail: {
        title: "建日程请批准",
        question: "按提案建？",
        fields: [
          { label: "来源", value: "sev_1" },
          { label: "事项", value: "项目周会" },
          { label: "原文依据", value: "后天下午两点开项目周会" },
        ],
      },
    });
    assert.equal(out.code, "awaiting_approval");
    assert.deepEqual(calls, [], "等批准时不碰网络");
    const approvals = listApprovals(f.deps.db);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.title, "建日程请批准");
    const detail = JSON.parse(approvals[0]?.detail_json ?? "{}") as { detail?: string };
    assert.match(detail.detail ?? "", /来源：sev_1/);
    assert.match(detail.detail ?? "", /事项：项目周会/);
    assert.match(detail.detail ?? "", /原文依据：后天下午两点开项目周会/);
  } finally {
    f.cleanup();
  }
});

test("取消日程：同样先出请示卡（第 4 档），不碰网络", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "把那条测试日程删掉" });
    const { impl, calls } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({ taskId, action: "cancel", params: { event_id: "fs_1" } });
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(out.tier, 4);
    assert.deepEqual(calls, [], "等批准时不许碰飞书");
  } finally {
    f.cleanup();
  }
});

test("批过之后再调同一个建日程：直接执行，不再开新单", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "明天下午三点和查理开会" });
    const { impl } = fakeFetch((url) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      if (url.includes("/events") && url.includes("POST")) {
        return {
          code: 0,
          data: {
            event: {
              event_id: "fs_new",
              summary: "和查理开会",
              start_time: { timestamp: "1800000000" },
              end_time: { timestamp: "1800003600" },
            },
          },
        };
      }
      return { code: 0, data: { calendar_id: "cal_primary" } };
    });
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const args = {
      taskId,
      action: "create",
      params: { summary: "和查理开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    };

    const first = await hand.run(args);
    assert.equal(first.code, "awaiting_approval");
    decideApproval(f.deps.db, String(first.approvalId), { decision: "approved", decidedBy: "cli", note: "自检" });
    setTaskState(f.deps.db, taskId, "running", { blocked_on: null, reason: "自检：放回执行" });

    const second = await hand.run(args);
    assert.equal(second.ok, true, `${second.code}：${second.text}`);
    assert.match(second.text, /已建日程/);
    assert.equal(listApprovals(f.deps.db).length, 1, "不该开出第二张单");
  } finally {
    f.cleanup();
  }
});

test("重复建：日历上已有同标题同开始时间，不再建第二条（2026-12-09）", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "明天下午三点和查理开会" });
    let posted = 0;
    const { impl } = fakeFetch((url, init) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      if (url.includes("/events?") && (init.method ?? "GET") === "GET") {
        const u = new URL(url);
        const st = Number(u.searchParams.get("start_time")) + 60;
        return {
          code: 0,
          data: {
            items: [
              {
                event_id: "fs_dup",
                summary: "和查理开会",
                start_time: { timestamp: String(st) },
                end_time: { timestamp: String(st + 3600) },
              },
            ],
          },
        };
      }
      if (url.includes("/events") && init.method === "POST") {
        posted += 1;
        return { code: 0, data: { event: { event_id: "fs_new" } } };
      }
      return { code: 0, data: { calendar_id: "cal_primary" } };
    });
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const args = {
      taskId,
      action: "create",
      params: { summary: "和查理开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    };

    const first = await hand.run(args);
    assert.equal(first.code, "awaiting_approval");
    decideApproval(f.deps.db, String(first.approvalId), { decision: "approved", decidedBy: "cli", note: "自检" });
    setTaskState(f.deps.db, taskId, "running", { blocked_on: null, reason: "自检：放回执行" });

    const second = await hand.run(args);
    assert.equal(second.ok, true, `${second.code}：${second.text}`);
    assert.match(second.text, /已存在/);
    assert.match(second.text, /fs_dup/);
    assert.equal(posted, 0, "已有同标题同开始时间的日程，不许再 POST 一条");
  } finally {
    f.cleanup();
  }
});

test("换结束时间或日历算另一张单：批过的 create 不能复用", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "明天下午三点和查理开会" });
    const { impl, calls } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const base = { summary: "和查理开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" };
    const first = await hand.run({ taskId, action: "create", params: base });
    assert.equal(first.code, "awaiting_approval");
    decideApproval(f.deps.db, String(first.approvalId), { decision: "approved", decidedBy: "cli", note: "自检" });
    setTaskState(f.deps.db, taskId, "running", { blocked_on: null, reason: "自检：放回执行" });

    let previous = String(first.approvalId);
    for (const params of [
      { ...base, end: "2026-11-26 17:00" },
      { ...base, calendar_id: "cal_other" },
    ]) {
      const out = await hand.run({ taskId, action: "create", params });
      assert.equal(out.code, "awaiting_approval", "参数换了不能复用旧批单");
      assert.notEqual(out.approvalId, previous, "换参数不能复用上一张已批单，要另开新单");
      // 先批掉上一张，下一轮才是对「换参数另出卡」的检验（同任务同动作键 pending 只留一张）。
      decideApproval(f.deps.db, String(out.approvalId), { decision: "approved", decidedBy: "cli", note: "自检" });
      setTaskState(f.deps.db, taskId, "running", { blocked_on: null, reason: "自检：放回执行" });
      previous = String(out.approvalId);
    }
    assert.equal(listApprovals(f.deps.db).length, 3, "两次变更各开一张新单");
    assert.deepEqual(calls, [], "等批准时不碰飞书");
  } finally {
    f.cleanup();
  }
});

test("自动同意上限 4：建日程不用人点，批单记成 system 批准并留事件", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4;
    const deps: HandDeps = { db: tmp.db, config };
    const taskId = createTask(tmp.db, { intent: "明天下午三点和查理开会" });
    const { impl } = fakeFetch((url) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      if (url.includes("/events") && url.includes("POST")) {
        return {
          code: 0,
          data: {
            event: {
              event_id: "fs_new",
              summary: "和查理开会",
              start_time: { timestamp: "1800000000" },
              end_time: { timestamp: "1800003600" },
            },
          },
        };
      }
      return { code: 0, data: { calendar_id: "cal_primary" } };
    });
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });

    const out = await hand.run({
      taskId,
      action: "create",
      params: { summary: "和查理开会", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /已建日程/);

    const apv = listApprovals(tmp.db)[0];
    // 自动同意之后立刻执行完，所以状态会是 executed（不是停在 approved）
    assert.ok(["approved", "executed"].includes(String(apv?.status)), `实际 ${apv?.status}`);
    assert.equal(apv?.decided_by, "system");

    // 事件链里要能看到「自动同意过」这件事
    const events = tmp.db.prepare("SELECT type FROM events WHERE type = 'approval_auto_approved'").all() as unknown as Array<{ type: string }>;
    assert.equal(events.length, 1, "自动同意必须留痕");
  } finally {
    tmp.cleanup();
  }
});

test("缺权限（99991672）：错误正文要告诉人去开通哪个权限，而不是只说失败", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4; // 让它自己过闸，直奔接口
    const deps: HandDeps = { db: tmp.db, config };
    const taskId = createTask(tmp.db, { intent: "建一条日程" });
    const { impl } = fakeFetch((url) =>
      url.includes("tenant_access_token")
        ? OK_TOKEN
        : {
            code: 99991672,
            msg: "Access denied. One of the following scopes is required: [calendar:calendar]",
          },
    );
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({
      taskId,
      action: "create",
      params: { summary: "x", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    });
    assert.equal(out.ok, false);
    assert.match(out.text, /权限/);
    assert.match(out.text, /开放平台/);
    assert.match(out.text, /本人做/);
    assert.match(out.text, /calendar:calendar/, "要把飞书返回的具体 scope 名带出来，人照着开通");
    assert.match(out.text, /版本管理与发布/, "要说清开通后必须发版才生效");
    assert.match(out.text, /重新派/, "要说清做完之后回来重派任务");
  } finally {
    tmp.cleanup();
  }
});

test("飞书接口报错：落 failed 步骤，错误码来自飞书原话", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看有几个日历" });
    const { impl } = fakeFetch((url) =>
      url.includes("tenant_access_token") ? OK_TOKEN : { code: 99991663, msg: "Invalid access token" },
    );
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({ taskId, action: "calendars", params: {} });
    assert.equal(out.ok, false);
    assert.match(out.text, /99991663|Invalid access token/);
    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.status, "failed");
  } finally {
    f.cleanup();
  }
});

// ── R7：群/会话列表 + 按时间读群消息（只读） ──────────────────────────

test("R7 别名归一与只读分类：chats/messages 都是 1 档只读", () => {
  for (const a of ["chats", "chat", "list_chats", "会话", "群"]) {
    assert.equal(normalizeFeishuAction(a), "chats", `别名 ${a}`);
  }
  for (const a of ["messages", "message", "list_messages", "消息", "聊天记录"]) {
    assert.equal(normalizeFeishuAction(a), "messages", `别名 ${a}`);
  }
  assert.equal(isFeishuReadOnly("chats"), true);
  assert.equal(isFeishuReadOnly("messages"), true);
});

test("R7 参数白名单：chats 只留分页键，messages 只留 chat/时间/分页键，非法值夹住或丢弃", () => {
  const now = 1_800_000_000;
  const chats = filterFeishuParams("chats", {
    page_size: "1000", page_token: " tok_x ", limit: "999", evil: 1, chat_id: "oc_x",
  }, now);
  assert.deepEqual(chats, { page_size: 100, page_token: "tok_x", limit: 100 });

  const chatsBad = filterFeishuParams("chats", { page_size: "abc", limit: "xyz", evil: 1 }, now);
  assert.deepEqual(chatsBad, {}, "非法分页值丢掉，不认识的键不往下递");
  assert.equal(filterFeishuParams("chats", { limit: 0 }, now).limit, 1, "limit 下限夹到 1");

  const msgs = filterFeishuParams("messages", {
    chat: " oc_1 ", time_min: 1_700_000_000, time_max: 1_700_008_600,
    page_size: 50, page_token: "tok_y", limit: 30, evil: 1,
  }, now);
  assert.deepEqual(msgs, {
    chat_id: "oc_1", time_min: 1_700_000_000, time_max: 1_700_008_600,
    page_size: 50, page_token: "tok_y", limit: 30,
  });
  assert.equal(filterFeishuParams("messages", { page_size: "1000" }, now).page_size, 50, "messages 页大小封顶 50");
  assert.equal(filterFeishuParams("messages", { page_size: "abc" }, now).page_size, undefined);
  // 默认时间窗最近 24 小时
  const def = filterFeishuParams("messages", { chat_id: "oc_1" }, now);
  assert.equal(def.time_min, now - 86400);
  assert.equal(def.time_max, now);
});

test("R7 前置校验：messages 缺 chat_id 报 missing_chat_id 并提示先 chats；chats 不挑参数", () => {
  assert.equal(validateFeishuRequest("messages", {})?.code, "missing_chat_id");
  assert.match(validateFeishuRequest("messages", {})?.text ?? "", /chats/);
  assert.equal(validateFeishuRequest("messages", { chat_id: "oc_1" }), null);
  assert.equal(validateFeishuRequest("chats", {}), null);
});

test("R7 只读：列群走 /im/v1/chats，带 page_size/page_token，解析 items 与分页游标", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看飞书有哪些群" });
    let chatsUrl = "";
    const { impl, calls } = fakeFetch((url) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      chatsUrl = url;
      return {
        code: 0,
        data: {
          items: [{
            chat_id: "oc_1", name: "项目群", chat_mode: "group", chat_type: "private",
            description: "desc", owner_id: "ou_1", extra: "drop-me",
          }],
          has_more: true,
          page_token: "tok_more",
        },
      };
    });
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({ taskId, action: "chats", params: { page_size: 30, page_token: "tok_in" } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(chatsUrl, /\/im\/v1\/chats\?/);
    assert.match(chatsUrl, /page_size=30/);
    assert.match(chatsUrl, /page_token=tok_in/);
    assert.match(out.text, /项目群/);
    assert.match(out.text, /oc_1/);
    const data = (out as { data?: {
      chats?: Array<Record<string, unknown>>; count?: number; has_more?: boolean; page_token?: string;
    } }).data;
    assert.equal(data?.count, 1);
    assert.equal(data?.has_more, true);
    assert.equal(data?.page_token, "tok_more");
    assert.deepEqual(data?.chats?.[0], {
      chat_id: "oc_1", name: "项目群", chat_mode: "group", chat_type: "private",
      description: "desc", owner_id: "ou_1",
    });
    assert.equal(calls.length, 2, "换 token + 列群，实际 " + calls.join(" | "));
    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tier, 1);
  } finally {
    f.cleanup();
  }
});

test("R7 只读：messages 走 /im/v1/messages，text 解析、图片给占位，不贴原始 JSON", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看项目群最近的消息" });
    let msgUrl = "";
    const { impl } = fakeFetch((url) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      msgUrl = url;
      return {
        code: 0,
        data: {
          items: [
            {
              message_id: "om_1", msg_type: "text", create_time: "1800000000000", chat_id: "oc_1",
              sender: { id: "ou_1", name: "张三" }, mentions: [],
              body: { content: JSON.stringify({ text: "明天下雨记得带伞" }) },
            },
            {
              message_id: "om_2", msg_type: "image", create_time: "1799999900000", chat_id: "oc_1",
              sender: { id: "ou_2", name: "李四" }, mentions: [],
              body: { content: JSON.stringify({ image_key: "img_v2_secret", width: 800 }) },
            },
          ],
          has_more: false,
          page_token: "",
        },
      };
    });
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const out = await hand.run({
      taskId, action: "messages",
      params: { chat_id: "oc_1", time_min: 1799990000, time_max: 1800000000, page_size: 20 },
    });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    const u = new URL(msgUrl);
    assert.equal(u.pathname, "/open-apis/im/v1/messages");
    assert.equal(u.searchParams.get("container_id_type"), "chat");
    assert.equal(u.searchParams.get("container_id"), "oc_1");
    assert.equal(u.searchParams.get("start_time"), "1799990000");
    assert.equal(u.searchParams.get("end_time"), "1800000000");
    assert.equal(u.searchParams.get("page_size"), "20");
    assert.equal(u.searchParams.get("sort_type"), "ByCreateTimeDesc");
    assert.match(out.text, /张三/);
    assert.match(out.text, /明天下雨记得带伞/);
    assert.match(out.text, /\[图片\]/);
    assert.doesNotMatch(out.text, /image_key|img_v2_secret|image_key/);
    assert.doesNotMatch(out.text, /\{"text"/);
    const data = (out as { data?: {
      chat_id?: string; messages?: Array<Record<string, unknown>>; count?: number;
      window?: { start: number; end: number };
    } }).data;
    assert.equal(data?.chat_id, "oc_1");
    assert.equal(data?.count, 2);
    assert.deepEqual(data?.window, { start: 1799990000, end: 1800000000 });
    assert.equal((data?.messages?.[0]?.body as { content: string }).content, "明天下雨记得带伞");
    assert.equal((data?.messages?.[1]?.body as { content: string }).content, "[图片]");
  } finally {
    f.cleanup();
  }
});

test("R7 只读闸门：chats/messages 即使默认判高档也降到 1 档直接做", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 0; // 不自动同意；只看闸门是否把只读动作压到 1 档
    const deps: HandDeps = { db: tmp.db, config };
    const { impl, calls } = fakeFetch((url) =>
      url.includes("tenant_access_token") ? OK_TOKEN : { code: 0, data: { items: [], has_more: false } },
    );
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const taskId = createTask(tmp.db, { intent: "读飞书群" });
    const out = await hand.run({ taskId, action: "chats", params: {} });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(out.tier, 1);
    assert.equal(calls.length, 2);
  } finally {
    tmp.cleanup();
  }
});

// ── 发图片 / 发文件到用户飞书（2026-12-15：用户说「截图、文件直接发飞书给我」） ──

test("发图片/发文件：别名归一与参数裁剪（只留 path/file_name）", () => {
  for (const a of ["send_image", "image", "sendimage", "发图片", "发图", "图片"]) {
    assert.equal(normalizeFeishuAction(a), "send_image", `别名 ${a}`);
  }
  for (const a of ["send_file", "file", "sendfile", "发文件", "文件"]) {
    assert.equal(normalizeFeishuAction(a), "send_file", `别名 ${a}`);
  }
  assert.equal(isFeishuReadOnly("send_image"), false);
  assert.equal(isFeishuReadOnly("send_file"), false);
  assert.deepEqual(filterFeishuParams("send_image", { path: " C:/tmp/a.png ", evil: 1, chat_id: "oc_other" }, 0), {
    path: "C:/tmp/a.png",
  });
  assert.deepEqual(filterFeishuParams("send_file", { file_path: "C:/tmp/a.txt", name: "报告.txt", evil: 1 }, 0), {
    path: "C:/tmp/a.txt",
    file_name: "报告.txt",
  });
});

test("发图片/发文件前置校验：缺 path 或不是图片扩展名提前拒", () => {
  assert.equal(validateFeishuRequest("send_image", {})?.code, "missing_path");
  assert.equal(validateFeishuRequest("send_file", {})?.code, "missing_path");
  assert.equal(validateFeishuRequest("send_image", { path: "C:/tmp/a.txt" })?.code, "not_image");
  assert.equal(validateFeishuRequest("send_image", { path: "C:/tmp/a.png" }), null);
  assert.equal(validateFeishuRequest("send_file", { path: "C:/tmp/a.txt" }), null);
});

test("发图片：第 4 档先出请示卡，不碰网络；没配接收会话提前拒", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "feishu-send-"));
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 0;
    config.notify.feishu_app_chat_id = "oc_self";
    const deps: HandDeps = { db: tmp.db, config };
    const { impl, calls } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const taskId = createTask(tmp.db, { intent: "把截图发我飞书" });
    const out = await hand.run({ taskId, action: "send_image", params: { path: png } });
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(out.tier, 4);
    assert.deepEqual(calls, [], "等批准时不许碰飞书");
    const approvals = listApprovals(tmp.db);
    assert.match(approvals[0]?.title ?? "", /发图片给你需要批准/);
    assert.match(approvals[0]?.detail_json ?? "", /shot\.png/);

    const noChat = defaultConfig();
    noChat.approvals.auto_approve_max_tier = 4;
    const handNoChat = createFeishuHand({ db: tmp.db, config: noChat }, { creds: CREDS, fetchImpl: impl });
    const out2 = await handNoChat.run({ taskId, action: "send_image", params: { path: png } });
    assert.equal(out2.ok, false);
    assert.match(out2.text, /notify\.feishu_app_chat_id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("发图片：上传 /im/v1/images（multipart）再发消息，msg_type=image，目标是配置的会话", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "feishu-send-"));
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4;
    config.notify.feishu_app_chat_id = "oc_self";
    const deps: HandDeps = { db: tmp.db, config };
    const captured: { uploadForm?: FormData; sentBody?: Record<string, unknown> } = {};
    const { impl, calls } = fakeFetch((url, init) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      if (url.includes("/im/v1/images")) {
        captured.uploadForm = init.body as FormData;
        return { code: 0, data: { image_key: "img_key_1" } };
      }
      if (url.includes("/im/v1/messages")) {
        captured.sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return { code: 0, data: { message_id: "om_1" } };
      }
      return { code: 0, data: {} };
    });
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const taskId = createTask(tmp.db, { intent: "把截图发我飞书" });
    const out = await hand.run({ taskId, action: "send_image", params: { path: png } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /已把图片用飞书发给用户：shot\.png/);
    const uploadForm = captured.uploadForm;
    assert.ok(uploadForm instanceof FormData);
    assert.equal(uploadForm.get("image_type"), "message");
    const imageFile = uploadForm.get("image") as { name?: string; size?: number } | null;
    assert.equal(imageFile?.name, "shot.png");
    assert.equal(imageFile?.size, 8);
    const sentBody = captured.sentBody;
    assert.equal(sentBody?.receive_id, "oc_self");
    assert.equal(sentBody?.msg_type, "image");
    assert.deepEqual(JSON.parse(String(sentBody?.content)), { image_key: "img_key_1" });
    assert.ok(calls.some((c) => c.includes("POST /open-apis/im/v1/images")));
    assert.ok(calls.some((c) => c.includes("POST /open-apis/im/v1/messages?receive_id_type=chat_id")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("接上模型审批员：发给用户本人的图片不送模型审批，照上线前的做法按档位自动同意", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "feishu-send-"));
  const png = join(dir, "shot.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4;
    config.notify.feishu_app_chat_id = "oc_self";
    let judged = 0;
    const deps: HandDeps = {
      db: tmp.db,
      config,
      // 真实模型对「把截图发给用户」会判 ask_user（2026-12-16 实测两次都这样）；
      // 但 send_image / send_file 只能发到用户自己的飞书（chat_id 参数会被丢掉），不该问它。
      judgeApproval: async () => {
        judged += 1;
        return { decision: "ask_user", impact: "high", irreversible: true, reason: "对外发送图片" };
      },
    };
    const { impl } = fakeFetch((url) =>
      url.includes("tenant_access_token")
        ? OK_TOKEN
        : url.includes("/im/v1/images")
          ? { code: 0, data: { image_key: "img_key_1" } }
          : { code: 0, data: { message_id: "om_1" } },
    );
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const taskId = createTask(tmp.db, { intent: "打开设置页截个图发给我" });
    const out = await hand.run({ taskId, action: "send_image", params: { path: png } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(judged, 0, "不送模型审批");
    const events = tmp.db
      .prepare("SELECT type FROM events WHERE task_id = ? AND type = 'approval_auto_approved'")
      .all(taskId) as unknown as Array<{ type: string }>;
    assert.equal(events.length, 1, "照上线前的做法按档位自动同意");
    assert.equal(listApprovals(tmp.db).some((a) => a.status === "pending"), false, "没有留给用户的卡");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("发文件：上传 /im/v1/files（带 file_name）再发消息，msg_type=file；超 30MB 拒", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "feishu-send-"));
  const txt = join(dir, "report.txt");
  writeFileSync(txt, "hello feishu", "utf8");
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4;
    config.notify.feishu_app_chat_id = "oc_self";
    const deps: HandDeps = { db: tmp.db, config };
    const captured: { uploadForm?: FormData; sentBody?: Record<string, unknown> } = {};
    const { impl } = fakeFetch((url, init) => {
      if (url.includes("tenant_access_token")) return OK_TOKEN;
      if (url.includes("/im/v1/files")) {
        captured.uploadForm = init.body as FormData;
        return { code: 0, data: { file_key: "file_key_1" } };
      }
      if (url.includes("/im/v1/messages")) {
        captured.sentBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return { code: 0, data: { message_id: "om_2" } };
      }
      return { code: 0, data: {} };
    });
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });
    const taskId = createTask(tmp.db, { intent: "把报告发我飞书" });
    const out = await hand.run({
      taskId,
      action: "send_file",
      params: { path: txt, file_name: "报告.txt" },
    });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /已把文件用飞书发给用户：报告\.txt/);
    const uploadForm = captured.uploadForm;
    assert.ok(uploadForm instanceof FormData);
    assert.equal(uploadForm.get("file_type"), "stream");
    assert.equal(uploadForm.get("file_name"), "报告.txt");
    assert.equal((uploadForm.get("file") as { name?: string } | null)?.name, "报告.txt");
    const sentBody = captured.sentBody;
    assert.equal(sentBody?.msg_type, "file");
    assert.deepEqual(JSON.parse(String(sentBody?.content)), { file_key: "file_key_1" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("同任务同动作键 pending 只出一张：重复 create 不同参数复用同一张待批卡", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "建两条日程" });
    const { impl } = fakeFetch(() => OK_TOKEN);
    const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
    const first = await hand.run({
      taskId,
      action: "create",
      params: { summary: "开会 A", start: "2026-11-26 15:00", end: "2026-11-26 16:00" },
    });
    assert.equal(first.code, "awaiting_approval");
    const second = await hand.run({
      taskId,
      action: "create",
      params: { summary: "开会 B", start: "2026-11-27 15:00", end: "2026-11-27 16:00" },
    });
    assert.equal(second.code, "awaiting_approval");
    assert.equal(second.approvalId, first.approvalId, "同任务同动作键的 pending 卡要复用");
    const pending = listApprovals(f.deps.db, { task_id: taskId, status: "pending" });
    assert.equal(pending.length, 1, "同一任务同一动作键只留一张 pending 卡");
  } finally {
    f.cleanup();
  }
});

test("入站图片/文件下载：按 message_id + image_key/file_key 取回并存进工作区", async () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const ws = mkdtempSync(join(tmpdir(), "feishu-download-ws-"));
  try {
    const config = defaultConfig();
    config.approvals.auto_approve_max_tier = 4;
    const deps: HandDeps = { db: tmp.db, config };
    const taskId = createTask(tmp.db, { intent: "看用户发来的图片和文件" });
    tmp.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: ws }), taskId);
    const calls: string[] = [];
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const impl = (async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url.replace("https://open.feishu.cn", "")}`);
      if (url.includes("tenant_access_token")) {
        return { ok: true, json: async () => OK_TOKEN } as unknown as Response;
      }
      if (url.includes("/im/v1/messages/om_in_1/resources/img_key_in")) {
        return {
          ok: true,
          headers: { get: () => "application/octet-stream" },
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        } as unknown as Response;
      }
      if (url.includes("/im/v1/messages/om_in_2/resources/file_key_in")) {
        return {
          ok: true,
          headers: { get: () => "application/octet-stream" },
          arrayBuffer: async () => Buffer.from("hello file").buffer,
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ code: 0, data: {} }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const hand = createFeishuHand(deps, { creds: CREDS, fetchImpl: impl });

    const img = await hand.run({
      taskId,
      action: "download_image",
      params: { message_id: "om_in_1", image_key: "img_key_in", file_name: "用户发的图.png" },
    });
    assert.equal(img.ok, true, `${img.code}：${img.text}`);
    assert.match(img.text, /下载到/);
    const imgData = img.data as Record<string, unknown> | null;
    assert.ok(typeof imgData?.path === "string");
    const imgPath = String(imgData?.path ?? "");
    assert.ok(imgPath.startsWith(ws), "图片必须落在任务工作区里");
    assert.deepEqual(
      Buffer.from((await import("node:fs")).readFileSync(imgPath)),
      bytes,
      "下载回来的字节要原样落盘",
    );
    assert.ok(calls.some((c) => c.includes("GET /open-apis/im/v1/messages/om_in_1/resources/img_key_in?type=image")));

    const file = await hand.run({
      taskId,
      action: "download_file",
      params: { message_id: "om_in_2", file_key: "file_key_in", file_name: "周报.pdf" },
    });
    assert.equal(file.ok, true, `${file.code}：${file.text}`);
    const fileData = file.data as Record<string, unknown> | null;
    const filePath = String(fileData?.path ?? "");
    assert.ok(filePath.startsWith(ws), "文件必须落在任务工作区里");
    assert.match(filePath, /周报\.pdf$/);
    assert.ok(calls.some((c) => c.includes("GET /open-apis/im/v1/messages/om_in_2/resources/file_key_in?type=file")));
  } finally {
    rmSync(ws, { recursive: true, force: true });
    tmp.cleanup();
  }
});

test("入站附件下载：缺 message_id/key 在动手前拒；不能写出工作区", async () => {
  const f = makeFixture();
  try {
    const ws = mkdtempSync(join(tmpdir(), "feishu-download-ws-"));
    try {
      const taskId = createTask(f.deps.db, { intent: "下载附件" });
      f.deps.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: ws }), taskId);
      const { impl } = fakeFetch(() => OK_TOKEN);
      const hand = createFeishuHand(f.deps, { creds: CREDS, fetchImpl: impl });
      const missing = await hand.run({ taskId, action: "download_image", params: {} });
      assert.equal(missing.ok, false);
      assert.match(missing.text, /message_id|image_key|file_key|key/);
      const escape = await hand.run({
        taskId,
        action: "download_image",
        params: { message_id: "om_x", image_key: "img_x", path: "../outside.png" },
      });
      assert.equal(escape.ok, false);
      assert.match(escape.text, /工作区|路径/);
      assert.equal(normalizeFeishuAction("download_image"), "download_image");
      assert.equal(normalizeFeishuAction("下载图片"), "download_image");
      assert.equal(normalizeFeishuAction("download_file"), "download_file");
      assert.equal(isFeishuReadOnly("download_image"), false);
      assert.equal(isFeishuReadOnly("download_file"), false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  } finally {
    f.cleanup();
  }
});
