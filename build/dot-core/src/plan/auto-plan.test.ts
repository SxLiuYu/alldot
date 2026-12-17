/**
 * src/plan/auto-plan.test.ts —— 自动拆里程碑的测试。
 *
 * 覆盖：已有计划跳过、模型回 JSON 的解析容错（围栏/杂文本/数量校验）、
 * 正常拆解落库、模型调用失败的异常处理。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { migrate, listMilestones, listPlans } from "../ledger/index.ts";
import { autoPlan, isSimpleReadonlyQuery } from "./auto-plan.ts";
import { makeTempDb, createTask } from "../ledger/test-helpers.ts";

function fixture() {
  const t = makeTempDb();
  migrate(t.db);
  return { db: t.db, cleanup: t.cleanup };
}

test("autoPlan：已有计划就跳过", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    // 先建一个计划
    f.db.prepare("INSERT INTO plans (id, task_id, version, milestone_id, content_json, why, created_at) VALUES ('p1', ?, 1, NULL, '{}', 'test', datetime('now'))").run(taskId);
    const result = await autoPlan(f.db, taskId, async () => '[{"title":"a","done_when":"b"}]');
    assert.equal(result.ok, false);
    assert.match(result.reason, /已有计划/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：任务不存在", async () => {
  const f = fixture();
  try {
    const result = await autoPlan(f.db, "no-such-task", async () => "[]");
    assert.equal(result.ok, false);
    assert.match(result.reason, /不存在/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：任务没有描述", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "" });
    const result = await autoPlan(f.db, taskId, async () => "[]");
    assert.equal(result.ok, false);
    assert.match(result.reason, /没有描述/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：正常 JSON 解析并建里程碑", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "在桌面建一个文件夹" });
    const model = async () =>
      JSON.stringify([
        { title: "确认桌面路径", done_when: "桌面路径存在" },
        { title: "建文件夹", done_when: "文件夹已创建" },
        { title: "验证", done_when: "文件夹可写" },
      ]);
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true);
    assert.equal(result.milestones.length, 3);

    const ms = listMilestones(f.db, taskId);
    assert.equal(ms.length, 3);
    assert.equal(ms[0]?.state, "active");
    assert.equal(ms[1]?.state, "pending");

    // 应该有 plan 行
    const plans = listPlans(f.db, taskId);
    assert.equal(plans.length, 1);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：容忍 ``` 围栏", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () =>
      "```json\n" +
      JSON.stringify([
        { title: "a", done_when: "done a" },
        { title: "b", done_when: "done b" },
      ]) +
      "\n```";
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true);
    assert.equal(result.milestones.length, 2);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：容忍 JSON 前后的杂文本", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () =>
      '好的，我来拆解：\n[{"title":"x","done_when":"y"},{"title":"z","done_when":"w"}]\n希望有帮助！';
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true);
    assert.equal(result.milestones.length, 2);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：模型回 0 个（空数组或全部缺 title）仍判失败且不建里程碑（D3 下限改 <1）", async () => {
  const f = fixture();
  try {
    for (const model of [
      async () => JSON.stringify([]),
      async () => JSON.stringify([{ title: "" }, { title: "  " }, {}]),
    ]) {
      const taskId = createTask(f.db, { intent: "做个东西" });
      const result = await autoPlan(f.db, taskId, model);
      assert.equal(result.ok, false);
      assert.match(result.reason, /太少|不对/);
      assert.equal(listMilestones(f.db, taskId).length, 0, "0 个不建里程碑");
    }
  } finally {
    f.cleanup();
  }
});

test("autoPlan：模型回 1 个被接受并建 1 个里程碑（D3 下限 <1）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () => JSON.stringify([{ title: "only one", done_when: "done" }]);
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 1);
    const ms = listMilestones(f.db, taskId);
    assert.equal(ms.length, 1, "账本里真的建了 1 个");
    assert.equal(ms[0]?.title, "only one");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：模型回非法 JSON", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () => "这根本不是 JSON";
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, false);
    assert.match(result.reason, /不是合法 JSON/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：模型调用失败", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async (): Promise<string> => {
      throw new Error("网络断了");
    };
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, false);
    assert.match(result.reason, /模型调用失败/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：缺 done_when 的条目被过滤", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () =>
      JSON.stringify([
        { title: "a", done_when: "done a" },
        { title: "b" }, // 缺 done_when
        { title: "c", done_when: "done c" },
      ]);
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true);
    assert.equal(result.milestones.length, 2); // b 被过滤掉
  } finally {
    f.cleanup();
  }
});

test("autoPlan：超过上限被截到 3，被丢弃项进最后一项 done_when（D3 2026-12-12）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () =>
      JSON.stringify(
        Array.from({ length: 7 }, (_, i) => ({ title: `t${i}`, done_when: `d${i}` })),
      );
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 3, "默认上限 3");
    assert.match(result.reason, /截断/, "reason 要写明截断，不能静默丢尾部阶段");
    const ms = listMilestones(f.db, taskId);
    assert.equal(ms.length, 3, "账本里也只建 3 个");
    const lastDoneWhen = ms[ms.length - 1]?.done_when ?? "";
    for (const dropped of ["t3", "t4", "t5", "t6"]) {
      assert.ok(lastDoneWhen.includes(dropped), `被丢弃的 ${dropped} 应出现在最后一项 done_when：${lastDoneWhen}`);
    }
  } finally {
    f.cleanup();
  }
});

test("L4：截断时被砍掉的阶段保留 title+done_when 作为后续验收清单（不只搬标题）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "明确四个阶段的交付任务：步骤：一、二、三、四" });
    const model = async () =>
      JSON.stringify([
        { title: "阶段1", done_when: "验收条件1" },
        { title: "阶段2", done_when: "验收条件2" },
        { title: "阶段3", done_when: "验收条件3" },
        { title: "阶段4", done_when: "独有回滚验证必须通过" },
      ]);
    const result = await autoPlan(f.db, taskId, model);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 3);
    const lastDoneWhen = result.milestones.at(-1)?.done_when ?? "";
    assert.ok(lastDoneWhen.includes("阶段4"), `被砍阶段标题要保留：${lastDoneWhen}`);
    assert.ok(lastDoneWhen.includes("独有回滚验证必须通过"), `被砍阶段的验收条件不能丢：${lastDoneWhen}`);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：漏判的只读查询（G1 没认出）模型回 3 个 → 最多 3 个，不是 1 个（D3 如实承认不闭合）", async () => {
  const f = fixture();
  try {
    // 「确认…原因」不在 G1 的查询信号表里，判定漏掉 → 走模型；模型回 3 个就照收（上限 3）。
    const taskId = createTask(f.db, { intent: "帮我确认下 CI 日志里那几条失败的原因" });
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"a 完成"},{"title":"b","done_when":"b 完成"},{"title":"c","done_when":"c 完成"}]';
    });
    assert.equal(planCalled, true, "漏判的只读查询仍会问模型");
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 3, "上限是 3：漏判场景只能收敛到 3，不是 1");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：契约只有一件文件交付物 → 不拆，按契约建 1 个里程碑（2026-11-30）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "写一份说明文档" });
    // test-helpers 的 declared_json 是固定的，这里补上契约
    f.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(
      JSON.stringify({
        workspace: "/tmp/ws",
        contract: {
          version: 1,
          goal: "写说明",
          constraints: [],
          deliverables: [
            { id: "d1", description: "说明文档", type: "file", path: "docs/说明.md", done_when: "文件存在且内容完整" },
          ],
        },
      }),
      taskId,
    );
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"},{"title":"e","done_when":"f"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, false, "单交付物不该再去问模型拆解");
    assert.equal(result.milestones.length, 1, "只建 1 个里程碑");
    assert.match(result.milestones[0]!.title, /docs\/说明\.md/, "里程碑标题用契约里的路径");
    assert.equal(listMilestones(f.db, taskId).length, 1, "账本里真的建了 1 个");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：无契约任务照旧交给模型拆 3-5 个", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "整理桌面文件并按月份归档" });
    const result = await autoPlan(f.db, taskId, async () =>
      '[{"title":"a","done_when":"a 完成"},{"title":"b","done_when":"b 完成"},{"title":"c","done_when":"c 完成"}]',
    );
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 3, "没契约时照旧让模型拆");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：只读一句话任务只建 1 个里程碑、不问模型（G1 2026-12-09）", async () => {
  const f = fixture();
  try {
    // 12-08 真账本原句（task_8281a8590，当时被拆 4 个里程碑）
    const taskId = createTask(f.db, {
      intent: "读 C:/Users/user/Documents/研究/dot/package.json 的第一行，只回复那一行内容，不要改任何文件。",
    });
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"},{"title":"e","done_when":"f"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, false, "只读一句话不该再问模型拆解");
    assert.equal(result.milestones.length, 1, "只允许 1 个里程碑");
    assert.equal(listMilestones(f.db, taskId).length, 1, "账本里真的建了 1 个");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：简单查询问句也只建 1 个里程碑（G1）", async () => {
  const f = fixture();
  try {
    // 12-08 真账本句式（task_ba9b42fc，当时被拆 4 个里程碑）
    const taskId = createTask(f.db, {
      intent: "用 exec 的 ls 列出工作区根目录第一层，只回一行字：一共有几个文件夹。不要列文件名，不要改任何文件，不要发消息。",
    });
    const result = await autoPlan(f.db, taskId, async () =>
      '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"}]',
    );
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 1);
    assert.match(result.reason, /只读问答\/简单查询/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：多交付物任务照旧拆多个（G1 不拦）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "写 docs/a.md 和 docs/b.md 两份文档" });
    f.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(
      JSON.stringify({
        workspace: "/tmp/ws",
        contract: {
          version: 1,
          goal: "两份文档",
          constraints: [],
          deliverables: [
            { id: "d1", description: "a 文档", type: "file", path: "docs/a.md", done_when: "a 写完" },
            { id: "d2", description: "b 文档", type: "file", path: "docs/b.md", done_when: "b 写完" },
          ],
        },
      }),
      taskId,
    );
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"},{"title":"e","done_when":"f"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, true, "多交付物照旧交给模型拆");
    assert.equal(result.milestones.length, 3);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：只读但显式多阶段仍允许拆（G1）", async () => {
  const f = fixture();
  try {
    // 12-08 真账本句式（task_165edbd6，①②③ 分步体检，当时拆 4-5 个是合理的）
    const taskId = createTask(f.db, {
      intent: "每日体检（自动触发，只做只读检查）：①用 ls -1t 列出最新 5 个文件名，报出最新那个文件里的日期；②用 ls -la 报出目录大小。",
    });
    const result = await autoPlan(f.db, taskId, async () =>
      '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"}]',
    );
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 2, "明确多阶段照旧拆");
  } finally {
    f.cleanup();
  }
});

test("autoPlan：单交付物契约（非文件）也只建 1 个里程碑（G1 扩到 text/step/check）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "回答这个问题" });
    f.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(
      JSON.stringify({
        workspace: "/tmp/ws",
        contract: {
          version: 1,
          goal: "给答案",
          constraints: [],
          deliverables: [
            { id: "d1", description: "答案", type: "text", done_when: "给出答案" },
          ],
        },
      }),
      taskId,
    );
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, false);
    assert.equal(result.milestones.length, 1);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：「里写的」「写的是」不算动手，只读问句照旧 1 个里程碑（G1 漏判回归）", async () => {
  const f = fixture();
  try {
    // 复核实测漏判的两句：裸「写」/「构建」的「建」命中动词表，被拆 3-5 个
    for (const intent of [
      "读一下 README 里写的构建命令，把命令告诉我",
      "看看 package.json 里 scripts 字段写的是什么",
    ]) {
      const taskId = createTask(f.db, { intent });
      let planCalled = false;
      const result = await autoPlan(f.db, taskId, async () => {
        planCalled = true;
        return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"d"},{"title":"e","done_when":"f"}]';
      });
      assert.equal(result.ok, true, result.reason);
      assert.equal(planCalled, false, `不该问模型：${intent}`);
      assert.equal(result.milestones.length, 1, `只建 1 个里程碑：${intent}`);
    }
  } finally {
    f.cleanup();
  }
});

test("autoPlan：真动手的「写一份周报」照旧交给模型拆（G1 负向）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "写一份周报" });
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"b"},{"title":"c","done_when":"c 完成"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, true, "真写活照旧让模型拆");
  } finally {
    f.cleanup();
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D14 消费者测试（配置通道随阶段 3 落地）
//
// 设计 §4 D14：`dispatch.max_auto_milestones=1` → 模型回 3 个只建 1 个、被丢弃项
// 进 `done_when`。消费点在 D3：`local-worker.ts` 把
// `deps.config.dispatch.max_auto_milestones` 当可选 `maxMilestones` 传给 `autoPlan`。
// ────────────────────────────────────────────────────────────────────────────

test("D14 消费者：dispatch.max_auto_milestones=1 → 模型回 3 个只建 1 个，被丢弃项进 done_when", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "做个东西" });
    const model = async () =>
      '[{"title":"a","done_when":"a 完成"},{"title":"c","done_when":"c 完成"},{"title":"e","done_when":"e 完成"}]';
    const result = await autoPlan(f.db, taskId, model, { maxMilestones: 1 });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.milestones.length, 1, "配置上限 1 时只建 1 个");
    const ms = listMilestones(f.db, taskId);
    assert.equal(ms.length, 1);
    const doneWhen = ms[0]?.done_when ?? "";
    assert.ok(doneWhen.includes("c") && doneWhen.includes("e"), `被丢弃项应在 done_when 里：${doneWhen}`);
    assert.match(result.reason, /截断/);
  } finally {
    f.cleanup();
  }
});

test("autoPlan：参数里的「limit 给 3）」不算编号步骤，简单 list 任务不调模型（2026-12-17 提速）", async () => {
  const f = fixture();
  try {
    const intent =
      "用 phone_task 的 list 动作（params 里 limit 给 3）看手机上最近 3 个任务，" +
      "把任务号、状态、目标原样回报。不要用 exec、不要翻文件，做完就收工。";
    assert.equal(isSimpleReadonlyQuery(intent), true, "参数数字后面的全角括号不是分步编号");
    const taskId = createTask(f.db, { intent });
    let planCalled = false;
    const result = await autoPlan(f.db, taskId, async () => {
      planCalled = true;
      return '[{"title":"a","done_when":"a 完成"},{"title":"b","done_when":"b 完成"}]';
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(planCalled, false, "简单只读任务不该再调模型拆计划");
    assert.equal(result.milestones.length, 1);
    assert.equal(listMilestones(f.db, taskId).length, 1);
  } finally {
    f.cleanup();
  }
});

test("auto-plan 分步编号仍识别：行首/句子边界的 1) 2) 照旧算多阶段（回归）", () => {
  assert.equal(
    isSimpleReadonlyQuery("1) 查日志 2) 把结果告诉我，只回一行字：结果是什么"),
    false,
    "1) 是行首编号，应判成多阶段",
  );
  assert.equal(
    isSimpleReadonlyQuery("查日志，只回一行字：结果是什么"),
    true,
    "去掉编号后同一句是简单只读查询",
  );
  assert.equal(
    isSimpleReadonlyQuery("（1）查一下日志（2）把结果告诉我，只回一行字：结果是什么"),
    true,
    "全角括号包裹的数字不算分步编号（只认行首/分隔符后的 1) 2)）",
  );
});
