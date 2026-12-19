import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildXiaozhiOtaResponse,
  readOrCreateXiaozhiToken,
  readXiaozhiLanToken,
  resolveXiaozhiOtaTarget,
  XIAOZHI_TOKEN_FILENAME,
} from "./xiaozhi.ts";
import { parseConfig } from "../config.ts";

test("buildXiaozhiOtaResponse：公网 https 入口转成 wss 的 /ws/xiaozhi?token=...", () => {
  const out = buildXiaozhiOtaResponse({
    linkBase: "https://relay.sxliuyu.bond/dot",
    token: "abc123",
    now: new Date("2026-12-19T02:00:00Z"),
  });
  const ws = out.websocket as { url?: string; version?: number };
  assert.equal(ws.url, "wss://relay.sxliuyu.bond/dot/ws/xiaozhi?token=abc123");
  assert.equal(ws.version, 1);
  assert.deepEqual(out.server_time, { timestamp: 1797645600, timezone_offset: 480 });
  assert.equal("mqtt" in out, false, "不给 mqtt，固件就不会走 MQTT");
});

test("buildXiaozhiOtaResponse：没配公网入口时退回请求 Host 的 ws://", () => {
  const out = buildXiaozhiOtaResponse({ linkBase: "", host: "127.0.0.1:8799", token: "t" });
  assert.equal((out.websocket as { url?: string }).url, "ws://127.0.0.1:8799/ws/xiaozhi?token=t");
});

test("xiaozhi token：首次生成并落盘，之后复用同一个", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-xz-token-"));
  try {
    const a = readOrCreateXiaozhiToken(dir);
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(readFileSync(join(dir, XIAOZHI_TOKEN_FILENAME), "utf8").trim(), a);
    assert.equal(readOrCreateXiaozhiToken(dir), a);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function withLanToken<T>(content: string | null, fn: (file: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dot-xz-lan-"));
  try {
    const file = join(dir, "lan-token");
    if (content !== null) writeFileSync(file, content, "utf8");
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("resolveXiaozhiOtaTarget：LAN 配置齐全时走局域网代理", () => {
  withLanToken("lan-token-0123456789\n", (file) => {
    const target = resolveXiaozhiOtaTarget({
      publicLinkBase: "https://relay.sxliuyu.bond/dot",
      publicToken: "public-token",
      lanBaseUrl: "http://192.168.1.11:18811",
      lanTokenFile: file,
      requestDeviceId: "aa:bb:cc",
    });
    assert.equal(target.lan, true);
    assert.equal(target.token, "lan-token-0123456789");
    const out = buildXiaozhiOtaResponse({ linkBase: target.linkBase, token: target.token });
    assert.equal(
      (out.websocket as { url?: string }).url,
      "ws://192.168.1.11:18811/ws/xiaozhi?token=lan-token-0123456789",
    );
  });
});

test("resolveXiaozhiOtaTarget：token 文件缺失或为空时回落公网", () => {
  withLanToken(null, (missing) => {
    const a = resolveXiaozhiOtaTarget({
      publicLinkBase: "https://relay.sxliuyu.bond/dot",
      publicToken: "public-token",
      lanBaseUrl: "http://192.168.1.11:18811",
      lanTokenFile: missing,
    });
    assert.equal(a.lan, false);
    assert.equal(a.token, "public-token");
    assert.equal(a.linkBase, "https://relay.sxliuyu.bond/dot");
    const out = buildXiaozhiOtaResponse({ linkBase: a.linkBase, token: a.token });
    assert.equal((out.websocket as { url?: string }).url, "wss://relay.sxliuyu.bond/dot/ws/xiaozhi?token=public-token");
  });
  withLanToken("  \n", (empty) => {
    const b = resolveXiaozhiOtaTarget({
      publicLinkBase: "https://relay.sxliuyu.bond/dot",
      publicToken: "public-token",
      lanBaseUrl: "http://192.168.1.11:18811",
      lanTokenFile: empty,
    });
    assert.equal(b.lan, false);
    assert.equal(b.token, "public-token");
    assert.equal(readXiaozhiLanToken(empty), null);
  });
});

test("resolveXiaozhiOtaTarget：没配 LAN 基地址时回落公网", () => {
  withLanToken("lan-token-0123456789", (file) => {
    const t = resolveXiaozhiOtaTarget({
      publicLinkBase: "https://relay.sxliuyu.bond/dot",
      publicToken: "public-token",
      lanBaseUrl: "",
      lanTokenFile: file,
    });
    assert.equal(t.lan, false);
    assert.equal(t.token, "public-token");
  });
});

test("resolveXiaozhiOtaTarget：配了 device_id 时只给匹配的 Device-Id", () => {
  withLanToken("lan-token-0123456789", (file) => {
    const base = {
      publicLinkBase: "https://relay.sxliuyu.bond/dot",
      publicToken: "public-token",
      lanBaseUrl: "http://192.168.1.11:18811",
      lanTokenFile: file,
      deviceId: "device-123",
    };
    assert.equal(resolveXiaozhiOtaTarget({ ...base, requestDeviceId: "device-123" }).lan, true);
    assert.equal(resolveXiaozhiOtaTarget({ ...base, requestDeviceId: "other" }).lan, false);
    assert.equal(resolveXiaozhiOtaTarget({ ...base, requestDeviceId: null }).lan, false);
  });
});

test("config：xiaozhi 段解析并去掉 base URL 末尾斜杠", () => {
  const cfg = parseConfig({
    xiaozhi: {
      lan_base_url: "http://192.168.1.11:18811///",
      lan_token_file: "~/.allbot/dot/xiaozhi-lan-token",
      device_id: " device-123 ",
    },
  });
  assert.equal(cfg.xiaozhi.lan_base_url, "http://192.168.1.11:18811");
  assert.equal(cfg.xiaozhi.lan_token_file, "~/.allbot/dot/xiaozhi-lan-token");
  assert.equal(cfg.xiaozhi.device_id, "device-123");
});
