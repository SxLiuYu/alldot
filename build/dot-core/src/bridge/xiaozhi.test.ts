import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildXiaozhiOtaResponse,
  readOrCreateXiaozhiToken,
  XIAOZHI_TOKEN_FILENAME,
} from "./xiaozhi.ts";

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
