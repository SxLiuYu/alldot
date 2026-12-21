/**
 * src/hands/devices.test.ts —— 客厅设备手的验收（假 transport，不真打 PC2）。
 *
 * 钉住：
 * 1. 动作映射与请求构造（tv_show 三种输入 → 对应 PC2 端点；tv_say/genie_say → /api/say）；
 * 2. 参数校验：缺 text / 非法 url / 太长 → prepare 如实失败，不碰网络、不出卡；
 * 3. 审批：先出请示卡，批准后才发请求；
 * 4. PC2 失败：不可达 / 缺端点 404 / 能力缺失 503 / HTTP 错误 / ok:false → 明确失败文本；
 * 5. 接线：devices 进 DOT_HAND_TOOL_NAMES / 身份追踪表 / 手目录 / Sentinel，不进 replyTools。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { decideApproval, listApprovals, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { HAND_CATALOG } from "./catalog.ts";
import { DOT_HAND_TOOL_NAMES, type HandDeps } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import { DEFAULT_SENTINEL_POLICY } from "../sentinel/index.ts";
import {
  buildPlayByNameRequest,
  buildPlayByUrlRequest,
  buildRenderRequest,
  buildSayRequest,
  createDevicesHand,
  normalizeDevicesAction,
  readDevicesConfig,
  DEVICES_READONLY_ACTIONS,
  DEVICES_TOOL_NAME,
  type DevicesConfig,
  type DevicesHttpRequest,
  type DevicesTransport,
} from "./devices.ts";

const CFG: DevicesConfig = { tvBase: "http://pc2.test:18901", extBase: "http://pc2.test:18902" };

function makeFixture(opts: { transport?: DevicesTransport; config?: DevicesConfig } = {}) {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
  const hand = createDevicesHand(deps, { config: opts.config ?? CFG, transport: opts.transport });
  return { deps, hand, cleanup: () => tmp.cleanup() };
}

test("请求构造：三个动作对应 PC2 端点与参数", () => {
  assert.equal(buildRenderRequest(CFG, "你好").url, "http://pc2.test:18902/api/render");
  assert.equal(buildRenderRequest(CFG, "你好").method, "POST");
  assert.deepEqual(JSON.parse(buildRenderRequest(CFG, "你好").body!), { text: "你好" });
  assert.equal(buildSayRequest(CFG, "水开了", "tv").url, "http://pc2.test:18902/api/say");
  assert.deepEqual(JSON.parse(buildSayRequest(CFG, "水开了", "tv").body!), { text: "水开了", target: "tv" });
  assert.deepEqual(JSON.parse(buildSayRequest(CFG, "吃饭了", "genie").body!), { text: "吃饭了", target: "genie" });
  assert.equal(buildPlayByNameRequest(CFG, "a b.png").url, "http://pc2.test:18901/api/play?name=a%20b.png");
  assert.equal(buildPlayByUrlRequest(CFG, "http://x/y.png").url, "http://pc2.test:18901/api/play?url=http%3A%2F%2Fx%2Fy.png");
});

test("动作别名与只读表：三个动作都是写，只读表为空", () => {
  assert.equal(normalizeDevicesAction("tv_show"), "tv_show");
  assert.equal(normalizeDevicesAction("电视显示"), "tv_show");
  assert.equal(normalizeDevicesAction("tv_say"), "tv_say");
  assert.equal(normalizeDevicesAction("genie_say"), "genie_say");
  assert.equal(normalizeDevicesAction("say"), "genie_say");
  assert.equal(normalizeDevicesAction("delete"), null);
  assert.deepEqual(DEVICES_READONLY_ACTIONS, []);
});

test("参数校验：缺参数 / 非法 url / 太长 → prepare 失败，不碰网络、不出卡", async () => {
  const calls: DevicesHttpRequest[] = [];
  const f = makeFixture({ transport: async (r) => { calls.push(r); return { status: 200, text: "{\"ok\":true}" }; } });
  try {
    const taskId = createTask(f.deps.db, { intent: "让客厅电视显示" });
    const empty = await f.hand.run({ taskId, action: "tv_show", params: {} });
    assert.equal(empty.ok, false);
    assert.equal(empty.code, "failed");
    assert.ok(empty.text.includes("tv_show 要 text"), empty.text);
    const badUrl = await f.hand.run({ taskId, action: "tv_show", params: { url: "ftp://x/y.png" } });
    assert.equal(badUrl.ok, false);
    assert.ok(badUrl.text.includes("http/https"), badUrl.text);
    const tooLong = await f.hand.run({ taskId, action: "tv_say", params: { text: "x".repeat(301) } });
    assert.equal(tooLong.ok, false);
    assert.ok(tooLong.text.includes("太长"), tooLong.text);
    const noSayText = await f.hand.run({ taskId, action: "genie_say", params: {} });
    assert.equal(noSayText.ok, false);
    assert.ok(noSayText.text.includes("缺 text"), noSayText.text);
    const badAction = await f.hand.run({ taskId, action: "reboot", params: { text: "x" } });
    assert.equal(badAction.code, "bad_action");
    assert.equal(calls.length, 0);
    assert.equal(listApprovals(f.deps.db, { task_id: taskId }).length, 0);
  } finally {
    f.cleanup();
  }
});

test("tv_show 带 text：先出请示卡，批准后 POST /api/render 并回成功文案", async () => {
  const seen: DevicesHttpRequest[] = [];
  const f = makeFixture({ transport: async (r) => { seen.push(r); return { status: 200, text: "{\"ok\":true,\"name\":\"tv_show_x.png\"}" }; } });
  try {
    const taskId = createTask(f.deps.db, { intent: "让电视显示水开了" });
    const pending = await f.hand.run({ taskId, action: "tv_show", params: { text: "水开了" } });
    assert.equal(pending.code, "awaiting_approval");
    assert.ok(pending.approvalId);
    assert.equal(seen.length, 0, "批准前不碰网络");
    assert.equal(decideApproval(f.deps.db, pending.approvalId!, { decision: "approved", decidedBy: "cli" }), true);
    const out = await f.hand.run({ taskId, action: "tv_show", params: { text: "水开了" } });
    assert.equal(out.ok, true, out.text);
    assert.ok(out.text.includes("已让客厅电视显示：水开了"), out.text);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, "POST");
    assert.equal(seen[0]!.url, "http://pc2.test:18902/api/render");
    assert.deepEqual(JSON.parse(seen[0]!.body!), { text: "水开了" });
  } finally {
    f.cleanup();
  }
});

test("tv_show 带 name / url 走 18901 /api/play；genie_say 走 /api/say target=genie", async () => {
  const seen: DevicesHttpRequest[] = [];
  const f = makeFixture({ transport: async (r) => { seen.push(r); return { status: 200, text: "{\"ok\":true}" }; } });
  try {
    for (const req of [
      { action: "tv_show", params: { name: "a.png" } },
      { action: "tv_show", params: { url: "http://host/x.png" } },
      { action: "genie_say", params: { text: "吃饭了" } },
      { action: "tv_say", params: { text: "起床了" } },
    ]) {
      // 每个用例一个新任务：同任务同类动作人工批过一次后规则 3 会免卡，这里要钉「先出卡」。
      const taskId = createTask(f.deps.db, { intent: "客厅播放" });
      const pending = await f.hand.run({ taskId, ...req });
      assert.equal(pending.code, "awaiting_approval", `${req.action} 要出卡`);
      decideApproval(f.deps.db, pending.approvalId!, { decision: "approved", decidedBy: "cli" });
      const out = await f.hand.run({ taskId, ...req });
      assert.equal(out.ok, true, out.text);
    }
    assert.equal(seen[0]!.url, "http://pc2.test:18901/api/play?name=a.png");
    assert.equal(seen[1]!.url, "http://pc2.test:18901/api/play?url=http%3A%2F%2Fhost%2Fx.png");
    assert.equal(seen[2]!.url, "http://pc2.test:18902/api/say");
    assert.deepEqual(JSON.parse(seen[2]!.body!), { text: "吃饭了", target: "genie" });
    assert.deepEqual(JSON.parse(seen[3]!.body!), { text: "起床了", target: "tv" });
  } finally {
    f.cleanup();
  }
});

test("PC2 不可达 / 缺端点 / 能力缺失 / HTTP 错 / ok:false → 明确失败文本", async () => {
  const cases: Array<{ transport: DevicesTransport; expect: string; code: string }> = [
    {
      transport: async () => { throw new Error("connect ECONNREFUSED"); },
      expect: "连不上 PC2",
      code: "devices_unreachable",
    },
    {
      transport: async () => ({ status: 404, text: "{\"ok\":false,\"error\":\"not found\"}" }),
      expect: "PC2 缺少端点",
      code: "devices_endpoint_missing",
    },
    {
      transport: async () => ({ status: 503, text: "{\"ok\":false,\"error\":\"PC2 没装 Pillow\"}" }),
      expect: "PC2 暂时做不了这一步",
      code: "devices_capability_missing",
    },
    {
      transport: async () => ({ status: 500, text: "{\"ok\":false,\"error\":\"boom\"}" }),
      expect: "HTTP 500",
      code: "devices_http_error",
    },
    {
      transport: async () => ({ status: 200, text: "{\"ok\":false,\"error\":\"电视没响应\"}" }),
      expect: "电视没响应",
      code: "devices_pc2_error",
    },
  ];
  for (const c of cases) {
    const f = makeFixture({ transport: c.transport });
    try {
      const taskId = createTask(f.deps.db, { intent: "让电视显示" });
      const pending = await f.hand.run({ taskId, action: "tv_show", params: { text: "你好" } });
      decideApproval(f.deps.db, pending.approvalId!, { decision: "approved", decidedBy: "cli" });
      const out = await f.hand.run({ taskId, action: "tv_show", params: { text: "你好" } });
      assert.equal(out.ok, false, c.code);
      assert.equal(out.errorCode, c.code);
      assert.ok(out.text.includes(c.expect), `${c.code}: ${out.text}`);
    } finally {
      f.cleanup();
    }
  }
});

test("配置读取：显式 config > 环境变量 > 缺省；去尾斜杠", () => {
  const env = readDevicesConfig({ env: { DEVICES_TV_BASE: "http://a:1/", DEVICES_EXT_BASE: "http://b:2//" }, configFile: "nonexistent-xyz.json" });
  assert.deepEqual(env, { tvBase: "http://a:1", extBase: "http://b:2" });
  const def = readDevicesConfig({ env: {}, configFile: "nonexistent-xyz.json" });
  assert.equal(def.tvBase, "http://192.168.1.11:18901");
  assert.equal(def.extBase, "http://192.168.1.11:18902");
  const explicit = readDevicesConfig({ config: { tvBase: "http://c:3/", extBase: "http://d:4" } });
  assert.deepEqual(explicit, { tvBase: "http://c:3", extBase: "http://d:4" });
});

test("接线：devices 进 DOT_HAND_TOOL_NAMES / 身份追踪表 / 手目录 / Sentinel，不进直答 replyTools", () => {
  assert.ok(DOT_HAND_TOOL_NAMES.includes(DEVICES_TOOL_NAME));
  assert.ok(IDENTITY_TRACKED_TOOLS.has(DEVICES_TOOL_NAME));
  const entry = HAND_CATALOG.find((e) => e.name === DEVICES_TOOL_NAME);
  assert.ok(entry, "手目录里要有 devices");
  assert.deepEqual(entry!.replyTools, [], "客厅设备都是写动作，不能给直答");
  assert.deepEqual(entry!.readOnlyActions, []);
  assert.deepEqual(DEFAULT_SENTINEL_POLICY.devices, { read: true, write: true, exec: false });
});
