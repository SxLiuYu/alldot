/**
 * src/hands/registry.test.ts —— 手注册表（候选③-1/③-2）派生一致性。
 *
 * 钉住：
 * - HAND_REGISTRY 25 项（20 只手 + 5 虚拟/直答项），工具名唯一；
 * - DOT_HAND_TOOL_NAMES / IDENTITY_TRACKED_TOOLS / HAND_CATALOG 全部由它派生且与现状快照一致；
 * - 元数据（compactable/execLike/gateTool/aliases）从注册对象稳定可取。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DOT_HAND_TOOL_NAMES as REGISTRY_DOT_NAMES,
  HAND_REGISTRY,
  groupReadOnlyActions,
  groupToolNames,
  handRegistrations,
  readOnlyActionsOf,
  toAliasMap,
  toCatalogEntry,
  toCompactableTools,
  toHandToolNames,
  toIdentityTracked,
  toToolName,
  type HandRegistration,
} from "./registry.ts";
import { DOT_HAND_TOOL_NAMES } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import { HAND_CATALOG, listReplyTools } from "./catalog.ts";
import { MICROCOMPACT_COMPACTABLE_TOOLS } from "../context/autocompact.ts";
import { PHONE_ONLY_TOOL_NAMES } from "../task-declared.ts";
import type { HandToolSpec } from "./hand-tool.ts";

const OLD_DOT_HAND_TOOL_NAMES = [
  "practice",
  "files",
  "desktop",
  "logged_browser",
  "clean_browser",
  "wechat",
  "wecom",
  "phone",
  "phone_task",
  "localmcp",
  "tmall",
  "devices",
  "feishu",
  "email",
  "exec",
  "bash",
  "todo_rules",
  "proactive_triggers",
  "personal_todo",
  "goal_track",
];

test("HAND_REGISTRY：25 项（20 手 + 5 虚拟/直答），工具名唯一", () => {
  assert.equal(HAND_REGISTRY.length, 25);
  assert.equal(HAND_REGISTRY.filter((h) => h.kind === "hand").length, 20);
  assert.equal(HAND_REGISTRY.filter((h) => h.kind === "reply-only").length, 5);
  const names = HAND_REGISTRY.map(toToolName);
  assert.equal(new Set(names).size, names.length, `工具名必须唯一：${names.join(",")}`);
  for (const reg of HAND_REGISTRY) {
    assert.ok(reg.name.length > 0, "name 不能为空");
    assert.ok(reg.summary.length > 0, `${reg.name} 要有 summary`);
    if (reg.kind === "reply-only") assert.equal(reg.createTool, undefined, `${reg.name} 不应造工人工具`);
  }
});

test("派生名单与现状快照逐项一致", () => {
  assert.deepEqual([...DOT_HAND_TOOL_NAMES], OLD_DOT_HAND_TOOL_NAMES);
  assert.deepEqual([...REGISTRY_DOT_NAMES], OLD_DOT_HAND_TOOL_NAMES);
  assert.deepEqual([...toHandToolNames()], OLD_DOT_HAND_TOOL_NAMES);
  assert.deepEqual(handRegistrations().map((h) => h.name), [
    "files",
    "exec",
    "bash",
    "desktop",
    "logged_browser",
    "clean_browser",
    "wechat",
    "wecom",
    "phone",
    "phone_task",
    "localmcp",
    "tmall",
    "devices",
    "feishu",
    "email",
    "todo_rules",
    "proactive_triggers",
    "personal_todo",
    "goal_track",
  ]);

  assert.equal(IDENTITY_TRACKED_TOOLS.size, 21, "20 只手 + dot_recall");
  for (const name of OLD_DOT_HAND_TOOL_NAMES) assert.ok(IDENTITY_TRACKED_TOOLS.has(name), `身份表缺 ${name}`);
  assert.ok(IDENTITY_TRACKED_TOOLS.has("dot_recall"));
  assert.deepEqual([...toIdentityTracked()], [...IDENTITY_TRACKED_TOOLS]);

  assert.equal(HAND_CATALOG.length, HAND_REGISTRY.length);
  assert.deepEqual(HAND_CATALOG.map((e) => e.name), HAND_REGISTRY.map((h) => h.name));
  assert.deepEqual(HAND_CATALOG, HAND_REGISTRY.map(toCatalogEntry));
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
});

test("元数据：compactable / execLike / gateTool / aliases 与现状一致", () => {
  const compactable = HAND_REGISTRY.filter((h) => h.compactable === true).map((h) => h.name).sort();
  assert.deepEqual(compactable, [
    "bash",
    "clean_browser",
    "desktop",
    "email",
    "exec",
    "feishu",
    "files",
    "logged_browser",
    "practice",
    "wechat",
    "wecom",
  ]);
  assert.deepEqual(HAND_REGISTRY.filter((h) => h.execLike === true).map((h) => h.name), ["exec", "bash"]);
  const clean = HAND_REGISTRY.find((h) => h.name === "clean_browser") as HandRegistration;
  assert.equal(clean.gateTool, "browser");
  const writers = HAND_REGISTRY.filter((h) => h.kind === "hand" && (h.readOnlyActions.length === 0 || h.reply === undefined));
  assert.ok(writers.length > 0);
  for (const reg of HAND_REGISTRY) {
    for (const tool of reg.reply?.tools ?? []) {
      assert.ok(tool.name.startsWith("query_"), `${reg.name} 的直答工具名要以 query_ 开头`);
      for (const action of tool.actions) {
        assert.ok(
          reg.readOnlyActions.includes(action),
          `${tool.name} 的动作 ${action} 必须在 ${reg.name} 的只读动作里`,
        );
      }
    }
  }
});

test("派生辅助名单：微压缩 / 别名 / 手机收窄 / 哨兵只读动作与注册表一致", () => {
  const compactable = [...MICROCOMPACT_COMPACTABLE_TOOLS].sort();
  assert.deepEqual(compactable, [
    "bash",
    "clean_browser",
    "desktop",
    "email",
    "exec",
    "feishu",
    "files",
    "logged_browser",
    "practice",
    "wechat",
    "wecom",
  ]);
  assert.deepEqual([...toCompactableTools()].sort(), compactable);

  const aliases = toAliasMap();
  assert.equal(aliases.size, 27, "手别名与旧 SERVICE_ALIASES 的手部分逐条一致");
  assert.equal(aliases.get("文件"), "files");
  assert.equal(aliases.get("企业微信"), "wecom");
  assert.equal(aliases.get("浏览器"), "logged_browser");
  assert.equal(aliases.get("待办口径"), "todo_rules");
  for (const [alias, name] of aliases) {
    assert.ok(HAND_REGISTRY.some((h) => h.name === name), `别名 ${alias} → ${name} 必须指向注册表里的手`);
  }

  // task-declared.ts 不直接 import registry（hands 已依赖 task-declared，会成环）；用测试锁住一致。
  assert.deepEqual([...PHONE_ONLY_TOOL_NAMES], [...groupToolNames("phone")]);

  // 哨兵分类用到的只读动作：phone 组取并集，localmcp 取自身只读动作。
  assert.deepEqual([...groupReadOnlyActions("phone")].sort(), [
    "app_usage",
    "apps",
    "calls",
    "device_status",
    "files",
    "list",
    "notification_history",
    "notifications",
    "screen",
    "status",
    "wait",
  ]);
  assert.deepEqual([...readOnlyActionsOf("localmcp")].sort(), ["agents", "result"]);
});

test("演示：新增一只手只加一个注册对象，各派生名单同时出现该名字", () => {
  const demo: HandRegistration = {
    name: "demo_hand",
    kind: "hand",
    summary: "演示手（只用于测试派生）",
    description: "demo",
    parameters: { type: "object", properties: {} },
    readOnlyActions: ["status"],
    aliases: ["演示", "demo_hand"],
    compactable: true,
    execLike: true,
    handOrder: 99,
    registrationOrder: 99,
    createTool: () => ({
      run: (async () => ({ ok: true, code: "ok", text: "ok" })) as unknown as HandToolSpec["run"],
    }),
  };
  const registry: readonly HandRegistration[] = [...HAND_REGISTRY, demo];
  assert.ok(toHandToolNames(registry).includes("demo_hand"));
  assert.ok(toIdentityTracked(registry).has("demo_hand"));
  assert.equal(toCatalogEntry(demo).name, "demo_hand");
  assert.ok(toCompactableTools(registry).includes("demo_hand"));
  assert.equal(toAliasMap(registry).get("演示"), "demo_hand");
  assert.equal(handRegistrations(registry).at(-1)?.name, "demo_hand");
  assert.equal(new Set(registry.map(toToolName)).size, registry.length, "新增后工具名仍唯一");
});
