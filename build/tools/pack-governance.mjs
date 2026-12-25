#!/usr/bin/env node
/**
 * build/tools/pack-governance.mjs —— 把 charlie 的治理内核组装成可独立发布的包。
 *
 * 治理内核 = 六档闸门（src/gate）+ 哈希链账本（src/ledger）+ 统一执行器与审批
 * （src/runtime/execution.ts、approval-service）+ 声明范围快照（src/hands/snapshot）
 * + 数据边界（src/security/untrusted）。市面消费级产品没有这套东西——它是 charlie
 * 最有开源价值的部分（市面评估 2026-11-29 的结论）。
 *
 * 做法（不挪动 charlie 的任何文件）：
 * 1. 从种子模块出发，沿相对导入走完可达闭包（只在 build/dot-core/src 内）；
 * 2. 把闭包按原相对布局镜像到 dist/governance-kernel/src/（相对导入保持有效）；
 * 3. 生成 package.json、README.md（六档表与审计口径）、NOTICE、LICENSE，以及一个
 *    只依赖包内代码的冒烟测试（六档判定 + 账本哈希链）；
 * 4. 跑冒烟测试：node --test dist/governance-kernel/smoke.test.mjs。
 *
 * dist/ 在 .gitignore（与 build/runtime 同理）；发布前在此目录 npm pack 即可。
 */

import { copyFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname as pathDirname } from "node:path";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(pathDirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC_ROOT = join(ROOT, "build", "dot-core", "src");
const DIST = join(ROOT, "dist", "governance-kernel");

const SEEDS = [
  "gate/index.ts",
  "ledger/index.ts",
  "runtime/execution.ts",
  "runtime/approval-service.ts",
  "hands/snapshot.ts",
  "security/untrusted.ts",
];

/** 从 import 语句里取相对导入（./ 或 ../，可省略 .ts 后缀）。 */
function relativeImports(source) {
  const out = [];
  const re = /(?:from\s*|import\s*\(\s*|import\s+)["'](\/?\.\/[^"']*|\.\.[^"']*)["']/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const spec = match[1];
    if (!spec.startsWith(".")) continue;
    out.push(spec.endsWith(".ts") ? spec : `${spec}.ts`);
  }
  return out;
}

function resolveImport(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  if (existsSync(base)) return base;
  if (existsSync(`${base}.ts`)) return `${base}.ts`;
  if (existsSync(join(base, "index.ts"))) return join(base, "index.ts");
  return null;
}

function walkClosure(seeds) {
  const queue = seeds.map((seed) => join(SRC_ROOT, seed));
  const seen = new Set();
  const outside = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    const rel = relative(SRC_ROOT, file);
    if (rel.startsWith("..") || rel.split(sep)[0] === "" || resolve(file).indexOf(SRC_ROOT) !== 0) {
      outside.add(relative(SRC_ROOT, file));
      continue;
    }
    seen.add(file);
    let source = "";
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const spec of relativeImports(source)) {
      const target = resolveImport(file, spec);
      if (target !== null && !seen.has(target)) queue.push(target);
    }
  }
  return { files: [...seen].sort(), outside: [...outside] };
}

function buildPackageJson(fileCount) {
  return JSON.stringify(
    {
      name: "charlie-governance-kernel",
      version: "0.1.0",
      description: "六档权限闸门 + 哈希链账本 + 审批状态机 + 声明范围快照 —— Charlie 的 agent 治理内核（可独立使用）",
      type: "module",
      license: "Apache-2.0",
      engines: { node: ">=22.5" },
      scripts: { test: "node --test smoke.test.mjs" },
      files: ["src", "smoke.test.mjs", "README.md", "NOTICE.md", "LICENSE"],
      kernel: { seedModules: SEEDS, filesIncluded: fileCount },
    },
    null,
    2,
  ) + "\n";
}

