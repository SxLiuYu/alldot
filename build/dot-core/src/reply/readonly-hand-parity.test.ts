/**
 * src/reply/readonly-hand-parity.test.ts —— 直答与工人工具同源的端到端验收（工单 04）。
 *
 * 钉住：
 * - 直答通过共享手目录挂载只读手（这里用真实企微只读查询 + 临时解密库），能拿到数据；
 * - 写手（files/exec/desktop/wecom/email/...）不出现在直答工具表里；
 * - 只读手的写动作（send/refresh）即使模型硬要也拒，写操作仍走任务与审批；
 * - 直答失败/无权限式文案由真实查询返回，不是「我没有企微的访问权限」。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createReplyHandsToolRunner } from "../hands/catalog.ts";
import type { ReplyHandMountEnv } from "../hands/catalog.ts";
import { createReplyService } from "./index.ts";
import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { defaultConfig } from "../config.ts";
import type { WecomPaths } from "../hands/wecom.ts";

function makeDb(): LedgerDb {
  const db = openLedger(":memory:");
  migrate(db);
  return db;
}

function makeWecomFixture(): { dir: string; paths: WecomPaths } {
  const dir = mkdtempSync(join(tmpdir(), "reply-wecom-parity-"));
  const recent = Math.floor(Date.now() / 1000) - 3600;
  const base = new DatabaseSync(join(dir, "base.db"));
  base.exec(
    "CREATE TABLE message_table (message_id INTEGER PRIMARY KEY, sender_id TEXT, conversation_id TEXT, content_type INTEGER, send_time INTEGER, content BLOB)",
  );
  base
    .prepare(
      "INSERT INTO message_table (message_id, sender_id, conversation_id, content_type, send_time, content) VALUES (1, 'u1', 'c1', 0, ?, ?)",
    )
    .run(recent, "项目进度今天同步");
  base.close();
  const session = new DatabaseSync(join(dir, "session.db"));
  session.exec("CREATE TABLE conversation_table (id TEXT, name TEXT, last_message_time INTEGER)");
  session
    .prepare("INSERT INTO conversation_table (id, name, last_message_time) VALUES ('c1', '项目群', ?)")
    .run(recent);
  session.close();
  return {
    dir,
    paths: {
      dbPath: join(dir, "base.db"),
      sessionDbPath: join(dir, "session.db"),
      userDbPath: join(dir, "user.db"),
      sourceDbPath: "",
    },
  };
}

test("直答挂共享目录的只读手：企微查询拿到数据，写手/写动作都拿不到", async () => {
  const fx = makeWecomFixture();
  try {
    const db = makeDb();
    const config = defaultConfig();
    config.wecom.enabled = true;
    config.wecom.db_path = fx.paths.dbPath;
    config.wecom.session_db_path = fx.paths.sessionDbPath;
    config.wecom.user_db_path = fx.paths.userDbPath;
    config.wecom.source_db_path = fx.paths.sourceDbPath;
    config.wechat.enabled = false;
    config.phone.enabled = false;
    const env: ReplyHandMountEnv = {
      db,
      config,
      handDeps: { db, config } as never,
      todoRulesPath: join(fx.dir, "todo-rules.json"),
      feishuCreds: null,
    };
    const runner = createReplyHandsToolRunner(env);
    assert.ok(runner, "共享目录应建出直答只读 runner");
    const names = runner.tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? "");
    assert.ok(names.includes("query_wecom"), `直答应挂 query_wecom：${names.join(",")}`);
    assert.ok(names.includes("query_computer"), `直答应挂 query_computer：${names.join(",")}`);
    assert.ok(names.includes("query_esp32"), `直答应挂 query_esp32：${names.join(",")}`);
    for (const writeHand of [
      "files",
      "exec",
      "bash",
      "desktop",
      "logged_browser",
      "clean_browser",
      "wecom",
      "email",
      "feishu",
      "wechat",
      "phone",
      "phone_task",
      "localmcp",
      "todo_rules",
      "tmall",
      "devices",
    ]) {
      assert.ok(!names.includes(writeHand), `直答不能拿到写手/工人手名 ${writeHand}：${names.join(",")}`);
    }

    // 写动作：工人手名不认识；只读查询的写动作也被拒。
    assert.match(await runner.run("wecom", JSON.stringify({ action: "send" })), /^没有这个工具：wecom/);
    const send = await runner.run("query_wecom", JSON.stringify({ action: "send" }));
    assert.match(send, /^企微查询失败：/);
    assert.ok(send.includes("只读"), `写动作被拒并说明只读：${send}`);
    const refresh = await runner.run("query_wecom", JSON.stringify({ action: "refresh" }));
    assert.match(refresh, /^企微查询失败：/);

    // 直答真的调只读手查到数据：第一轮要工具，第二轮把工具结果给模型。
    const seenToolResults: string[] = [];
    let calls = 0;
    const reply = createReplyService({
      db,
      toolRunner: runner,
      complete: async ({ messages, tools }) => {
        calls += 1;
        if (calls === 1) {
          const toolNames = tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? "");
          assert.ok(toolNames.includes("query_wecom"), "模型工具表里要有只读查询");
          assert.ok(!toolNames.includes("wecom"), "模型工具表里不能有写手");
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "query_wecom", arguments: JSON.stringify({ action: "chats" }) }],
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        }
        const toolMsg = messages.find((m) => m.role === "tool");
        if (toolMsg !== undefined) seenToolResults.push(toolMsg.content);
        return {
          text: "企微里最近有项目群的会话。",
          toolCalls: [],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    });
    const out = await reply({ intent: "企微里最近有什么消息", maxChars: 500, via: "feishu" });
    assert.equal(out.ok, true, out.ok ? "" : out.message);
    if (!out.ok) throw new Error("unreachable");
    assert.equal(out.reply, "企微里最近有项目群的会话。");
    assert.ok(
      seenToolResults.some((t) => t.includes("项目群")),
      `工具回喂要真的有企微数据（项目群）：${seenToolResults.join(" | ")}`,
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
