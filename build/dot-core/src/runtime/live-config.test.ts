/**
 * src/runtime/live-config.test.ts —— 「改完马上生效」这一层的验收。
 *
 * 钉住三条：
 * 1. 文件里写了就用文件的值（哪怕启动时配置是 0）；
 * 2. 文件不在/写坏了 → 退回启动时那份，绝不放宽；
 * 3. 上限 4 写死：文件里写 9、写 -1、写 "abc" 都不会让 5/6 档自动通过。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { clampAutoApproveTier, createLiveAutoApproveMaxTier } from "./live-config.ts";
import { getDataClasses, setDataClasses } from "../gate/types.ts";

function tempDir(tag: string): string {
  const dir = join(tmpdir(), `dot-livecfg-${tag}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("clamp：只认 0..4，别的写法都夹回来", () => {
  assert.equal(clampAutoApproveTier(0), 0);
  assert.equal(clampAutoApproveTier(4), 4);
  assert.equal(clampAutoApproveTier(9), 4, "写再大也只到 4");
  assert.equal(clampAutoApproveTier(-3), 0);
  assert.equal(clampAutoApproveTier(2.7), 2);
  assert.equal(clampAutoApproveTier("3"), 3);
  assert.equal(clampAutoApproveTier("abc"), 0);
  assert.equal(clampAutoApproveTier(undefined), 0);
});

test("文件里写了就用文件的值", () => {
  const dir = tempDir("file");
  const p = join(dir, "config.json");
  writeFileSync(p, JSON.stringify({ approvals: { auto_approve_max_tier: 3 } }), "utf8");
  try {
    const read = createLiveAutoApproveMaxTier(p, 0);
    assert.equal(read(), 3, "启动时是 0，文件写了 3 就该按 3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("文件不在或写坏了：退回启动时的值，不放宽", () => {
  const dir = tempDir("broken");
  const missing = join(dir, "nope.json");
  assert.equal(createLiveAutoApproveMaxTier(missing, 2)(), 2);

  const broken = join(dir, "config.json");
  writeFileSync(broken, "{ 这不是 json", "utf8");
  assert.equal(createLiveAutoApproveMaxTier(broken, 1)(), 1);
  rmSync(dir, { recursive: true, force: true });
});

test("data_classes：文件读坏时回落到启动值，不把 off 放宽成 ask（M3）", () => {
  const dir = tempDir("dataclass-broken");
  const broken = join(dir, "config.json");
  writeFileSync(broken, "{ 这不是 json", "utf8");
  try {
    // 构造点都在 loadConfig 之后：模块态就是启动值。文件坏时只能保留它。
    const startup = { credential: "off" as const, browser_session: "ask" as const, chat_db: "ask" as const, trading_account: "ask" as const };
    setDataClasses(startup);
    const live = createLiveAutoApproveMaxTier(broken, 0);
    live();
    assert.equal(getDataClasses().credential, "off", "文件坏了不许把 off 放宽成 ask");
    // 文件坏时只能取模块态（启动值），不能回落到全 ask。
    setDataClasses(startup);
    createLiveAutoApproveMaxTier(broken, 0)();
    assert.equal(getDataClasses().credential, "off");
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("data_classes：文件读坏时保留用户当前值，启动 ask→拨 off→文件坏 不放宽回 ask", () => {
  const dir = tempDir("dataclass-stale-off");
  const broken = join(dir, "config.json");
  writeFileSync(broken, "{ 这不是 json", "utf8");
  try {
    const startup = { credential: "ask", browser_session: "ask", chat_db: "ask", trading_account: "ask" } as const;
    setDataClasses(startup);
    // 启动是 ask；用户后来把 credential 拨成 off（模块态即当前生效值）。
    setDataClasses({ ...startup, credential: "off" });
    const live = createLiveAutoApproveMaxTier(broken, 0);
    live();
    assert.equal(getDataClasses().credential, "off", "文件坏时不能把用户拨成的 off 放宽回启动的 ask");
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("data_classes：半截 config 缺键时不回退启动值，保住用户后来拨的 off", () => {
  const dir = tempDir("dataclass-partial");
  const p = join(dir, "config.json");
  // 只有 credential 键，其余三个键缺失。
  writeFileSync(p, JSON.stringify({ data_classes: { credential: "ask" } }), "utf8");
  try {
    const startup = { credential: "ask", browser_session: "ask", chat_db: "ask", trading_account: "ask" } as const;
    setDataClasses(startup);
    // 用户启动后把 browser_session 拨成 off（模块态），config.json 里没这个键。
    setDataClasses({ ...startup, browser_session: "off" });
    const live = createLiveAutoApproveMaxTier(p, 0);
    live();
    assert.equal(getDataClasses().browser_session, "off", "缺键不许拿启动值把 off 放宽回 ask");
    assert.equal(getDataClasses().credential, "ask", "文件里明确写的键照旧生效");
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshDataClasses：判档前按文件现读四类开关并推进 gate 模块态（M3）", () => {
  const dir = tempDir("dataclass-refresh");
  const p = join(dir, "config.json");
  writeFileSync(p, JSON.stringify({ data_classes: { credential: "off" } }), "utf8");
  try {
    setDataClasses(undefined);
    const live = createLiveAutoApproveMaxTier(p, 0);
    // 文件写了 credential=off，但第一次 read() 前模块态未被刷新；refreshDataClasses 显式触发。
    live.refreshDataClasses();
    assert.equal(getDataClasses().credential, "off");
    writeFileSync(p, JSON.stringify({ data_classes: { credential: "ask" } }), "utf8");
    // 20 秒缓存窗口内重复调用不重读；这里只验证钩子能推进一次，有效期语义沿用 CACHE_MS。
    live.refreshDataClasses();
    assert.equal(getDataClasses().credential, "off", "缓存窗口内不重读");
  } finally {
    setDataClasses(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
