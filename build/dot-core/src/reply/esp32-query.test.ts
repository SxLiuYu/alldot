/**
 * src/reply/esp32-query.test.ts —— 直答通道 query_esp32 只读工具的验收。
 *
 * 只读临时状态文件，不碰 18801：钉住状态齐全/离线/心跳过期/缺失/坏 JSON/未知动作，
 * 不泄露语音原文或长串 token，执行前后状态文件不变（只读）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ESP32_QUERY_TOOL_NAME,
  ESP32_STALE_FAILURE,
  createEsp32QueryToolRunner,
  resolveXiaozhiStatePath,
} from "./esp32-query.ts";
import { isToolFailureText } from "./index.ts";

const NOW = Date.parse("2026-12-19T06:00:00Z");

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

function withState(content: string | null, fn: (stateFile: string, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "esp32-query-"));
  const stateFile = join(dir, "state", "xiaozhi.json");
  return (async () => {
    try {
      if (content !== null) {
        mkdirSync(join(dir, "state"), { recursive: true });
        writeFileSync(stateFile, content, "utf8");
      }
      await fn(stateFile, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function require_mkdir_unused(): void {}

test("query_esp32：工具定义只读，动作只有 status", () => {
  const runner = createEsp32QueryToolRunner({ stateFile: "x", now: () => NOW });
  const fn = (runner.tools[0] as { function: { name: string; parameters: { properties: Record<string, { enum?: string[] }> } } })
    .function;
  assert.equal(fn.name, ESP32_QUERY_TOOL_NAME);
  assert.deepEqual(fn.parameters.properties["action"]?.enum, ["status"]);
  const json = JSON.stringify(runner.tools);
  assert.ok(!json.includes("send") && !json.includes("reboot"), "不能给设备发指令");
});

test("query_esp32：在线状态输出 device/session/时间/耗时/错误，且不泄露语音原文和长串", async () => {
  const state = {
    service: "xiaozhi-limb",
    pid: 1234,
    connected: true,
    session_id: "sess-abc",
    device_key: "dev-42",
    connected_at: iso(-300_000),
    disconnected_at: iso(-900_000),
    last_stt_chars: 12,
    last_stt_at: iso(-8000),
    last_stt_text: "不该出现的语音原文",
    last_reply_chars: 45,
    last_turn_ms: 2500,
    last_error: `asr failed token=${"z".repeat(48)}`,
    heartbeat_at: iso(-3000),
  };
  await withState(JSON.stringify(state), async (stateFile) => {
    const beforeText = readFileSync(stateFile, "utf8");
    const beforeMtime = statSync(stateFile).mtimeMs;
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const out = await runner.run(ESP32_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
    assert.ok(out.includes("小智语音肢体：在线（已连接）"), out);
    assert.ok(out.includes("设备：dev-42；会话：sess-abc"), out);
    assert.ok(out.includes("最近连接："), out);
    assert.ok(out.includes("最近断开："), out);
    assert.ok(out.includes("最近识别字数：12"), out);
    assert.ok(out.includes("最近回复字数：45"), out);
    assert.ok(out.includes("最近一轮耗时：2.5 秒"), out);
    assert.ok(out.includes("心跳：3 秒前"), out);
    assert.ok(out.includes("最近错误：asr failed [已脱敏]"), out);
    assert.ok(!out.includes("z".repeat(48)), "长串要脱敏");
    assert.ok(!out.includes("不该出现的语音原文"), "不输出任何语音正文字段");
    assert.equal(readFileSync(stateFile, "utf8"), beforeText, "只读：不改状态文件");
    assert.equal(statSync(stateFile).mtimeMs, beforeMtime);
  });
});

test("query_esp32：心跳新鲜但未连接 → 离线（不是失败）；默认不传 action 也可用", async () => {
  const state = {
    connected: false,
    session_id: "sess-old",
    device_key: "dev-42",
    connected_at: iso(-600_000),
    disconnected_at: iso(-60_000),
    last_reply_chars: 0,
    last_turn_ms: 120,
    last_error: null,
    heartbeat_at: iso(-14_000),
  };
  await withState(JSON.stringify(state), async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const out = await runner.run(ESP32_QUERY_TOOL_NAME, "{}");
    assert.ok(!out.startsWith("小智查询失败"), out);
    assert.ok(out.includes("未连接（离线）"), out);
    assert.ok(out.includes("设备：dev-42；会话：sess-old"), out);
    assert.ok(out.includes("最近错误：无"), out);
    assert.ok(out.includes("最近一轮耗时：0.1 秒"), out);
    assert.ok(out.includes("心跳：14 秒前"), out);
  });
});

test("query_esp32：状态文件缺失/心跳过期（>45s）→ 固定失败文案，能被 isToolFailureText 认出", async () => {
  await withState(null, async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const missing = await runner.run(ESP32_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
    assert.equal(missing, ESP32_STALE_FAILURE);
    assert.equal(missing, "小智查询失败：语音肢体状态文件缺失/过期（确认 18801 是否在跑）。");
    assert.ok(isToolFailureText(missing));
  });
  for (const offset of [-46_000, -120_000]) {
    const state = { connected: true, device_key: "d", session_id: "s", heartbeat_at: iso(offset) };
    await withState(JSON.stringify(state), async (stateFile) => {
      const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
      const stale = await runner.run(ESP32_QUERY_TOOL_NAME, JSON.stringify({ action: "status" }));
      assert.equal(stale, ESP32_STALE_FAILURE, `心跳 ${offset}ms 应判过期`);
      assert.ok(isToolFailureText(stale));
    });
  }
  const exactly = { connected: true, heartbeat_at: iso(-45_000) };
  await withState(JSON.stringify(exactly), async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const out = await runner.run(ESP32_QUERY_TOOL_NAME, "{}");
    assert.ok(out.includes("在线（已连接）"), "正好 45s 不算过期");
  });
});

test("query_esp32：坏 JSON/缺心跳/非法动作都折成失败文本", async () => {
  await withState("{oops", async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const out = await runner.run(ESP32_QUERY_TOOL_NAME, "{}");
    assert.match(out, /^小智查询失败：/);
    assert.ok(isToolFailureText(out));
  });
  await withState(JSON.stringify({ connected: true }), async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const out = await runner.run(ESP32_QUERY_TOOL_NAME, "{}");
    assert.equal(out, ESP32_STALE_FAILURE, "缺 heartbeat_at 按过期处理");
  });
  await withState(JSON.stringify({ connected: true, heartbeat_at: iso(0) }), async (stateFile) => {
    const runner = createEsp32QueryToolRunner({ stateFile, now: () => NOW });
    const badAction = await runner.run(ESP32_QUERY_TOOL_NAME, JSON.stringify({ action: "reboot" }));
    assert.match(badAction, /^小智查询失败：query_esp32 只读/);
    assert.match(await runner.run(ESP32_QUERY_TOOL_NAME, "not-json"), /^小智查询失败：/);
    assert.match(await runner.run("query_other", "{}"), /^没有这个工具：query_other/);
  });
});

test("resolveXiaozhiStatePath：stateFile > env XIAOZHI_STATE_FILE > dotDir", () => {
  assert.equal(resolveXiaozhiStatePath({ stateFile: "A" }, { XIAOZHI_STATE_FILE: "B" }), "A");
  assert.equal(resolveXiaozhiStatePath({}, { XIAOZHI_STATE_FILE: "B" }), "B");
  assert.ok(resolveXiaozhiStatePath({ dotDir: "D:/dot" }, {}).replace(/\\/g, "/") === "D:/dot/state/xiaozhi.json");
  assert.ok(resolveXiaozhiStatePath({}, {}).replace(/\\/g, "/").endsWith(".allbot/dot/state/xiaozhi.json"));
});
