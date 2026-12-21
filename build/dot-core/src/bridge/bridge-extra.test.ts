/**
 * src/bridge/bridge-extra.test.ts —— 第二轮审核补的验收（真起 http 服务打请求）。
 *
 * 覆盖审核点：
 * - A.3 两层 token：Authorization 走网关 token，x-dot-bridge-token 走桥 token（见 bridge.test.ts 的转发断言）；
 * - A.6/B.6 通知转发：老通道已下线，/notify 只渲染不发送；
 * - B.6/B.7 keep.json 真实形状（totalMb / components 映射 / balance level）；
 * - A.9 恢复报告在状态页顶部；
 * - B.3 dot-core 未加载与连不上分开报；
 * - /mcp 超 1MB 回 413；/artifact 分类不混用「已回收」。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createBridgeService, keepHeaderLine, readKeepState } from "./index.ts";
import { makeFixture, startFakeBrain } from "./test-fixtures.ts";

const GATEWAY_TOKEN = "test-gateway-token";

test("18789 有应答但 /dot/bridge/v1 路由不存在：标「大脑插件没加载，手已停用」", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain({ statusRoute: "404" });
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
    probeTimeoutMs: 500,
  });
  try {
    const { url } = await service.start();
    const page = await fetch(`${url}/`, { headers: { Authorization: `Bearer ${fx.token as string}` } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /大脑插件没加载，手已停用（\d{2}:\d{2} 时起/);
    assert.ok(html.includes("把桌面截图按月份归档"), "仍显示账本最后状态");
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("token 被拒与连不上分开报：401 标「大脑拒了桥 token」", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain({ statusRoute: "401" });
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
    probeTimeoutMs: 500,
  });
  try {
    const { url } = await service.start();
    const page = await fetch(`${url}/`, { headers: { Authorization: `Bearer ${fx.token as string}` } });
    const html = await page.text();
    assert.match(html, /大脑拒了桥 token（\d{2}:\d{2} 时起/);
    assert.ok(html.includes("gateway.auth.token"));
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("/mcp 请求体超过 1MB：回 413，不是 500", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain();
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
  });
  try {
    const { url } = await service.start();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { pad: "x".repeat(1_200_000) },
    });
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fx.token as string}` },
      body,
    });
    assert.equal(res.status, 413);
    const json = (await res.json()) as Record<string, any>;
    assert.equal(json.error.code, -32600);
    assert.match(json.error.message, /过大/);
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("/artifact 哈希格式不对回 400，不套「已回收」", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain();
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
  });
  try {
    const { url } = await service.start();
    const res = await fetch(`${url}/artifact/zz`, {
      headers: { Authorization: `Bearer ${fx.token as string}` },
    });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.match(text, /^链接格式不对/);
    assert.ok(!text.includes("已回收"));
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("通知转发已停用：/notify 仍从账本渲染请示卡，但不产生任何发送", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain();
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
  });
  try {
    const { url } = await service.start();
    const res = await fetch(`${url}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fx.token as string}` },
      body: JSON.stringify({ approval_id: fx.seeded.approvalId }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as Record<string, any>;
    assert.equal(json.ok, true);
    assert.equal(json.sent, false, "审批卡通知只走出口，老通道一次都不许调");
    assert.match(json.detail, /通知转发已停用/);
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("keeper 真实形状的 keep.json：备份/快照/账户/组件都读得出来", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain();
  mkdirSync(join(fx.dotDir, "state"), { recursive: true });
  writeFileSync(
    join(fx.dotDir, "state", "keep.json"),
    JSON.stringify({
      schema: 1,
      updatedAt: "2026-11-24T12:00:00.000Z",
      probedAt: "2026-11-24T12:00:00.000Z",
      overall: "red",
      line: "盘剩 4.0 GB／备份 512 MB／artifacts 未知／snapshots 256 MB／账户探针：red·green·unknown·20:00",
      disk: { freeMb: 4096, state: "green", detail: "", pauseAdmission: false },
      admission: null,
      backups: { bytes: 536870912, count: 3, todayPresent: true },
      artifacts: { bytes: null, note: "在账本库里" },
      snapshots: { bytes: 268435456 },
      balance: {
        enabled: true,
        cheap: { level: "red", note: "余额不足" },
        balanced: { level: "green", note: "" },
        strong: { level: "unknown", note: "探针没开" },
      },
      components: {
        modelPool: { level: "green", note: "3065 通" },
        dsbot: { level: "yellow", note: "脸没开，审批没人点" },
        dotCore: { level: "red", note: "未加载" },
      },
      rows: [{ id: "bridge", state: "green", detail: "GET /health 通" }],
    }),
    "utf8",
  );

  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
  });
  try {
    const { url } = await service.start();
    const page = await fetch(`${url}/`, { headers: { Authorization: `Bearer ${fx.token as string}` } });
    const html = await page.text();
    assert.ok(
      html.includes("盘剩 4.0 GB／备份 512 MB／artifacts 未知／snapshots 256 MB／账户探针：省钱红·均衡绿·最强未知"),
      "顶部一行要按 B.7 的中文格式、数字来自 keeper 字段",
    );
    assert.ok(html.includes("脸没开，审批没人点"), "components 映射要显示");
    assert.ok(html.includes("未加载"), "dot-core 行要显示");
    assert.ok(html.includes("3065 通"));
    assert.ok(html.includes("4.00 GB"), "盘剩余组件行不能丢");
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});

test("恢复报告在状态页顶部（先于组件与任务进度）", async () => {
  const fx = makeFixture();
  const brain = await startFakeBrain();
  const service = createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: brain.url,
  });
  try {
    const { url } = await service.start();
    const page = await fetch(`${url}/`, { headers: { Authorization: `Bearer ${fx.token as string}` } });
    const html = await page.text();
    const recoveryAt = html.indexOf('id="recovery"');
    const progressAt = html.indexOf('id="progress"');
    const componentsAt = html.indexOf('id="components"');
    assert.ok(recoveryAt > 0 && progressAt > 0 && componentsAt > 0);
    assert.ok(recoveryAt < componentsAt, "恢复报告应在组件之前");
    assert.ok(recoveryAt < progressAt, "恢复报告应在任务进度之前");
  } finally {
    await service.stop();
    await brain.close();
    fx.cleanup();
  }
});


test("keep.json 的另一种历史形状（backups.totalMb / rows / HTTP 码 balance）也能读", () => {
  const fx = makeFixture();
  try {
    const dir = join(fx.dir, "legacy");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "keep.json");
    writeFileSync(
      path,
      JSON.stringify({
        disk: { free_mb: 4096, state: "green" },
        backups: { totalMb: 512, count: 2 },
        snapshots: { mb: 256 },
        balance: {
          cheap: { status: 402, body: "insufficient_quota" },
          balanced: { status: 429, body: "rate limited" },
          strong: null,
        },
        rows: [{ id: "dsbot", state: "yellow", detail: "脸没开" }],
      }),
      "utf8",
    );
    const view = readKeepState(path);
    assert.equal(view.ok, true);
    assert.equal(view.backupsBytes, 512 * 1024 * 1024);
    assert.equal(view.snapshotsBytes, 256 * 1024 * 1024);
    assert.equal(view.balance.cheap.level, "red");
    assert.equal(view.balance.cheap.note, "insufficient_quota");
    assert.equal(view.balance.balanced.level, "yellow");
    assert.equal(view.balance.strong.level, "grey");
    assert.deepEqual(view.components, [{ name: "dsbot", level: "yellow", note: "脸没开" }]);
    assert.equal(
      keepHeaderLine(view),
      "盘剩 4.0 GB／备份 512 MB／artifacts 未知／snapshots 256 MB／账户探针：省钱红·均衡黄·最强未知",
    );
  } finally {
    fx.cleanup();
  }
});
