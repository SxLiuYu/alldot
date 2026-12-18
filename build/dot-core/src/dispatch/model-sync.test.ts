/**
 * model-sync.test.ts —— 模型池换档同步纯函数。
 *
 * 只测行为：换掉一个模型时，工人三档、审批员、余额探针里引用它的地方都跟着换；
 * 换不了（替换模型不在清单里、没有可用回退、别处还引用清单外的模型）就显式报错，不改一半。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_MODEL } from "./profile-models.ts";
import {
  extractConfigModelRefs,
  staleModelReferences,
  syncModelReferences,
  type ModelRefs,
} from "./model-sync.ts";

test("switchModel：工人三档 + 审批员 + 对象形探针里引用旧模型的都换成新模型", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "old-model", balanced: "new-model", strong: "old-model" },
    approver: "old-model",
    probe: { cheap: "old-model", balanced: "new-model", strong: "old-model" },
  };
  const r = syncModelReferences(refs, {
    from: "old-model",
    to: "new-model",
    availableIds: ["new-model", "other-model"],
  });
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.deepEqual(r.refs.tiers, { cheap: "new-model", balanced: "new-model", strong: "new-model" });
  assert.equal(r.refs.approver, "new-model");
  assert.deepEqual(r.refs.probe, { cheap: "new-model", balanced: "new-model", strong: "new-model" });
  assert.deepEqual([...r.changed].sort(), [
    "approvals.model_judge_model",
    "keepalive.balance_probe.models.cheap",
    "keepalive.balance_probe.models.strong",
    "tiers.cheap",
    "tiers.strong",
  ]);
  // 纯函数：入参没被改掉
  assert.equal(refs.tiers.cheap, "old-model");
  assert.equal((refs.probe as Record<string, string>).cheap, "old-model");
});

test("switchModel：数组形探针里的旧模型也被换掉", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "new-model", balanced: "new-model", strong: "new-model" },
    approver: "new-model",
    probe: ["old-model", "new-model"],
  };
  const r = syncModelReferences(refs, {
    from: "old-model",
    to: "new-model",
    availableIds: ["new-model"],
  });
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.deepEqual(r.refs.probe, ["new-model", "new-model"]);
  assert.ok(r.changed.includes("keepalive.balance_probe.models[0]"));
});

test("switchModel：替换模型不在可用清单里 → 显式报错且不改任何引用", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "old-model", balanced: "old-model", strong: "old-model" },
    approver: "old-model",
    probe: { cheap: "old-model" },
  };
  const r = syncModelReferences(refs, {
    from: "old-model",
    to: "closed-model",
    availableIds: ["only-model"],
  });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes("closed-model") && e.includes("不在可用清单")));
  assert.deepEqual(r.refs, refs);
  assert.deepEqual(r.changed, []);
});

test("switchModel：不给 to 时自动选清单内可用回退；清单只剩旧模型则显式报错", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "old-model", balanced: "old-model", strong: "old-model" },
    approver: "old-model",
    probe: { strong: "old-model" },
  };
  const chosen = syncModelReferences(refs, {
    from: "old-model",
    availableIds: ["aaa-model", DEFAULT_MODEL],
  });
  assert.equal(chosen.ok, true, chosen.errors.join("；"));
  assert.equal(chosen.replacement, DEFAULT_MODEL, "优先用出厂默认模型做回退");
  assert.equal(chosen.refs.tiers.cheap, DEFAULT_MODEL);
  assert.equal(chosen.refs.approver, DEFAULT_MODEL);
  assert.deepEqual(chosen.refs.probe, { strong: DEFAULT_MODEL });

  const none = syncModelReferences(refs, { from: "old-model", availableIds: ["old-model"] });
  assert.equal(none.ok, false);
  assert.ok(none.errors.some((e) => e.includes("没有可用的替换模型")));
});

test("switchModel：别处还引用清单外模型时显式报错并列出位置", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "old-model", balanced: "new-model", strong: "new-model" },
    approver: "new-model",
    probe: { strong: "dead-model" },
  };
  const r = syncModelReferences(refs, {
    from: "old-model",
    to: "new-model",
    availableIds: ["new-model"],
  });
  assert.equal(r.ok, false);
  assert.ok(
    r.errors.some((e) => e.includes("keepalive.balance_probe.models.strong") && e.includes("dead-model")),
    r.errors.join("；"),
  );
  assert.equal(r.refs.tiers.cheap, "old-model", "报错时不落一半改动");
});

test("staleModelReferences 列出所有不在清单里的引用；extractConfigModelRefs 读两种探针形状", () => {
  const refs: ModelRefs = {
    tiers: { cheap: "a", strong: "dead" },
    approver: "dead2",
    probe: { cheap: "dead3" },
  };
  const stale = staleModelReferences(refs, ["a"]);
  assert.deepEqual(
    stale.map((s) => `${s.place}=${s.model}`).sort(),
    [
      "approvals.model_judge_model=dead2",
      "keepalive.balance_probe.models.cheap=dead3",
      "tiers.strong=dead",
    ],
  );

  const obj = extractConfigModelRefs({
    approvals: { model_judge_model: "m1" },
    keepalive: { balance_probe: { models: { cheap: "m2", strong: "m3" } } },
  });
  assert.equal(obj.approver, "m1");
  assert.deepEqual(obj.probe, { cheap: "m2", strong: "m3" });

  const arr = extractConfigModelRefs({
    keepalive: { balance_probe: { models: ["m2", "m3"] } },
  });
  assert.equal(arr.approver, null);
  assert.deepEqual(arr.probe, ["m2", "m3"]);

  const empty = extractConfigModelRefs(null);
  assert.equal(empty.approver, null);
  assert.equal(empty.probe, null);
});
