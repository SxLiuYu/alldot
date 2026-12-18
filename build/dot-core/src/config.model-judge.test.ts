/**
 * src/config.model-judge.test.ts —— 模型审批开关的配置校验。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { defaultConfig, parseConfig } from "./config.ts";

test("approvals.model_judge_enabled：默认关，可以显式打开，类型不对当场报错", () => {
  assert.equal(defaultConfig().approvals.model_judge_enabled, false);
  assert.equal(defaultConfig().approvals.model_judge_model, "deepseek-v4.1-flash");
  assert.equal(parseConfig({ approvals: { model_judge_enabled: true } }).approvals.model_judge_enabled, true);
  // 写了别的键不影响缺省值
  assert.equal(parseConfig({ approvals: { ttl_hours: 48 } }).approvals.model_judge_enabled, false);
  assert.throws(() => parseConfig({ approvals: { model_judge_enabled: "yes" } }), /model_judge_enabled/);
});

test("approvals.model_judge_model：可配非空模型 id，空串/类型不对报错", () => {
  assert.equal(
    parseConfig({ approvals: { model_judge_model: "mimo-v2.6-pro" } }).approvals.model_judge_model,
    "mimo-v2.6-pro",
  );
  assert.throws(() => parseConfig({ approvals: { model_judge_model: "" } }), /model_judge_model/);
  assert.throws(() => parseConfig({ approvals: { model_judge_model: 123 } }), /model_judge_model/);
});
