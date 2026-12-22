/**
 * src/bridge/outbox-wiring.test.ts —— 8799 独立桥进程与出口宿主的接线回归。
 *
 * 覆盖：
 * - 桥启动后出口宿主接上本进程 notify 通道（事件 chatId 为空也能发出去）；
 * - 没有会话 id 时不出网、留错误日志。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../config.ts";
import { migrate, openLedger } from "../ledger/index.ts";
import { createBridgeService } from "./index.ts";
import { configureOutboxHost, disposeOutboxHost, submitToOutbox } from "./outbox-host.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("桥启动后出口宿主接上本进程 notify 通道", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "dot-outbox-wiring-"));
  const home = join(tmp, "home");
  const dotDir = join(tmp, "dot");
  mkdirSync(join(home, ".allbot"), { recursive: true });
  mkdirSync(join(dotDir, "ledger"), { recursive: true });
  writeFileSync(
    join(home, ".allbot", "allbot.json"),
    JSON.stringify({ channels: { feishu: { appId: "cli_dummy", appSecret: "dummy" } } }),
  );
  const cfg = defaultConfig();
  cfg.notify.enabled = true;
  cfg.notify.feishu_app_chat_id = "oc_test_home";
  cfg.notify.poll_sec = 5;
  writeFileSync(join(dotDir, "config.json"), JSON.stringify(cfg));
  const db = openLedger(join(dotDir, "ledger", "dot.db"));
  migrate(db);
  db.close();

  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const got: string[] = [];
  let service: ReturnType<typeof createBridgeService> | null = null;
  try {
    service = createBridgeService({
      port: 0,
      token: "test-token",
      gatewayToken: null,
      pathOptions: { home, dotDir },
      approvalCardSender: async (text) => {
        got.push(text);
        return { ok: true, detail: "已发" };
      },
    });
    await service.start();
    submitToOutbox({ kind: "notice", channel: "feishu", chatId: "", text: "测试通知" });
    const deadline = Date.now() + 800;
    while (!got.some((t) => t.includes("测试通知")) && Date.now() < deadline) await sleep(20);
    assert.ok(got.some((t) => t.includes("测试通知")), `notify 通道没收到通知：${JSON.stringify(got)}`);
  } finally {
    await service?.stop();
    disposeOutboxHost();
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("没有会话 id 时不出网、留错误日志", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "dot-outbox-guard-"));
  const savedError = console.error;
  const savedFetch = globalThis.fetch;
  const errors: string[] = [];
  let fetchCalls = 0;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  globalThis.fetch = (() => {
    fetchCalls += 1;
    return Promise.reject(new Error("不该出网"));
  }) as typeof fetch;
  try {
    configureOutboxHost({ defaultChatId: "", seenPath: join(tmp, "seen.json") });
    submitToOutbox({ kind: "notice", channel: "feishu", chatId: "", text: "x" });
    await sleep(100);
    assert.equal(fetchCalls, 0, "空 chatId 不该发请求");
    assert.ok(errors.some((line) => /会话 id/.test(line)), `没有错误日志：${JSON.stringify(errors)}`);
  } finally {
    console.error = savedError;
    globalThis.fetch = savedFetch;
    disposeOutboxHost();
    rmSync(tmp, { recursive: true, force: true });
  }
});
