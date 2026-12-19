/**
 * src/reply/limb-reply-rules.test.ts —— 肢体直答规则闸门（2026-12-19 第一批）。
 *
 * 钉住：规则 5 不管只读查询（只列写操作）；设备查询不被轻情绪清掉工具；
 * 工具回喂全局截断 3000 字。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import {
  REPLY_SYSTEM_PROMPT,
  buildReplySystemPrompt,
  createReplyService,
  isSmallTalkNoTools,
} from "./index.ts";

function makeDb(): LedgerDb {
  const db = openLedger(":memory:");
  migrate(db);
  return db;
}

test("规则 5 只管写操作：看蓝牙/局域网设备不再进【要办】例子，写操作例子保留", () => {
  assert.ok(!REPLY_SYSTEM_PROMPT.includes("看蓝牙或局域网设备"), "看数据不是动手");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("开关蓝牙"), "写操作例子要保留开关蓝牙");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("最开头就是【要办】"), "【要办】协议不变");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("要动手办的事"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("不要先解释「我这边看不到」"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("得由系统另外建任务"));
  assert.ok(REPLY_SYSTEM_PROMPT.includes("query_computer（"), "提示词要自动列电脑查询工具");
  assert.ok(REPLY_SYSTEM_PROMPT.includes("query_esp32（"), "提示词要自动列小智查询工具");
  const without = buildReplySystemPrompt(["query_computer"]);
  assert.ok(!without.includes("query_esp32（"), "没挂的工具不列进第 4 条");
});

test("设备/肢体数据线索不被 isSmallTalkNoTools 当纯情绪清空工具", () => {
  for (const text of [
    "我累了，家里电脑蓝牙有啥设备",
    "查一下手机状态",
    "小智连上没有",
    "本机状态",
    "PC2 局域网有什么设备",
    "ESP32 电量",
  ]) {
    assert.equal(isSmallTalkNoTools(text), false, text);
  }
  for (const text of ["我累了", "最近好焦虑", "在吗"]) {
    assert.equal(isSmallTalkNoTools(text), true, text);
  }
});

test("工具结果全局截断：单条回喂超过 3000 字截断后再给模型", async () => {
  const dir = mkdtempSync(join(tmpdir(), "limb-reply-rules-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const huge = `开头标记-${"甲".repeat(5000)}-结尾标记`;
    const seen: string[] = [];
    let calls = 0;
    const reply = createReplyService({
      db,
      complete: async ({ messages }) => {
        calls += 1;
        if (calls === 1) {
          return {
            text: "",
            toolCalls: [{ id: "t1", name: "query_computer", arguments: "{}" }],
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        }
        const toolMsg = messages.find((m) => m.role === "tool");
        if (toolMsg !== undefined) seen.push(toolMsg.content);
        return { text: "查到了。", toolCalls: [], usage: { input_tokens: 1, output_tokens: 1 } };
      },
      toolRunner: {
        tools: [{ type: "function", function: { name: "query_computer" } }],
        run: async () => huge,
      },
    });
    const out = await reply({ intent: "查一下电脑", maxChars: 500, via: "feishu" });
    assert.equal(out.ok, true);
    assert.equal(seen.length, 1);
    assert.ok(seen[0]!.includes("开头标记"), "保留开头");
    assert.ok(seen[0]!.includes("工具结果过长，已截断"), "带截断说明");
    assert.ok(seen[0]!.length <= 3000 + 20, `截断后长度 ${seen[0]!.length}`);
    assert.ok(!seen[0]!.includes("结尾标记"), "尾部不能进上下文");
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
