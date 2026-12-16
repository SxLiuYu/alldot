/**
 * src/task-declared.test.ts —— 任务声明里两个调度开关（2026-12-16 优化）的单元测试。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { declaredAllowedTools, declaredAuxCalls, declaredWorkspaceOfTask, parseTaskDeclared } from "./task-declared.ts";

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
