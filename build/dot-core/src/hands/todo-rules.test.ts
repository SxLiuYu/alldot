/**
 * src/hands/todo-rules.ts —— todo_rules 手的验收。
 *
 * 只用临时目录和假名字（example-group / keyword-a 一类），不读真实口径文件、不发消息。
 * 覆盖：读文件与体检、show 判 1 档、update 校验/审批/写入/失败路径、隐私、插件路径、
 * 端到端按新口径收集待办。
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { decideApproval, getApproval, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { defaultConfig } from "../config.ts";
import { collectPersonalTodos, normalizeTodoRules } from "../reply/todo-source.ts";
import {
  TODO_RULES_TOOL_NAME,
  TODO_RULES_TOOL_DESCRIPTION,
  TODO_RULES_TOOL_PARAMETERS,
  createTodoRulesHand,
  createTodoRulesTool,
  type TodoRulesFs,
} from "./todo-rules.ts";
import type { HandDeps, HandOutcome, HandRequest } from "./hand.ts";

const FAKE_GROUP = "example-group";
const FAKE_A = "keyword-a";
const FAKE_B = "keyword-b";

const defaultFs: TodoRulesFs = {
  lstatSync: (p) => nodeFs.lstatSync(p),
  statSync: (p) => nodeFs.statSync(p),
  readFileSync: (p, enc) => nodeFs.readFileSync(p, enc),
  copyFileSync: (src, dest) => nodeFs.copyFileSync(src, dest),
  openSync: (p, flags) => nodeFs.openSync(p, flags),
  writeFileSync: (fd, data, enc) => nodeFs.writeFileSync(fd, data, enc),
  fsyncSync: (fd) => nodeFs.fsyncSync(fd),
  closeSync: (fd) => nodeFs.closeSync(fd),
  unlinkSync: (p) => nodeFs.unlinkSync(p),
  renameSync: (from, to) => nodeFs.renameSync(from, to),
};

interface Fixture {
  dir: string;
  rulesPath: string;
  taskId: string;
  logs: string[];
  deps: HandDeps;
  db: ReturnType<typeof makeTempDb>["db"];
  hand: ReturnType<typeof createTodoRulesHand>;
  cleanup: () => void;
}

function fixture(opts: {
  fs?: TodoRulesFs;
  parentId?: string | null;
  taskId?: string;
  config?: Partial<HandDeps["config"]>;
  now?: () => Date;
  logger?: (level: "info" | "warn" | "error", message: string) => void;
} = {}): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  nodeFs.mkdirSync(tmp.dir, { recursive: true });
  const rulesPath = join(tmp.dir, "todo-rules.json");
  const config = defaultConfig();
  if (opts.config !== undefined) Object.assign(config, opts.config);
  const logs: string[] = [];
  const deps: HandDeps = {
    db: tmp.db,
    config,
    logger: (level, message) => {
      logs.push(message);
      opts.logger?.(level, message);
    },
  };
  const hand = createTodoRulesHand(deps, {
    rulesPath,
    ...(opts.fs === undefined ? {} : { fs: opts.fs }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  const parentId = opts.parentId === undefined || opts.parentId === null
    ? null
    : createTask(tmp.db, { id: opts.parentId, intent: "父任务" });
  const taskId = createTask(tmp.db, { intent: "记录一条长期口径" });
  if (parentId !== null) {
    tmp.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parentId, taskId);
  }
  return {
    dir: tmp.dir,
    rulesPath,
    taskId,
    logs,
    deps,
    db: tmp.db,
    hand,
    cleanup: () => tmp.cleanup(),
  };
}

async function run(f: Fixture, action: "show" | "update", params?: Record<string, unknown>, taskId?: string): Promise<HandOutcome> {
  const req: HandRequest = {
    taskId: taskId ?? f.taskId,
    action,
    ...(params === undefined ? {} : { params }),
  };
  return await f.hand.run(req);
}

function firstTaskId(db: Fixture["db"]): string {
  const row = db.prepare("SELECT id FROM tasks ORDER BY rowid LIMIT 1").get() as { id: string } | undefined;
  if (row === undefined) throw new Error("fixture 没建任务");
  return row.id;
}

function approvalFor(f: Fixture, approvalId: string): { question: string; detail: string; args: unknown; title: string; tier: number } {
  const row = getApproval(f.db, approvalId);
  assert.ok(row);
  const parsed = JSON.parse(row.detail_json) as Record<string, unknown>;
  return {
    question: String(parsed["question"] ?? ""),
    detail: String(parsed["detail"] ?? ""),
    args: parsed["args"],
    title: row.title,
    tier: row.tier,
  };
}

function addPatch(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    add: {
      ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }],
      explicitOnlyTopics: [{ keywords: [FAKE_B] }],
      alwaysRemindTopics: [{ keywords: [FAKE_A] }],
    },
    ...extra,
  };
}

function approve(f: Fixture, approvalId: string): void {
  const row = getApproval(f.db, approvalId);
  assert.ok(row);
  decideApproval(f.db, approvalId, { decision: "approved", decidedBy: "cli" });
}

function rulesOnDisk(path: string): Record<string, unknown> {
  return JSON.parse(nodeFs.readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("show：没有文件/空文件/null/[] 都明说没有，且不写规则文件", async () => {
  for (const content of [null, "", "null", "[]", "{}"]) {
    const f = fixture();
    try {
      if (content !== null) nodeFs.writeFileSync(f.rulesPath, content, "utf8");
      const out = await run(f, "show");
      assert.equal(out.ok, true);
      assert.equal(out.code, "ok");
      assert.equal(out.tier, 1);
      assert.match(out.text, /现在没有待办口径/);
      assert.equal(out.approvalId, null);
      assert.equal(nodeFs.existsSync(f.rulesPath), content !== null);
    } finally {
      f.cleanup();
    }
  }
});

test("show：真闸门判 1 档，不出卡；有文件时列条目并说明优先级", async () => {
  const f = fixture();
  try {
    nodeFs.writeFileSync(
      f.rulesPath,
      JSON.stringify({
        version: 1,
        ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }],
        alwaysRemindTopics: [{ keywords: [FAKE_A] }],
      }),
      "utf8",
    );
    const out = await run(f, "show");
    assert.equal(out.ok, true);
    assert.equal(out.tier, 1);
    assert.equal(out.rule, "todo_rules_show");
    assert.match(out.text, new RegExp(FAKE_GROUP));
    assert.match(out.text, new RegExp(FAKE_A));
    assert.match(out.text, /总是提醒优先于只认明确要求/);
    assert.equal(listApprovals(f.db).length, 0);
    assert.equal(listSteps(f.db, firstTaskId(f.db)).length, 1);
  } finally {
    f.cleanup();
  }
});

test("show：超大、读失败、坏 JSON、非对象、坏条目各说各的", async () => {
  cases: for (const [content, expected] of [
    [`{"padding":"${"x".repeat(1024 * 1024 + 10)}"}`, /超过 1 MB/],
    ["{oops", /格式不对/],
    ['"string"', /格式不对/],
    [JSON.stringify([{ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }]), /格式不对/],
    [JSON.stringify({ ignoreConversations: [{ source: "WECOM", nameContains: FAKE_GROUP }] }), /有 1 条读不出/],
  ] as const) {
    const f = fixture();
    try {
      nodeFs.writeFileSync(f.rulesPath, content, "utf8");
      const out = await run(f, "show");
      assert.equal(out.ok, true, `case ${expected}`);
      assert.match(out.text, expected);
      continue cases;
    } finally {
      f.cleanup();
    }
  }
  const f = fixture({
    fs: {
      ...defaultFs,
      statSync: () => ({ size: 2 }),
      readFileSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
    },
  });
  try {
    const out = await run(f, "show");
    assert.match(out.text, /文件读不出/);
  } finally {
    f.cleanup();
  }
});

test("show：子任务只回条数，不含名字；子任务 update 直接拒", async () => {
  const f = fixture({ parentId: "parent-1" });
  try {
    nodeFs.writeFileSync(f.rulesPath, JSON.stringify({ ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }] }), "utf8");
    const shown = await run(f, "show");
    assert.equal(shown.ok, true);
    assert.match(shown.text, /忽略会话 1 条/);
    assert.doesNotMatch(shown.text, new RegExp(FAKE_GROUP));
    const updated = await run(f, "update", { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } });
    assert.equal(updated.code, "bad_action");
    assert.equal(listApprovals(f.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("show：子任务也回文件状态，不带名字", async () => {
  const cases: Array<[string, RegExp]> = [
    [JSON.stringify({ ignoreConversations: [{ source: "BAD", nameContains: FAKE_GROUP }] }), /有 1 条读不出/],
    ["{oops", /格式不对/],
    [JSON.stringify([{ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }]), /格式不对/],
    [`{"padding":"${"x".repeat(1024 * 1024 + 10)}"}`, /超过 1 MB/],
  ];
  for (const [content, expected] of cases) {
    const f = fixture({ parentId: "parent-1" });
    try {
      nodeFs.writeFileSync(f.rulesPath, content, "utf8");
      const out = await run(f, "show");
      assert.match(out.text, expected);
      assert.match(out.text, /子任务只回条数/);
      assert.doesNotMatch(out.text, new RegExp(FAKE_GROUP));
      assert.doesNotMatch(out.text, new RegExp(FAKE_A));
    } finally {
      f.cleanup();
    }
  }
  const f = fixture({
    parentId: "parent-1",
    fs: { ...defaultFs, statSync: () => ({ size: 2 }), readFileSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } },
  });
  try {
    const out = await run(f, "show");
    assert.match(out.text, /文件读不出/);
  } finally {
    f.cleanup();
  }
});

test("update 校验：坏来源、原型链键、字段类型、空补丁、批内重复、超限都 bad_action，无卡无写", async () => {
  const cases: Array<Record<string, unknown>> = [
    { add: { ignoreConversations: [{ source: "WECOM", nameContains: FAKE_GROUP }] } },
    { add: { ignoreConversations: [{ source: "wecom", nameContains: "" }] } },
    { add: { explicitOnlyTopics: [{ keywords: [] }] } },
    { add: { explicitOnlyTopics: [{ keywords: [123] }] } },
    { add: { explicitOnlyTopics: { keywords: [FAKE_A] } } },
    { add: { alwaysRemindTopics: [{ keywords: [FAKE_A], note: "x" }] } },
    // 对象字面量里的 __proto__ 只改原型，拿不到真键；必须 JSON.parse 才能造出own key。
    JSON.parse('{"add":{"__proto__":{"keywords":["keyword-a"]}}}'),
    { add: {}, remove: {} },
    { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }, { keywords: [FAKE_A.toUpperCase()] }] } },
    { add: { alwaysRemindTopics: [{ keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) }] } },
    { add: { alwaysRemindTopics: [{ keywords: ["x".repeat(51)] }] } },
    { add: { ignoreConversations: [{ source: "wecom", nameContains: "g".repeat(101) }] } },
    {
      add: {
        alwaysRemindTopics: Array.from({ length: 11 }, (_, i) => ({ keywords: [`k${i}`] })),
      },
    },
  ];
  for (const params of cases) {
    const f = fixture();
    try {
      const out = await run(f, "update", params);
      assert.equal(out.code, "bad_action", JSON.stringify(params));
      assert.equal(listApprovals(f.db).length, 0);
      assert.equal(nodeFs.existsSync(f.rulesPath), false);
      assert.doesNotMatch(out.text, new RegExp(FAKE_GROUP));
      assert.doesNotMatch(out.text, new RegExp(FAKE_A));
    } finally {
      f.cleanup();
    }
  }
});

test("update 校验：坏文件、超 1MB、三类不是数组都 bad_action", async () => {
  const contents = [
    "{oops",
    `{"padding":"${"x".repeat(1024 * 1024 + 10)}"}`,
    JSON.stringify([{ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }]),
    JSON.stringify({ alwaysRemindTopics: { keywords: [FAKE_A] } }),
    JSON.stringify({ ignoreConversations: [{ source: "wecom", nameContains: "" }] }),
  ];
  for (const content of contents) {
    const f = fixture();
    try {
      nodeFs.writeFileSync(f.rulesPath, content, "utf8");
      const out = await run(f, "update", { add: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] } });
      assert.equal(out.code, "bad_action");
      assert.equal(listApprovals(f.db).length, 0);
    } finally {
      f.cleanup();
    }
  }
});

test("update 校验：add 已存在、remove 不存在、加后超过每类 50 条都 bad_action", async () => {
  const cases: Array<{ content: string; patch: Record<string, unknown> }> = [
    {
      content: JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }),
      patch: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
    },
    {
      content: JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }),
      patch: { remove: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] } },
    },
    {
      content: JSON.stringify({
        alwaysRemindTopics: Array.from({ length: 50 }, (_, i) => ({ keywords: [`old-${i}`] })),
      }),
      patch: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
    },
  ];
  for (const item of cases) {
    const f = fixture();
    try {
      nodeFs.writeFileSync(f.rulesPath, item.content, "utf8");
      const out = await run(f, "update", item.patch);
      assert.equal(out.code, "bad_action");
      assert.equal(listApprovals(f.db).length, 0);
      assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), item.content);
      assert.doesNotMatch(out.text, new RegExp(FAKE_A));
    } finally {
      f.cleanup();
    }
  }
});

test("update 校验：worker 铺平进 params 的 task_id 是壳键，不影响出卡", async () => {
  const f = fixture();
  try {
    const out = await run(f, "update", { task_id: f.taskId, add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } });
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.equal(listApprovals(f.db).length, 1);
  } finally {
    f.cleanup();
  }
});

test("update：空文件/null/[] 能创建并备份；非空数组和读失败被拒", async () => {
  for (const content of ["", "null", "[]"]) {
    const f = fixture();
    try {
      nodeFs.writeFileSync(f.rulesPath, content, "utf8");
      const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
      const first = await run(f, "update", patch);
      assert.equal(first.code, "awaiting_approval", first.text);
      approve(f, first.approvalId ?? "");
      const second = await run(f, "update", patch);
      assert.equal(second.ok, true, second.text);
      const backups = nodeFs.readdirSync(f.dir).filter((n) => n.startsWith("todo-rules.json.bak-"));
      assert.equal(backups.length, 1);
      assert.equal(nodeFs.readFileSync(join(f.dir, backups[0] ?? ""), "utf8"), content);
    } finally {
      f.cleanup();
    }
  }
  const bad = fixture({
    fs: { ...defaultFs, statSync: () => ({ size: 2 }), readFileSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } },
  });
  try {
    const out = await run(bad, "update", { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } });
    assert.equal(out.code, "bad_action");
    assert.match(out.text, /读不出/);
    assert.equal(listApprovals(bad.db).length, 0);
  } finally {
    bad.cleanup();
  }
});

test("update 审批：出卡、问句前 120 字含条数、auto=4 不自动批、未批文件不变", async () => {
  const f = fixture({ config: { approvals: { ...defaultConfig().approvals, auto_approve_max_tier: 4 } } });
  try {
    nodeFs.writeFileSync(
      f.rulesPath,
      JSON.stringify({ explicitOnlyTopics: [{ keywords: ["old-topic"] }] }),
      "utf8",
    );
    const before = nodeFs.readFileSync(f.rulesPath, "utf8");
    const out = await run(f, "update", addPatch({ remove: { explicitOnlyTopics: [{ keywords: ["old-topic"] }] } }));
    assert.equal(out.code, "awaiting_approval");
    assert.ok(out.approvalId);
    assert.equal(out.tier, 4);
    assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), before);
    const card = approvalFor(f, out.approvalId ?? "");
    assert.equal(card.title, "待办口径改动需要批准");
    const args = card.args as { action: string; params: { add: Record<string, unknown>; remove: Record<string, unknown> } };
    assert.equal(args.action, "update");
    assert.deepEqual(args.params.add, {
      ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }],
      explicitOnlyTopics: [{ keywords: [FAKE_B] }],
      alwaysRemindTopics: [{ keywords: [FAKE_A] }],
    });
    assert.deepEqual(args.params.remove, { explicitOnlyTopics: [{ keywords: ["old-topic"] }] });
    assert.match(card.question.slice(0, 120), /新增 3 条/);
    assert.match(card.question.slice(0, 120), /删除 1 条/);
    assert.match(card.question, /长时间不点会自动取消/);
    assert.equal(card.question.split("\n").at(-1), "批准后还要等工人执行一次，写进文件才生效；没写进去不算。");
    assert.ok(card.detail.length <= 800);
  } finally {
    f.cleanup();
  }
});

test("update 审批：gateInput 不带 args/路径/workspace；2 档注入仍抬成 ask；show 仍是 1 档", async () => {
  const f = fixture();
  try {
    const seen: Array<Record<string, unknown>> = [];
    const judge = (input: Record<string, unknown>) => {
      seen.push({ ...input });
      return {
        tier: input["action"] === "update" ? 2 : 4,
        reason: "测试注入",
        rule: input["action"] === "update" ? "workspace_write" : "unclear",
        handling: input["action"] === "update" ? "snapshot" : "ask",
        sideEffect: "unknown",
        judgeNeeded: false,
      };
    };
    const shown = await f.hand.run({ taskId: firstTaskId(f.db), action: "show" }, { judge: judge as never });
    assert.equal(shown.tier, 1);
    assert.equal(shown.rule, "todo_rules_show");
    const updated = await f.hand.run(
      { taskId: firstTaskId(f.db), action: "update", params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } } },
      { judge: judge as never },
    );
    assert.equal(updated.code, "awaiting_approval");
    assert.equal(updated.tier, 4);
    assert.equal(updated.rule, "todo_rules_requires_approval");
    assert.deepEqual(seen[0], { tool: TODO_RULES_TOOL_NAME, action: "show" });
    assert.deepEqual(seen[1], { tool: TODO_RULES_TOOL_NAME, action: "update" });
    for (const input of seen) {
      assert.equal(Object.hasOwn(input, "args"), false);
      assert.equal(Object.hasOwn(input, "path"), false);
      assert.equal(Object.hasOwn(input, "workspace"), false);
    }
  } finally {
    f.cleanup();
  }
});

test("adjustVerdict：6 档 deny 不动，show/update 都不抬成可批或只读", async () => {
  const f = fixture();
  try {
    const judge = () => ({
      tier: 6 as const,
      reason: "测试注入直接拒",
      rule: "test_deny",
      handling: "deny" as const,
      sideEffect: "unknown" as const,
      judgeNeeded: false,
    });
    for (const action of ["show", "update"] as const) {
      const out = await f.hand.run(
        {
          taskId: f.taskId,
          action,
          ...(action === "update" ? { params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } } } : {}),
        },
        { judge },
      );
      assert.equal(out.code, "denied");
      assert.equal(out.tier, 6);
      assert.equal(out.rule, "test_deny");
    }
  } finally {
    f.cleanup();
  }
});

test("update 审批：换 add 顺序、关键词顺序、大小写复用同一张卡", async () => {
  const f = fixture();
  try {
    const first = await run(f, "update", {
      add: {
        alwaysRemindTopics: [{ keywords: [FAKE_A, FAKE_B] }],
        ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }],
      },
    });
    const second = await run(f, "update", {
      add: {
        ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP.toUpperCase() }],
        alwaysRemindTopics: [{ keywords: [FAKE_B.toUpperCase(), FAKE_A.toUpperCase()] }],
      },
    });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(second.code, "awaiting_approval");
    assert.equal(second.approvalId, first.approvalId);
    assert.equal(listApprovals(f.db).length, 1);
  } finally {
    f.cleanup();
  }
});

test("备份：固定时钟下连续两次改动留两份，内容分别是 S0 / S1", async () => {
  const frozen = new Date("2026-12-14T10:00:00.000Z");
  const f = fixture({ now: () => frozen });
  try {
    const s0 = JSON.stringify({ version: 0 });
    nodeFs.writeFileSync(f.rulesPath, s0, "utf8");
    const p1 = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const a1 = await run(f, "update", p1);
    approve(f, a1.approvalId ?? "");
    assert.equal((await run(f, "update", p1)).ok, true);
    const s1 = nodeFs.readFileSync(f.rulesPath, "utf8");
    assert.equal(JSON.parse(s1)["version"], 0);
    assert.equal((JSON.parse(s1)["alwaysRemindTopics"] as unknown[]).length, 1);

    const p2 = { add: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] } };
    const a2 = await run(f, "update", p2);
    approve(f, a2.approvalId ?? "");
    assert.equal((await run(f, "update", p2)).ok, true);

    const backups = nodeFs.readdirSync(f.dir)
      .filter((n) => n.startsWith("todo-rules.json.bak-"))
      .sort();
    assert.equal(backups.length, 2, backups.join(" | "));
    const contents = backups.map((n) => nodeFs.readFileSync(join(f.dir, n), "utf8"));
    assert.ok(contents.includes(s0));
    assert.ok(contents.includes(s1));
  } finally {
    f.cleanup();
  }
});

test("update 执行：备份+原子写入，旧条目原样保留，BOM 可更新，读取器读回一致", async () => {
  const f = fixture();
  try {
    const old = {
      version: 7,
      extra: { keep: true },
      ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP, note: "旧备注" }],
      explicitOnlyTopics: [{ keywords: "old-topic" }],
    };
    nodeFs.writeFileSync(f.rulesPath, `\uFEFF${JSON.stringify(old)}`, "utf8");
    const patch = {
      add: {
        ignoreConversations: [{ source: "wecom", nameContains: "new-group" }],
        explicitOnlyTopics: [{ keywords: [FAKE_B] }],
        alwaysRemindTopics: [{ keywords: [FAKE_A] }],
      },
      remove: { explicitOnlyTopics: [{ keywords: ["old-topic"] }] },
    };
    const first = await run(f, "update", patch);
    assert.equal(first.code, "awaiting_approval");
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /新增 3 条/);
    assert.match(second.text, /已写入：/);

    const backups = nodeFs.readdirSync(f.dir).filter((n) => n.startsWith("todo-rules.json.bak-"));
    assert.equal(backups.length, 1);
    assert.equal(nodeFs.readFileSync(join(f.dir, backups[0] ?? ""), "utf8"), `\uFEFF${JSON.stringify(old)}`);
    const written = rulesOnDisk(f.rulesPath);
    assert.equal(written["version"], 7);
    assert.deepEqual(written["extra"], { keep: true });
    assert.deepEqual(written["ignoreConversations"], [
      { source: "wecom", nameContains: FAKE_GROUP, note: "旧备注" },
      { source: "wecom", nameContains: "new-group" },
    ]);
    assert.deepEqual(written["explicitOnlyTopics"], [{ keywords: [FAKE_B] }]);
    assert.deepEqual(written["alwaysRemindTopics"], [{ keywords: [FAKE_A] }]);
    const n = normalizeTodoRules(written);
    assert.equal(n.ignoreConversations.length, 2);
    assert.equal(n.explicitOnlyTopics[0]?.keywords[0], FAKE_B.toLowerCase());
    assert.equal(n.alwaysRemindTopics[0]?.keywords[0], FAKE_A.toLowerCase());
  } finally {
    f.cleanup();
  }
});

test("补丁语义：同一条 add+remove 是编辑；remove 清掉全部重复；删空留 []", async () => {
  const f = fixture();
  try {
    nodeFs.writeFileSync(
      f.rulesPath,
      JSON.stringify({
        alwaysRemindTopics: [
          { keywords: [FAKE_A, FAKE_B] },
          { keywords: [FAKE_B, FAKE_A] },
        ],
      }),
      "utf8",
    );
    const patch = {
      remove: { alwaysRemindTopics: [{ keywords: [FAKE_A, FAKE_B] }] },
      add: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] },
    };
    const first = await run(f, "update", patch);
    assert.equal(first.code, "awaiting_approval");
    approve(f, first.approvalId ?? "");
    assert.match(approvalFor(f, first.approvalId ?? "").question, /删除里有 1 条重复/);
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /删除 2 条/);
    assert.deepEqual(rulesOnDisk(f.rulesPath)["alwaysRemindTopics"], [{ keywords: [FAKE_B] }]);

    const clearPatch = { remove: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] } };
    const third = await run(f, "update", clearPatch);
    approve(f, third.approvalId ?? "");
    const fourth = await run(f, "update", clearPatch);
    assert.equal(fourth.ok, true, fourth.text);
    assert.deepEqual(rulesOnDisk(f.rulesPath)["alwaysRemindTopics"], []);
    const backups = nodeFs.readdirSync(f.dir).filter((n) => n.startsWith("todo-rules.json.bak-"));
    assert.ok(backups.length >= 2, "连续两次改动要留两份备份");
  } finally {
    f.cleanup();
  }
});

test("每类上限：旧文件 51 条只删不加时放行，删到 50 条", async () => {
  const f = fixture();
  try {
    const old = {
      alwaysRemindTopics: Array.from({ length: 51 }, (_, i) => ({ keywords: [`old-${i}`] })),
    };
    nodeFs.writeFileSync(f.rulesPath, JSON.stringify(old), "utf8");
    const patch = { remove: { alwaysRemindTopics: [{ keywords: ["old-0"] }] } };
    const first = await run(f, "update", patch);
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.match(approvalFor(f, first.approvalId ?? "").question, /旧文件里有 1 条超过当前上限/);
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);
    const written = rulesOnDisk(f.rulesPath)["alwaysRemindTopics"] as unknown[];
    assert.equal(written.length, 50);
  } finally {
    f.cleanup();
  }
});

test("update 失败：备份失败/改名失败/复查失败都不留半截文件、原文件不动", async () => {
  for (const mode of ["backup", "rename", "changed"] as const) {
    const f = fixture();
    try {
      const original = JSON.stringify({ version: 1 });
      nodeFs.writeFileSync(f.rulesPath, original, "utf8");
      const fs: TodoRulesFs =
        mode === "backup"
          ? { ...defaultFs, copyFileSync: () => { throw new Error("disk full"); } }
          : mode === "rename"
            ? { ...defaultFs, renameSync: () => { throw new Error("locked"); } }
            : defaultFs;
      const hand = createTodoRulesHand(f.deps, { rulesPath: f.rulesPath, fs });
      const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
      const first = await hand.run({ taskId: firstTaskId(f.db), action: "update", params: patch });
      assert.equal(first.code, "awaiting_approval");
      approve(f, first.approvalId ?? "");
      if (mode === "changed") {
        nodeFs.writeFileSync(f.rulesPath, JSON.stringify({ ignoreConversations: [{ source: "BAD", nameContains: FAKE_GROUP }] }), "utf8");
      }
      const second = await hand.run({ taskId: firstTaskId(f.db), action: "update", params: patch });
      assert.equal(second.ok, false, `${mode}: ${second.text}`);
      assert.equal(second.errorCode, mode === "changed" ? "bad_action" : "todo_rules_failed", `${mode}: ${second.text}`);
      assert.doesNotMatch(second.text, new RegExp(FAKE_A));
      assert.doesNotMatch(second.text, new RegExp(FAKE_GROUP));
      if (mode !== "changed") assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), original);
      assert.equal(nodeFs.readdirSync(f.dir).some((n) => n.includes(".tmp-")), false);
    } finally {
      f.cleanup();
    }
  }
});

test("act 内重读重判：出卡后文件变了，三种情况都不写盘且报错带原因", async () => {
  const cases: Array<{ mode: string; initial: string; patch: Record<string, unknown>; changed: string; reason: RegExp }> = [
    {
      mode: "already",
      initial: "{}",
      patch: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
      changed: JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }),
      reason: /已有这条/,
    },
    {
      mode: "gone",
      initial: JSON.stringify({ explicitOnlyTopics: [{ keywords: ["old-topic"] }] }),
      patch: { remove: { explicitOnlyTopics: [{ keywords: ["old-topic"] }] }, add: { alwaysRemindTopics: [{ keywords: [FAKE_B] }] } },
      changed: "{}",
      reason: /不在文件里/,
    },
    {
      mode: "bad",
      initial: "{}",
      patch: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
      changed: JSON.stringify({ ignoreConversations: [{ source: "BAD", nameContains: FAKE_GROUP }] }),
      reason: /读不出/,
    },
  ];
  for (const c of cases) {
    const f = fixture();
    try {
      nodeFs.writeFileSync(f.rulesPath, c.initial, "utf8");
      const first = await run(f, "update", c.patch);
      assert.equal(first.code, "awaiting_approval", `${c.mode}: ${first.text}`);
      approve(f, first.approvalId ?? "");
      nodeFs.writeFileSync(f.rulesPath, c.changed, "utf8");
      const second = await run(f, "update", c.patch);
      assert.equal(second.ok, false, `${c.mode}: ${second.text}`);
      assert.match(second.text, c.reason);
      assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), c.changed);
      assert.doesNotMatch(second.text, new RegExp(FAKE_GROUP));
      assert.doesNotMatch(second.text, new RegExp(FAKE_A));
    } finally {
      f.cleanup();
    }
  }
});

test("act 内复查：prepare 读到旧内容、writeRules 锁后重读发现已变化，不写盘", async () => {
  const f = fixture();
  try {
    // 真文件只放占位内容（stat 要能过）；读到的内容由注入的 readFileSync 按次数给：
    // 第 1、2 次（两次 prepare）给旧内容，第 3 次（writeRules 锁后重读）给「已经有这条」的新内容。
    nodeFs.writeFileSync(f.rulesPath, "{}", "utf8");
    const oldText = JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_B] }] });
    const newText = JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_B] }, { keywords: [FAKE_A] }] });
    let reads = 0;
    const fs: TodoRulesFs = {
      ...defaultFs,
      readFileSync: (p, enc) => {
        if (p === f.rulesPath) {
          reads += 1;
          return reads <= 2 ? oldText : newText;
        }
        return nodeFs.readFileSync(p, enc);
      },
    };
    const hand = createTodoRulesHand(f.deps, { rulesPath: f.rulesPath, fs });
    const req = { taskId: f.taskId, action: "update" as const, params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } } };
    const first = await hand.run(req);
    assert.equal(first.code, "awaiting_approval", first.text);
    approve(f, first.approvalId ?? "");
    const second = await hand.run(req);
    assert.equal(second.ok, false, second.text);
    assert.equal(second.errorCode, "todo_rules_failed");
    assert.match(second.text, /没通过复查/);
    assert.match(second.text, /已有这条/);
    assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), "{}", "真文件不能被改");
    const leftovers = nodeFs.readdirSync(f.dir).filter((n) => n.includes(".bak-") || n.includes(".tmp-") || n.endsWith(".lock"));
    assert.deepEqual(leftovers, []);
  } finally {
    f.cleanup();
  }
});

test("锁：死锁重查时锁文件刚好被删（第二次 lstat ENOENT），不报错，照常写入", async () => {
  const f = fixture();
  try {
    let opens = 0;
    let lstats = 0;
    const fs: TodoRulesFs = {
      ...defaultFs,
      openSync: (p, flags) => {
        if (p.endsWith(".lock")) {
          opens += 1;
          if (opens === 1) {
            const err = new Error("exists") as Error & { code: string };
            err.code = "EEXIST";
            throw err;
          }
        }
        return nodeFs.openSync(p, flags);
      },
      lstatSync: (p) => {
        if (p.endsWith(".lock")) {
          lstats += 1;
          if (lstats === 1) return { isSymbolicLink: () => false, mtimeMs: Date.now() - 60_000 };
          const err = new Error("gone") as Error & { code: string };
          err.code = "ENOENT";
          throw err;
        }
        return nodeFs.lstatSync(p);
      },
    };
    const hand = createTodoRulesHand(f.deps, { rulesPath: f.rulesPath, fs });
    const req = { taskId: f.taskId, action: "update" as const, params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } } };
    const first = await hand.run(req);
    assert.equal(first.code, "awaiting_approval", first.text);
    approve(f, first.approvalId ?? "");
    const second = await hand.run(req);
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /已写入：新增 1 条/);
  } finally {
    f.cleanup();
  }
});

test("update 失败：目标被改成符号链接、锁被占 5 秒都不写", async () => {
  const f = fixture({
    fs: {
      ...defaultFs,
      lstatSync: (p) => {
        if (p.endsWith("todo-rules.json")) return { isSymbolicLink: () => true, mtimeMs: Date.now() };
        return defaultFs.lstatSync(p);
      },
    },
  });
  try {
    nodeFs.writeFileSync(f.rulesPath, "{}", "utf8");
    const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const first = await run(f, "update", patch);
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, false);
    assert.equal(nodeFs.readFileSync(f.rulesPath, "utf8"), "{}");
  } finally {
    f.cleanup();
  }

  const g = fixture({
    fs: {
      ...defaultFs,
      openSync: (p, flags) => {
        if (p.endsWith(".lock")) throw Object.assign(new Error("busy"), { code: "EEXIST" });
        return defaultFs.openSync(p, flags);
      },
      lstatSync: (p) => {
        if (p.endsWith(".lock")) return { isSymbolicLink: () => false, mtimeMs: Date.now() };
        return defaultFs.lstatSync(p);
      },
    },
  });
  try {
    nodeFs.writeFileSync(g.rulesPath, "{}", "utf8");
    const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const first = await run(g, "update", patch);
    approve(g, first.approvalId ?? "");
    const second = await run(g, "update", patch);
    assert.equal(second.ok, false);
    assert.match(second.text, /文件锁/);
    assert.equal(nodeFs.readFileSync(g.rulesPath, "utf8"), "{}");
  } finally {
    g.cleanup();
  }
});

test("并发 update：第二个等锁后成功，两份改动都在文件里", async () => {
  let lockBusyCount = 0;
  const fs: TodoRulesFs = {
    ...defaultFs,
    openSync: (p, flags) => {
      // 锁文件真在盘上时先抛几次 EEXIST，证明第二个写确实等过锁。
      if (p.endsWith(".lock") && nodeFs.existsSync(p)) {
        lockBusyCount += 1;
        throw Object.assign(new Error("busy"), { code: "EEXIST" });
      }
      return defaultFs.openSync(p, flags);
    },
  };
  const f = fixture({ fs });
  try {
    const p1 = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const p2 = { add: { explicitOnlyTopics: [{ keywords: [FAKE_B] }] } };
    const a1 = await run(f, "update", p1);
    const a2 = await run(f, "update", p2);
    assert.notEqual(a1.approvalId, a2.approvalId);
    approve(f, a1.approvalId ?? "");
    approve(f, a2.approvalId ?? "");
    const [r1, r2] = await Promise.all([
      run(f, "update", p1),
      run(f, "update", p2),
    ]);
    assert.equal(r1.ok, true, r1.text);
    assert.equal(r2.ok, true, r2.text);
    assert.ok(lockBusyCount >= 1, "第二个写要真的撞到锁并等待");
    const written = normalizeTodoRules(rulesOnDisk(f.rulesPath));
    assert.deepEqual(written.alwaysRemindTopics[0]?.keywords, [FAKE_A.toLowerCase()]);
    assert.deepEqual(written.explicitOnlyTopics[0]?.keywords, [FAKE_B.toLowerCase()]);
  } finally {
    f.cleanup();
  }
});

test("隐私：artifact/stepArgs/报错都不带群名和关键词；resultArtifact 带计数 text", async () => {
  const f = fixture();
  try {
    const shown = await run(f, "show");
    assert.match(shown.text, /现在没有待办口径/);
    const first = await run(f, "update", addPatch());
    assert.equal(first.code, "awaiting_approval");
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", addPatch());
    assert.equal(second.ok, true, second.text);
    // 顶层任务的 show 回话带名字（给模型核对用），但 artifact 里不能有。
    const shownAfter = await run(f, "show");
    assert.match(shownAfter.text, new RegExp(FAKE_GROUP));
    const rows = f.db.prepare("SELECT content FROM artifacts").all() as Array<{ content: unknown }>;
    const all = rows
      .map((r) =>
        r.content instanceof Uint8Array
          ? Buffer.from(r.content).toString("utf8")
          : Array.isArray(r.content)
            ? Buffer.from(r.content as number[]).toString("utf8")
            : String(r.content),
      )
      .join("\n");
    assert.equal(all.includes(FAKE_GROUP), false);
    assert.equal(all.includes(FAKE_A), false);
    assert.equal(all.includes(FAKE_B), false);
    assert.match(all, /已写入：/);
    const logs = f.logs.join("\n");
    assert.equal(logs.includes(FAKE_GROUP), false);
    assert.equal(logs.includes(FAKE_A), false);
    assert.equal(logs.includes(FAKE_B), false);
  } finally {
    f.cleanup();
  }
});

test("插件路径：createTodoRulesTool 从 params.add 读补丁，不丢", async () => {
  const f = fixture();
  try {
    const tool = createTodoRulesTool(f.deps, { rulesPath: f.rulesPath });
    const result = await tool.execute("call-plugin", {
      action: "update",
      task_id: firstTaskId(f.db),
      params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
    });
    assert.equal(result.details?.code, "awaiting_approval");
    assert.equal(listApprovals(f.db).length, 1);
    const card = approvalFor(f, listApprovals(f.db)[0]?.id ?? "");
    assert.deepEqual(card.args, {
      action: "update",
      params: { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } },
    });
  } finally {
    f.cleanup();
  }
});

test("端到端：批准后下一次 collectPersonalTodos 按三类新口径生效", async () => {
  const f = fixture();
  try {
    const patch = {
      add: {
        ignoreConversations: [{ source: "wecom", nameContains: FAKE_GROUP }],
        explicitOnlyTopics: [{ keywords: [FAKE_B] }],
        alwaysRemindTopics: [{ keywords: [FAKE_A] }],
      },
    };
    const first = await run(f, "update", patch);
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);

    const now = new Date("2026-12-14T12:00:00.000Z");
    const at = "2026-12-14T10:00:00.000Z";
    const ok = <T>(items: T[]) => Promise.resolve({ ok: true as const, items });
    const collection = await collectPersonalTodos({
      now: () => now,
      db: null,
      rulesPath: f.rulesPath,
      wecom: () =>
        ok([
          {
            messageId: "m-ignore",
            conversationId: "c-ignore",
            conversationName: FAKE_GROUP,
            sender: "someone",
            isSelf: false,
            sendTime: Date.parse(at) / 1000,
            text: "请你明天发材料",
          },
          {
            messageId: "m-always",
            conversationId: "c-a",
            conversationName: "general",
            sender: "someone",
            isSelf: false,
            sendTime: Date.parse(at) / 1000,
            text: `${FAKE_A} 有更新`,
          },
          {
            messageId: "m-explicit",
            conversationId: "c-b",
            conversationName: "general",
            sender: "someone",
            isSelf: false,
            sendTime: Date.parse(at) / 1000,
            text: `${FAKE_B} 只是提一句`,
          },
        ]),
    });
    const texts = collection.items.map((i) => i.text);
    assert.equal(texts.some((t) => t.includes("请你明天发材料")), false, "忽略会话没生效");
    assert.equal(texts.some((t) => t.includes(`${FAKE_A} 有更新`)), true, "总是提醒没生效");
    assert.equal(texts.some((t) => t.includes(`${FAKE_B} 只是提一句`)), false, "只认明确要求没生效");
  } finally {
    f.cleanup();
  }
});

test("写后读回失败：改名已成功时按成功返回，并在日志留警告", async () => {
  let armed = false;
  const fs: TodoRulesFs = {
    ...defaultFs,
    renameSync: (from, to) => {
      armed = true;
      defaultFs.renameSync(from, to);
    },
    readFileSync: (p, enc) => {
      if (armed && p.endsWith("todo-rules.json")) {
        throw Object.assign(new Error("read denied"), { code: "EPERM" });
      }
      return defaultFs.readFileSync(p, enc);
    },
  };
  const f = fixture({ fs });
  try {
    const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const first = await run(f, "update", patch);
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);
    assert.equal(normalizeTodoRules(rulesOnDisk(f.rulesPath)).alwaysRemindTopics.length, 1);
    assert.match(f.logs.join("\n"), /写后读回失败/);
  } finally {
    f.cleanup();
  }
});

test("锁竞争：EEXIST/EPERM/EBUSY/EACCES 都按拿不到重试，最终成功", async () => {
  const codes = ["EEXIST", "EPERM", "EBUSY", "EACCES"];
  let attempt = 0;
  const fs: TodoRulesFs = {
    ...defaultFs,
    openSync: (p, flags) => {
      if (p.endsWith(".lock") && attempt < codes.length) {
        const code = codes[attempt] ?? "EEXIST";
        attempt += 1;
        throw Object.assign(new Error("busy"), { code });
      }
      return defaultFs.openSync(p, flags);
    },
  };
  const f = fixture({ fs });
  try {
    const patch = { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } };
    const first = await run(f, "update", patch);
    approve(f, first.approvalId ?? "");
    const second = await run(f, "update", patch);
    assert.equal(second.ok, true, second.text);
    assert.equal(attempt, codes.length);
  } finally {
    f.cleanup();
  }
});

test("恢复重跑：run_epoch>0 时「已有这条」带恢复提示", async () => {
  const f = fixture();
  try {
    f.db.prepare("UPDATE tasks SET run_epoch = 1 WHERE id = ?").run(f.taskId);
    nodeFs.writeFileSync(f.rulesPath, JSON.stringify({ alwaysRemindTopics: [{ keywords: [FAKE_A] }] }), "utf8");
    const out = await run(f, "update", { add: { alwaysRemindTopics: [{ keywords: [FAKE_A] }] } });
    assert.equal(out.code, "bad_action");
    assert.match(out.text, /已有这条/);
    assert.match(out.text, /这轮是恢复重跑，上一轮可能已经写成了/);
  } finally {
    f.cleanup();
  }
});

test("主题键：含 NUL 的单个关键词和两个关键词不再算同一条", async () => {
  const f = fixture();
  try {
    const first = await run(f, "update", { add: { alwaysRemindTopics: [{ keywords: ["a\u0000b"] }] } });
    const second = await run(f, "update", { add: { alwaysRemindTopics: [{ keywords: ["a", "b"] }] } });
    assert.equal(first.code, "awaiting_approval");
    assert.equal(second.code, "awaiting_approval");
    assert.notEqual(second.approvalId, first.approvalId);
  } finally {
    f.cleanup();
  }
});

test("工具描述写明 show/update 与上限，参数表用 params.add / params.remove", () => {
  assert.match(TODO_RULES_TOOL_DESCRIPTION, /show/);
  assert.match(TODO_RULES_TOOL_DESCRIPTION, /update/);
  assert.match(TODO_RULES_TOOL_DESCRIPTION, /最多 10 条/);
  const props = (TODO_RULES_TOOL_PARAMETERS as { properties: Record<string, { properties?: Record<string, unknown> }> }).properties;
  assert.ok(props["action"]);
  assert.ok(props["params"]?.properties?.["add"]);
  assert.ok(props["params"]?.properties?.["remove"]);
});
