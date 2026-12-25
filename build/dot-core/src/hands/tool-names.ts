/**
 * src/hands/tool-names.ts —— 手工具名的唯一字面量来源。
 *
 * 每只手的工具名字符串只在这里写一次；手文件、hand-tool.ts、registry.ts 都从这里 import
 * （手文件保留原导出名做兼容）。`dot_recall` 的名字仍在 src/context/recall-tool.ts。
 *
 * RULE-1（check-boundaries.mjs）把本文件与 hands/catalog.ts 一起列为允许定义工具名的位置。
 */

export const PRACTICE_TOOL_NAME = "practice";
export const FILES_TOOL_NAME = "files";
export const EXEC_TOOL_NAME = "exec";
export const BASH_TOOL_NAME = "bash";
export const DESKTOP_TOOL_NAME = "desktop";
export const LOGGED_BROWSER_TOOL_NAME = "logged_browser";
export const CLEAN_BROWSER_TOOL_NAME = "clean_browser";
export const WECHAT_TOOL_NAME = "wechat";
export const WECOM_TOOL_NAME = "wecom";
export const PHONE_TOOL_NAME = "phone";
export const PHONE_TASK_TOOL_NAME = "phone_task";
export const LOCALMCP_TOOL_NAME = "localmcp";
export const TMALL_TOOL_NAME = "tmall";
export const DEVICES_TOOL_NAME = "devices";
export const FEISHU_TOOL_NAME = "feishu";
export const EMAIL_TOOL_NAME = "email";
export const TODO_RULES_TOOL_NAME = "todo_rules";
export const PROACTIVE_TRIGGERS_TOOL_NAME = "proactive_triggers";
export const GOAL_TRACK_TOOL_NAME = "goal_track";

/** 只给直答/目录用的虚拟项（没有 HandSpec 手）。 */
export const PERSONAL_TODO_HAND_NAME = "personal_todo";
export const COMPUTER_TOOL_NAME = "computer";
export const ESP32_TOOL_NAME = "esp32";
export const WEB_TOOL_NAME = "web";
export const WEATHER_TOOL_NAME = "weather";
