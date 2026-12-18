/**
 * build/tools/install-proactive-triggers.test.mjs —— 工单 08：触发器安装 CLI 验收。
 *
 * 只往临时目录写，不碰真实 ~/.allbot/dot/triggers.json；确认 CLI 接受目录/完整路径参数，
 * 重复运行幂等，且脚本/模块里没有写死的本机绝对路径。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main } from "./install-proactive-triggers.mjs";

function runCli(argv, deps = {}) {
  const logs = [];
  const errors = [];
  const consoleObj = {
    log: (...args) => logs.push(args.join(" ")),
    error: (...args) => errors.push(args.join(" ")),
  };
  const processObj = { exitCode: 0 };
  const result = main(argv, { consoleObj, processObj, homeDir: deps.homeDir, cwd: deps.cwd });
  return { ...result, logs, errors, exitCode: processObj.exitCode };
}

test("触发器安装 CLI：传入临时状态目录 → 写 triggers.json 四条；重复运行不重复建", () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-install-cli-"));
  const stateDir = join(dir, "dot-state");
  try {
    const first = runCli(["--dir", stateDir, "--workspace", join(dir, "ws"), "--json"]);
    assert.equal(first.exitCode, 0, first.errors.join("\n"));
    assert.equal(first.created.length, 4);
    const path = join(stateDir, "triggers.json");
    assert.equal(existsSync(path), true);
    const list = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(list.length, 4);
    assert.deepEqual(list.map((x) => x.name), [
      "交易时段行情监控",
      "盘前外围行情",
      "AI 领域巡检",
      "早晚提醒（用药提醒）",
    ]);

    const second = runCli([path, "--workspace", join(dir, "ws")]);
    assert.equal(second.exitCode, 0, second.errors.join("\n"));
    assert.equal(second.created.length, 0);
    assert.match(second.logs.join("\n"), /新建 0 条，跳过 4 条/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("触发器安装 CLI：默认路径走 homeDir，不写死本机用户目录；未知参数退出码 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-install-home-"));
  try {
    const out = runCli([], { homeDir: dir, cwd: join(dir, "repo") });
    assert.equal(out.exitCode, 0, out.errors.join("\n"));
    assert.equal(out.path, join(dir, ".allbot", "dot", "triggers.json"));
    assert.equal(existsSync(out.path), true);
    const list = JSON.parse(readFileSync(out.path, "utf8"));
    assert.equal(list.length, 4);
    assert.equal(list[0].condition.workspace, join(dir, "repo"), "工作区默认当前目录");

    const bad = runCli(["--nope"]);
    assert.equal(bad.exitCode, 2);
    assert.match(bad.errors.join("\n"), /未知参数/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("触发器安装脚本/模块源码不含写死的本机绝对路径", () => {
  const script = readFileSync(new URL("./install-proactive-triggers.mjs", import.meta.url), "utf8");
  const moduleSrc = readFileSync(new URL("../dot-core/src/proactive/install-triggers.ts", import.meta.url), "utf8");
  const hardcoded = /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9_.-]+/i;
  assert.equal(hardcoded.test(script), false, "CLI 脚本不写死本机用户目录");
  assert.equal(hardcoded.test(moduleSrc), false, "安装模块不写死本机用户目录");
});
