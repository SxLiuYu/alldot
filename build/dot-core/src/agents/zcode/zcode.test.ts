import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { detectZCode } from "./detect.ts";
import { configHashesEqual, createIsolatedHome, hashConfigRoots } from "./isolation.ts";
// @ts-expect-error phase1 JS harness intentionally has no TypeScript declarations.
import { cleanupAcceptanceRoot, createHarness } from "../../../../tools/phase1/checks.mjs";

test("探测不到真 ZCode 时返回 not_installed，且不写用户目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-detect-test-"));
  try {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const before = hashConfigRoots([join(home, ".zcode")]);
    // LOCALAPPDATA 也要指到空目录：探测在 env/内嵌都不在时会回退到标准安装路径
    // （%LOCALAPPDATA%/Programs/ZCode），装了 ZCode 软件的机器上不隔离它，这条永远过不了
    //（2026-11-29 在装机机器上实测复现）。
    const emptyAppData = join(dir, "appdata-empty");
    mkdirSync(emptyAppData, { recursive: true });
    const result = detectZCode({
      env: {
        ...process.env,
        LOCALAPPDATA: emptyAppData,
        ZCODE_CJS: join(dir, "missing.cjs"),
        ZCODE_EXE: join(dir, "missing.exe"),
        ZCODE_BIN: "",
      },
      realHome: home,
      baseDir: join(dir, "probe"),
      // 内嵌引擎位与本机真实安装都不参与这条断言：它只证明「全都不在」时的行为。
      bundledCjs: join(dir, "missing-bundled.cjs"),
    });
    assert.equal(result.available, false);
    assert.equal(result.status, "not_installed");
    assert.equal(configHashesEqual(before, hashConfigRoots([join(home, ".zcode")])), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** 写一个响应 --version 的假引擎，模拟内嵌的 zcode.cjs。 */
function writeFakeEngine(dir: string, version: string): string {
  const bundled = join(dir, "runtime", "zcode", "zcode.cjs");
  mkdirSync(dirname(bundled), { recursive: true });
  writeFileSync(bundled, `if (process.argv.includes("--version")) { console.log("${version}"); process.exit(0); }\n`);
  return bundled;
}

test("内嵌引擎：build/runtime/zcode/zcode.cjs 存在即可用，无需安装 ZCode 软件", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-bundled-test-"));
  try {
    const bundled = writeFakeEngine(dir, "zcode-bundled/0.0.1");
    const result = detectZCode({
      env: { ...process.env, ZCODE_CJS: "", ZCODE_EXE: "", ZCODE_BIN: "", LOCALAPPDATA: join(dir, "no-such-localappdata") },
      realHome: join(dir, "home"),
      baseDir: join(dir, "probe"),
      bundledCjs: bundled,
    });
    assert.equal(result.available, true);
    assert.equal(result.runtime, "node");
    assert.equal(result.zcodeCjs, bundled);
    assert.match(result.version ?? "", /zcode-bundled/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("env 显式指定的引擎优先于内嵌引擎", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-precedence-test-"));
  try {
    const bundled = writeFakeEngine(dir, "zcode-bundled/0.0.1");
    const explicit = join(dir, "explicit.cjs");
    writeFileSync(explicit, `if (process.argv.includes("--version")) { console.log("zcode-explicit/0.0.2"); process.exit(0); }\n`);
    const result = detectZCode({
      env: { ...process.env, ZCODE_CJS: explicit, ZCODE_EXE: "", ZCODE_BIN: "", LOCALAPPDATA: join(dir, "no-such-localappdata") },
      realHome: join(dir, "home"),
      baseDir: join(dir, "probe"),
      bundledCjs: bundled,
    });
    assert.equal(result.available, true);
    assert.equal(result.zcodeCjs, explicit);
    assert.match(result.version ?? "", /zcode-explicit/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("隔离 HOME 只读复制凭据，清理后无残留", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-isolation-test-"));
  try {
    const realHome = join(dir, "real-home");
    const credentials = join(realHome, ".zcode", "v2");
    mkdirSync(credentials, { recursive: true });
    writeFileSync(join(credentials, "credentials.json"), '{"token":"fixture"}');
    const before = hashConfigRoots([join(realHome, ".zcode")]);
    const home = createIsolatedHome({ baseDir: join(dir, "runtime"), realHome });
    assert.equal(readFileSync(join(home.home, ".zcode", "v2", "credentials.json"), "utf8"), '{"token":"fixture"}');
    assert.equal(configHashesEqual(before, hashConfigRoots([join(realHome, ".zcode")])), true);
    const isolatedDir = home.dir;
    home.cleanup();
    assert.equal(readFileSync(join(realHome, ".zcode", "v2", "credentials.json"), "utf8"), '{"token":"fixture"}');
    let exists = true;
    try { readFileSync(join(isolatedDir, "home", ".zcode", "v2", "credentials.json")); } catch { exists = false; }
    assert.equal(exists, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fixture ZCode 走完委派、验收与结构化收尾", async () => {
  const h = await createHarness("zcode-unit");
  try {
    const result = await h.manager.delegate(h.contract(), { fixtureScenario: "allow-write", timeoutMs: 10_000 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.path, "zcode");
    assert.ok(result.sessionId);
    assert.ok(result.stepIds.length >= 2);
    assert.equal(h.manager.activeProcessCount, 0);
  } finally {
    await h.close();
    cleanupAcceptanceRoot();
  }
});
