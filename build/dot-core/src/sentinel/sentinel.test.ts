/**
 * src/sentinel/sentinel.test.ts —— Sentinel 权限系统的测试。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sentinel, getSentinel, DEFAULT_SENTINEL_POLICY } from "./index.ts";

function fixture(): { sentinel: Sentinel; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-test-"));
  const sentinel = new Sentinel(join(dir, "sentinel.json"));
  return {
    sentinel,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

test("sentinel：默认策略允许 files 读写", () => {
  const f = fixture();
  try {
    assert.equal(f.sentinel.check("files", "read").allowed, true);
    assert.equal(f.sentinel.check("files", "write").allowed, true);
    assert.equal(f.sentinel.check("files", "exec").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：desktop 默认允许读写但禁 exec", () => {
  const f = fixture();
  try {
    assert.equal(f.sentinel.check("desktop", "read").allowed, true);
    assert.equal(f.sentinel.check("desktop", "click").allowed, true);
    assert.equal(f.sentinel.check("desktop", "exec").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：exec 只允许 exec 类", () => {
  const f = fixture();
  try {
    assert.equal(f.sentinel.check("exec", "exec").allowed, true);
    assert.equal(f.sentinel.check("exec", "read").allowed, false);
    assert.equal(f.sentinel.check("exec", "write").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：bash 默认允许 exec 类（2026-12-15 真机漏注册被拒）", () => {
  const f = fixture();
  try {
    const v = f.sentinel.check("bash", undefined);
    assert.equal(v.allowed, true);
    assert.equal(v.category, "exec");
    assert.equal(f.sentinel.check("bash", "exec").allowed, true);
    assert.equal(f.sentinel.check("bash", "read").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：todo_rules show 读、update 写；未知服务仍拒", () => {
  const f = fixture();
  try {
    const show = f.sentinel.check("todo_rules", "show");
    assert.equal(show.allowed, true);
    assert.equal(show.category, "read");
    const update = f.sentinel.check("todo_rules", "update");
    assert.equal(update.allowed, true);
    assert.equal(update.category, "write");
    assert.equal(f.sentinel.check("unknown_service", "read").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：未知服务默认拒绝", () => {
  const f = fixture();
  try {
    const v = f.sentinel.check("unknown_service", "read");
    assert.equal(v.allowed, false);
    assert.ok(v.reason?.includes("未知服务"));
  } finally {
    f.cleanup();
  }
});

test("sentinel：setPermission 修改权限", () => {
  const f = fixture();
  try {
    // 默认 wechat 允许写
    assert.equal(f.sentinel.check("wechat", "send").allowed, true);

    // 关掉写权限
    f.sentinel.setPermission("wechat", { read: true, write: false, exec: false });
    assert.equal(f.sentinel.check("wechat", "send").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：持久化", () => {
  const f = fixture();
  try {
    f.sentinel.setPermission("files", { read: true, write: false, exec: false });
    const raw = readFileSync(join(f.sentinel["policyPath"] as string), "utf8");
    const saved = JSON.parse(raw);
    assert.equal(saved.files.write, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：动作分类", () => {
  const f = fixture();
  try {
    // read 类动作
    assert.equal(f.sentinel.check("browser", "read").category, "read");
    assert.equal(f.sentinel.check("browser", "screenshot").category, "read");

    // write 类动作
    assert.equal(f.sentinel.check("browser", "click").category, "write");
    assert.equal(f.sentinel.check("files", "edit").category, "write");

    // exec 类
    assert.equal(f.sentinel.check("exec", "exec").category, "exec");
  } finally {
    f.cleanup();
  }
});

test("sentinel：reset 恢复默认", () => {
  const f = fixture();
  try {
    f.sentinel.setPermission("files", { read: true, write: false, exec: true });
    f.sentinel.reset();
    assert.equal(f.sentinel.check("files", "write").allowed, true);
    assert.equal(f.sentinel.check("files", "exec").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：同一实例改策略文件后 check 生效（按需重载）", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-reload-"));
  try {
    const path = join(dir, "sentinel.json");
    const s = new Sentinel(path);
    assert.equal(s.check("files", "read").allowed, true);

    // 外部直接改文件（模拟用户运行时修改策略）：收紧 read、放开 exec
    writeFileSync(path, JSON.stringify({
      ...DEFAULT_SENTINEL_POLICY,
      files: { read: false, write: true, exec: true },
    }), "utf8");
    // 同 mtime/size 的极端情况由时间戳保证：写入内容不同 -> size/mtime 至少变一个
    assert.equal(s.check("files", "read").allowed, false);
    assert.equal(s.check("files", "exec").allowed, true);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("sentinel：策略文件损坏时沿用旧策略", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-corrupt-"));
  try {
    const path = join(dir, "sentinel.json");
    const s = new Sentinel(path);
    s.setPermission("files", { read: true, write: false, exec: false });
    assert.equal(s.check("files", "write").allowed, false);

    writeFileSync(path, "{ this is not json", "utf8");
    assert.equal(s.check("files", "write").allowed, false);
    assert.equal(s.check("files", "read").allowed, true);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("sentinel：getSentinel 接受临时 policyPath", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-singleton-"));
  try {
    const path = join(dir, "sentinel.json");
    writeFileSync(path, JSON.stringify({
      ...DEFAULT_SENTINEL_POLICY,
      wechat: { read: true, write: false, exec: false },
    }), "utf8");
    const s = getSentinel(path);
    assert.equal(s.check("wechat", "send").allowed, false);
    assert.equal(s.check("files", "read").allowed, true);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("sentinel：手机两只手在默认策略里（漏了会被当未知服务直接拒）", () => {
  const f = fixture();
  try {
    // phone 只读：读动作放行，写动作不归它。
    assert.equal(f.sentinel.check("phone", "status").allowed, true);
    assert.equal(f.sentinel.check("phone", "device_status").allowed, true);
    assert.equal(f.sentinel.check("phone", "files").allowed, true);
    assert.equal(f.sentinel.check("phone", "screen").allowed, true);
    assert.equal(f.sentinel.check("phone", "apps").allowed, true);
    assert.equal(f.sentinel.check("phone", "notifications").allowed, true);
    const history = f.sentinel.check("phone", "notification_history");
    assert.equal(history.allowed, true);
    assert.equal(history.category, "read");
    const usage = f.sentinel.check("phone", "app_usage");
    assert.equal(usage.allowed, true);
    assert.equal(usage.category, "read");
    assert.equal(f.sentinel.check("phone", "calls").allowed, true);
    // phone_task：看任务/等任务放行，下发/回答/补充/取消及确定性写动作算写（放行，真正的审批在闸门里）。
    assert.equal(f.sentinel.check("phone_task", "list").allowed, true);
    assert.equal(f.sentinel.check("phone_task", "status").allowed, true);
    assert.equal(f.sentinel.check("phone_task", "wait").allowed, true);
    for (const action of ["run", "answer", "steer", "cancel"]) {
      const v = f.sentinel.check("phone_task", action);
      assert.equal(v.allowed, true, action);
      assert.equal(v.category, "write", action);
    }
    for (const action of [
      "set_volume",
      "set_brightness",
      "set_auto_brightness",
      "set_sound_mode",
      "set_dnd",
      "set_hotspot",
      "set_flashlight",
      "set_screen_timeout",
      "media_control",
      "set_alarm",
      "set_timer",
    ]) {
      const v = f.sentinel.check("phone_task", action);
      assert.equal(v.allowed, true, action);
      assert.equal(v.category, "write", action);
      // phone 手仍是只读，新增写动作不能从 phone 漏出去
      assert.equal(f.sentinel.check("phone", action).allowed, false, action);
    }
    assert.equal(f.sentinel.check("phone_task", "exec").allowed, false);
  } finally {
    f.cleanup();
  }
});

test("sentinel：localmcp 在默认策略里，agents/result/list/status 读，其余写，禁 exec", () => {
  const f = fixture();
  try {
    assert.deepEqual(DEFAULT_SENTINEL_POLICY.localmcp, { read: true, write: true, exec: false });
    for (const action of ["agents", "result", "list", "status"]) {
      const v = f.sentinel.check("localmcp", action);
      assert.equal(v.allowed, true, action);
      assert.equal(v.category, "read", action);
    }
    for (const action of ["dispatch", "cancel", "other"]) {
      const v = f.sentinel.check("localmcp", action);
      assert.equal(v.allowed, true, action);
      assert.equal(v.category, "write", action);
    }
    assert.equal(f.sentinel.check("localmcp", "exec").allowed, false);
  } finally {
    f.cleanup();
  }
});
