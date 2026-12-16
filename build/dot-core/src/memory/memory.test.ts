/**
 * src/memory/memory.test.ts —— 跨会话记忆的测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, buildMemoryContext } from "./index.ts";

function fixture(): { store: MemoryStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mem-test-"));
  const store = new MemoryStore(join(dir, "memory.jsonl"));
  return {
    store,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

test("memory：添加和检索记忆", () => {
  const f = fixture();
  try {
    f.store.add("user", "用户喜欢中文回复", { scope: ["回复", "语言"] });
    f.store.add("task", "之前归档过 PDF 文件", { scope: ["pdf", "归档"] });

    assert.equal(f.store.count(), 2);

    const results = f.store.search("帮我归档 PDF 文件");
    assert.ok(results.length > 0);
    assert.ok(results.some((r) => r.entry.content.includes("PDF")));
  } finally {
    f.cleanup();
  }
});

test("memory：用户偏好加权更高", () => {
  const f = fixture();
  try {
    f.store.add("user", "喜欢用暗色主题", { scope: ["主题"] });
    f.store.add("task", "主题相关任务经验", { scope: ["主题"] });

    const results = f.store.search("换个主题");
    assert.ok(results.length >= 2);
    // user 类记忆排前面（加权 1.3）
    assert.equal(results[0].entry.kind, "user");
  } finally {
    f.cleanup();
  }
});

test("memory：持久化和重新加载", () => {
  const f = fixture();
  try {
    f.store.add("user", "记住这一点", { confidence: 0.9 });
    const path = join(f.store["path"] as string);

    // 新建 store 读同一个文件
    const store2 = new MemoryStore(path);
    assert.equal(store2.count(), 1);
    assert.equal(store2.all()[0].content, "记住这一点");
  } finally {
    f.cleanup();
  }
});

test("memory：buildMemoryContext 生成提示词上下文", () => {
  const f = fixture();
  try {
    f.store.add("user", "用户是开发者，喜欢简洁回复", { scope: ["开发者"] });
    f.store.add("task", "之前用 Node.js 处理过文件", { scope: ["node", "文件"] });

    const ctx = buildMemoryContext(f.store, "帮我处理 Node.js 文件");
    assert.ok(ctx.includes("用户偏好"));
    assert.ok(ctx.includes("相关经验"));
  } finally {
    f.cleanup();
  }
});

test("memory：空查询返回空", () => {
  const f = fixture();
  try {
    f.store.add("user", "test", {});
    const results = f.store.search("");
    // 空查询不该命中 scope 或关键词
    assert.equal(results.length, 0);
  } finally {
    f.cleanup();
  }
});

test("memory：confidence 影响排序", () => {
  const f = fixture();
  try {
    f.store.add("task", "匹配关键词的低置信度记忆", { scope: ["关键词"], confidence: 0.2 });
    f.store.add("task", "匹配关键词的高置信度记忆", { scope: ["关键词"], confidence: 0.9 });

    const results = f.store.search("关键词测试");
    assert.equal(results[0].entry.confidence, 0.9);
  } finally {
    f.cleanup();
  }
});

test("memory：profile kind 能存能列能重加载", () => {
  const f = fixture();
  try {
    f.store.add("profile", "用户叫小明，在上海工作", { scope: ["小明", "上海"], source: "user-said" });
    f.store.add("profile", "用 ThinkPad 做主力开发机", { scope: ["ThinkPad"], source: "user-said" });
    f.store.add("task", "profile 之外的一条", { source: "t-1" });

    assert.equal(f.store.listByKind("profile").length, 2);
    assert.equal(f.store.listByKind("user").length, 0);
    // 重新打开 store 仍能读到
    const store2 = new MemoryStore((f.store as unknown as { "path": string })["path"]);
    assert.equal(store2.listByKind("profile").length, 2);
  } finally {
    f.cleanup();
  }
});

test("memory：remove 能删且自动落盘，删不到返回 false", () => {
  const f = fixture();
  try {
    const path = (f.store as unknown as { "path": string })["path"];
    const e1 = f.store.add("user", "偏好中文", { source: "user-said" });
    f.store.add("user", "偏好暗色", { source: "user-said" });

    assert.equal(f.store.remove("no-such-id"), false);
    assert.equal(f.store.remove(e1.id), true);
    assert.equal(f.store.count(), 1);

    // 重新打开文件确认落盘
    const store2 = new MemoryStore(path);
    assert.equal(store2.count(), 1);
    assert.equal(store2.all()[0]?.content, "偏好暗色");
  } finally {
    f.cleanup();
  }
});

test("memory：userPreferences 按置信度排序，[禁止]+task: 来源降权", () => {
  const f = fixture();
  try {
    // 置信度 0.7 的普通用户偏好
    f.store.add("user", "默认用中文回复", { confidence: 0.7, source: "user-said" });
    // 置信度 0.9 的 [禁止] 且来源 task:* → 应被降权排在后面
    f.store.add("user", "[禁止] 不要自动跑 shell 命令", { confidence: 0.9, source: "task:t-1" });
    // 置信度 0.6 但显式说过的禁止来源 auto-extract → 不降权（task:* 门槛）
    f.store.add("user", "[禁止] 别发邮件打扰我", { confidence: 0.6, source: "auto-extract" });

    const prefs = f.store.userPreferences();
    assert.equal(prefs.length, 3);
    // 被降权的那条应排最后
    assert.equal(prefs[2].content, "[禁止] 不要自动跑 shell 命令");
    // 前两条谁排第一看置信度，"默认用中文回复" 置信度 0.7、"[禁止] 别发邮件" 置信度 0.6
    assert.equal(prefs[0].content, "默认用中文回复");
  } finally {
    f.cleanup();
  }
});

test("memory：注入侧 excludeOneOff 剔除单次任务约束，界面看全量", () => {
  const f = fixture();
  try {
    // 长跑偏好：用户当面说的习惯，来源不是任何任务
    f.store.add("user", "[习惯] 中文回复", { confidence: 0.7, source: "auto-extract" });
    // 单次任务约束：某次任务里说的「不要用 exec」，来源是那个任务
    f.store.add("user", "[禁止] 用 exec 和 desktop", { confidence: 0.9, source: "task:task_abc" });
    // 模型提炼的单任务做法（llm:task_* 来源）
    f.store.add("user", "写文档只读点名的段落", { confidence: 0.85, source: "llm:task_def" });

    const injected = f.store.userPreferences({ excludeOneOff: true });
    assert.equal(injected.length, 1, "注入侧只留长期偏好");
    assert.equal(injected[0].content, "[习惯] 中文回复");

    const full = f.store.userPreferences();
    assert.equal(full.length, 3, "界面看全量不受影响");
  } finally {
    f.cleanup();
  }
});

test("memory：status=superseded 与 valid_until 缺省时按 active 算且不过滤", () => {
  const f = fixture();
  try {
    // 新字段读不到缺省仍能算 active，不会被 userPreferences 过滤掉
    f.store.add("user", "偏好中文", { confidence: 0.8, source: "s1" });
    // valid_until 过期的那条应被过滤
    f.store.add("user", "过期偏好", { confidence: 1.0, source: "s2", valid_until: "2000-01-01T00:00:00Z" });
    // status 显式 superseded 的应被过滤
    f.store.add("user", "被取代的偏好", { confidence: 1.0, source: "s3", status: "superseded" });

    const prefs = f.store.userPreferences();
    assert.equal(prefs.length, 1);
    assert.equal(prefs[0].content, "偏好中文");
  } finally {
    f.cleanup();
  }
});

test("memory：相关经验不注入 [禁止] 单次约束与零信息流水，但有用经验要留着", () => {
  const f = fixture();
  try {
    f.store.add("task", "[禁止] 用 exec 和 desktop，不编造功能", { scope: ["exec", "desktop"] });
    f.store.add("task", "成功完成：在练习文件夹里写一个说明文件。结果：任务成功完成", {
      scope: ["练习", "文件"],
    });
    f.store.add("task", "失败教训：在 D:/项目/t0 整理接口清单失败，原因：到 40 步还没收工", {
      scope: ["t0", "接口", "整理"],
    });

    const injected = buildMemoryContext(f.store, "整理 t0 的接口文档");
    assert.ok(!injected.includes("[禁止]"), `单次约束还在：${injected}`);
    assert.ok(!injected.includes("结果：任务成功完成"), `零信息流水还在：${injected}`);
    assert.ok(injected.includes("40 步还没收工"), `有用的失败教训被误伤：${injected}`);

    const exp = f.store.taskExperience("整理 t0 的接口文档");
    assert.equal(exp.length, 1);
    assert.match(exp[0].content, /^失败教训/);
  } finally {
    f.cleanup();
  }
});

test("memory：中文片段检索——「股票」能命中长句里的股票记忆", () => {
  const f = fixture();
  try {
    f.store.add("user", "用户主要做股票短线，每天收盘后复盘涨停板和量能", { confidence: 0.9 });
    f.store.add("task", "之前帮他整理过桌面截图，按月份归档", { confidence: 0.8 });

    const hits = f.store.search("股票");
    assert.ok(hits.length > 0, "「股票」不该一条都搜不到");
    assert.match(hits[0].entry.content, /股票短线/);
  } finally {
    f.cleanup();
  }
});

test("memory：注入按字数预算取更多条，profile 进用户档案", () => {
  const f = fixture();
  try {
    f.store.add("profile", "用户叫老刘，在上海，用 Windows 电脑", { confidence: 0.95, source: "user-said" });
    for (let i = 0; i < 8; i++) {
      f.store.add("user", `长期偏好第${i}条：回复要短`, { confidence: 0.9 - i * 0.05, source: "user-said" });
    }

    const ctx = buildMemoryContext(f.store, "随便聊聊");
    assert.ok(ctx.includes("用户档案"));
    assert.ok(ctx.includes("老刘"));
    const bullets = ctx.split("\n").filter((l) => l.startsWith("- ") && l.includes("长期偏好第"));
    assert.equal(bullets.length, 8, "8 条短偏好都在预算内，不该只取 5 条");
  } finally {
    f.cleanup();
  }
});

test("memory：把历史里的人物信息升级成 profile，幂等且不动单次任务来源", () => {
  const f = fixture();
  try {
    const a = f.store.add("user", "我叫老刘，在上海工作", { source: "user-said" });
    const b = f.store.add("user", "回复要短一点", { source: "user-said" });
    const c = f.store.add("user", "我在做股票短线", { source: "task:t-1" });

    const dry = f.store.promoteProfileCandidates({ dryRun: true });
    assert.deepEqual(dry.map((e) => e.id), [a.id]);
    assert.equal(f.store.profileEntries().length, 0, "dryRun 不能落盘");

    const hits = f.store.promoteProfileCandidates();
    assert.deepEqual(hits.map((e) => e.id), [a.id]);
    assert.equal(f.store.profileEntries().length, 1);
    assert.equal(f.store.promoteProfileCandidates().length, 0, "第二次跑应无事可做（幂等）");
    assert.equal(f.store.all().find((e) => e.id === b.id)?.kind, "user");
    assert.equal(f.store.all().find((e) => e.id === c.id)?.kind, "user", "单次任务来源不动");

    const reopened = new MemoryStore((f.store as unknown as { "path": string })["path"]);
    assert.equal(reopened.profileEntries().length, 1, "迁移结果要落盘");
  } finally {
    f.cleanup();
  }
});

test("memory：界面删条目后工人整理 replaceAll 不复活已删记忆（R2/M1）", () => {
  const dir = mkdtempSync(join(tmpdir(), "mem-replaceall-"));
  try {
    const memPath = join(dir, "memory.jsonl");
    // 工人单例：先用旧快照载入两条（含稍后被界面删的那条）。
    const worker = new MemoryStore(memPath);
    const doomed = worker.add("user", "以后都用中文回复", { scope: ["回复"] });
    const keep = worker.add("task", "保留的", { scope: ["留"] });

    // 另一进程（界面）删掉 doomed，落盘只留 keep。
    const ui = new MemoryStore(memPath);
    assert.equal(ui.remove(doomed.id), true);

    // dream 整理：调用点先 reload 对齐磁盘，再 consolidate 后整份写回（24h 分支的等价形态）。
    worker.reload();
    worker.replaceAll(worker.all());

    const onDisk = new MemoryStore(memPath).all();
    const ids = onDisk.map((e) => e.id);
    assert.equal(ids.includes(doomed.id), false, "界面删掉的条目不许被整理写回复活");
    assert.equal(ids.includes(keep.id), true, "别的条目不能丢");
    // 注入前 reload 后，工人单例也不该再把删掉的偏好塞回工人提示词。
    worker.reload();
    const ctx = buildMemoryContext(worker, "回复用户");
    assert.equal(ctx.includes("以后都用中文回复"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("memory：profile 注入上限 8 条（600 字内），第 5 条身份信息不会被挤掉", () => {
  const f = fixture();
  try {
    f.store.add("profile", "用户叫于金泽，在集成运维部工作", { confidence: 0.7, source: "user-said" });
    f.store.add("profile", "用户希望被称为 Jinze", { confidence: 0.8, source: "user-said" });
    f.store.add("profile", "用户偏好文件交付", { confidence: 0.8, source: "user-said" });
    f.store.add("profile", "用户偏好截图交付", { confidence: 0.8, source: "user-said" });
    f.store.add("profile", "用户在党支部", { confidence: 0.95, source: "user-said" });
    const ctx = buildMemoryContext(f.store, "你好", { sections: ["profile"] });
    assert.ok(ctx.includes("于金泽"), "第 5 条低置信度身份也要注入");
    assert.ok(ctx.includes("Jinze"));
    const bullets = ctx.split("\n").filter((l) => l.startsWith("- "));
    assert.equal(bullets.length, 5);
  } finally {
    f.cleanup();
  }
});
