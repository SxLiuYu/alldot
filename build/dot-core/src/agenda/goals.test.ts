/**
 * src/agenda/goals.test.ts —— 长期目标/项目跟踪（JIE-6）验收。
 *
 * 覆盖：模型默认值与进度计算、校验与 HTTP 状态码、进度汇报与跨会话简报、
 * 跨会话/新实例恢复、坏 JSON 容错、并发更新串行不丢进展。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createGoalService,
  getGoalService,
  handleGoalsHttp,
  resetGoalServiceCache,
} from "./goals.ts";
import { goalsFilePath, readGoalsFile } from "./goal-store.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "dot-goals-test-"));
  return {
    dir,
    cleanup: () => {
      resetGoalServiceCache();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function http(
  dir: string,
  method: string,
  sub: string,
  opts: { query?: Record<string, string>; body?: unknown } = {},
) {
  const query = new URLSearchParams(opts.query ?? {});
  return await handleGoalsHttp({ method, sub, query, body: opts.body, dotDir: dir });
}

test("goals：create 默认值与里程碑/显式进度规则", async () => {
  const f = fixture();
  try {
    const svc = getGoalService(f.dir);
    const goal = await svc.create({
      title: "  学会游泳  ",
      milestones: ["报名", "连续游 1 公里", "考深水证"],
    });
    assert.match(goal.id, /^goal_/);
    assert.equal(goal.title, "学会游泳", "title 去首尾空白");
    assert.equal(goal.description, "");
    assert.equal(goal.status, "active");
    assert.equal(goal.progress, 0);
    assert.equal(goal.milestones.length, 3);
    assert.ok(goal.milestones.every((m) => m.id.length > 0 && m.done === false && m.doneAt === null));
    assert.deepEqual(goal.updates, []);
    assert.deepEqual(goal.linkedTaskIds, []);
    assert.equal(goal.targetDate, null);
    assert.ok(!Number.isNaN(Date.parse(goal.createdAt)));
    assert.equal(goal.createdAt, goal.updatedAt);

    const m1 = await svc.update({ id: goal.id, milestoneId: goal.milestones[0]!.id, milestoneDone: true });
    assert.equal(m1?.progress, 33, "1/3 四舍五入 33");
    assert.ok(m1?.milestones[0]?.doneAt !== null && !Number.isNaN(Date.parse(m1!.milestones[0]!.doneAt!)));

    const m2 = await svc.update({ id: goal.id, milestoneId: goal.milestones[1]!.id, milestoneDone: true });
    assert.equal(m2?.progress, 67, "2/3 四舍五入 67");

    const undone = await svc.update({ id: goal.id, milestoneId: goal.milestones[0]!.id, milestoneDone: false });
    assert.equal(undone?.progress, 33);
    assert.equal(undone?.milestones[0]?.doneAt, null);

    const plain = await svc.create({ title: "读完三本书" });
    assert.equal(plain.progress, 0);
    const high = await svc.update({ id: plain.id, progress: 150 });
    assert.equal(high?.progress, 100, "显式进度夹到 100");
    const low = await svc.update({ id: plain.id, progress: -5 });
    assert.equal(low?.progress, 0, "显式进度夹到 0");
    const mid = await svc.update({ id: plain.id, progress: 42.6 });
    assert.equal(mid?.progress, 43, "显式进度四舍五入");
  } finally {
    f.cleanup();
  }
});

test("goals：参数校验与 HTTP 状态码", async () => {
  const f = fixture();
  try {
    const emptyTitle = await http(f.dir, "POST", "/", { body: { title: "   " } });
    assert.equal(emptyTitle.status, 400);
    assert.equal((emptyTitle.body as { ok: boolean }).ok, false);

    const longTitle = await http(f.dir, "POST", "/", { body: { title: "字".repeat(201) } });
    assert.equal(longTitle.status, 400);

    const tooMany = await http(f.dir, "POST", "/", {
      body: { title: "太多里程碑", milestones: Array.from({ length: 51 }, (_, i) => `m${i}`) },
    });
    assert.equal(tooMany.status, 400);

    const created = await http(f.dir, "POST", "/", {
      body: { title: "项目 A", description: "上线", targetDate: "2027-01-01", milestones: "方案, 开发" },
    });
    assert.equal(created.status, 200);
    const goal = (created.body as { goal: { id: string; milestones: Array<{ id: string; title: string }> } }).goal;
    assert.equal(goal.milestones.length, 2, "逗号分隔字符串也认");
    assert.equal(goal.milestones[1]?.title, "开发");

    const missing = await http(f.dir, "POST", "/update", { body: { id: "goal_nope", note: "x" } });
    assert.equal(missing.status, 404);

    const badStatus = await http(f.dir, "POST", "/update", { body: { id: goal.id, status: "bogus" } });
    assert.equal(badStatus.status, 400);

    const badMilestone = await http(f.dir, "POST", "/update", { body: { id: goal.id, milestoneId: "ms_nope", milestoneDone: true } });
    assert.equal(badMilestone.status, 400);

    const noId = await http(f.dir, "GET", "/report");
    assert.equal(noId.status, 400);
    const noGoal = await http(f.dir, "GET", "/report", { query: { id: "goal_nope" } });
    assert.equal(noGoal.status, 404);

    const unknownPath = await http(f.dir, "GET", "/nope");
    assert.equal(unknownPath.status, 404);
    assert.equal((unknownPath.body as { error: string }).error, "not_found");
    const unknownMethod = await http(f.dir, "DELETE", "/");
    assert.equal(unknownMethod.status, 404);

    // body 用 JSON 字符串也兼容（无里程碑的目标用显式进度）
    const plainCreated = await http(f.dir, "POST", "/", { body: { title: "字符串 body 目标" } });
    const plainId = (plainCreated.body as { goal: { id: string } }).goal.id;
    const viaString = await http(f.dir, "POST", "/update", {
      body: JSON.stringify({ id: plainId, note: "字符串 body", progress: 30 }),
    });
    assert.equal(viaString.status, 200);
    assert.equal((viaString.body as { goal: { progress: number } }).goal.progress, 30);
  } finally {
    f.cleanup();
  }
});

test("goals：report 与跨会话 contextBrief 含标题/里程碑/关联任务/进展", async () => {
  const f = fixture();
  try {
    const svc = getGoalService(f.dir);
    const goal = await svc.create({
      title: "上线新版本",
      description: "Q1 发布",
      milestones: ["写方案", "开发", "发布"],
    });
    await svc.update({ id: goal.id, note: "方案初稿完成", linkTaskId: "task_abc123" });
    await svc.update({ id: goal.id, note: "评审通过", progress: 10 });

    const rep = await svc.report(goal.id);
    assert.ok(rep);
    assert.match(rep.report, /上线新版本/);
    assert.match(rep.report, /进行中/);
    assert.match(rep.report, /0\/3/);
    assert.match(rep.report, /方案初稿完成/);
    assert.match(rep.report, /写方案/, "下一步建议取第一个未完成里程碑");

    const brief = rep.contextBrief;
    assert.ok(brief.length <= 600, `contextBrief 要 ≤600 字：${brief.length}`);
    assert.match(brief, /上线新版本/);
    assert.match(brief, new RegExp(goal.id));
    assert.match(brief, /未完成里程碑/);
    assert.match(brief, /写方案/);
    assert.match(brief, /task_abc123/);
    assert.match(brief, /最近进展/);
    assert.match(brief, /建议下一步/);

    for (const m of goal.milestones) {
      await svc.update({ id: goal.id, milestoneId: m.id, milestoneDone: true });
    }
    const done = await svc.report(goal.id);
    assert.ok(done);
    assert.match(done.report, /100%/);
    assert.match(done.report, /3\/3/);
    assert.match(done.report, /done|完成/, "全部完成时提示可标记完成");
    assert.equal(await svc.report("goal_nope"), undefined);
  } finally {
    f.cleanup();
  }
});

test("goals：跨会话新实例恢复、坏 JSON 容错与 .bak 备份", async () => {
  const f = fixture();
  try {
    const svc = getGoalService(f.dir);
    const goal = await svc.create({ title: "跨会话目标", milestones: ["第一步", "第二步"] });
    await svc.update({ id: goal.id, note: "启动" });

    resetGoalServiceCache();
    const again = getGoalService(f.dir);
    const listed = again.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, goal.id);
    const rep = await again.report(goal.id);
    assert.ok(rep?.contextBrief.includes("跨会话目标"));

    const fresh = createGoalService(f.dir);
    assert.equal(fresh.get(goal.id)?.title, "跨会话目标");
    const disk = readGoalsFile(f.dir);
    assert.equal(disk.version, 1);
    assert.equal(disk.goals.length, 1);
    assert.ok(existsSync(`${goalsFilePath(f.dir)}.bak`), "覆盖写前要有 .bak");

    // 坏 JSON：不崩，先备份 .corrupt-<ts>，返回空清单
    writeFileSync(goalsFilePath(f.dir), "{ 这不是 JSON", "utf8");
    const stateDir = join(f.dir, "state");
    const corruptBefore = readdirSync(stateDir).filter((n) => n.includes(".corrupt-")).length;
    assert.deepEqual(readGoalsFile(f.dir).goals, []);
    const corruptAfterRead = readdirSync(stateDir).filter((n) => n.includes(".corrupt-")).length;
    assert.equal(corruptAfterRead, corruptBefore + 1, "坏文件要备份成 .corrupt-<ts>");
    assert.deepEqual(getGoalService(f.dir).list(), []);
    assert.ok(readdirSync(stateDir).filter((n) => n.includes(".corrupt-")).length >= corruptBefore + 1);
    assert.equal(readFileSync(goalsFilePath(f.dir), "utf8"), "{ 这不是 JSON", "坏文件本身不删");
  } finally {
    f.cleanup();
  }
});

test("goals：HTTP 列表按 updatedAt 倒序、status 过滤、POST update 全字段", async () => {
  const f = fixture();
  try {
    const a = await http(f.dir, "POST", "", { body: { title: "目标一" } });
    assert.equal(a.status, 200);
    const b = await http(f.dir, "POST", "/", { body: { title: "目标二", milestones: ["m1", "m2"] } });
    assert.equal(b.status, 200);
    const goalA = (a.body as { goal: { id: string } }).goal;
    const goalB = (b.body as { goal: { id: string; milestones: Array<{ id: string }> } }).goal;

    const paused = await http(f.dir, "POST", "/update", {
      body: { id: goalA.id, status: "paused", note: "先放一放", linkTaskId: "task_x" },
    });
    assert.equal(paused.status, 200);
    const pausedGoal = (paused.body as { goal: { status: string; updates: unknown[]; linkedTaskIds: string[] } }).goal;
    assert.equal(pausedGoal.status, "paused");
    assert.equal(pausedGoal.updates.length, 1);
    assert.deepEqual(pausedGoal.linkedTaskIds, ["task_x"]);

    // 重复关联同一任务不重复加
    const relinked = await http(f.dir, "POST", "/update", { body: { id: goalA.id, linkTaskId: "task_x" } });
    assert.deepEqual((relinked.body as { goal: { linkedTaskIds: string[] } }).goal.linkedTaskIds, ["task_x"]);

    const all = await http(f.dir, "GET", "");
    assert.equal(all.status, 200);
    const goals = (all.body as { goals: Array<{ id: string }> }).goals;
    assert.equal(goals.length, 2);
    assert.equal(goals[0]?.id, goalA.id, "刚更新的排最前");

    const onlyPaused = await http(f.dir, "GET", "/", { query: { status: "paused" } });
    assert.deepEqual(
      (onlyPaused.body as { goals: Array<{ id: string }> }).goals.map((g) => g.id),
      [goalA.id],
    );

    const report = await http(f.dir, "GET", "/report", { query: { id: goalB.id } });
    assert.equal(report.status, 200);
    const repBody = report.body as { ok: boolean; report: string; contextBrief: string };
    assert.equal(repBody.ok, true);
    assert.match(repBody.report, /目标二/);
    assert.ok(repBody.contextBrief.includes(goalB.id));
  } finally {
    f.cleanup();
  }
});

test("goals：并发 10 个 update 串行写入不丢 updates", async () => {
  const f = fixture();
  try {
    const svc = getGoalService(f.dir);
    const goal = await svc.create({ title: "并发目标" });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => svc.update({ id: goal.id, note: `进展-${i}` })),
    );
    const after = svc.get(goal.id);
    assert.ok(after);
    assert.equal(after.updates.length, 10, "10 条进展一条不丢");
    const texts = after.updates.map((u) => u.text).sort();
    assert.deepEqual(texts, Array.from({ length: 10 }, (_, i) => `进展-${i}`).sort());
    const disk = readGoalsFile(f.dir).goals.find((g) => g.id === goal.id);
    assert.equal(disk?.updates.length, 10, "落盘也要 10 条");
  } finally {
    f.cleanup();
  }
});
