import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildXiaozhiOtaResponse,
  DEFAULT_XIAOZHI_LAN_HEARTBEAT_MAX_AGE_SEC,
  readOrCreateXiaozhiToken,
  readXiaozhiLanHeartbeat,
  readXiaozhiLanToken,
  resolveXiaozhiLanHeartbeatFile,
  resolveXiaozhiOtaTarget,
  writeXiaozhiLanHeartbeat,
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
      lan_heartbeat_file: " C:/tmp/xz-hb.json ",
      lan_heartbeat_max_age_sec: 90,
    },
  });
  assert.equal(cfg.xiaozhi.lan_base_url, "http://192.168.1.11:18811");
  assert.equal(cfg.xiaozhi.lan_token_file, "~/.allbot/dot/xiaozhi-lan-token");
  assert.equal(cfg.xiaozhi.device_id, "device-123");
  assert.equal(cfg.xiaozhi.lan_heartbeat_file, "C:/tmp/xz-hb.json");
  assert.equal(cfg.xiaozhi.lan_heartbeat_max_age_sec, 90);
  assert.equal(parseConfig({}).xiaozhi.lan_heartbeat_max_age_sec, DEFAULT_XIAOZHI_LAN_HEARTBEAT_MAX_AGE_SEC);
  assert.throws(() => parseConfig({ xiaozhi: { lan_heartbeat_max_age_sec: 0 } }), /1\.\.3600/);
});

test("心跳文件：空配置落 <dotDir>/state，写入后可读且不含 token", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-xz-hb-"));
  try {
    const file = resolveXiaozhiLanHeartbeatFile("", dir);
    assert.equal(file, join(dir, "state", "xiaozhi-lan-heartbeat.json"));
    const now = new Date("2026-12-19T12:00:00Z");
    const written = writeXiaozhiLanHeartbeat(file, now);
    assert.equal(written.epochMs, now.getTime());
    const read = readXiaozhiLanHeartbeat(file);
    assert.equal(read?.epochMs, now.getTime());
    assert.equal(read?.updatedAt, "2026-12-19T12:00:00.000Z");
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes("token"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("心跳文件：缺失/格式坏/ISO 兜底读取", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-xz-hb-bad-"));
  try {
    const missing = join(dir, "missing.json");
    assert.equal(readXiaozhiLanHeartbeat(missing), null);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json", "utf8");
    assert.equal(readXiaozhiLanHeartbeat(bad), null);
    const noTs = join(dir, "no-ts.json");
    writeFileSync(noTs, JSON.stringify({ updated_at_epoch_ms: "oops" }), "utf8");
    assert.equal(readXiaozhiLanHeartbeat(noTs), null);
    const iso = join(dir, "iso.json");
    writeFileSync(iso, JSON.stringify({ updated_at: "2026-12-19T12:00:00.000Z" }), "utf8");
    assert.equal(readXiaozhiLanHeartbeat(iso)?.epochMs, Date.parse("2026-12-19T12:00:00.000Z"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveXiaozhiOtaTarget：心跳新鲜走 LAN，缺失/过期/格式坏回落公网", () => {
  withLanToken("lan-token-0123456789\n", (file) => {
    const dir = mkdtempSync(join(tmpdir(), "dot-xz-hb-resolve-"));
    try {
      const hbFile = join(dir, "hb.json");
      const nowMs = Date.parse("2026-12-19T12:00:00.000Z");
      const base = {
        publicLinkBase: "https://relay.sxliuyu.bond/dot",
        publicToken: "public-token",
        lanBaseUrl: "http://192.168.1.11:18811",
        lanTokenFile: file,
        lanHeartbeatFile: hbFile,
        lanHeartbeatMaxAgeSec: 80,
        nowMs,
      };
      // 缺失回落
      const missing = resolveXiaozhiOtaTarget(base);
      assert.equal(missing.lan, false);
      assert.equal(missing.fallbackReason, "heartbeat_missing");
      assert.equal(missing.token, "public-token");
      // 格式坏回落
      writeFileSync(hbFile, "{}", "utf8");
      const malformed = resolveXiaozhiOtaTarget(base);
      assert.equal(malformed.lan, false);
      assert.equal(malformed.fallbackReason, "heartbeat_missing");
      // 新鲜走 LAN（79s）
      writeXiaozhiLanHeartbeat(hbFile, new Date(nowMs - 79 * 1000));
      const fresh = resolveXiaozhiOtaTarget(base);
      assert.equal(fresh.lan, true);
      assert.equal(fresh.token, "lan-token-0123456789");
      // 过期回落（81s）
      writeXiaozhiLanHeartbeat(hbFile, new Date(nowMs - 81 * 1000));
      const stale = resolveXiaozhiOtaTarget(base);
      assert.equal(stale.lan, false);
      assert.equal(stale.fallbackReason, "heartbeat_stale");
      assert.equal(stale.linkBase, "https://relay.sxliuyu.bond/dot");
      // 配置的大阈值生效
      const staleWithLonger = resolveXiaozhiOtaTarget({ ...base, lanHeartbeatMaxAgeSec: 120 });
      assert.equal(staleWithLonger.lan, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