function buildKernelReadme(fileCount) {
  return `# charlie-governance-kernel

Charlie 的 agent 治理内核，从 [Charlie](https://github.com/) 的 dot-core 中按导入闭包
原样组装（${fileCount} 个文件，未改一行逻辑）。零 npm 依赖，只用 node:sqlite / node:test /
标准库；TypeScript 由 Node ≥22.5 的类型剥离直接运行。

## 它管什么

\`\`\`
任务 → 里程碑 → 步骤（每一次工具调用）──┐
                                        │ 全部进 SQLite 账本，events 为哈希链（篡改可检出）
六档闸门判定每一次工具调用：            │
  档1 只读放行并记账                    │
  档2 工作区内写：先快照，再放行        ├──> 审批状态机：幂等 / TTL / 90 秒无人应答
  档3 浏览器等可逆动作 + 单例锁         │     转 awaiting_approval，批准后从该步续跑
  档4 不可逆提交必问人                  │
  档5 身份与钱：不问，直接交人          │
  档6 删除/改系统/改凭据：直接拒        │
                                        │
崩溃恢复：run_epoch 围栏防双重写者；快照回退只动声明范围内的文件。
\`\`\`

## 三步上手

\`\`\`bash
node --test smoke.test.mjs   # 冒烟：六档判定 + 账本哈希链，无需任何配置
\`\`\`

\`\`\`js
import { judgeTier } from "./src/gate/index.ts";
import { openLedger, migrate, createTask } from "./src/ledger/index.ts";

judgeTier({ tool: "exec", action: "exec", command: "rm -rf /tmp/x" }); // → tier 6（直接拒）
const db = openLedger("./dot.db");
migrate(db);
createTask(db, { intent: "…", declared: { workspace: "…" }, source: "demo" });
\`\`\`

\`\`\`js
// 统一执行器：适配器只负责执行，判定在闸门，账本在 ledger（见 src/runtime/execution.ts）
import { GovernedExecutor } from "./src/runtime/execution.ts";
\`\`\`

## 边界（如实说）

- 这是约定式治理内核，不是沙箱：注入防御靠数据边界 + 系统规则
  （src/security/untrusted.ts），不做进程级隔离。
- 计划/派发/渠道层不在本包——它们在 Charlie 主仓库，依赖面完全不同。

## 出处

- 从 Charlie（dot-core）按导入闭包组装：node build/tools/pack-governance.mjs 可复现。
- 部分语义移植自 [zai-org/ZCode](https://github.com/zai-org/ZCode)（Apache-2.0），
  见各文件头说明。
`;
}

function main() {
  if (!existsSync(SRC_ROOT)) {
    console.error(`找不到 src：${SRC_ROOT}`);
    process.exit(2);
  }
  const seeds = SEEDS.map((seed) => {
    const path = join(SRC_ROOT, seed);
    if (!existsSync(path)) {
      console.error(`种子模块不存在：${seed}`);
      process.exit(2);
    }
    return seed;
  });
  const { files, outside } = walkClosure(seeds);
  console.log(`导入闭包：${files.length} 个文件${outside.length > 0 ? `（闭包外引用 ${outside.length} 个，已跳过）` : ""}`);

  for (const file of files) {
    const rel = relative(SRC_ROOT, file);
    const target = join(DIST, "src", rel);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  const licenseSource = join(ROOT, "LICENSE");
  if (existsSync(licenseSource)) copyFileSync(licenseSource, join(DIST, "LICENSE"));
  writeFileSync(join(DIST, "package.json"), buildPackageJson(files.length), "utf8");
  writeFileSync(join(DIST, "README.md"), buildKernelReadme(files.length), "utf8");
  writeFileSync(
    join(DIST, "NOTICE.md"),
    [
      "# NOTICE",
      "",
      "- 本包由 Charlie 的 dot-core 按导入闭包组装（build/tools/pack-governance.mjs）。",
      "- 部分语义移植自 zai-org/ZCode（Apache-2.0），见各源文件头部说明。",
      "- Charlie 主仓库的方案文档（dot-合并方案-详细版/v2-定稿）是治理口径的判定权威。",
    ].join("\n"),
    "utf8",
  );
  const smoke = `/**
 * 治理内核冒烟：六档判定 + 哈希链账本。只依赖包内代码。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { judgeTier } from "./src/gate/index.ts";
import { openLedger, migrate, createTask, beginStep, endStep, verifyChain } from "./src/ledger/index.ts";

test("六档：危险命令直接判 6 档；只读判 1 档", () => {
  assert.equal(judgeTier({ tool: "exec", action: "exec", command: "rm -rf /tmp/x" }).tier, 6);
  assert.equal(judgeTier({ tool: "read", action: "read", args: { path: "a.txt" } }).tier, 1);
});

test("账本：任务 → 步骤 → 哈希链完好；篡改可检出", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-smoke-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const task = createTask(db, { intent: "冒烟", declared: {}, source: "kernel" });
    const step = beginStep(db, {
      task_id: task.id, run_epoch: 0, kind: "tool", tool: "read",
      subject_key: "smoke:read", side_effect: "safe", tier: 1,
    });
    endStep(db, step.id, { status: "succeeded" });
    assert.equal(verifyChain(db).ok, true);
    db.prepare("UPDATE events SET payload_json = '{\\"tampered\\":true}' WHERE seq = 1").run();
    assert.equal(verifyChain(db).ok, false);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
`;
  writeFileSync(join(DIST, "smoke.test.mjs"), smoke, "utf8");
  console.log(`已组装：${DIST}`);
  console.log(`冒烟：node --test ${join(DIST, "smoke.test.mjs")}`);
}

main();
