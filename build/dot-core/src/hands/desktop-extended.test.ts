/**
 * src/hands/desktop-extended.test.ts —— 桌面手新增动作验收（window_manage / brightness / notify）。
 *
 * 只碰纯函数、假 runner 和假 MCP transport：绝不真最小化窗口、改亮度、弹系统通知。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listApprovals, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import type { McpHttpResponse, McpTransport } from "../mcp/client.ts";
import { judgeTier } from "../gate/judge.ts";
import {
  createDesktopHand,
  DESKTOP_ACTIONS,
  filterDesktopParams,
  isDesktopReadOnly,
  normalizeDesktopAction,
} from "./desktop.ts";
import {
  buildBrightnessPs,
  buildToastNotifyPs,
  buildWindowManagePs,
  nativeBrightness,
  parseBrightnessParams,
  parseNotifyParams,
  parseWindowManageParams,
  runBrightness,
  runToastNotify,
  runWindowManage,
  type PsRunResult,
} from "./native-desktop.ts";
import type { HandDeps } from "./hand.ts";

function makeFixture(): { deps: HandDeps; cleanup: () => void } {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const config = defaultConfig();
  const deps: HandDeps = { db: tmp.db, config };
  return { deps, cleanup: () => tmp.cleanup() };
}

function rpc(id: unknown, result: unknown): McpHttpResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, result }),
  };
}

function makeTransport(handler?: (name: string, args: Record<string, unknown>) => unknown): {
  transport: McpTransport;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const transport: McpTransport = {
    async post(body: string): Promise<McpHttpResponse> {
      const message = JSON.parse(body) as Record<string, unknown>;
      const method = message["method"];
      if (method === "initialize") return rpc(message["id"], { protocolVersion: "2025-06-18" });
      if (method === "notifications/initialized") return { status: 202, headers: {}, body: "" };
      if (method === "tools/call") {
        const params = message["params"] as { name: string; arguments?: Record<string, unknown> };
        const args = params.arguments ?? {};
        calls.push({ name: params.name, args });
        const reply = handler ? handler(params.name, args) : { content: [{ type: "text", text: "ok" }] };
        return rpc(message["id"], reply);
      }
      return { status: 404, headers: {}, body: "" };
    },
  };
  return { transport, calls };
}

/** 用 PowerShell 的 [Parser]::ParseInput 只解析不执行：返回语法错误数与字符串字面量值。 */
function parsePowerShellOnly(script: string): { errors: number; strings: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "dot-ps-parse-"));
  const file = join(dir, "check.ps1");
  writeFileSync(file, script, "utf8");
  try {
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      `$code = [IO.File]::ReadAllText('${file.replace(/'/g, "''")}', [Text.Encoding]::UTF8)`,
      "$tokens = $null; $errors = $null",
      "[void][System.Management.Automation.Language.Parser]::ParseInput($code, [ref]$tokens, [ref]$errors)",
      "$strings = @($tokens | Where-Object { $_.Kind -eq 'StringLiteral' } | ForEach-Object { $_.Value })",
      "[pscustomobject]@{ errors = @($errors).Count; strings = $strings } | ConvertTo-Json -Compress",
    ].join("\n");
    const out = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    });
    const parsed = JSON.parse(out.trim()) as { errors: number; strings: string | string[] | null };
    const strings = Array.isArray(parsed.strings)
      ? parsed.strings
      : parsed.strings === null || parsed.strings === undefined
        ? []
        : [parsed.strings];
    return { errors: Number(parsed.errors ?? 0), strings };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("新动作：表里有 window_manage/brightness/notify，别名与白名单过滤多余键", () => {
  assert.equal(DESKTOP_ACTIONS.length, 18);
  for (const action of ["window_manage", "brightness", "notify"] as const) {
    assert.ok((DESKTOP_ACTIONS as readonly string[]).includes(action), `缺动作 ${action}`);
  }
  assert.equal(normalizeDesktopAction("window-manage"), "window_manage");
  assert.equal(normalizeDesktopAction("screen_brightness"), "brightness");
  assert.equal(normalizeDesktopAction("toast"), "notify");

  assert.deepEqual(
    filterDesktopParams("window_manage", { mode: "minimize", title: "记事本", junk: "丢掉" }),
    { mode: "minimize", title: "记事本" },
  );
  assert.deepEqual(
    filterDesktopParams("brightness", { op: "get", level: 40, junk: "丢掉" }),
    { op: "get", level: 40 },
  );
  assert.deepEqual(
    filterDesktopParams("notify", { title: "提醒", message: "喝水", text: "不要", junk: "丢掉" }),
    { title: "提醒", message: "喝水" },
    "notify 白名单只认 title/message",
  );

  assert.equal(isDesktopReadOnly("brightness", { op: "get" }), true);
  assert.equal(isDesktopReadOnly("brightness", {}), true, "默认 op=get 是只读");
  assert.equal(isDesktopReadOnly("brightness", { op: "set", level: 50 }), false);
  assert.equal(isDesktopReadOnly("window_manage"), false);
  assert.equal(isDesktopReadOnly("notify"), false);
});

