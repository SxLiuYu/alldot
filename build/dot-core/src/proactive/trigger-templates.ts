/**
 * src/proactive/trigger-templates.ts —— 主动值班 C2：预置触发器模板。
 *
 * 只导出模板对象，不写 ~/.allbot/dot/triggers.json、不碰 config.json：
 * 真正启用要用户批准改线上配置（见 04-施工单第 4 节 A9+C2）。
 *
 * 邮件未读 → 建任务。形状照 proactive/index.ts 的 Trigger 接口：
 * - condition.emailBaselined=false：首次运行只记基线（index.ts:410-413 的口径），
 *   开了之后不会把历史未读全派成任务；
 * - taskTemplate 是真话（含 {{}} 插值），不是线上那条测试用的 "x"；
 * - cooldownSec > 0：触发后进冷却期，不每轮重复派。
 */

import type { Trigger } from "./index.ts";

/** 邮件触发器模板（ProactiveMonitor.add 直接吃的形状）。 */
export type EmailUnreadTriggerTemplate = Omit<Trigger, "id" | "created_at">;

export interface EmailUnreadTemplateOptions {
  /** 触发器名称。 */
  name?: string;
  /** 监控的文件夹。 */
  folder?: string;
  /** 冷却期（秒）。 */
  cooldownSec?: number;
  /** 任务模板（支持 {{uid}}/{{subject}}/{{from}}/{{body}} 插值）。 */
  taskTemplate?: string;
}

export const EMAIL_UNREAD_TEMPLATE_DEFAULTS = {
  name: "邮件未读监控",
  folder: "INBOX",
  cooldownSec: 300,
  taskTemplate:
    "处理新邮件 {{uid}}：主题「{{subject}}」，来自 {{from}}。读一下正文，需要回复或要动手的事按账本流程做，并把结论告诉我。",
} as const;

/**
 * 造一条「邮件未读 → 建任务」的触发器模板。
 * 不带 id/created_at：交给 ProactiveMonitor.add() 生成，方便直接用。
 */
export function emailUnreadTriggerTemplate(
  options: EmailUnreadTemplateOptions = {},
): EmailUnreadTriggerTemplate {
  return {
    name: options.name ?? EMAIL_UNREAD_TEMPLATE_DEFAULTS.name,
    type: "email",
    enabled: true,
    condition: {
      folder: options.folder ?? EMAIL_UNREAD_TEMPLATE_DEFAULTS.folder,
      // 首次运行只记基线：历史未读不派成任务。
      emailBaselined: false,
      seenUids: [],
    },
    taskTemplate: options.taskTemplate ?? EMAIL_UNREAD_TEMPLATE_DEFAULTS.taskTemplate,
    cooldownSec: options.cooldownSec ?? EMAIL_UNREAD_TEMPLATE_DEFAULTS.cooldownSec,
  };
}
