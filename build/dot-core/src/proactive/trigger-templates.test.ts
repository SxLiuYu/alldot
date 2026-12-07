/**
 * trigger-templates.test.ts —— C2 验收：邮件未读触发器模板的形状。
 *
 * 验收口径（04-施工单第 4 节 A9+C2）：
 * - type 是 "email"；
 * - condition.emailBaselined === false（首次运行只记基线，历史未读不派任务）；
 * - taskTemplate 非 "x" 且非空（是能用的真话，不是线上那条测试触发器）；
 * - cooldownSec > 0（触发后进冷却期）。
 * 只验模板对象，不读真邮箱、不写 triggers.json。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { emailUnreadTriggerTemplate, EMAIL_UNREAD_TEMPLATE_DEFAULTS } from "./trigger-templates.ts";

test("邮件未读模板：type=email、首次只记基线、taskTemplate 是真话、有冷却期", () => {
  const t = emailUnreadTriggerTemplate();

  assert.equal(t.type, "email");
  assert.equal(t.enabled, true);
  assert.equal(t.condition.emailBaselined, false, "首次运行只记基线，不能把历史未读全派成任务");
  assert.deepEqual(t.condition.seenUids, []);
  assert.notEqual(t.taskTemplate, "x", "不能是线上那条测试触发器的 taskTemplate");
  assert.equal(typeof t.taskTemplate, "string");
  assert.ok(t.taskTemplate.trim().length > 0, "taskTemplate 不能是空串");
  assert.ok(t.taskTemplate.includes("{{"), "任务模板要带 {{}} 插值占位符");
  assert.ok(t.cooldownSec > 0, "cooldownSec 必须 > 0，否则每轮重复派");
});

test("邮件未读模板：可覆盖 name/folder/cooldownSec/taskTemplate，缺省值可用", () => {
  const t = emailUnreadTriggerTemplate({
    name: "工作邮箱",
    folder: "工作/重要",
    cooldownSec: 60,
    taskTemplate: "新邮件 {{subject}}，请摘要。",
  });

  assert.equal(t.name, "工作邮箱");
  assert.equal(t.condition.folder, "工作/重要");
  assert.equal(t.cooldownSec, 60);
  assert.equal(t.taskTemplate, "新邮件 {{subject}}，请摘要。");
  // 覆盖不影响基线口径
  assert.equal(t.condition.emailBaselined, false);
  assert.deepEqual(t.condition.seenUids, []);

  const def = emailUnreadTriggerTemplate();
  assert.equal(def.name, EMAIL_UNREAD_TEMPLATE_DEFAULTS.name);
  assert.equal(def.condition.folder, EMAIL_UNREAD_TEMPLATE_DEFAULTS.folder);
  assert.equal(def.cooldownSec, EMAIL_UNREAD_TEMPLATE_DEFAULTS.cooldownSec);
});
