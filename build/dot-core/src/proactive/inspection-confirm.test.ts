/**
 * 巡检结果里的「要动 / 要确认」事项 → 可点确认卡：
 * 文案（标题/问句/意图）与动作绑定（inspect_act / inspect_confirm）都在大脑，
 * 同来源同事项重复处理幂等复用。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { listApprovals, migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { pickPushEvents } from "../bridge/push.ts";
import {
  createInspectionConfirmCards,
  extractInspectionConfirmItems,
  inspectionConfirmDrafts,
} from "./inspection-confirm.ts";

const TEXT = [
  "巡检结果：",
  "- 要动：把 5.245 推送群移出待办监控",
  "- 【要确认】党支部每周例会是否保留提醒",
  "1. 要确认: 舆情监测是否需要主动提醒",
  "普通说明行不算事项",
  "- 要动：把 5.245 推送群移出待办监控",
].join("\n");

test("提取「要动 / 要确认」事项：去标记、去重、保持顺序，普通行忽略", () => {
  const items = extractInspectionConfirmItems(TEXT);
  assert.deepEqual(
    items.map((i) => [i.kind, i.action, i.text]),
    [
      ["要动", "inspect_act", "把 5.245 推送群移出待办监控"],
      ["要确认", "inspect_confirm", "党支部每周例会是否保留提醒"],
      ["要确认", "inspect_confirm", "舆情监测是否需要主动提醒"],
    ],
  );
});

test("确认卡文案与动作绑定：标题/问句/意图/工作区，标题过长截断", () => {
  const longText = `要确认：${"很长的巡检事项".repeat(20)}`;
  const drafts = inspectionConfirmDrafts({
    sourceTaskId: "task_inspect_1",
    resultText: `${TEXT}\n${longText}`,
    workspace: "D:\\work",
    now: new Date("2026-12-18T10:00:00.000Z"),
  });
  assert.equal(drafts.length, 4);

  const act = drafts[0]!;
  assert.equal(act.kind, "intent");
  assert.equal(act.task_id, null);
  assert.equal(act.title, "巡检要动：把 5.245 推送群移出待办监控");
  const actDetail = act.detail as Record<string, unknown>;
  assert.equal(actDetail["action"], "inspect_act");
  assert.equal(actDetail["item_kind"], "要动");
  assert.equal(actDetail["source_task_id"], "task_inspect_1");
  assert.equal(actDetail["item_text"], "把 5.245 推送群移出待办监控");
  assert.match(String(actDetail["question"]), /巡检发现要动这件事：把 5\.245 推送群移出待办监控。同意我就去办/);
  assert.match(String(actDetail["intent"]), /处理巡检发现的要动手事项/);
  assert.equal(actDetail["workspace"], "D:\\work");

  const confirm = drafts[1]!;
  assert.equal(confirm.title, "巡检要确认：党支部每周例会是否保留提醒");
  const confirmDetail = confirm.detail as Record<string, unknown>;
  assert.equal(confirmDetail["action"], "inspect_confirm");
  assert.equal(confirmDetail["item_kind"], "要确认");
  assert.match(String(confirmDetail["question"]), /巡检发现要确认这件事：党支部每周例会是否保留提醒。确认后我再接着办/);
  assert.match(String(confirmDetail["intent"]), /按巡检确认结果处理事项/);

  for (const d of drafts) {
    assert.match(d.title, /^巡检(要动|要确认)：/);
    assert.ok(d.title.length <= 68, `标题要截断：${d.title}`);
    assert.ok(d.subject_key.startsWith("inspect_confirm:task_inspect_1:"));
  }
  assert.equal(new Set(drafts.map((d) => d.subject_key)).size, 4, "每项一张，key 不重复");
  assert.ok(drafts[3]!.title.endsWith("…"), "过长标题用省略号截断");
});

test("落成审批卡：可点的 pending 确认卡，重复处理幂等复用不重复出卡", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const first = createInspectionConfirmCards(t.db, {
      sourceTaskId: "task_inspect_2",
      resultText: TEXT,
      now: new Date("2026-12-18T10:00:00.000Z"),
    });
    assert.equal(first.created, 3);
    assert.equal(first.reused, 0);
    assert.equal(first.approvals.length, 3);
    assert.ok(first.approvals.every((a) => a.status === "pending" && a.kind === "intent" && a.tier === 4));

    const again = createInspectionConfirmCards(t.db, {
      sourceTaskId: "task_inspect_2",
      resultText: TEXT,
      now: new Date("2026-12-18T10:05:00.000Z"),
    });
    assert.equal(again.created, 0);
    assert.equal(again.reused, 3);
    assert.deepEqual(
      again.approvals.map((a) => a.id),
      first.approvals.map((a) => a.id),
    );

    // 入口拿到的就是既有审批卡推送：带可点卡片与事项标题。
    const pending = listApprovals(t.db).filter((a) => a.status === "pending");
    assert.equal(pending.length, 3);
    const push = pickPushEvents(t.path, new Date("2026-12-18T10:00:00.000Z"));
    for (const a of first.approvals) {
      const event = push.find((e) => e.key === `approval:${a.id}`);
      assert.ok(event, `确认卡要进审批推送：${a.id}`);
      assert.equal(event.kind, "approval");
      assert.ok(event.card !== undefined, "要有可点的卡片");
      assert.match(event.text, /巡检要(动|确认)/);
    }
  } finally {
    t.cleanup();
  }
});
