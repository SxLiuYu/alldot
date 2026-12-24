/**
 * src/hands/catalog.test.ts —— 手目录单一来源（工单 04）。
 *
 * 钉住：
 * - 工人和直答都从 HAND_CATALOG + clipHands() 取可用手与提示词裁剪；
 * - 直答只拿只读手/只读动作，写手（files/exec/desktop/browser 等）永远拿不到；
 * - 新增一条只读手目录，直答提示词和挂载自动看到它，不用第二处登记；
 * - 身份注入同一来源（直答/工人共用 identityInjection）；
 * - reply 的只读工具名/来源名/动作白名单都从目录派生。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  HAND_CATALOG,
  clipHands,
  identityInjection,
  listReplyTools,
  replyToolAllowed,
  createReplyHandsToolRunner,
  type HandCatalogEntry,
  type ReplyHandMountEnv,
} from "./catalog.ts";
import type { ReplyToolRunner } from "../reply/index.ts";

test("手目录是单一来源：每只手的直答工具动作都在该手只读动作里，写手没有直答工具", () => {
  for (const entry of HAND_CATALOG) {
    for (const tool of entry.replyTools) {
      assert.ok(tool.name.startsWith("query_"), `${entry.name} 的直答工具名要以 query_ 开头：${tool.name}`);
      assert.ok(tool.actions.length > 0, `${tool.name} 要有动作白名单`);
      for (const action of tool.actions) {
        assert.ok(
          entry.readOnlyActions.includes(action),
          `${tool.name} 的动作 ${action} 必须在该手只读动作里（${entry.name}）`,
        );
      }
    }
  }
  for (const writeOnly of ["files", "exec", "bash", "desktop", "logged_browser", "clean_browser", "phone_task", "todo_rules"]) {
    const entry = HAND_CATALOG.find((e) => e.name === writeOnly);
    assert.ok(entry, `目录里要有 ${writeOnly}`);
    assert.deepEqual(entry.replyTools, [], `写手 ${writeOnly} 不能有直答工具`);
  }
});

test("clipHands：工人按手名裁剪，直答按 query_* 裁剪；直答永远见不到写手", () => {
  const worker = clipHands("worker", ["practice", "email", "files"]);
  assert.deepEqual(
    worker.mountedHands.map((h) => h.name).sort(),
    ["email", "files", "practice"],
  );

  const reply = clipHands("reply", ["query_email", "files", "exec", "wecom", "email"]);
  assert.deepEqual(reply.mountedReplyTools.map((t) => t.name), ["query_email"]);
  assert.ok(
    reply.mountedHands.every((h) => h.name !== "files" && h.name !== "exec"),
    "直答 mountedHands 不能出现写手",
  );
  assert.ok(
    reply.missingReplyTools.some((t) => t.name === "query_wecom"),
    "没挂的只读工具要进缺失清单",
  );
});

test("新建只读手只加一条目录：直答提示词与挂载自动可用", async () => {
  const newEntry: HandCatalogEntry = {
    name: "demo_readonly",
    readOnlyActions: ["inspect", "lookup"],
    replyTools: [
      {
        name: "query_demo",
        can: "演示只读能力",
        label: "演示",
        actions: ["inspect", "lookup"],
        order: 99,
      },
    ],
    createReplyRunners: () =>
      [
        {
          tools: [{ type: "function", function: { name: "query_demo" } }],
          async run() {
            return "演示查到的数据";
          },
        } satisfies ReplyToolRunner,
      ],
  };
  const catalog = [...HAND_CATALOG, newEntry];

  const clipped = clipHands("reply", ["query_demo"], catalog);
  assert.deepEqual(clipped.mountedReplyTools.map((t) => t.name), ["query_demo"], "新只读手自动进入直答裁剪");

  // 动态提示词（含挂载名）按目录生成：不用在别处再登记 query_demo。
  const { buildReplySystemPrompt } = await import("../reply/index.ts");
  const prompt = buildReplySystemPrompt(["query_demo"], null, catalog);
  assert.ok(prompt.includes("query_demo（演示只读能力）"), `提示词第 4 条要自动列新工具：${prompt.split("\n").find((l) => l.startsWith("4) "))}`);

  // 挂载也走同一份目录：只给一个空 env，工厂自己就能挂上；写手即使误放进目录也不挂。
  const env = {} as ReplyHandMountEnv;
  const writeEntry: HandCatalogEntry = {
    name: "demo_write",
    readOnlyActions: ["inspect"],
    replyTools: [],
    createReplyRunners: () => [
      { tools: [{ type: "function", function: { name: "demo_write" } }], run: async () => "不该挂" },
    ],
  };
  const runner = createReplyHandsToolRunner(env, [...catalog, writeEntry]);
  assert.ok(runner, "要建出聚合 runner");
  const names = runner.tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? "");
  assert.ok(names.includes("query_demo"), `新只读工具要自动挂上：${names.join(",")}`);
  assert.ok(!names.includes("demo_write"), "写手（replyTools 为空）不能挂给直答");
});

test("目录派生的 reply 查询工具清单保持既有顺序与来源名；写动作一律不放行", () => {
  assert.deepEqual(
    listReplyTools().map((t) => t.name),
    [
      "query_schedule",
      "query_wecom",
      "query_email",
      "query_wechat",
      "query_feishu_im",
      "query_personal_todo",
      "query_phone",
      "query_ledger",
      "query_computer",
      "query_esp32",
      "query_web",
      "query_weather",
    ],
  );
  assert.equal(replyToolAllowed("query_weather", "current"), true);
  assert.equal(replyToolAllowed("query_weather", "post"), false, "天气工具只读，不能提交");
  const weatherEntry = HAND_CATALOG.find((e) => e.name === "weather");
  assert.ok(weatherEntry, "目录里要有天气只读手");
  assert.deepEqual(weatherEntry.replyTools.map((t) => t.name), ["query_weather"]);
  assert.equal(replyToolAllowed("query_web", "search"), true);
  assert.equal(replyToolAllowed("query_web", "fetch"), true);
  assert.equal(replyToolAllowed("query_web", "post"), false, "联网工具只读，不能提交");
  const webEntry = HAND_CATALOG.find((e) => e.name === "web");
  assert.ok(webEntry, "目录里要有联网只读手");
  assert.deepEqual(webEntry.replyTools.map((t) => t.name), ["query_web"]);
  assert.ok(webEntry.replyTools.every((t) => t.actions.every((a) => ["search", "fetch"].includes(a))), "联网直答只放 search/fetch");
  assert.equal(replyToolAllowed("query_wecom", "chats"), true);
  assert.equal(replyToolAllowed("query_wecom", "send"), false);
  assert.equal(replyToolAllowed("query_wecom", "refresh"), false);
  assert.equal(replyToolAllowed("query_phone", "status"), true);
  assert.equal(replyToolAllowed("query_phone", "device_status"), true);
  assert.equal(replyToolAllowed("query_phone", "files"), true);
  assert.equal(replyToolAllowed("query_phone", "notification_history"), true);
  assert.equal(replyToolAllowed("query_phone", "app_usage"), true);
  assert.equal(replyToolAllowed("query_phone", "delete"), false);
  assert.equal(replyToolAllowed("query_email", "list"), true);
  assert.equal(replyToolAllowed("query_email", "send"), false);
  assert.equal(replyToolAllowed("query_feishu_im", "messages"), true);
  assert.equal(replyToolAllowed("query_feishu_im", "create"), false);
  assert.equal(replyToolAllowed("query_schedule", "cancel"), false);
  assert.equal(replyToolAllowed("query_computer", "status"), true);
  assert.equal(replyToolAllowed("query_computer", "dir"), true);
  assert.equal(replyToolAllowed("query_computer", "exec"), false, "电脑查询不能执行命令");
  assert.equal(replyToolAllowed("query_computer", "send"), false);
  assert.equal(replyToolAllowed("query_esp32", "status"), true);
  assert.equal(replyToolAllowed("query_esp32", "reboot"), false, "小智查询不能给设备发指令");
  assert.equal(replyToolAllowed("email", "list"), false, "工人手名不是直答工具名");
  assert.equal(replyToolAllowed("unknown", "read"), false);
});

test("身份注入同一来源：直答与工人各取角色句，persona 的名字/头像合进身份句", () => {
  assert.deepEqual(identityInjection("reply", null), [
    "你是 Charlie，飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。",
  ]);
  assert.deepEqual(identityInjection("worker", null), ["你是 dot 的工人，只做当前这一个任务。"]);
  const persona = {
    name: "小明",
    avatar: "🦊",
    identity: "你是 小明（🦊）。",
    rest: ["说话风格：简洁", "不要因为风格要求改掉数字、路径、编号和已定的口径"],
  };
  const reply = identityInjection("reply", persona);
  assert.equal(reply[0], "你是 小明（🦊），也就是 Charlie；飞书、语音、手机只是入口，背后是同一个大脑、同一本账；直接回答这一句，像熟人说话。");
  assert.ok(reply.includes("说话风格：简洁"));
  assert.ok(reply.includes("下面这些规矩优先于上面的风格要求，冲突时按规矩来。"));
  const worker = identityInjection("worker", persona);
  assert.equal(worker[0], "你是 小明（🦊），dot 的工人，只做当前这一个任务。");
});

test("身份句回归：不再只绑飞书或聊天助理，直答/语音/手机共用同一句并承认是 Charlie", () => {
  for (const line of [identityInjection("reply", null)[0]!, identityInjection("reply", { name: "Dot", avatar: "🤖", identity: "", rest: [] })[0]!]) {
    assert.ok(line.includes("Charlie"), `身份句要承认 Charlie：${line}`);
    assert.ok(line.includes("同一个大脑"), `身份句要说清同一个大脑：${line}`);
    assert.ok(!line.includes("在飞书里陪用户聊天"), `不能只绑飞书聊天助理：${line}`);
    assert.ok(!line.includes("陪用户聊天的助理"), `不能自降成聊天助理：${line}`);
  }
});
