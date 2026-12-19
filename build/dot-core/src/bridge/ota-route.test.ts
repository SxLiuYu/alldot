/**
 * src/bridge/ota-route.test.ts —— /xz 的局域网下发与回落（真起 8799 服务打请求）。
 *
 * 钉住三件事：
 * - xiaozhi.lan_base_url + lan_token_file 配全且能读到 token → /xz 给局域网 ws 地址；
 * - token 文件缺失 / 配置缺失 → 原样回落公网入口（notify.approval_link_base）；
 * - 配了 xiaozhi.device_id 时，Device-Id 不匹配的请求回落公网。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createBridgeService } from "./index.ts";

const PUBLIC_BASE = "https://relay.sxliuyu.bond/dot";
const LAN_BASE = "http://192.168.1.11:18811";
const LAN_TOKEN = "lan-token-0123456789abcdef";

interface Fixture {
  dir: string;
  dotDir: string;
  cleanup: () => void;
}

function makeFixture(opts: { lanToken?: string | null; deviceId?: string } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "dot-xz-route-"));
  const dotDir = join(dir, "dot");
  mkdirSync(dotDir, { recursive: true });
  const tokenFile = join(dir, "xiaozhi-lan-token");
  if (opts.lanToken !== null && opts.lanToken !== undefined) {
    writeFileSync(tokenFile, `${opts.lanToken}\n`, "utf8");
  }
  writeFileSync(
    join(dotDir, "config.json"),
    JSON.stringify({
      notify: { approval_link_base: PUBLIC_BASE },
      xiaozhi: {
        lan_base_url: LAN_BASE,
        lan_token_file: tokenFile,
        device_id: opts.deviceId ?? "",
      },
    }),
    "utf8",
  );
  return {
    dir,
    dotDir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function fetchOta(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; wsUrl: string; raw: string }> {
  const res = await fetch(`${url}/xz`, { headers });
  const raw = await res.text();
  const body = JSON.parse(raw) as { websocket?: { url?: string } };
  return { status: res.status, wsUrl: body.websocket?.url ?? "", raw };
}

test("/xz：LAN 配置齐全且 token 可读 → 返回局域网 ws 地址", async () => {
  const fx = makeFixture({ lanToken: LAN_TOKEN });
  const service = createBridgeService({
    port: 0,
    token: "bridge-test-token",
    gatewayToken: null,
    pathOptions: { dotDir: fx.dotDir },
    upstreamBaseUrl: "http://127.0.0.1:1",
    probeTimeoutMs: 100,
  });
  try {
    const { url } = await service.start();
    const out = await fetchOta(url, { "Device-Id": "device-123" });
    assert.equal(out.status, 200);
    assert.equal(out.wsUrl, `ws://192.168.1.11:18811/ws/xiaozhi?token=${LAN_TOKEN}`);
    assert.equal(out.raw.includes("relay.sxliuyu.bond"), false, "命中 LAN 时不能再给公网域名");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("/xz：LAN token 文件读不到 → 回落公网入口", async () => {
  const fx = makeFixture({ lanToken: null });
  const service = createBridgeService({
    port: 0,
    token: "bridge-test-token",
    gatewayToken: null,
    pathOptions: { dotDir: fx.dotDir },
    upstreamBaseUrl: "http://127.0.0.1:1",
    probeTimeoutMs: 100,
  });
  try {
    const { url } = await service.start();
    const out = await fetchOta(url);
    assert.equal(out.status, 200);
    assert.match(out.wsUrl, /^wss:\/\/relay\.sxliuyu\.bond\/dot\/ws\/xiaozhi\?token=[0-9a-f]{32}$/);
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("/xz：Device-Id 不匹配时回落公网，匹配时走局域网", async () => {
  const fx = makeFixture({ lanToken: LAN_TOKEN, deviceId: "device-123" });
  const service = createBridgeService({
    port: 0,
    token: "bridge-test-token",
    gatewayToken: null,
    pathOptions: { dotDir: fx.dotDir },
    upstreamBaseUrl: "http://127.0.0.1:1",
    probeTimeoutMs: 100,
  });
  try {
    const { url } = await service.start();
    const mismatch = await fetchOta(url, { "Device-Id": "other-device" });
    assert.match(mismatch.wsUrl, /^wss:\/\/relay\.sxliuyu\.bond\/dot\/ws\/xiaozhi\?token=/);
    const missing = await fetchOta(url);
    assert.match(missing.wsUrl, /^wss:\/\/relay\.sxliuyu\.bond\/dot\/ws\/xiaozhi\?token=/);
    const match = await fetchOta(url, { "Device-Id": "device-123" });
    assert.equal(match.wsUrl, `ws://192.168.1.11:18811/ws/xiaozhi?token=${LAN_TOKEN}`);
  } finally {
    await service.stop();
    fx.cleanup();
  }
});
