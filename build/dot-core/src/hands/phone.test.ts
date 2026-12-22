/**
 * src/hands/phone.test.ts —— 手机只读手的验收（言出 MCP 用假 transport）。
 *
 * 钉住：
 * 1. 动作别名、参数裁剪与默认值（screen/apps/notifications/notification_history/app_usage 的限幅）；
 * 2. 九个动作端到端：落一步 succeeded、不走审批、MCP 工具名与参数正确、
 *    中文摘要带数据、artifact 保留原 JSON，且产物里不出现 token；
 * 3. token 每次现读：文件换了 token 就重建 client（Authorization 跟着换）；
 * 4. 缺 token / 开关关闭：prepare 失败、不落步骤也不出审批；
 * 5. MCP isError 与 JSON ok=false 都落 failed 步骤，保留手机侧错误码（如 app_blocked）；
 * 6. 只读动作闸门压到 1 档 allow；deny/human 不压。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { getArtifact, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { judgeTier } from "../gate/index.ts";
import type { TierVerdict } from "../gate/types.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import type { HandDeps } from "./hand.ts";
import {
  adjustPhoneVerdict,
  createPhoneHand,
  filterPhoneParams,
  formatPhoneSummary,
  isPhoneReadOnly,
  normalizePhoneAction,
  PHONE_ACTIONS,
  PHONE_READONLY_ACTIONS,
  PHONE_TOOL_MAP,
} from "./phone.ts";

const TOKEN = "unit-test-token-not-real-42";

interface Fixture {
  deps: HandDeps;
  tokenFile: string;
  cleanup: () => void;
}

function makeFixture(token: string | null = TOKEN): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const tokenFile = join(tmp.dir, "phone-mcp-token");
  if (token !== null) writeFileSync(tokenFile, `  ${token}\n`, "utf8");
  const config = defaultConfig();
  config.phone.enabled = true;
  config.phone.token_file = tokenFile;
  return { deps: { db: tmp.db, config }, tokenFile, cleanup: () => tmp.cleanup() };
}

interface Call {
  name: string;
  args: Record<string, unknown>;
  authorization: string;
}

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, result }),
  };
}

type Reply = unknown | { __errorText: string };

function jsonResult(obj: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

function makePhoneTransport(
  handler: (name: string, args: Record<string, unknown>) => Reply | Promise<Reply>,
): { transport: McpTransport; calls: Call[] } {
  const calls: Call[] = [];
  const transport: McpTransport = {
    async post(body: string, headers: Record<string, string>): Promise<McpHttpResponse> {
      const message = JSON.parse(body) as Record<string, unknown>;
      const method = String(message["method"] ?? "");
      if (method === "initialize") return rpc(message["id"], { protocolVersion: "2025-06-18" });
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = message["params"] as { name: string; arguments?: Record<string, unknown> };
        const args = params.arguments ?? {};
        calls.push({
          name: params.name,
          args,
          authorization: headers["authorization"] ?? headers["Authorization"] ?? "",
        });
        const reply = await handler(params.name, args);
        if (reply !== null && typeof reply === "object" && "__errorText" in (reply as Record<string, unknown>)) {
          const text = String((reply as { __errorText: unknown }).__errorText ?? "");
          return rpc(message["id"], { isError: true, content: [{ type: "text", text }] });
        }
        return rpc(message["id"], reply);
      }
      return { status: 404, headers: {}, body: "" };
    },
  };
  return { transport, calls };
}

const PAYLOADS: Record<string, Record<string, unknown>> = {
  mika_device_state: {
    ok: true,
    status: "ready",
    enabled: true,
    credential_configured: true,
    attempt_blocked: false,
    device: {
      interactive: true,
      keyguard_showing: false,
      device_locked: false,
      secure: true,
      helper_available: true,
      user_unlocked: true,
      ready: true,
    },
  },
  mika_phone_device_status: {
    ok: true,
    captured_at_ms: 1_700_000_000_000,
    battery: { level: 85, charging: true },
    memory: { total_mb: 4096, available_mb: 2048 },
    storage: { total_mb: 102400, available_mb: 51200 },
    network: { type: "wifi", connected: true, wifi_enabled: true, airplane_mode: false },
    display: { brightness: 120, auto_brightness: false, auto_rotate: true, rotation: 0, screen_off_timeout_ms: 60000 },
    audio: {
      ringer_mode: "normal",
      dnd_enabled: false,
      volumes: {
        voice_call: { current: 5, max: 7 },
        system: { current: 8, max: 15 },
        ring: { current: 10, max: 15 },
        music: { current: 12, max: 15 },
        alarm: { current: 14, max: 15 },
        notification: { current: 9, max: 15 },
      },
    },
    hotspot_enabled: true,
    flashlight_enabled: false,
    foreground: { package: "com.tencent.mm", app: "微信" },
    unknown_fields: [],
  },
  mika_phone_files: {
    ok: true,
    path: "/storage/emulated/0/Download",
    entries: [
      { name: "笔记.txt", path: "/storage/emulated/0/Download/笔记.txt", type: "file", size_bytes: 128, modified_ms: 1_700_000_000_000 },
      { name: "子目录", path: "/storage/emulated/0/Download/子目录", type: "dir", size_bytes: 0, modified_ms: 1_700_000_000_000 },
    ],
    count: 2,
    truncated: false,
  },
  mika_phone_screen: {
    ok: true,
    package: "com.tencent.mm",
    app: "微信",
    width: 1080,
    height: 2400,
    text: "聊天列表\n张三：明天见",
    used_ocr: true,
    ocr_status: "ok",
    protected: false,
    truncated: false,
    captured_at_ms: 1_700_000_000_000,
  },
  mika_phone_apps: {
    ok: true,
    apps: [
      { package: "com.tencent.mm", label: "微信" },
      { package: "com.android.chrome", label: "Chrome" },
    ],
    count: 120,
    total: 120,
  },
  mika_phone_notifications: {
    ok: true,
    notifications: [
      { at_ms: 1_700_000_000_000, package: "com.tencent.mm", title: "张三", text: "明天见" },
    ],
    count: 1,
  },
  mika_phone_notification_history: {
    ok: true,
    notifications: [
      {
        at_ms: 1_700_000_100_000,
        package: "com.tencent.mm",
        app: "微信",
        title: "会议",
        text: "下午三点",
        title_truncated: false,
        text_truncated: true,
      },
      {
        at_ms: 1_700_000_000_000,
        package: "com.android.settings",
        app: "设置",
        title: "电量不足",
        text: null,
        title_truncated: false,
        text_truncated: false,
      },
    ],
    count: 2,
    total: 5,
    offset: 1,
    limit: 2,
    has_more: true,
    truncated: true,
    next_offset: 3,
    retention_days: 7,
    privacy: "通知历史只保存在本机，按保留策略自动清理；查询结果按需裁剪，不要整表导出或写入长期记忆。",
  },
  mika_phone_app_usage: {
    ok: true,
    since_ms: 1_700_000_000_000,
    until_ms: 1_700_008_640_000,
    package: null,
    apps: [
      {
        package: "com.tencent.mm",
        app: "微信",
        usage_ms: 5_400_000,
        last_used_ms: 1_700_008_000_000,
        app_truncated: false,
      },
      {
        package: "com.android.settings",
        app: "设置",
        usage_ms: 1_800_000,
        last_used_ms: 1_700_007_000_000,
        app_truncated: false,
      },
    ],
    count: 2,
    total: 3,
    total_usage_ms: 7_800_000,
    truncated: true,
    recent: [
      { at_ms: 1_700_008_000_000, package: "com.tencent.mm", app: "微信", app_truncated: false },
      { at_ms: 1_700_007_000_000, package: "com.android.settings", app: "设置", app_truncated: false },
    ],
    recent_count: 2,
    recent_truncated: false,
    privacy: "使用记录只在本机汇总返回，按时间范围与条数裁剪，不整表导出，也不要写入长期记忆或账本。",
  },
  mika_call_state: {
    enabled: true,
    prepared: true,
    audio_ready: false,
    audio_verified: false,
    helper_connected: true,
    notifications_available: true,
    credentials_configured: true,
    phase: "idle",
    ai_active: false,
    auto_answer: false,
    auto_answer_pending: false,
    max_call_seconds: 300,
    sims: [{ id: "0", label: "中国移动", default: true }],
  },
};

test("动作别名与参数裁剪：默认值、限幅、多余键不递", () => {
  assert.equal(normalizePhoneAction("state"), "status");
  assert.equal(normalizePhoneAction("设备"), "status");
  assert.equal(normalizePhoneAction("device"), "status", "旧别名 device 仍走旧 status");
  assert.equal(normalizePhoneAction("device_status"), "device_status");
  assert.equal(normalizePhoneAction("device-status"), "device_status");
  assert.equal(normalizePhoneAction("设备状态"), "device_status");
  assert.equal(normalizePhoneAction("files"), "files");
  assert.equal(normalizePhoneAction("list_files"), "files");
  assert.equal(normalizePhoneAction("文件列表"), "files");
  assert.equal(normalizePhoneAction("read_screen"), "screen");
  assert.equal(normalizePhoneAction("当前屏幕"), "screen");
  assert.equal(normalizePhoneAction("list_apps"), "apps");
  assert.equal(normalizePhoneAction("已装应用"), "apps");
  assert.equal(normalizePhoneAction("notices"), "notifications");
  assert.equal(normalizePhoneAction("notification_history"), "notification_history");
  assert.equal(normalizePhoneAction("notification-history"), "notification_history");
  assert.equal(normalizePhoneAction("通知历史"), "notification_history");
  assert.equal(normalizePhoneAction("通知记录"), "notification_history");
  assert.equal(normalizePhoneAction("app_usage"), "app_usage");
  assert.equal(normalizePhoneAction("app-usage"), "app_usage");
  assert.equal(normalizePhoneAction("usage"), "app_usage");
  assert.equal(normalizePhoneAction("使用情况"), "app_usage");
  assert.equal(normalizePhoneAction("应用使用记录"), "app_usage");
  assert.equal(normalizePhoneAction("电话"), "calls");
  assert.equal(normalizePhoneAction("delete"), null);
  assert.equal(normalizePhoneAction(""), null);

  assert.deepEqual(filterPhoneParams("status", { evil: 1 }), {});
  assert.deepEqual(filterPhoneParams("device_status", { evil: 1 }), {});
  assert.deepEqual(filterPhoneParams("calls", { evil: 1 }), {});
  assert.deepEqual(filterPhoneParams("files", { evil: 1 }), { limit: 100 });
  assert.deepEqual(filterPhoneParams("files", { path: "/storage/emulated/0/Download", limit: 999, evil: 1 }), {
    limit: 200,
    path: "/storage/emulated/0/Download",
  });
  assert.deepEqual(filterPhoneParams("files", { path: "/x".repeat(600), limit: 0 }), {
    limit: 1,
    path: ("/x".repeat(600)).slice(0, 512),
  });
  assert.deepEqual(filterPhoneParams("screen", { evil: 1 }), {
    ocr: true,
    elements: false,
    max_chars: 8000,
  });
  assert.deepEqual(filterPhoneParams("screen", { ocr: false, elements: true, max_chars: 99, evil: 1 }), {
    ocr: false,
    elements: true,
    max_chars: 200,
  });
  assert.deepEqual(filterPhoneParams("apps", { query: "微信", limit: 999, evil: 1 }), {
    limit: 500,
    query: "微信",
  });
  assert.deepEqual(filterPhoneParams("apps", { limit: 0 }), { limit: 1 });
  assert.deepEqual(filterPhoneParams("apps", { query: "应".repeat(120) }), {
    limit: 200,
    query: "应".repeat(100),
  });
  // 非布尔不静默变成 false，回默认值
  assert.deepEqual(filterPhoneParams("screen", { ocr: "yes", elements: 1 }), {
    ocr: true,
    elements: false,
    max_chars: 8000,
  });
  assert.deepEqual(filterPhoneParams("screen", { ocr: "false", elements: "true" }), {
    ocr: false,
    elements: true,
    max_chars: 8000,
  });
  assert.deepEqual(filterPhoneParams("notifications", { limit: 999, since_ms: 1700000000000 }), {
    limit: 50,
    since_ms: 1700000000000,
  });
  assert.deepEqual(filterPhoneParams("notifications", { limit: "12" }), { limit: 12 });
  assert.deepEqual(filterPhoneParams("notification_history", { evil: 1 }), { limit: 20, offset: 0 });
  assert.deepEqual(
    filterPhoneParams("notification_history", {
      limit: 999,
      offset: 9999,
      since_ms: 1700000000000,
      until_ms: 1700000100000,
      package: "com.tencent.mm",
      keyword: "会议",
      evil: 1,
    }),
    {
      limit: 50,
      offset: 1000,
      since_ms: 1700000000000,
      until_ms: 1700000100000,
      package: "com.tencent.mm",
      keyword: "会议",
    },
  );
  assert.deepEqual(
    filterPhoneParams("notification_history", {
      limit: "5",
      offset: -1,
      since_ms: -1,
      package_name: "com.example.app",
      query: "关键",
    }),
    { limit: 5, offset: 0, since_ms: 0, package: "com.example.app", keyword: "关键" },
  );
  assert.deepEqual(
    filterPhoneParams("notification_history", { package: "x".repeat(300), keyword: "应".repeat(120) }),
    { limit: 20, offset: 0, package: "x".repeat(200), keyword: "应".repeat(80) },
  );
  assert.deepEqual(filterPhoneParams("app_usage", { evil: 1, keyword: "忽略" }), { limit: 20 });
  assert.deepEqual(
    filterPhoneParams("app_usage", {
      limit: 999,
      since_ms: 1700000000000,
      until_ms: 1700008640000,
      package: "com.tencent.mm",
      evil: 1,
    }),
    { limit: 50, since_ms: 1700000000000, until_ms: 1700008640000, package: "com.tencent.mm" },
  );
  assert.deepEqual(
    filterPhoneParams("app_usage", { limit: "5", since_ms: -1, until_ms: -1, package_name: "com.example.app" }),
    { limit: 5, since_ms: 0, until_ms: 0, package: "com.example.app" },
  );
  assert.deepEqual(
    filterPhoneParams("app_usage", { package: "x".repeat(300) }),
    { limit: 20, package: "x".repeat(200) },
  );
  assert.deepEqual([...PHONE_ACTIONS], [
    "status",
    "device_status",
    "files",
    "screen",
    "apps",
    "notifications",
    "notification_history",
    "app_usage",
    "calls",
  ]);
  assert.deepEqual([...PHONE_READONLY_ACTIONS], [...PHONE_ACTIONS]);
  assert.equal(PHONE_TOOL_MAP["status"], "mika_device_state", "旧 status 仍映射旧工具");
  assert.equal(PHONE_TOOL_MAP["device_status"], "mika_phone_device_status");
  assert.equal(PHONE_TOOL_MAP["files"], "mika_phone_files");
  assert.equal(PHONE_TOOL_MAP["notification_history"], "mika_phone_notification_history");
  assert.equal(PHONE_TOOL_MAP["app_usage"], "mika_phone_app_usage");
  for (const action of ["status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls"] as const) {
    assert.equal(isPhoneReadOnly(action), true, action);
  }
  assert.equal(isPhoneReadOnly(undefined), false);
});

test("files 摘要：列出路径、类型与大小，空目录也明确说", () => {
  const full = formatPhoneSummary("files", PAYLOADS["mika_phone_files"]!);
  for (const needle of [
    "手机文件列表 /storage/emulated/0/Download（2 项）：",
    "· [文件] 笔记.txt（128 字节）",
    "· [目录] 子目录",
  ]) {
    assert.ok(full.includes(needle), `摘要缺「${needle}」：${full}`);
  }
  const truncated = formatPhoneSummary("files", {
    ok: true,
    path: "/storage/emulated/0/Download",
    entries: [],
    count: 0,
    truncated: true,
  });
  assert.ok(truncated.includes("（0 项，已截断）"), truncated);
  assert.ok(truncated.includes("（空目录）"), truncated);
});

test("notification_history 摘要：分页、裁剪与空结果都写清楚", () => {
  const full = formatPhoneSummary("notification_history", PAYLOADS["mika_phone_notification_history"]!);
  for (const needle of [
    "手机通知历史 5 条（显示 2 条，偏移 1，还有更多，内容已裁剪）：",
    "微信（com.tencent.mm）：会议 - 下午三点…",
    "设置（com.android.settings）：电量不足 - ",
  ]) {
    assert.ok(full.includes(needle), `摘要缺「${needle}」：${full}`);
  }
  const empty = formatPhoneSummary("notification_history", {
    ok: true,
    notifications: [],
    count: 0,
    total: 0,
    offset: 0,
    has_more: false,
    truncated: false,
    next_offset: null,
  });
  assert.ok(empty.includes("手机通知历史 0 条（显示 0 条，偏移 0）："), empty);
  assert.ok(empty.includes("（没有符合条件的通知）"), empty);
});

test("app_usage 摘要：用量、时间范围、裁剪与空结果都写清楚", () => {
  const full = formatPhoneSummary("app_usage", PAYLOADS["mika_phone_app_usage"]!);
  for (const needle of [
    "手机应用使用 ",
    "（显示 2 条，共 3 个应用，前台合计 2 小时 10 分钟，应用列表已裁剪）：",
    "· 微信（com.tencent.mm）：前台 1 小时 30 分钟，最近使用 ",
    "· 设置（com.android.settings）：前台 30 分钟，最近使用 ",
    "最近前台活动 2 条：",
    "微信（com.tencent.mm）",
  ]) {
    assert.ok(full.includes(needle), `摘要缺「${needle}」：${full}`);
  }
  assert.equal(full.includes("最近前台活动 2 条（已裁剪）"), false, full);

  const empty = formatPhoneSummary("app_usage", {
    ok: true,
    since_ms: 1_700_000_000_000,
    until_ms: 1_700_008_640_000,
    package: "com.example.app",
    apps: [],
    count: 0,
    total: 0,
    total_usage_ms: 0,
    truncated: false,
    recent: [],
    recent_count: 0,
    recent_truncated: false,
  });
  assert.ok(empty.includes("显示 0 条，共 0 个应用，前台合计 0 秒"), empty);
  assert.ok(empty.includes("筛选 com.example.app"), empty);
  assert.ok(empty.includes("（没有应用使用记录）"), empty);
  assert.equal(empty.includes("最近前台活动"), false, empty);
});

test("device_status 摘要：全字段中文可读，缺失或 null 字段显式标未知", () => {
  const full = formatPhoneSummary("device_status", PAYLOADS["mika_phone_device_status"]!);
  for (const needle of [
    "手机设备状态：",
    "电量：85%（充电中）",
    "内存：可用 2048 MB / 共 4096 MB",
    "存储：可用 51200 MB / 共 102400 MB",
    "网络：wifi（已连接）",
    "Wi-Fi 开",
    "飞行模式 关",
    "亮度 120",
    "自动亮度 关",
    "自动旋转 开",
    "息屏等待 60000 ms",
    "响铃模式 响铃",
    "勿扰 关",
    "媒体 12/15",
    "通话 5/7",
    "热点 开",
    "手电 关",
    "前台应用：微信（com.tencent.mm）",
  ]) {
    assert.ok(full.includes(needle), `摘要缺「${needle}」：${full}`);
  }
  assert.equal(full.includes("读不到的字段"), false, full);

  const sparse = formatPhoneSummary("device_status", {
    ok: true,
    battery: { level: null, charging: null },
    audio: { ringer_mode: null, dnd_enabled: null, volumes: { music: { current: null, max: null } } },
    hotspot_enabled: null,
    flashlight_enabled: null,
    foreground: { package: null, app: null },
    unknown_fields: ["battery.level", "audio.volumes.music.current", "foreground.package"],
  });
  assert.ok(sparse.includes("电量：未知（未知）"), sparse);
  assert.ok(sparse.includes("媒体 未知"), sparse);
  assert.ok(sparse.includes("热点 未知"), sparse);
  assert.ok(sparse.includes("手电 未知"), sparse);
  assert.ok(sparse.includes("前台应用：未知"), sparse);
  assert.ok(sparse.includes("读不到的字段：battery.level、audio.volumes.music.current、foreground.package"), sparse);

  const empty = formatPhoneSummary("device_status", {});
  assert.ok(empty.includes("电量：未知"), empty);
  assert.ok(empty.includes("网络：未知"), empty);
  assert.ok(empty.includes("热点 未知"), empty);
});

test("端到端：九个动作落 succeeded、不走审批、工具名与参数正确、摘要带数据、artifact 与正文无 token", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看看手机状态、屏幕、应用和通知" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const cases: Array<[string, string, string[]]> = [
      ["status", "mika_device_state", ["手机状态", "已解锁", "助手可用"]],
      ["device_status", "mika_phone_device_status", ["手机设备状态", "电量：85%（充电中）", "网络：wifi（已连接）", "前台应用：微信（com.tencent.mm）"]],
      ["files", "mika_phone_files", ["手机文件列表 /storage/emulated/0/Download（2 项）", "笔记.txt", "子目录"]],
      ["screen", "mika_phone_screen", ["手机当前屏幕", "微信（com.tencent.mm）", "张三：明天见", "OCR"]],
      ["apps", "mika_phone_apps", ["手机已装应用 120 个（显示 2 个）", "· 微信（com.tencent.mm）", "Chrome"]],
      ["notifications", "mika_phone_notifications", ["手机最近通知 1 条", "com.tencent.mm", "张三", "明天见"]],
      [
        "notification_history",
        "mika_phone_notification_history",
        ["手机通知历史 5 条（显示 2 条，偏移 1，还有更多，内容已裁剪）", "微信（com.tencent.mm）：会议 - 下午三点…", "电量不足"],
      ],
      [
        "app_usage",
        "mika_phone_app_usage",
        [
          "手机应用使用 ",
          "显示 2 条，共 3 个应用，前台合计 2 小时 10 分钟，应用列表已裁剪",
          "· 微信（com.tencent.mm）：前台 1 小时 30 分钟",
          "最近前台活动 2 条",
        ],
      ],
      ["calls", "mika_call_state", ["手机通话状态：idle", "助手已连接", "SIM：中国移动（默认）"]],
    ];
    for (const [action, tool, needles] of cases) {
      const params =
        action === "files"
          ? { path: "/sdcard/Download" }
          : action === "notification_history"
            ? {
                limit: 2,
                offset: 1,
                since_ms: 1700000000000,
                until_ms: 1700000100000,
                package: "com.tencent.mm",
                keyword: "会议",
              }
            : action === "app_usage"
              ? {
                  limit: 2,
                  since_ms: 1700000000000,
                  until_ms: 1700008640000,
                  package: "com.tencent.mm",
                }
              : {};
      const out = await hand.run({ taskId, action, params });
      assert.equal(out.ok, true, `${action}: ${out.code} ${out.text}`);
      for (const needle of needles) assert.ok(out.text.includes(needle), `${action} 摘要缺「${needle}」：${out.text}`);
      assert.equal(out.text.includes(TOKEN), false, out.text);
      assert.equal(out.tier, 1, `${action} 应落 1 档`);
      assert.equal(out.rule, "phone_readonly", `${action}`);

      const art = getArtifact(f.deps.db, out.resultRef ?? "");
      assert.equal(art.found, true);
      const content = String(art.found ? art.content ?? "" : "");
      assert.equal(content.includes(TOKEN), false, "artifact 不许出现 token");
      const shaped = JSON.parse(content) as { tool?: string; action?: string; data?: Record<string, unknown> };
      assert.equal(shaped.tool, "phone");
      assert.equal(shaped.action, action);
      assert.deepEqual(shaped.data, PAYLOADS[tool], `${action} data 要保留 MCP 原 JSON`);
    }

    assert.deepEqual(
      calls.map((c) => c.name),
      cases.map(([, tool]) => tool),
    );
    assert.deepEqual(calls.map((c) => c.args), [
      {},
      {},
      { limit: 100, path: "/sdcard/Download" },
      { ocr: true, elements: false, max_chars: 8000 },
      { limit: 200 },
      { limit: 20 },
      { limit: 2, offset: 1, since_ms: 1700000000000, until_ms: 1700000100000, package: "com.tencent.mm", keyword: "会议" },
      { limit: 2, since_ms: 1700000000000, until_ms: 1700008640000, package: "com.tencent.mm" },
      {},
    ]);
    assert.ok(calls.every((c) => c.authorization === `Bearer ${TOKEN}`), "每次调用都带 Bearer token");

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 9);
    assert.ok(steps.every((s) => s.tool === "phone" && s.status === "succeeded"));
    assert.equal(listApprovals(f.deps.db).length, 0, "只读动作不走审批");
  } finally {
    f.cleanup();
  }
});

test("device_status MCP 报失败：保留错误码，落 failed 步骤，不出审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机设备详情" });
    const { transport } = makePhoneTransport(() =>
      jsonResult({ ok: false, error: "shell_unavailable", message: "内置助手未连接，无法读取设备状态" }),
    );
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "device_status", params: {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.equal(out.errorCode, "shell_unavailable");
    assert.ok(out.text.includes("内置助手未连接"), out.text);
    assert.equal(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"), true);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("notification_history 缺权限：保留 permission_required 与系统授权页指引，不出审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机通知历史" });
    const { transport } = makePhoneTransport(() => ({
      __errorText:
        "permission_required: 需要开启「通知使用权」：打开 系统设置 → 通知使用权，找到「言出」并打开；系统授权页：android.settings.NOTIFICATION_LISTENER_SETTINGS",
    }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "notification_history", params: {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.equal(out.errorCode, "permission_required");
    assert.ok(out.text.includes("通知使用权"), out.text);
    assert.ok(out.text.includes("android.settings.NOTIFICATION_LISTENER_SETTINGS"), out.text);
    assert.equal(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"), true);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("app_usage 缺权限：保留 permission_required 与系统授权页指引，不出审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机应用使用记录" });
    const { transport } = makePhoneTransport(() => ({
      __errorText:
        "permission_required: 需要开启「使用情况访问权限」：打开 系统设置 → 应用 → 特殊应用权限 → 使用情况访问权限，找到「言出」并打开；系统授权页：android.settings.USAGE_ACCESS_SETTINGS",
    }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "app_usage", params: {} });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.equal(out.errorCode, "permission_required");
    assert.ok(out.text.includes("使用情况访问权限"), out.text);
    assert.ok(out.text.includes("android.settings.USAGE_ACCESS_SETTINGS"), out.text);
    assert.equal(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"), true);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("token 每次现读：文件里的 token 变了就重建 client", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机状态" });
    const { transport, calls } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    assert.equal((await hand.run({ taskId, action: "status" })).ok, true);
    writeFileSync(f.tokenFile, "rotated-token-2\n", "utf8");
    assert.equal((await hand.run({ taskId, action: "status" })).ok, true);

    assert.deepEqual(calls.map((c) => c.authorization), [`Bearer ${TOKEN}`, "Bearer rotated-token-2"]);
  } finally {
    f.cleanup();
  }
});

test("手机 MCP 首次连不上：下次调用会重新 initialize，不会一直卡在缓存的失败上", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机状态" });
    const base = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    let failFirst = true;
    const transport: McpTransport = {
      async post(body, headers) {
        if (failFirst) {
          failFirst = false;
          return { status: 503, headers: {}, body: "" };
        }
        return base.transport.post(body, headers);
      },
    };
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const first = await hand.run({ taskId, action: "status" });
    assert.equal(first.ok, false);
    assert.equal(first.code, "failed");
    assert.equal(first.errorCode, "http_503");

    const second = await hand.run({ taskId, action: "status" });
    assert.equal(second.ok, true, `第二次应恢复：${second.code} ${second.text}`);
    assert.equal(base.calls.length, 1);
    assert.equal(base.calls[0]!.name, "mika_device_state");
  } finally {
    f.cleanup();
  }
});

test("缺 token：prepare 失败，不落步骤也不出审批，文案给出 token 文件位置", async () => {
  const f = makeFixture(null);
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机状态" });
    const { transport, calls } = makePhoneTransport(() => ({ ok: true }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "status" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "failed");
    assert.ok(out.text.includes(f.tokenFile), out.text);
    assert.ok(out.text.includes("token"), out.text);
    assert.equal(calls.length, 0, "没 token 时不许碰 MCP");
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("开关关闭：config.phone.enabled=false 直接失败，不碰 MCP", async () => {
  const f = makeFixture();
  try {
    f.deps.config.phone.enabled = false;
    const taskId = createTask(f.deps.db, { intent: "看手机状态" });
    const { transport, calls } = makePhoneTransport(() => ({ ok: true }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "status" });
    assert.equal(out.ok, false);
    assert.equal(out.code, "disabled");
    assert.equal(calls.length, 0);
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
  } finally {
    f.cleanup();
  }
});

test("MCP isError 与 JSON ok=false：保留手机侧错误码，步骤标 failed", async () => {
  const cases = [
    { mode: "isError", reply: { __errorText: "app_blocked: 当前应用被应用访问规则禁止读取" }, code: "app_blocked" },
    { mode: "json_false", reply: jsonResult({ ok: false, error: "permission_denied" }), code: "permission_denied" },
    { mode: "isError_plain", reply: { __errorText: "言出手机没连上" }, code: "phone_tool_error" },
  ] as const;
  for (const c of cases) {
    const f = makeFixture();
    try {
      const taskId = createTask(f.deps.db, { intent: "看手机状态" });
      const { transport } = makePhoneTransport(() => c.reply);
      const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

      const out = await hand.run({ taskId, action: "status" });
      assert.equal(out.ok, false, c.mode);
      assert.equal(out.code, "failed", c.mode);
      assert.equal(out.errorCode, c.code, c.mode);
      assert.ok(listSteps(f.deps.db, taskId).some((s) => s.status === "failed"), c.mode);
      assert.equal(listApprovals(f.deps.db).length, 0, c.mode);
    } finally {
      f.cleanup();
    }
  }
});

test("只读闸门：judge 给 4 档 ask 也压到 1 档 allow，不建审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "看手机屏幕" });
    f.deps.judge = () => ({
      tier: 4,
      reason: "测试注入：不认识的工具",
      rule: "unclear",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: true,
    });
    const { transport } = makePhoneTransport((name) => jsonResult(PAYLOADS[name] ?? { ok: true }));
    const hand = createPhoneHand(f.deps, { tokenFile: f.tokenFile, transport });

    const out = await hand.run({ taskId, action: "screen" });
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 1);
    assert.equal(out.rule, "phone_readonly");
    assert.equal(out.sideEffect, "safe");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("adjustPhoneVerdict：deny/human 保持原判，其余只读压 1 档", () => {
  const unclear = judgeTier({ tool: "phone", action: "screen", args: { action: "screen" } });
  const adjusted = adjustPhoneVerdict(unclear, "screen");
  assert.equal(adjusted.tier, 1);
  assert.equal(adjusted.rule, "phone_readonly");
  assert.equal(adjusted.handling, "allow");
  assert.equal(adjusted.sideEffect, "safe");

  const deny: TierVerdict = {
    tier: 6,
    rule: "credential_file",
    reason: "测试",
    handling: "deny",
    sideEffect: "unknown",
    judgeNeeded: false,
  };
  const human: TierVerdict = { ...deny, tier: 5, handling: "human", rule: "identity_money" };
  assert.equal(adjustPhoneVerdict(deny, "screen"), deny);
  assert.equal(adjustPhoneVerdict(human, "status"), human);
  assert.equal(adjustPhoneVerdict(unclear, undefined), unclear);
});