test("参数校验：非法 mode/op/level、缺 title+hwnd、move 缺坐标、空通知都拒绝", async () => {
  assert.equal(parseWindowManageParams({ mode: "blowup", title: "记事本" }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "" }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "minimize" }).ok, false, "title/hwnd 至少一个");
  assert.equal(parseWindowManageParams({ mode: "minimize", title: "   " }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "minimize", title: "x".repeat(121) }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "minimize", hwnd: 0 }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "minimize", hwnd: 12.5 }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "move", title: "记事本" }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "move", title: "记事本", x: 1.5, y: 2 }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "move", title: "记事本", x: 1, y: 2, width: 800 }).ok, false);
  assert.equal(parseWindowManageParams({ mode: "minimize", hwnd: 123456 }).ok, true);
  assert.equal(parseWindowManageParams({ mode: "move", title: "记事本", x: -10, y: 20, width: 800, height: 600 }).ok, true);

  assert.equal(parseBrightnessParams({ op: "dim" }).ok, false);
  assert.equal(parseBrightnessParams({ op: "set" }).ok, false);
  assert.equal(parseBrightnessParams({ op: "set", level: 101 }).ok, false);
  assert.equal(parseBrightnessParams({ op: "set", level: -1 }).ok, false);
  assert.equal(parseBrightnessParams({ op: "set", level: 12.5 }).ok, false);
  assert.equal(parseBrightnessParams({ op: "set", level: "50" }).ok, false, "字符串 level 拒绝");
  assert.deepEqual(parseBrightnessParams({ op: "set", level: 70 }), { ok: true, value: { op: "set", level: 70 } });
  assert.deepEqual(parseBrightnessParams({}), { ok: true, value: { op: "get" } });

  assert.equal(parseNotifyParams({}).ok, false);
  assert.equal(parseNotifyParams({ title: "   ", message: "" }).ok, false);
  assert.equal(parseNotifyParams({ title: 123 }).ok, false);
  const truncated = parseNotifyParams({ title: "标".repeat(100), message: "字".repeat(300) });
  assert.equal(truncated.ok, true);
  if (truncated.ok) {
    assert.equal(truncated.value.title.length, 60);
    assert.equal(truncated.value.message.length, 240);
  }

  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "新桌面动作校验" });
    const { transport, calls } = makeTransport();
    const hand = createDesktopHand(f.deps, { transport });

    const badCases = [
      ["window_manage", { mode: "blowup", title: "记事本" }],
      ["window_manage", { mode: "minimize" }],
      ["brightness", { op: "set", level: 300 }],
      ["notify", { title: "", message: "   " }],
    ] as const;
    for (const [action, params] of badCases) {
      const out = await hand.run({ action, params, taskId });
      assert.equal(out.ok, false, `${action} ${JSON.stringify(params)} 应拒绝`);
      assert.equal(out.code, "denied");
      assert.match(out.text, /参数不对/);
    }
    assert.equal(listApprovals(f.deps.db).length, 0, "参数错不生成审批卡");
    assert.deepEqual(calls, [], "参数错不调 MCP");
  } finally {
    f.cleanup();
  }
});

