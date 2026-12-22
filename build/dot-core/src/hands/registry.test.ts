/**
 * src/hands/registry.test.ts —— 手注册表（候选③-1/③-2）派生一致性。
 *
 * 钉住：
 * - HAND_REGISTRY 23 项（17 只手 + 6 虚拟/直答项），工具名唯一；
 * - DOT_HAND_TOOL_NAMES / IDENTITY_TRACKED_TOOLS / HAND_CATALOG 全部由它派生且与现状快照一致；
 * - 元数据（compactable/execLike/gateTool/aliases）从注册对象稳定可取。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DOT_HAND_TOOL_NAMES as REGISTRY_DOT_NAMES,
  HAND_REGISTRY,
  handRegistrations,
  toCatalogEntry,
  toHandToolNames,
  toIdentityTracked,
  toToolName,
  type HandRegistration,
} from "./registry.ts";
import { DOT_HAND_TOOL_NAMES } from "./hand.ts";
import { IDENTITY_TRACKED_TOOLS } from "./index.ts";
import { HAND_CATALOG, listReplyTools } from "./catalog.ts";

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
];

test("HAND_REGISTRY：23 项（17 手 + 6 虚拟/直答），工具名唯一", () => {
  assert.equal(HAND_REGISTRY.length, 23);
  assert.equal(HAND_REGISTRY.filter((h) => h.kind === "hand").length, 17);
  assert.equal(HAND_REGISTRY.filter((h) => h.kind === "reply-only").length, 6);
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
  ]);

  assert.equal(IDENTITY_TRACKED_TOOLS.size, 18, "17 只手 + dot_recall");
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
