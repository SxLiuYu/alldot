/**
 * src/longtask/longtask.test.ts —— 长程任务管理的测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LongTaskManager } from "./index.ts";

function fixture(config?: ConstructorParameters<typeof LongTaskManager>[1]): { mgr: LongTaskManager; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "longtask-test-"));
  const mgr = new LongTaskManager(dir, config);
  return {
    mgr,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

test("longtask：创建和获取检查点", () => {
  const f = fixture();
  try {
    const cp = f.mgr.checkpoint("task-1", { stage: "第一步", completedSteps: [0] });
    assert.equal(cp.taskId, "task-1");
    assert.equal(cp.stage, "第一步");
    assert.deepEqual(cp.completedSteps, [0]);

    const loaded = f.mgr.get("task-1");
    assert.ok(loaded);
    assert.equal(loaded.stage, "第一步");
  } finally {
    f.cleanup();
  }
});

test("longtask：更新检查点（合并已有数据）", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("task-2", { stage: "开始", completedSteps: [0], spentTokens: 100 });
    const cp = f.mgr.checkpoint("task-2", { stage: "进行中", completedSteps: [0, 1] });

    assert.equal(cp.stage, "进行中");
    assert.deepEqual(cp.completedSteps, [0, 1]);
    assert.equal(cp.spentTokens, 100); // 保留
  } finally {
    f.cleanup();
  }
});

test("longtask：超时判断", () => {
  const f = fixture({ defaultTimeoutMs: 1 }); // 1ms 超时
  try {
    f.mgr.checkpoint("task-3", { stage: "运行" });
    // 等一会儿就超时了
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        assert.equal(f.mgr.isTimedOut("task-3"), true);
        assert.equal(f.mgr.checkTimeout("task-3"), true);
        const cp = f.mgr.get("task-3");
        assert.equal(cp?.status, "timeout");
        resolve();
      }, 10);
    });
  } finally {
    f.cleanup();
  }
});

test("longtask：未超时", () => {
  const f = fixture({ defaultTimeoutMs: 60000 });
  try {
    f.mgr.checkpoint("task-4", { stage: "运行" });
    assert.equal(f.mgr.isTimedOut("task-4"), false);
  } finally {
    f.cleanup();
  }
});

test("longtask：elapsed>timeoutMs 的 running 检查点可恢复", () => {
  const f = fixture({ defaultTimeoutMs: 60_000 });
  try {
    f.mgr.checkpoint("stale-running", {
      stage: "执行第 5 步",
      startedAt: new Date(Date.now() - 120_000).toISOString(),
    });
    assert.equal(f.mgr.get("stale-running")?.status, "running");
    assert.equal(f.mgr.checkTimeout("stale-running"), true);
    assert.equal(f.mgr.get("stale-running")?.status, "timeout");
    assert.equal(f.mgr.canResume("stale-running"), true);
  } finally {
    f.cleanup();
  }
});

test("longtask：后续 checkpoint 不把 timeout 覆盖回 running", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("keep-timeout", { status: "timeout", lastError: "工人会话超时" });
    const cp = f.mgr.checkpoint("keep-timeout", { stage: "执行第 6 步", completedSteps: [1, 2, 3, 4, 5] });
    assert.equal(cp.status, "timeout");
    assert.equal(f.mgr.get("keep-timeout")?.status, "timeout");
    // 真机上旧工人在调度器标记之后还会再写一步；状态不能被它抹掉。
    assert.equal(f.mgr.canResume("keep-timeout"), true);
  } finally {
    f.cleanup();
  }
});

test("longtask：prune 删过期 running，留新鲜；done/failed 过期也删", () => {
  const f = fixture({ defaultTimeoutMs: 1000, maxResumes: 0 });
  try {
    const dir = (f.mgr as any).baseDir as string;
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 5000).toISOString();
    const now = new Date().toISOString();
    // checkpoint() 会把 checkpointAt 刷成现在，直接写文件模拟「进程被杀后的残留」。
    const put = (id: string, patch: Record<string, unknown>) => {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({
        taskId: id, stage: "x", completedSteps: [], artifacts: {}, spentTokens: 0,
        startedAt: old, checkpointAt: old, timeoutMs: 1000, status: "running",
        resumeCount: 0, ...patch,
      }));
    };
    put("stale", {});
    put("fresh", { startedAt: now, checkpointAt: now });
    put("live-long", { startedAt: old, checkpointAt: now }); // 跑得久但每步都在推进
    put("old-done", { status: "done" });
    put("old-failed", { status: "failed" });
    put("old-timeout", { status: "timeout" }); // 可恢复的不能删

    const m2 = new LongTaskManager(dir, { defaultTimeoutMs: 1000, maxResumes: 0 });
    assert.equal(m2.get("stale"), undefined);
    assert.equal(m2.get("old-done"), undefined);
    assert.equal(m2.get("old-failed"), undefined);
    assert.ok(m2.get("fresh"));
    assert.ok(m2.get("live-long"));
    assert.ok(m2.get("old-timeout"));
    assert.equal(existsSync(join(dir, "stale.json")), false);

    // 手动 prune 也幂等。
    assert.equal(m2.prune(), 0);
  } finally {
    f.cleanup();
  }
});

test("longtask：prune 清 7 天前的 timeout/paused，1 小时前的不动", () => {
  const f = fixture({ defaultTimeoutMs: 1000, maxResumes: 0 });
  try {
    const dir = (f.mgr as any).baseDir as string;
    mkdirSync(dir, { recursive: true });
    const put = (id: string, status: string, agoMs: number) => {
      const ts = new Date(Date.now() - agoMs).toISOString();
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({
        taskId: id, stage: "x", completedSteps: [], artifacts: {}, spentTokens: 0,
        startedAt: ts, checkpointAt: ts, timeoutMs: 1000, status,
        resumeCount: 0,
      }));
    };
    const day = 24 * 60 * 60 * 1000;
    put("old-timeout", "timeout", 8 * day);
    put("old-paused", "paused", 8 * day);
    put("recent-timeout", "timeout", 60 * 60 * 1000);
    put("recent-paused", "paused", 60 * 60 * 1000);

    const m2 = new LongTaskManager(dir, { defaultTimeoutMs: 1000, maxResumes: 0 });
    assert.equal(m2.get("old-timeout"), undefined);
    assert.equal(m2.get("old-paused"), undefined);
    assert.ok(m2.get("recent-timeout"));
    assert.ok(m2.get("recent-paused"));
    assert.equal(existsSync(join(dir, "old-timeout.json")), false);
    assert.equal(existsSync(join(dir, "recent-timeout.json")), true);
    assert.equal(m2.prune(), 0);
  } finally {
    f.cleanup();
  }
});

test("longtask：断点续跑", () => {
  const f = fixture({ maxResumes: 3 });
  try {
    f.mgr.checkpoint("task-5", { status: "timeout", stage: "做到一半", completedSteps: [0, 1, 2] });

    assert.equal(f.mgr.canResume("task-5"), true);
    const resumed = f.mgr.resume("task-5");
    assert.ok(resumed);
    assert.equal(resumed.status, "running");
    assert.equal(resumed.resumeCount, 1);
  } finally {
    f.cleanup();
  }
});

test("longtask：超过最大恢复次数不能再恢复", () => {
  const f = fixture({ maxResumes: 1 });
  try {
    f.mgr.checkpoint("task-6", { status: "timeout", resumeCount: 1 });
    assert.equal(f.mgr.canResume("task-6"), false);
    assert.equal(f.mgr.resume("task-6"), null);
  } finally {
    f.cleanup();
  }
});

test("longtask：恢复提示词", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("task-7", {
      stage: "处理数据",
      completedSteps: [0, 1],
      artifacts: { "0": "读取了文件", "1": "分析完成" },
      lastError: "连接超时",
    });

    const prompt = f.mgr.buildResumePrompt("task-7");
    assert.ok(prompt);
    assert.ok(prompt.includes("处理数据"));
    assert.ok(prompt.includes("0, 1"));
    assert.ok(prompt.includes("连接超时"));
    assert.ok(prompt.includes("不要重复"));
  } finally {
    f.cleanup();
  }
});

test("longtask：complete 删除检查点", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("task-8", { stage: "运行" });
    assert.equal(f.mgr.complete("task-8"), true);
    assert.equal(f.mgr.get("task-8"), undefined);
    assert.equal(f.mgr.complete("task-8"), false);
  } finally {
    f.cleanup();
  }
});

test("longtask：listResumable 只列超时和暂停", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("a", { status: "timeout" });
    f.mgr.checkpoint("b", { status: "paused" });
    f.mgr.checkpoint("c", { status: "running" });
    f.mgr.checkpoint("d", { status: "done" });

    const resumable = f.mgr.listResumable();
    assert.equal(resumable.length, 2);
    assert.ok(resumable.some((c) => c.taskId === "a"));
    assert.ok(resumable.some((c) => c.taskId === "b"));
  } finally {
    f.cleanup();
  }
});

test("longtask：持久化——新实例能读到", () => {
  const f = fixture();
  try {
    f.mgr.checkpoint("persist-1", { stage: "持久化测试", completedSteps: [0] });

    const dir = (f.mgr as any).baseDir as string;
    const m2 = new LongTaskManager(dir);
    const cp = m2.get("persist-1");
    assert.ok(cp);
    assert.equal(cp.stage, "持久化测试");
  } finally {
    f.cleanup();
  }
});