test("生成脚本：恶意 title 被安全包在单引号字面量里，ParseInput 只解析不执行 0 错误", () => {
  const malicious = "a'; Remove-Item C:\\*; #";
  const windowPs = buildWindowManagePs({ mode: "minimize", title: malicious });
  assert.ok(
    windowPs.includes("'a''; Remove-Item C:\\*; #'"),
    "单引号必须双写包在字符串字面量里",
  );
  const parsedWindow = parsePowerShellOnly(windowPs);
  assert.equal(parsedWindow.errors, 0, "窗口脚本语法错误应为 0");
  assert.ok(
    parsedWindow.strings.includes(malicious),
    `注入串应完整落在单个字符串 token 内：${JSON.stringify(parsedWindow.strings.filter((s) => s.includes("Remove-Item")))}`,
  );

  const newlinePs = buildWindowManagePs({ mode: "restore", title: "标题\r\n'; Remove-Item C:\\*; #" });
  const parsedNewline = parsePowerShellOnly(newlinePs);
  assert.equal(parsedNewline.errors, 0, "带换行的标题也要被压成单行后 0 语法错误");
  assert.ok(parsedNewline.strings.every((s) => !s.includes("\n") && !s.includes("\r")));

  const toastPs = buildToastNotifyPs({ title: malicious, message: "m'\"; <tag>&" });
  assert.ok(toastPs.includes("SecurityElement]::Escape('a''; Remove-Item C:\\*; #')"));
  const parsedToast = parsePowerShellOnly(toastPs);
  assert.equal(parsedToast.errors, 0, "通知脚本语法错误应为 0");
  assert.ok(parsedToast.strings.includes(malicious), "通知 title 也在字符串 token 内");

  const brightnessGet = buildBrightnessPs({ op: "get" });
  assert.match(brightnessGet, /WmiMonitorBrightness/);
  assert.equal(parsePowerShellOnly(brightnessGet).errors, 0);
  const brightnessSet = buildBrightnessPs({ op: "set", level: 70 });
  assert.match(brightnessSet, /WmiSetBrightness/);
  assert.match(brightnessSet, /\[byte\]70/);
  assert.equal(parsePowerShellOnly(brightnessSet).errors, 0);
});

test("假 runner：窗口管理/亮度/通知执行函数解析 JSON 结果，异常输入不崩", async () => {
  const seen: string[] = [];
  const windowRunner = async (ps: string): Promise<PsRunResult> => {
    seen.push(ps);
    return { code: 0, stdout: '{"ok":true,"matched":1,"mode":"minimize"}\n', stderr: "" };
  };
  const winOut = await runWindowManage({ mode: "minimize", title: "记事本" }, windowRunner);
  assert.deepEqual(winOut, { ok: true, matched: 1, mode: "minimize" });
  assert.match(seen[0] ?? "", /ShowWindowAsync\(\$hwnd, 6\)/);
  assert.match(seen[0] ?? "", /EnumWindows/);

  const switchOut = await runWindowManage(
    { mode: "switch", hwnd: 4242 },
    async () => ({ code: 0, stdout: '{"ok":false,"matched":0,"mode":"switch"}', stderr: "" }),
  );
  assert.deepEqual(switchOut, { ok: false, matched: 0, mode: "switch" });

  let moveScript = "";
  const moveOut = await runWindowManage({ mode: "move", title: "记事本", x: 10, y: 20, width: 800, height: 600 }, async (ps) => {
    moveScript = ps;
    return { code: 0, stdout: '{"ok":true,"matched":1,"mode":"move"}', stderr: "" };
  });
  assert.equal(moveOut.ok, true);
  assert.match(moveScript, /SetWindowPos\(\$hwnd, \[IntPtr\]::Zero, 10, 20, 800, 600, 20\)/);

  let getScript = "";
  const getOut = await runBrightness({ op: "get" }, async (ps) => {
    getScript = ps;
    return { code: 0, stdout: '{"ok":true,"level":55}', stderr: "" };
  });
  assert.deepEqual(getOut, { ok: true, level: 55 });
  assert.match(getScript, /WmiMonitorBrightness/);

  let setScript = "";
  const setOut = await runBrightness({ op: "set", level: 70 }, async (ps) => {
    setScript = ps;
    return { code: 0, stdout: '{"ok":true,"level":70}', stderr: "" };
  });
  assert.deepEqual(setOut, { ok: true, level: 70 });
  assert.match(setScript, /WmiSetBrightness/);
  assert.match(setScript, /Brightness = \[byte\]70/);

  const unsupported = await runBrightness(
    { op: "set", level: 50 },
    async () => ({ code: 0, stdout: '{"ok":false,"error":"这台显示器不支持亮度调节"}', stderr: "" }),
  );
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error, "这台显示器不支持亮度调节");

  const nativeUnsupported = await nativeBrightness(
    { op: "set", level: 50 },
    async () => ({ code: 0, stdout: '{"ok":false,"error":"不支持"}', stderr: "" }),
  );
  assert.equal(nativeUnsupported.ok, false);
  assert.match(nativeUnsupported.detail ?? "", /不支持/);

  let toastScript = "";
  const toastOut = await runToastNotify({ title: "提醒", message: "喝水" }, async (ps) => {
    toastScript = ps;
    return { code: 0, stdout: '{"ok":true}', stderr: "" };
  });
  assert.deepEqual(toastOut, { ok: true });
  assert.match(toastScript, /ToastNotificationManager/);
  assert.match(toastScript, /SecurityElement\]::Escape\('提醒'\)/);
  assert.match(toastScript, /windowsui|ToastNotification/i);
});

