/**
 * src/agenda/dedupe.test.ts —— 日程查重标记（改名 charlie 后兼容旧 alldot: 标记）。
 *
 * 钉住：新标记写 charlie:；查重同时认历史事件里的旧 alldot: 标记，旧日程不重复建。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createDescription,
  eventIdOf,
  findExistingEvent,
  findExistingEventByMarks,
  legacyProposalMarker,
  legacySourceMarker,
  proposalMarker,
  sourceMarker,
  sourceOnlyHint,
} from "./dedupe.ts";

test("dedupe：新标记用 charlie: 前缀", () => {
  assert.equal(sourceMarker("sev_1"), "charlie:source=sev_1");
  assert.equal(proposalMarker("p_1"), "charlie:proposal=p_1");
  assert.equal(legacySourceMarker("sev_1"), "alldot:source=sev_1");
  assert.equal(legacyProposalMarker("p_1"), "alldot:proposal=p_1");
});

test("dedupe：createDescription 剔除新旧双标记后只追加新标记", () => {
  const base = [
    "正文说明",
    "alldot:source=sev_old",
    "alldot:proposal=p_old",
    "charlie:source=sev_prev",
    "charlie:proposal=p_prev",
  ].join("\n");
  const description = createDescription(base, "sev_1", "p_1");
  assert.equal(description, ["正文说明", "charlie:source=sev_1", "charlie:proposal=p_1"].join("\n"));
});

test("dedupe：findExistingEvent 同时命中新/旧 proposal 标记", () => {
  const fresh = [{ event_id: "ev_new", description: `charlie:source=sev_1\ncharlie:proposal=p_1` }];
  const legacy = [{ event_id: "ev_old", description: `来源事件：sev_1\n原文依据：x\nalldot:source=sev_1\nalldot:proposal=p_1` }];
  assert.equal(eventIdOf(findExistingEvent(fresh, "sev_1", "p_1")), "ev_new");
  assert.equal(eventIdOf(findExistingEvent(legacy, "sev_1", "p_1")), "ev_old");
  assert.equal(eventIdOf(findExistingEventByMarks(legacy, "sev_1", "p_1")), "ev_old");
  // 旧 source-only 不算命中
  assert.equal(findExistingEvent([{ event_id: "ev_s", description: "alldot:source=sev_1" }], "sev_1", "p_1"), null);
  // proposal id 不同不误命中
  assert.equal(findExistingEvent(legacy, "sev_1", "p_2"), null);
});

test("dedupe：sourceOnlyHint 认新旧 source 标记，并排除新旧 proposal 标记", () => {
  const legacyOnly = [{ event_id: "ev_old", description: "alldot:source=sev_1" }];
  assert.match(sourceOnlyHint(legacyOnly, "sev_1") ?? "", /ev_old/);
  const freshOnly = [{ event_id: "ev_new", description: "charlie:source=sev_1" }];
  assert.match(sourceOnlyHint(freshOnly, "sev_1") ?? "", /ev_new/);
  const withProposal = [
    { event_id: "ev_a", description: "alldot:source=sev_1\nalldot:proposal=p_1" },
    { event_id: "ev_b", description: "charlie:source=sev_1\ncharlie:proposal=p_1" },
  ];
  assert.equal(sourceOnlyHint(withProposal, "sev_1"), null);
});
