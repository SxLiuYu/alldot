/**
 * src/task-declared.test.ts —— 任务声明里两个调度开关（2026-12-16 优化）的单元测试。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  declaredAllowedTools,
  declaredAuxCalls,
  declaredWorkspaceOfTask,
  isPhoneFocusedTask,
  parseTaskDeclared,
} from "./task-declared.ts";

test("parseTaskDeclared：正常/坏 JSON/缺省都稳妥", () => {
  assert.deepEqual(parseTaskDeclared({ declared_json: '{"proactive":true}' }), { proactive: true });
  assert.deepEqual(parseTaskDeclared({ declared_json: "not json" }), {});
  assert.deepEqual(parseTaskDeclared({ declared_json: null }), {});
  assert.deepEqual(parseTaskDeclared({}), {});
  assert.deepEqual(parseTaskDeclared({ declared_json: "[]" }), {});
});

test("declaredAllowedTools：未声明/空数组 = 不限制；写了就按列表", () => {
  assert.equal(declaredAllowedTools({ declared_json: "{}" }), null);
  assert.equal(declaredAllowedTools({ declared_json: JSON.stringify({ allowed_tools: [] }) }), null);
  assert.equal(declaredAllowedTools({}), null);
  assert.deepEqual(
    declaredAllowedTools({ declared_json: JSON.stringify({ allowed_tools: [" wecom ", "email", 3, ""] }) }),
    ["wecom", "email"],
  );
  assert.equal(declaredAllowedTools({ declared_json: JSON.stringify({ allowed_tools: ["", "  "] }) }), null);
});

test("declaredAllowedTools：手机定向任务自动只留 phone/phone_task；显式声明优先；跨服务不收窄（2026-12-17）", () => {
  assert.equal(isPhoneFocusedTask({ intent: "帮我把手机上的设置打开" }), true);
  assert.equal(isPhoneFocusedTask({ intent: "用 phone_task 的 run 动作打开设置" }), true);
  assert.equal(isPhoneFocusedTask({ intent: "看看手机状态" }), true);
  assert.equal(isPhoneFocusedTask({ intent: "把手机截图发飞书" }), false);
  assert.equal(isPhoneFocusedTask({ intent: "把手机照片传到电脑" }), false);
  assert.equal(isPhoneFocusedTask({ intent: "帮我打开微信" }), false);
  assert.equal(isPhoneFocusedTask({ intent: "手机上有点卡" }), false);
  assert.equal(isPhoneFocusedTask({}), false);

  assert.deepEqual(declaredAllowedTools({ intent: "帮我把手机上的设置打开" }), ["phone", "phone_task"]);
  assert.deepEqual(
    declaredAllowedTools({
      intent: "帮我把手机上的设置打开",
      declared_json: JSON.stringify({ allowed_tools: ["files"] }),
    }),
    ["files"],
    "显式声明优先",
  );
  assert.equal(declaredAllowedTools({ intent: "帮我把手机上的设置打开", declared_json: JSON.stringify({ allowed_tools: [] }) }), null);
  assert.equal(
    declaredAllowedTools({ intent: "帮我把手机上的设置打开", declared_json: JSON.stringify({ allowed_tools: "phone_task" }) }),
    null,
    "allowed_tools 不是数组时维持旧语义：不限制，不自动收窄",
  );
  assert.equal(declaredAllowedTools({ intent: "把手机截图发飞书" }), null, "点名飞书时不收窄");
});

test("declaredAuxCalls：默认 true，只有显式 false 才关", () => {
  assert.equal(declaredAuxCalls({ declared_json: "{}" }), true);
  assert.equal(declaredAuxCalls({ declared_json: null }), true);
  assert.equal(declaredAuxCalls({ declared_json: JSON.stringify({ aux_calls: true }) }), true);
  assert.equal(declaredAuxCalls({ declared_json: JSON.stringify({ aux_calls: "false" }) }), true);
  assert.equal(declaredAuxCalls({ declared_json: JSON.stringify({ aux_calls: false }) }), false);
});

test("declaredWorkspaceOfTask：workspace/root/workdir/dir/paths 都认（2026-12-16 评估整改）", () => {
  const at = (decl: Record<string, unknown>) => declaredWorkspaceOfTask({ declared_json: JSON.stringify(decl) });
  assert.equal(at({ workspace: " C:/a " }), "C:/a");
  assert.equal(at({ root: "C:/b" }), "C:/b");
  assert.equal(at({ workdir: "C:/c" }), "C:/c");
  assert.equal(at({ dir: "C:/d" }), "C:/d");
  assert.equal(at({ paths: ["", "C:/e"] }), "C:/e");
  assert.equal(at({ proactive: true }), null);
  assert.equal(declaredWorkspaceOfTask({ declared_json: "not json" }), null);
});