test("闸门档位：brightness get=1、set=3、window_manage=3、notify=2，批量不降档", () => {
  const get = judgeTier({ tool: "desktop", action: "brightness", args: { op: "get" } });
  assert.equal(get.tier, 1);
  assert.equal(get.rule, "desktop_readonly");
  assert.equal(get.handling, "allow");

  const set = judgeTier({ tool: "desktop", action: "brightness", args: { op: "set", level: 50 } });
  assert.ok(set.tier >= 2, "brightness set 绝不能落第 1 档");
  assert.equal(set.tier, 3);
  assert.equal(set.handling, "allow");

  const win = judgeTier({ tool: "desktop", action: "window_manage", args: { mode: "minimize", title: "记事本" } });
  assert.equal(win.tier, 3);
  assert.equal(win.handling, "allow");

  const notify = judgeTier({ tool: "desktop", action: "notify", args: { title: "提醒", message: "喝水" } });
  assert.equal(notify.tier, 2);
  assert.equal(notify.rule, "desktop_notify");

  const batched = judgeTier({
    tool: "desktop",
    action: "brightness",
    args: { op: "get", actions: [{ action: "click", x: 1, y: 2 }] },
  });
  assert.equal(batched.tier, 4, "批量包了别的动作不能借只读降档");
});

test("电脑手执行：新动作按档位放行，不出审批卡，走对应原生工具名", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "管窗口、调亮度、发通知" });
    const { transport, calls } = makeTransport();
    const hand = createDesktopHand(f.deps, { transport });

    const getOut = await hand.run({ action: "brightness", params: { op: "get", junk: 1 }, taskId });
    assert.equal(getOut.ok, true, getOut.text);
    assert.equal(getOut.tier, 1);

    const setOut = await hand.run({ action: "brightness", params: { op: "set", level: 65 }, taskId });
    assert.equal(setOut.ok, true, setOut.text);
    assert.equal(setOut.tier, 3);

    const winOut = await hand.run({ action: "window_manage", params: { mode: "minimize", title: "记事本" }, taskId });
    assert.equal(winOut.ok, true, winOut.text);
    assert.equal(winOut.tier, 3);

    const notifyOut = await hand.run({ action: "notify", params: { title: "提醒", message: "喝水" }, taskId });
    assert.equal(notifyOut.ok, true, notifyOut.text);
    assert.equal(notifyOut.tier, 2);

    assert.equal(listApprovals(f.deps.db).length, 0, "这些动作都在 3 档以内，不弹审批卡");
    assert.ok(calls.some((c) => c.name === "Brightness" && c.args["op"] === "set" && c.args["level"] === 65));
    assert.ok(calls.some((c) => c.name === "WindowManage" && c.args["mode"] === "minimize"));
    assert.ok(calls.some((c) => c.name === "Notify" && c.args["title"] === "提醒"));
    assert.ok(!calls.some((c) => c.name === "Brightness" && c.args["junk"] !== undefined), "多余键已过滤");
  } finally {
    f.cleanup();
  }
});
