/**
 * src/reply/query-tool-defs.test.ts —— 10 个直答只读工具定义瘦身后的回归。
 *
 * 钉住：
 * - 总序列化长度 ≤3550 字符（输入 token 大头；瘦身前约 6.4k，留出少量加提示的余量）；
 * - 动作枚举 / 必填参数 / 关键语义（只读、查不到如实说）不丢；
 * - 同一句多肢体查询时，模型能同时看到并按名字选全工具（computer/phone/esp32）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openLedger } from "../ledger/index.ts";
import { createComputerQueryToolRunner } from "./computer-query.ts";
import { createEsp32QueryToolRunner } from "./esp32-query.ts";
import { createWebQueryToolRunner } from "./web-query.ts";
import { createWeatherQueryToolRunner } from "./weather.ts";
import { createPhoneQueryToolRunner } from "./phone-query.ts";
import { createScheduleToolRunner } from "./feishu-schedule.ts";
import { createFeishuImToolRunner } from "./feishu-im.ts";
import { createWecomQueryToolRunner } from "./wecom-query.ts";
import { createEmailQueryToolRunner } from "./email-query.ts";
import { createWechatQueryToolRunner } from "./wechat-query.ts";
import { createLedgerQueryToolRunner } from "./ledger-query.ts";
import { createPersonalTodoToolRunner } from "./todo-source.ts";
import { createReplyService, type ReplyToolRunner } from "./index.ts";

interface ToolDef {
  type: string;
  function: {
    name: string;
    description: string;
    parameters: {
      properties: Record<string, { enum?: string[]; type?: string }>;
      required?: string[];
    };
  };
}

const CREDS = { appId: "a", appSecret: "s", domain: "feishu" } as const;

function buildAllDefs(): ToolDef[] {
  const dir = mkdtempSync(join(tmpdir(), "reply-tool-defs-"));
  try {
    const emailCfg = join(dir, "email.json");
    writeFileSync(emailCfg, "{}", "utf8");
    const wecomDb = join(dir, "base.db");
    writeFileSync(wecomDb, "", "utf8");
    const db = openLedger(":memory:");
    migrate(db);
    const phone = createPhoneQueryToolRunner({
      enabled: true,
      mcpUrl: "http://127.0.0.1:1/mcp",
      token: "test-token",
    });
    const schedule = createScheduleToolRunner({ creds: CREDS });
    const feishuIm = createFeishuImToolRunner({ creds: CREDS });
    const wecom = createWecomQueryToolRunner({
      paths: { dbPath: wecomDb, sessionDbPath: join(dir, "session.db"), userDbPath: join(dir, "user.db"), sourceDbPath: "" },
    });
    const email = createEmailQueryToolRunner({ configPath: emailCfg });
    const wechat = createWechatQueryToolRunner({ enabled: true, mcpUrl: "http://127.0.0.1:1/mcp" });
    const ledger = createLedgerQueryToolRunner({ db });
    const runners: Array<ReplyToolRunner | undefined> = [
      schedule,
      feishuIm,
      wecom,
      email,
      wechat,
      createPersonalTodoToolRunner({}),
      phone,
      ledger,
      createComputerQueryToolRunner(),
      createEsp32QueryToolRunner({ stateFile: join(dir, "xiaozhi.json") }),
      createWebQueryToolRunner(),
      createWeatherQueryToolRunner(),
    ];
    db.close();
    const defs: ToolDef[] = [];
    for (const runner of runners) {
      assert.ok(runner, "测试夹具下每个直答工具都应挂得上");
      for (const tool of runner.tools) defs.push(tool as ToolDef);
    }
    return defs;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("12 个直答只读工具定义：总字符 ≤4500，动作枚举/必填参数/关键语义不丢", () => {
  const defs = buildAllDefs();
  const json = JSON.stringify(defs);
  assert.equal(defs.length, 12, `应有 12 个工具定义：${defs.map((d) => d.function.name).join(",")}`);
  assert.ok(json.length <= 4500, `12 个工具定义总字符应 ≤4500，实际 ${json.length}`);

  const byName = new Map(defs.map((d) => [d.function.name, d]));
  const actions = (name: string): string[] => byName.get(name)?.function.parameters.properties["action"]?.enum ?? [];
  assert.deepEqual(actions("query_computer"), ["status", "bluetooth", "lan", "processes", "dir", "window", "clipboard", "search", "power", "windows"]);
  assert.deepEqual(actions("query_phone"), ["status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls"]);
  assert.deepEqual(actions("query_esp32"), ["status"]);
  assert.deepEqual(actions("query_wecom"), ["status", "chats", "read", "history", "search"]);
  assert.deepEqual(actions("query_wechat"), ["chats", "history"]);
  assert.deepEqual(actions("query_email"), ["accounts", "list", "read"]);
  assert.deepEqual(actions("query_feishu_im"), ["chats", "messages"]);
  assert.deepEqual(actions("query_ledger"), ["tasks", "task"]);
  assert.deepEqual(actions("query_web"), ["search", "fetch"]);
  assert.deepEqual(actions("query_weather"), [], "天气工具只查当前+预报，没有 action 参数");
  assert.deepEqual(byName.get("query_weather")?.function.parameters.required, ["city"]);
  assert.deepEqual(byName.get("query_schedule")?.function.parameters.properties["day"]?.enum, ["today", "tomorrow"]);
  assert.deepEqual(actions("query_personal_todo"), []);

  assert.deepEqual(byName.get("query_computer")?.function.parameters.required, ["host", "action"]);
  assert.deepEqual(byName.get("query_schedule")?.function.parameters.required, ["day"]);
  for (const name of [
    "query_phone",
    "query_esp32",
    "query_wecom",
    "query_wechat",
    "query_email",
    "query_feishu_im",
    "query_ledger",
  ]) {
    const required = byName.get(name)?.function.parameters.required ?? [];
    assert.ok(required.includes("action") || name === "query_esp32", `${name} 必填参数要保留`);
  }

  // 关键语义：每个工具都写明只读；关键动作/参数名留在 description 里。
  const keywords: Record<string, string[]> = {
    query_computer: ["只读", "pc2", "status", "bluetooth", "lan", "processes", "dir", "path", "查不到"],
    query_phone: ["只读", "status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls", "查不到"],
    query_esp32: ["只读", "status", "查不到"],
    query_schedule: ["只读", "today", "tomorrow"],
    query_feishu_im: ["只读", "chats", "messages", "chat_id"],
    query_wecom: ["只读", "status", "chats", "read", "history", "search"],
    query_wechat: ["只读", "chats", "history", "name"],
    query_email: ["只读", "accounts", "list", "read", "uid"],
    query_ledger: ["只读", "tasks", "task", "short"],
    query_personal_todo: ["只读", "待办"],
    query_web: ["只读", "search", "fetch", "查不到"],
    query_weather: ["只读", "city", "days", "查不到"],
  };
  for (const [name, words] of Object.entries(keywords)) {
    const desc = byName.get(name)?.function.description ?? "";
    for (const word of words) {
      assert.ok(desc.includes(word), `${name} 的 description 应保留「${word}」：${desc}`);
    }
  }
});

test("多肢体查询回归：同一句能同时看到并按名字选全 computer/phone/esp32", async () => {
  const defs = buildAllDefs().filter((d) =>
    ["query_computer", "query_phone", "query_esp32"].includes(d.function.name),
  );
  assert.equal(defs.length, 3, "三个肢体查询工具定义都要在");
  const executed: string[] = [];
  const seenToolResults: string[] = [];
  let calls = 0;
  const reply = createReplyService({
    db: (() => {
      const db = openLedger(":memory:");
      migrate(db);
      return db;
    })(),
    toolRunner: {
      tools: defs,
      run: async (name, args) => {
        executed.push(`${name}:${args}`);
        return `${name} 查到了结果`;
      },
    },
    complete: async ({ messages, tools }) => {
      calls += 1;
      if (calls === 1) {
        const system = messages[0]?.content ?? "";
        assert.ok(system.includes("query_computer（"), "提示词要列出电脑查询");
        assert.ok(system.includes("query_phone（"), "提示词要列出手机查询");
        assert.ok(system.includes("query_esp32（"), "提示词要列出小智查询");
        const names = tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? "");
        assert.deepEqual(names.sort(), ["query_computer", "query_esp32", "query_phone"]);
        return {
          text: "",
          toolCalls: [
            { id: "t1", name: "query_computer", arguments: JSON.stringify({ host: "local", action: "status" }) },
            { id: "t2", name: "query_phone", arguments: JSON.stringify({ action: "status" }) },
            { id: "t3", name: "query_esp32", arguments: JSON.stringify({ action: "status" }) },
          ],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      }
      for (const m of messages) {
        if (m.role === "tool") seenToolResults.push(m.content);
      }
      return {
        text: "电脑、手机、小智都查了。",
        toolCalls: [],
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  });
  const out = await reply({
    intent: "查一下本机电脑状态、手机状态、小智连上没有",
    maxChars: 500,
    via: "feishu",
  });
  assert.equal(out.ok, true, out.ok ? "" : out.message);
  if (!out.ok) throw new Error("unreachable");
  assert.equal(executed.length, 3, `三个肢体查询都应该执行：${executed.join(" | ")}`);
  assert.ok(seenToolResults.some((t) => t.includes("query_computer 查到了结果")));
  assert.ok(seenToolResults.some((t) => t.includes("query_phone 查到了结果")));
  assert.ok(seenToolResults.some((t) => t.includes("query_esp32 查到了结果")));
  assert.equal(out.reply, "电脑、手机、小智都查了。");
});
