/**
 * message-format.ts 的子任务累计汇总（rollup）文案测试：纯函数，直接喂行数据。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { formatChildrenRollup, type ChildrenRollupRow } from "./message-format.ts";

const parentId = "task_1234567890abcdef";

function row(over: Partial<ChildrenRollupRow> & { id: string; state: string }): ChildrenRollupRow {
  return { parent_id: parentId, intent: "子任务", ...over };
}

test("formatChildrenRollup：固定四段、累计抬头、完成计数按全部子任务算", () => {
  const text = formatChildrenRollup([
    row({ id: "c1", state: "done", intent: "查接口", conclusion: "接口在 src/a.ts\n第二行不显示" }),
    row({ id: "c2", state: "failed", intent: "写报告", state_reason: "磁盘满" }),
    row({ id: "c3", state: "awaiting_approval", intent: "删临时目录" }),
    row({ id: "c4", state: "running", intent: "跑测试" }),
    row({ id: "c5", state: "queued", intent: "排队等位" }),
  ]);
  const lines = text.split("\n");
  assert.equal(lines[0], "【累计】父任务 12345678 子任务汇总（完成 1/5）");
  for (const section of ["已完成：", "未完成：", "需要你决定：", "下一步："]) {
    assert.ok(text.includes(section), `缺少固定段 ${section}：\n${text}`);
  }
  assert.match(text, /已完成：\n· 查接口：接口在 src\/a\.ts\n/);
  assert.match(text, /未完成：\n· 写报告：磁盘满\n/);
  assert.match(text, /需要你决定：\n· 删临时目录：等你审批\n/);
  assert.match(text, /下一步：\n· 还有 2 个没跑完：跑测试（进行中）、排队等位（排队中）/);
  assert.equal(text.includes("第二行不显示"), false, "结论只取首行");
});

test("formatChildrenRollup：failed/cancelled 全部列进未完成，不丢项；空段写无", () => {
  const rows: ChildrenRollupRow[] = [];
  for (let i = 0; i < 6; i++) {
    rows.push(row({ id: `f${i}`, state: "failed", intent: `失败任务 ${i}`, state_reason: `原因 ${i}` }));
  }
  rows.push(row({ id: "x1", state: "cancelled", intent: "被取消任务" }));
  const text = formatChildrenRollup(rows);
  assert.match(text, /子任务汇总（完成 0\/7）/);
  for (let i = 0; i < 6; i++) {
    assert.match(text, new RegExp(`· 失败任务 ${i}：原因 ${i}`), `失败项 ${i} 不能丢`);
  }
  assert.match(text, /· 被取消任务：已取消/);
  assert.equal(text.includes("已完成：\n· 无"), true);
  assert.equal(text.includes("下一步：\n· 有 7 个没做成，可以重派"), true);
});

test("formatChildrenRollup：paused / blocked_on_json 归需要你决定；queued/running 不混进终态", () => {
  const text = formatChildrenRollup([
    row({
      id: "p1",
      state: "paused",
      intent: "等确认目录",
      state_reason: "等你确认目标文件夹",
    }),
    row({
      id: "b1",
      state: "running",
      intent: "卡住的活",
      blocked_on_json: JSON.stringify({ type: "human", reason: "需要你选方案" }),
    }),
    row({ id: "q1", state: "queued", intent: "排队中" }),
    row({ id: "d1", state: "done", intent: "全做完" }),
  ]);
  assert.match(text, /需要你决定：\n· 等确认目录：停住了（等你确认目标文件夹）\n· 卡住的活：卡住了（需要你选方案）\n/);
  assert.match(text, /下一步：\n· 还有 1 个没跑完：排队中（排队中）\n· 有 2 个等你决定\/审批/);
  assert.equal(text.includes("未完成：\n· 无"), true, "排队/待决定不算未完成");
  assert.equal(text.includes("全部完成，无需操作"), false);
});

test("formatChildrenRollup：全部完成时下一步说无需操作；空输入返回空串", () => {
  const text = formatChildrenRollup([row({ id: "d1", state: "done", intent: "收尾" })]);
  assert.match(text, /子任务汇总（完成 1\/1）/);
  assert.match(text, /下一步：\n· 全部完成，无需操作/);
  assert.equal(formatChildrenRollup([]), "");
});
