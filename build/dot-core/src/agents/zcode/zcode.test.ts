import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
    const result = detectZCode({
      env: { ...process.env, ZCODE_CJS: join(dir, "missing.cjs"), ZCODE_EXE: join(dir, "missing.exe"), ZCODE_BIN: "" },
      realHome: home,
      baseDir: join(dir, "probe"),
    });
    assert.equal(result.available, false);
    assert.equal(result.status, "not_installed");
    assert.equal(configHashesEqual(before, hashConfigRoots([join(home, ".zcode")])), true);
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
