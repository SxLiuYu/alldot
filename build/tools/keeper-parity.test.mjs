import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TOOLS = dirname(fileURLToPath(import.meta.url));
const ROOT = resolveRoot();
const KEEPER_PS1 = join(TOOLS, "keeper.ps1");
const KEEPER_PORTABLE = join(TOOLS, "keeper-portable.mjs");
const BASE = JSON.parse(readFileSync(join(TOOLS, "fixtures", "keeper-base-plan.json"), "utf8"));

function resolveRoot() {
  return join(TOOLS, "..", "..");
}

function merge(base, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === "object" && !Array.isArray(value) && out[key] && typeof out[key] === "object") out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function runPortable(planPath, dir) {
  const out = join(dir, "portable.json");
  const args = [KEEPER_PORTABLE, "-PlanFile", planPath, "-StateFile", join(dir, "keep.json"), "-BackupDir", join(dir, "backups"), "-JsonOut", out, "-NoLedger", "-NoState"];
  const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(readFileSync(out, "utf8"));
}

function runPowerShell(planPath, dir) {
  const out = join(dir, "powershell.json");
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", KEEPER_PS1, "-PlanFile", planPath, "-StateFile", join(dir, "keep-ps.json"), "-BackupDir", join(dir, "backups-ps"), "-JsonOut", out, "-NoLedger", "-NoState"];
  const result = spawnSync("powershell.exe", args, { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(readFileSync(out, "utf8"));
}

function comparable(result) {
  return {
    overall: result.overall,
    rows: result.rows.map((row) => ({ id: row.id, state: row.state, detail: row.detail, action: row.action || "" })),
    actions: result.actions.map((action) => ({ id: action.id, allowed: action.allowed, suppressedReason: action.suppressedReason || "", cmd: action.cmd })),
    disk: { freeMb: result.disk.freeMb, state: result.disk.state, pauseAdmission: result.disk.pauseAdmission },
    backups: { keep: result.backups.keep, willDelete: result.backups.willDelete, manual: result.backups.manual },
    balance: result.balance,
    recommendations: result.recommendations,
    dryRun: result.dryRun,
    execute: result.execute,
  };
}

test("keeper 共享 plan：便携实现满足同一契约，Windows 上与 PowerShell 逐项一致", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "keeper-parity-"));
  try {
    const cases = [
      ["healthy", BASE],
      ["disk-and-gateway", merge(BASE, { disk: { freeMb: 700 }, probes: { gateway: { ok: false, status: 0, error: "refused" } } })],
    ];
    for (const [name, plan] of cases) {
      const planPath = join(dir, `${name}.json`);
      writeFileSync(planPath, JSON.stringify(plan, null, 2));
      const portable = runPortable(planPath, dir);
      assert.equal(portable.overall, name === "healthy" ? "yellow" : "red", JSON.stringify(portable.rows));
      if (name === "disk-and-gateway") {
        assert.equal(portable.disk.pauseAdmission, true);
        assert.ok(portable.actions.some((action) => action.id === "start_gateway" && action.allowed));
      }
      if (process.platform === "win32") {
        const powershell = runPowerShell(planPath, dir);
        assert.deepEqual(comparable(portable), comparable(powershell), `${name}: portable 与 keeper.ps1 输出漂移`);
      } else {
        t.diagnostic("真实 PowerShell parity 仅在 Windows 执行；非 Windows 已运行同一共享 plan 与断言。");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
