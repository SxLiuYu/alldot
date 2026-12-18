/**
 * failure-reason.ts 的测试：失败分类是纯函数、脱敏只留结构化事实与一句人话。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyFailureKind,
  formatFailureReason,
  redactFailureText,
} from "./failure-reason.ts";

test("失败分类：覆盖模型不可用、网关限流、工具被拒、步数用尽、无步骤、被中断、未知", () => {
  assert.equal(
    classifyFailureKind('模型调用失败：模型池回了 404：{"error":{"code":"model_not_found"}}'),
    "model_unavailable",
  );
  assert.equal(
    classifyFailureKind('模型调用失败：模型池回了 429：{"error":{"code":"rate_limit_exceeded"}}'),
    "model_rate_limited",
  );
  assert.equal(classifyFailureKind("模型调用失败：模型池回了 502：bad gateway"), "model_unavailable");
  assert.equal(classifyFailureKind("这一步做不了（denied）：工具被拒"), "tool_rejected");
  assert.equal(classifyFailureKind("到 40 步还没收工"), "step_limit");
  assert.equal(classifyFailureKind("一步都没做（no_steps）"), "no_steps");
  assert.equal(classifyFailureKind("工人（task_abc123）已被调度器取消"), "interrupted");
  assert.equal(classifyFailureKind("工作区不存在"), "unknown");
  assert.equal(classifyFailureKind(""), "unknown");
  assert.equal(classifyFailureKind(null), "unknown");
});

test("脱敏：路径、模型池错误 JSON、环境变量名、内部 id 都清洗掉", () => {
  const raw =
    '模型调用失败：模型池回了 404：{"error":{"code":"model_not_found","message":"模型已在网关中关闭"}}' +
    " 工作区 C:\\Users\\1\\AppData\\Local\\Temp\\dot-abc123\\out.txt" +
    " 环境变量 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE" +
    " 任务 task_e3e051ed66d7227bee47cd6e 步骤 step_task_1";
  const out = redactFailureText(raw);
  assert.equal(out.includes("model_not_found"), false, out);
  assert.equal(out.includes('"error"'), false, out);
  assert.equal(out.includes("C:\\Users"), false, out);
  assert.equal(out.includes("AppData"), false, out);
  assert.equal(out.includes("dot-abc123"), false, out);
  assert.equal(out.includes("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"), false, out);
  assert.equal(out.includes("task_e3e051ed66d7227bee47cd6e"), false, out);
  assert.ok(out.includes("404"), `HTTP 状态码这种事实保留：${out}`);
});

test("脱敏：通用绝对路径替换成占位，不留目录结构", () => {
  assert.equal(redactFailureText("没权限访问 D:/locked/file.txt"), "没权限访问 <路径>");
  assert.equal(redactFailureText("打不开 /home/alice/work/a.txt"), "打不开 <路径>");
  assert.equal(redactFailureText("正常的一句话"), "正常的一句话");
});

test("拼接失败原因：模型池 404/429/502 给结构化分类和一句事实，不带 JSON", () => {
  assert.equal(
    formatFailureReason('模型调用失败：模型池回了 404：{"error":{"code":"model_not_found"}}', "同步日历"),
    "模型不可用：模型池回了 404",
  );
  assert.equal(
    formatFailureReason('模型调用失败：模型池回了 429：{"error":{"code":"rate_limit_exceeded"}}', "同步日历"),
    "模型网关限流：模型池回了 429",
  );
  assert.equal(
    formatFailureReason("模型调用失败：模型池回了 502：bad gateway", "同步日历"),
    "模型不可用：模型池回了 502",
  );
});

test("拼接失败原因：工具被拒、步数用尽、被中断、无步骤都有结构化说法", () => {
  assert.match(
    formatFailureReason("这一步做不了（denied）：工具被拒：权限策略不允许", "写文件"),
    /^工具被拒：/,
  );
  assert.equal(formatFailureReason("到 40 步还没收工", "整理清单"), "步数用尽：到 40 步还没收工");
  const interrupted = formatFailureReason("工人（task_e3e051ed66d7227bee47cd6e）已被调度器取消", "巡检");
  assert.match(interrupted, /^被中断：/);
  assert.equal(interrupted.includes("task_e3e051ed66d7227bee47cd6e"), false, interrupted);
  // 无步骤：保留 settle 现有事实句，原文不重复。
  assert.equal(
    formatFailureReason("整理 5.245 推送群告警口径：一步都没做（no_steps）。建议重派", "整理 5.245 推送群告警口径"),
    "一步都没做（no_steps）。建议重派",
  );
});

test("拼接失败原因：工人确认语和空原因不拿来当原因", () => {
  assert.equal(formatFailureReason("收到。", "ping"), "原因不明");
  assert.equal(formatFailureReason("好，那就不动。", "不是我的活"), "原因不明");
  assert.equal(formatFailureReason("好的，记下了", "提醒我"), "原因不明");
  assert.equal(formatFailureReason(null, "ping"), "原因不明");
  assert.equal(formatFailureReason("   ", "ping"), "原因不明");
  // 只剩任务原文加冒号的旧形状：剥完是空，交给调用方省掉「原因：」行。
  assert.equal(formatFailureReason("只剩原文：", "只剩原文"), "");
});

test("拼接失败原因：未知类失败保留脱敏后的事实句", () => {
  assert.equal(formatFailureReason("工作区不存在", "跑体检"), "工作区不存在");
  assert.equal(formatFailureReason("没权限访问 D:/locked", "打扫目录"), "没权限访问 <路径>");
  assert.equal(formatFailureReason("发邮件给张三失败", "发邮件"), "发邮件给张三失败");
});
