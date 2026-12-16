import test from "node:test";
import assert from "node:assert/strict";

import { ModelPoolError } from "./local-worker.ts";
import {
  TOOL_RESULT_MODEL_MAX_CHARS,
  clipToolResultForModel,
  isRetryableModelError,
} from "./local-worker.ts";
import {
  DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS,
  MICROCOMPACT_COMPACTABLE_TOOLS,
} from "../context/autocompact.ts";

test("工具结果进模型上限 6000 字：短的不动，长的截断并给 dot_recall 提示", () => {
  assert.equal(TOOL_RESULT_MODEL_MAX_CHARS, 6000);
  assert.equal(clipToolResultForModel("短结果"), "短结果");
  const long = "甲".repeat(9000);
  const out = clipToolResultForModel(long);
  assert.ok(out.length < long.length, "长结果必须变小");
  assert.ok(out.startsWith("甲".repeat(6000)), "前 6000 字原样保留");
  assert.ok(out.includes("dot_recall"), "要提示怎么取完整内容");
  assert.ok(!out.includes("甲".repeat(6001)), "超过上限的正文不重复注入");
  // 完整原文不在模型结果里时，产物仍在账本：这里只验证函数不改入参。
  assert.equal(long.length, 9000);
});

test("模型池重试：超时/断网/429/502/503/504 可重试，400/401 不重试", () => {
  assert.equal(isRetryableModelError(new ModelPoolError("timeout", "t")), true);
  assert.equal(isRetryableModelError(new ModelPoolError("unreachable", "u")), true);
  for (const status of [429, 502, 503, 504]) {
    assert.equal(isRetryableModelError(new ModelPoolError("http", `x ${status}`, status)), true, String(status));
  }
  for (const status of [400, 401, 403, 404]) {
    assert.equal(isRetryableModelError(new ModelPoolError("http", `x ${status}`, status)), false, String(status));
  }
  assert.equal(isRetryableModelError(new Error("普通错误")), false);
});

test("microcompact：bash 也进可清理工具表；默认保留最近 5 组（不改基线）", () => {
  assert.ok((MICROCOMPACT_COMPACTABLE_TOOLS as readonly string[]).includes("bash"));
  assert.equal(DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS, 5);
});
