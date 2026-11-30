// setup.mjs 的验收：只测纯函数（模板形状 / 探测拼装），不碰真实 ~/.allbot。
// 真机的全流程靠 setup.mjs --check 手跑（写操作脚本自身幂等且有备份）。
import test from "node:test";
import assert from "node:assert/strict";

import { buildKeeperStart, pickFirstExisting, detectMachineServices } from "./setup.mjs";

test("buildKeeperStart：探到的命令填进去，_missing 为空", () => {
  const cfg = buildKeeperStart({
    windowsMcpCmd: '"X:/py.exe" -m windows_mcp serve',
    wechatCmd: 'cd /d "X:/wechat-mcp" && ".venv/Scripts/python.exe" -I wechat_mcp_http.py',
    dotDir: "C:/h/.allbot/dot",
  });
  assert.deepEqual(cfg._missing, [], "都探到就没有缺项");
  assert.match(cfg.windows_mcp_cmd, /windows_mcp serve/);
  assert.match(cfg.playwright_mcp_cmd, /--port 8931/);
  assert.match(cfg.playwright_mcp_cmd, /C:\/h\/\.allbot\/dot\/browser\/logged/, "登录态目录要指到 dotDir");
  assert.match(cfg.clean_browser_cmd, /--port 8932/);
  assert.equal(cfg.gateway_cmd, "", "网关命令留空 = 用 dot-up 的内置默认");
});

test("buildKeeperStart：没探到的留空并进 _missing，JSON 可序列化", () => {
  const cfg = buildKeeperStart({});
  assert.equal(cfg.windows_mcp_cmd, "");
  assert.equal(cfg.wechat_cmd, "");
  assert.equal(cfg._missing.length, 2, "两项机器特定命令都要提示手动填");
  assert.match(cfg._missing[0], /windows_mcp_cmd/);
  assert.match(cfg._missing[1], /wechat_cmd/);
  JSON.stringify(cfg); // 不抛就行
});

test("pickFirstExisting：按顺序取第一个存在的，全没有回 null", () => {
  const exists = (p) => p === "b";
  assert.equal(pickFirstExisting(["a", "b", "c"], exists), "b");
  assert.equal(pickFirstExisting(["a"], exists), null);
});

test("detectMachineServices：命中 windows-mcp / wechat-mcp 时拼出真命令", () => {
  const exists = (p) => p.includes("windows-mcp") || p.includes("wechat-mcp");
  const detected = detectMachineServices(exists, "C:/u");
  assert.ok(detected.windowsMcpCmd !== null, "windows-mcp 探到要给命令");
  assert.match(detected.windowsMcpCmd, /-m windows_mcp serve --transport streamable-http --host 127\.0\.0\.1 --port 8000/);
  assert.ok(detected.wechatCmd !== null, "wechat-mcp 探到要给命令");
  assert.match(detected.wechatCmd, /wechat_mcp_http\.py/);
});

test("detectMachineServices：全没命中回 null（setup 会留空提示手动填）", () => {
  const detected = detectMachineServices(() => false, "C:/u");
  assert.equal(detected.windowsMcpCmd, null);
  assert.equal(detected.wechatCmd, null);
});
