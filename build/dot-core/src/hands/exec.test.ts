/**
 * src/hands/exec.test.ts —— 命令手的验收。
 *
 * 钉住五件事（都是真机上踩过或会踩的）：
 * 1. 只读命令（git status / node -v 这类）判第 1 档、直接跑、输出进账本；
 * 2. 带 shell 语法（管道、重定向、&&）→ 当场拒，不记账（我们没有 shell）；
 * 3. 白名单外的程序 → 当场拒（`rm`、`curl` 这种不许出现）；
 * 4. cwd 越界（绝对路径、`..`）→ 拒；
 * 5. 命令退出码非零 → 记 failed 步，正文带上输出（模型能照着改）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getArtifact, listApprovals, listSnapshots, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import { runExecHand, splitCommand } from "./exec.ts";

interface Fixture {
  db: ReturnType<typeof makeTempDb>;
  config: DotCoreConfig;
  workspace: string;
  cleanup: () => void;
}

function fixture(): Fixture {
  const t = makeTempDb();
  migrate(t.db);
  const workspace = mkdtempSync(join(tmpdir(), "dot-exec-ws-"));
  return {
    db: t,
    config: defaultConfig(),
    workspace,
    cleanup: () => {
      rmSync(workspace, { recursive: true, force: true });
      t.cleanup();
    },
  };
}

function taskWithWorkspace(f: Fixture, workspace: string | null, intent = "跑测试"): string {
  const id = createTask(f.db.db, { intent, state: "running" });
  if (workspace !== null) {
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace }), id);
  }
  return id;
}

test("splitCommand：按空白拆，引号里的空格不拆", () => {
  assert.deepEqual(splitCommand("node --test"), ["node", "--test"]);
  assert.deepEqual(splitCommand('git commit -m "a b"'), ["git", "commit", "-m", "a b"]);
  assert.deepEqual(splitCommand("   "), []);
});

test("命令手：只读命令判第 1 档、真跑、输出进账本", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: "node --version" } },
    );
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 1, "只读命令应该一档放行");
    assert.match(out.text, /v\d+\./);

    const steps = listSteps(f.db.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "exec");
    assert.equal(steps[0]?.status, "succeeded");
  } finally {
    f.cleanup();
  }
});

test("命令手：会执行代码的命令（node -e / node --test）要人批，不当只读放行", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    for (const cmd of ['node -e "1+1"', "node --test"]) {
      const out = await runExecHand({ db: f.db.db, config: f.config }, { taskId, action: "run", params: { cmd } });
      assert.equal(out.ok, false, cmd);
      assert.equal(out.code, "awaiting_approval", `${cmd} 应该出请示卡`);
    }
  } finally {
    f.cleanup();
  }
});

test("命令手：四类凭据自动同意开到 4 档仍出卡、卡留 pending（exec 端到端，N4）", async () => {
  const f = fixture();
  try {
    f.config.approvals.auto_approve_max_tier = 4; // 故意开到上限
    // 临时工作区里造 .aws/credentials 路径（A2 只认路径文本，不要求文件真存在），
    // 不依赖真实用户目录，换机器/换用户也能跑。
    const taskId = taskWithWorkspace(f, f.workspace);
    const credPath = join(f.workspace, ".aws", "credentials").replaceAll("\\", "/");
    mkdirSync(join(f.workspace, ".aws"), { recursive: true });
    writeFileSync(credPath, "SECRET-DUMMY-CONTENT\n", "utf8");
    // 靠 A2 的 dataClass 压住 autoMax；走完整手壳而非只调 judgeTier。
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: `cat "${credPath}"` } },
    );
    assert.equal(out.ok, false, out.text);
    assert.equal(out.code, "awaiting_approval", `auto=4 时凭据读取仍要出卡：${out.text}`);
    assert.equal(out.tier, 4);
    assert.ok(out.approvalId !== null);
    const card = listApprovals(f.db.db).find((a) => a.id === out.approvalId);
    assert.ok(card && card.status === "pending", "auto=4 不能把凭据卡自动批掉");
  } finally {
    f.cleanup();
  }
});

test("命令手：带 shell 语法当场拒，不记账", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    for (const cmd of ["node -v | findstr v", "node -v && node -v", "node -v > out.txt", "node $(echo -v)"]) {
      const out = await runExecHand({ db: f.db.db, config: f.config }, { taskId, action: "run", params: { cmd } });
      assert.equal(out.ok, false, cmd);
      assert.equal(out.code, "bad_action");
      // 拒的时候要告诉模型怎么改写，不然它只会换个管道再撞一次
      assert.match(out.text, /替代写法/);
      assert.match(out.text, /wc -l/);
    }
    assert.equal(listSteps(f.db.db, taskId).length, 0, "拒了不记账");
  } finally {
    f.cleanup();
  }
});

test("命令手：白名单外的程序当场拒", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    for (const cmd of ["rm -rf .", "curl http://x", "powershell -c dir", "cmd /c dir"]) {
      const out = await runExecHand({ db: f.db.db, config: f.config }, { taskId, action: "run", params: { cmd } });
      assert.equal(out.ok, false, cmd);
      assert.equal(out.code, "bad_action");
      assert.match(out.text, /不在允许的命令名单里/);
    }
  } finally {
    f.cleanup();
  }
});

test("命令手：cwd 越界（绝对路径 / ..）拒", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    for (const cwd of ["C:/Windows", "../.."]) {
      const out = await runExecHand(
        { db: f.db.db, config: f.config },
        { taskId, action: "run", params: { cmd: "node -v", cwd } },
      );
      assert.equal(out.ok, false, `cwd=${cwd}`);
    }
  } finally {
    f.cleanup();
  }
});

test("命令手：没声明工作区 → workspace_missing", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, null, "跑一下测试");
    const out = await runExecHand({ db: f.db.db, config: f.config }, { taskId, action: "run", params: { cmd: "node -v" } });
    assert.equal(out.ok, false);
    assert.equal(out.code, "workspace_missing");
  } finally {
    f.cleanup();
  }
});

test("命令手：退出码非零 → 记 failed 步，正文带输出", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    // 临时目录不是 git 仓库：`git log` 只读、一档放行，但会以非零退出码收场。
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: "git log --oneline -1" } },
    );
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "command_failed");
    assert.match(out.text, /退出码/);
    const steps = listSteps(f.db.db, taskId);
    assert.equal(steps[0]?.status, "failed");
  } finally {
    f.cleanup();
  }
});

test("命令手：wc 算只读、第 1 档直接跑（真机上被白名单拦过）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    writeFileSync(join(f.workspace, "a.txt"), "1\n2\n3\n", "utf8");
    const outcome = await runExecHand(
      { db: f.db.db, config: f.config, snapshotsRoot: join(f.workspace, ".snap") },
      { taskId, action: "run", params: { cmd: "wc -l a.txt" } },
    );
    assert.equal(outcome.ok, true, outcome.text);
    assert.equal(outcome.tier, 1, "只读命令不该出请示卡");
    assert.match(outcome.text, /3/);
  } finally {
    f.cleanup();
  }
});

test("命令手：rg 不带路径不会挂在 stdin 上（stdin ignore，2026-11-29 真机教训）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const started = Date.now();
    // rg 在 stdin 非 TTY 且没给路径时会改读 stdin：管道 stdin 下永远等不到 EOF，
    // 真机上挂满 120 秒被超时中止。stdin 关掉后应立即以空输入结束。
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: 'rg -N --no-heading "标题"' } },
    );
    const elapsed = Date.now() - started;
    // 关键断言：不再挂满超时窗口（修前 120058ms），命令立即以 rg 自己的退出码结束
    assert.ok(elapsed < 30_000, `rg 不该挂在 stdin 上：耗时 ${elapsed}ms`);
    assert.notEqual(out.errorCode, "timeout", "不得以超时收场");
    // rg 正常运行过：退出码 2 + 「No files were searched」（空目录 + stdin 已关）
    assert.match(out.text, /No files were searched|程序跑不起来|不存在/);
  } finally {
    f.cleanup();
  }
});

test("命令手：pwd/ls/head/tail/wc 在 Windows 上走内置实现，不再 spawn ENOENT（2026-11-30）", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "a.txt"), "第一行\n第二行\n第三行\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };

    const pwd = await runExecHand(deps, { taskId, action: "run", params: { cmd: "pwd" } });
    assert.equal(pwd.ok, true, pwd.text);
    assert.match(pwd.text, /\./, "pwd 应回工作区相对路径");

    const ls = await runExecHand(deps, { taskId, action: "run", params: { cmd: "ls" } });
    assert.equal(ls.ok, true, ls.text);
    assert.match(ls.text, /a\.txt/);

    const head = await runExecHand(deps, { taskId, action: "run", params: { cmd: "head -n 2 a.txt" } });
    assert.equal(head.ok, true, head.text);
    assert.match(head.text, /第一行/);
    assert.match(head.text, /第二行/);
    assert.doesNotMatch(head.text, /第三行/, "head 不该给第三行");

    const tail = await runExecHand(deps, { taskId, action: "run", params: { cmd: "tail -n 1 a.txt" } });
    assert.equal(tail.ok, true, tail.text);
    assert.match(tail.text, /第三行/);

    const wc = await runExecHand(deps, { taskId, action: "run", params: { cmd: "wc -l a.txt" } });
    assert.equal(wc.ok, true, wc.text);
    assert.match(wc.text, /3 a\.txt/);
  } finally {
    f.cleanup();
  }
});

test("命令手：head/tail -c 按字节截取，中文不截成乱码（2026-11-30 真机 head -c 400 ENOENT）", async () => {
  const f = fixture();
  try {
    // 每行 4 个汉字 = 12 字节 + 1 换行 = 13 字节；取 20 字节应拿到第 1 行全文 + 第 2 行开头，
    // 且不会出现 U+FFFD（字节落在汉字中间时用字符边界收敛）。
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };
    writeFileSync(join(f.workspace, "bytes.txt"), "一二三四\n五六七八\n九十十一\n", "utf8");

    const headBytes = await runExecHand(deps, { taskId, action: "run", params: { cmd: "head -c 20 bytes.txt" } });
    assert.equal(headBytes.ok, true, headBytes.text);
    assert.match(headBytes.text, /一二三四/, "head -c 应真的按字节给内容");
    assert.doesNotMatch(headBytes.text, /九十十一/, "20 字节不该给到第三行");
    assert.doesNotMatch(headBytes.text, /\uFFFD/, "按字节截取不能把汉字截成乱码");

    const tailBytes = await runExecHand(deps, { taskId, action: "run", params: { cmd: "tail -c 13 bytes.txt" } });
    assert.equal(tailBytes.ok, true, tailBytes.text);
    assert.match(tailBytes.text, /九十十一/, "tail -c 应拿到最后一行");
    assert.doesNotMatch(tailBytes.text, /\uFFFD/);
  } finally {
    f.cleanup();
  }
});

test("命令手：rg 没找到匹配（退出码 1）按正常结果回，不当失败（2026-11-30）", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "b.txt"), "hello world\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: "rg -n \"这个关键词不存在\" b.txt" } },
    );
    assert.equal(out.ok, true, `没匹配不该算失败：${out.text}`);
    assert.match(out.text, /没找到匹配/);
    const steps = listSteps(f.db.db, taskId);
    assert.equal(steps[0]?.status, "succeeded", "账本里应是 succeeded 而不是 failed");
  } finally {
    f.cleanup();
  }
});

test("命令手：head 读工作区外的文件 → 拒（内置实现也要守路径围栏）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const out = await runExecHand(
      { db: f.db.db, config: f.config },
      { taskId, action: "run", params: { cmd: "head -n 2 ../outside.txt" } },
    );
    assert.equal(out.ok, false, "工作区外应被拒");
    assert.match(out.text, /工作区外|outside_root/);
  } finally {
    f.cleanup();
  }
});

test("命令手：cat/grep 也走内置实现（Git Bash 内置命令在 Windows 上 spawn 会 ENOENT）", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "c.txt"), "alpha\nbeta\ngamma\nbeta2\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };

    const cat = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat c.txt" } });
    assert.equal(cat.ok, true, cat.text);
    assert.match(cat.text, /alpha/);
    assert.match(cat.text, /gamma/);

    const grepN = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'grep -n "beta" c.txt' } });
    assert.equal(grepN.ok, true, grepN.text);
    assert.match(grepN.text, /2:beta/);
    assert.match(grepN.text, /4:beta2/);

    const grepMiss = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'grep "没有这个" c.txt' } });
    assert.equal(grepMiss.ok, true, "grep 没匹配按正常结果回");
    assert.match(grepMiss.text, /没找到匹配/);

    const catOutside = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat ../x.txt" } });
    assert.equal(catOutside.ok, false, "工作区外要拒");
  } finally {
    f.cleanup();
  }
});

test("命令手：`cmd | head -n N` 自动降级为「执行后截取」，不再当 shell 语法拒", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "d.txt"), "1\n2\n3\n4\n5\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };

    const head2 = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat d.txt | head -n 2" } });
    assert.equal(head2.ok, true, head2.text);
    assert.match(head2.text, /自动执行/);
    assert.match(head2.text, /^1$/m);
    assert.match(head2.text, /^2$/m);
    assert.doesNotMatch(head2.text, /^3$/m, "head -n 2 不该给第三行");

    const tail2 = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat d.txt | tail -n 2" } });
    assert.equal(tail2.ok, true, tail2.text);
    assert.match(tail2.text, /^5$/m);

    const wc = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat d.txt | wc -l" } });
    assert.equal(wc.ok, true, wc.text);
    assert.match(wc.text, /5/);

    // 不支持的管道形态（sort）照旧拒
    const sort = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat d.txt | sort" } });
    assert.equal(sort.ok, false, "sort 这类后处理不在支持范围，应拒绝");
  } finally {
    f.cleanup();
  }
});

test("命令手：sed 只放行读取形态（-n 'N,Mp'），-i 写形态直接拒", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "e.txt"), Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };

    const range = await runExecHand(deps, { taskId, action: "run", params: { cmd: "sed -n '3,5p' e.txt" } });
    assert.equal(range.ok, true, range.text);
    assert.match(range.text, /line3/);
    assert.match(range.text, /line5/);
    assert.doesNotMatch(range.text, /line6/);

    const one = await runExecHand(deps, { taskId, action: "run", params: { cmd: "sed -n '2p' e.txt" } });
    assert.equal(one.ok, true, one.text);
    assert.match(one.text, /line2/);
    assert.doesNotMatch(one.text, /line3/);

    const writeMode = await runExecHand(deps, { taskId, action: "run", params: { cmd: "sed -i 's/a/b/' e.txt" } });
    assert.equal(writeMode.ok, false, "写形态 sed 必须拒");

    const subst = await runExecHand(deps, { taskId, action: "run", params: { cmd: "sed 's/a/b/' e.txt" } });
    assert.equal(subst.ok, false, "没有 -n 的替换形态也要拒");

    // 分号多段（读大文件常用，2026-12-01 真机因不支持白耗两步）
    const multi = await runExecHand(deps, { taskId, action: "run", params: { cmd: "sed -n '1,30p;200,300p' e.txt" } });
    assert.equal(multi.ok, true, multi.text);
    assert.match(multi.text, /line1/);
    assert.match(multi.text, /第 200-300 行/, "多段要标出各段行号，模型才知道哪段是哪段");
  } finally {
    f.cleanup();
  }
});

test("命令手：引号内的正则/代码符号不算 shell 语法（grep 的 \| 与 python -c 的 ;）", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.workspace, "g.py"), "def alpha():\n    pass\ndef beta():\n    pass\n", "utf8");
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };

    // grep BRE 的 \| 是「或」：应能同时匹配 def alpha 和 def beta
    const bre = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'grep -n "^def \|^    pass" g.py' } });
    assert.equal(bre.ok, true, `引号内的 \| 不该被当 shell 语法：${bre.text}`);
    assert.match(bre.text, /alpha/);
    assert.match(bre.text, /beta/);

    // rg 正则里的 |（引号内）
    const rgOr = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'rg -n "alpha|beta" g.py' } });
    assert.equal(rgOr.ok, true, `引号内的 | 不该被当 shell 语法：${rgOr.text}`);
    assert.match(rgOr.text, /alpha/);

    // python -c 里的 ; 也是引号内：不该停在 bad_action（该走闸门的审批判定）
    const py = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'python -c "print(1);print(2)"' } });
    assert.notEqual(py.errorCode, "bad_action", `不该报 shell 语法：${py.text}`);

    // 引号外的真管道照旧拒（sort 不在支持范围）
    const real = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat g.py | sort" } });
    assert.equal(real.ok, false, "引号外的管道仍要拒");
  } finally {
    f.cleanup();
  }
});

test("命令手：引号外的通配符自己展开（backend/*.py 不再报 os error 123）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    mkdirSync(join(f.workspace, "backend"), { recursive: true });
    writeFileSync(join(f.workspace, "backend", "a.py"), "daily\n", "utf8");
    writeFileSync(join(f.workspace, "backend", "b.py"), "daily\n", "utf8");
    writeFileSync(join(f.workspace, "backend", "c.txt"), "daily\n", "utf8");
    const deps = { db: f.db.db, config: f.config };

    const out = await runExecHand(deps, { taskId, action: "run", params: { cmd: "grep -n daily backend/*.py" } });
    assert.equal(out.ok, true, out.text);
    assert.match(out.text, /a\.py/, `要搜到 a.py：${out.text}`);
    assert.match(out.text, /b\.py/);
    assert.doesNotMatch(out.text, /c\.txt/, "*.py 不该展开到 txt");

    // 引号里的模式不展开（那是程序自己的参数）
    const quoted = await runExecHand(deps, { taskId, action: "run", params: { cmd: 'grep -n "daily" "backend/*.py"' } });
    assert.notEqual(quoted.ok, true, "引号里的 * 原样交给程序，应该报错（文件不存在）");
  } finally {
    f.cleanup();
  }
});

test("命令手：通配符一个都没匹配到 → 说人话的 bad_action，不丢给程序报错", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const deps = { db: f.db.db, config: f.config };
    const out = await runExecHand(deps, { taskId, action: "run", params: { cmd: "cat backend/*.py" } });
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "bad_action");
    assert.match(out.text, /一个文件都没匹配到/, out.text);
    assert.match(out.text, /backend\/\*\.py/, "要说清是哪个模式没匹配上");
  } finally {
    f.cleanup();
  }
});

test("命令手：rg 的 -g 模式不展开（那是程序自己的 glob）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    mkdirSync(join(f.workspace, "src"), { recursive: true });
    writeFileSync(join(f.workspace, "src", "a.ts"), "needle\n", "utf8");
    const deps = { db: f.db.db, config: f.config };
    const out = await runExecHand(deps, { taskId, action: "run", params: { cmd: "rg -n -g *.ts needle src" } });
    assert.equal(out.ok, true, `-g 后面的 *.ts 应原样交给 rg：${out.text}`);
    assert.match(out.text, /needle/);
  } finally {
    f.cleanup();
  }
});

test("命令手：wc/head 收多个文件（通配符展开后的常见形态）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    mkdirSync(join(f.workspace, "docs"), { recursive: true });
    writeFileSync(join(f.workspace, "docs", "a.md"), "1\n2\n3\n", "utf8");
    writeFileSync(join(f.workspace, "docs", "b.md"), "1\n2\n", "utf8");
    const deps = { db: f.db.db, config: f.config };

    const wc = await runExecHand(deps, { taskId, action: "run", params: { cmd: "wc -l docs/*.md" } });
    assert.equal(wc.ok, true, wc.text);
    assert.match(wc.text, /3 docs\/a\.md/);
    assert.match(wc.text, /2 docs\/b\.md/);
    assert.match(wc.text, /5 合计/, "多文件要给合计");

    const head = await runExecHand(deps, { taskId, action: "run", params: { cmd: "head -n 1 docs/*.md" } });
    assert.equal(head.ok, true, head.text);
    assert.match(head.text, /==> docs\/a\.md <==/, "多文件要分段标出文件名");
    assert.match(head.text, /==> docs\/b\.md <==/);
  } finally {
    f.cleanup();
  }
});

test("命令手：管道左侧的正则含 | 引号内 → 识别成 head 简写，不误判 shell 语法", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    writeFileSync(join(f.workspace, "a.py"), "carryover\nsecond\n", "utf8");
    const deps = { db: f.db.db, config: f.config };
    const out = await runExecHand(deps, {
      taskId,
      action: "run",
      params: { cmd: 'rg -n "auction_carryover|carryover" -g "*.py" a.py | head -n 1' },
    });
    assert.equal(out.ok, true, `左侧引号里的 | 不该挡住管道简写：${out.text}`);
    assert.match(out.text, /carryover/);
  } finally {
    f.cleanup();
  }
});

test("命令手：cwd 填工作区自己的绝对路径 → 折算成 .，不报 bad_path", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    mkdirSync(join(f.workspace, "sub"), { recursive: true });
    writeFileSync(join(f.workspace, "sub", "a.txt"), "root-file\n", "utf8");
    const deps = { db: f.db.db, config: f.config };

    const rootAbs = await runExecHand(deps, { taskId, action: "run", params: { cmd: "ls", cwd: f.workspace } });
    assert.equal(rootAbs.ok, true, `工作区根目录本身不该被拒：${rootAbs.text}`);
    assert.match(rootAbs.text, /sub\//);

    const subAbs = await runExecHand(deps, { taskId, action: "run", params: { cmd: "ls", cwd: join(f.workspace, "sub") } });
    assert.equal(subAbs.ok, true, `工作区内子目录绝对路径也不该被拒：${subAbs.text}`);
    assert.match(subAbs.text, /a\.txt/);

    // 根外绝对路径照旧拒（prepare 的 catch 把它映射成 failed，正文里写清越界）
    const outside = await runExecHand(deps, { taskId, action: "run", params: { cmd: "ls", cwd: tmpdir() } });
    assert.equal(outside.ok, false);
    assert.match(outside.text, /跑出工作区/, outside.text);
  } finally {
    f.cleanup();
  }
});

test("命令手：通配符展开后不丢引号——rg 'a|b' 的正则不被误判 shell 语法", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    mkdirSync(join(f.workspace, "backend"), { recursive: true });
    mkdirSync(join(f.workspace, "tools"), { recursive: true });
    writeFileSync(join(f.workspace, "backend", "a.py"), "materialize\n", "utf8");
    writeFileSync(join(f.workspace, "tools", "b.py"), "mat_store\n", "utf8");
    const deps = { db: f.db.db, config: f.config };
    const out = await runExecHand(deps, {
      taskId,
      action: "run",
      params: { cmd: "rg -n 'materialize|_mat_store' backend/*.py tools/*.py" },
    });
    assert.equal(out.ok, true, `展开通配符后引号里的 | 不能变裸的：${out.text}`);
    assert.match(out.text, /a\.py/);
    assert.match(out.text, /b\.py/);
  } finally {
    f.cleanup();
  }
});

test("命令手：超大输出报 output_too_large，不再把 Node 字符串撑爆（2026-12-01 真机）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    const allowJudge = () => ({
      tier: 1 as const,
      reason: "测试放行",
      rule: "test.allow",
      handling: "allow" as const,
      sideEffect: "replayable" as const,
      judgeNeeded: false,
    });
    // 5 MB 输出：旧逻辑先 `stdout += chunk` 再判阈值，真机上超过 512MB 时直接抛
    // unexpected；这里用 5MB 验证累积前就拦下，文案可读。
    const out = await runExecHand(
      { db: f.db.db, config: f.config, judge: allowJudge },
      { taskId, action: "run", params: { cmd: "node -e \"process.stdout.write('x'.repeat(5e6))\"" } },
    );
    assert.equal(out.ok, false);
    assert.equal(out.errorCode, "output_too_large", out.text);
    assert.match(out.text, /输出超过 4 MB/);
  } finally {
    f.cleanup();
  }
});

test("命令手：管道接 sed -n 'A,Bp' 读取形态（第十二轮 rg | sed 被拒）", async () => {
  const f = fixture();
  try {
    const taskId = taskWithWorkspace(f, f.workspace);
    writeFileSync(join(f.workspace, "lines.txt"), "1 甲\n2 乙\n3 丙\n4 丁\n", "utf8");
    const deps = { db: f.db.db, config: f.config };
    const out = await runExecHand(deps, {
      taskId,
      action: "run",
      params: { cmd: "rg -n '.' lines.txt | sed -n '2,3p'" },
    });
    assert.equal(out.ok, true, `sed 读取管道该放行：${out.text}`);
    assert.match(out.text, /2:2 乙/);
    assert.match(out.text, /3:3 丙/);
    assert.doesNotMatch(out.text, /4:4 丁/, "只留 2-3 行");
  } finally {
    f.cleanup();
  }
});

test("命令手：第 2 档 exec 动手前给整个工作区拍快照，步骤 args 里 snapshot=workspace（2026-12-16）", async () => {
  const f = fixture();
  const workspace = f.workspace;
  const snapsRoot = mkdtempSync(join(tmpdir(), "dot-exec-snaps-"));
  try {
    // exec 改动面事前不可知，逐文件快照拍不了；2026-12-16 起第 2 档改由手壳给整个
    // 工作区拍整目录快照（能恢复），账本步骤 args 记 snapshot=workspace。
    const taskId = taskWithWorkspace(f, workspace);
    writeFileSync(join(workspace, "build.js"), "// 无副作用\n", "utf8");
    const logs: Array<["info" | "warn" | "error", string]> = [];
    const snapshotJudge = () => ({
      tier: 2 as const,
      reason: "测试放行（工作区内写）",
      rule: "exec_workspace_write",
      handling: "snapshot" as const,
      sideEffect: "replayable" as const,
      judgeNeeded: false,
    });
    const out = await runExecHand(
      {
        db: f.db.db,
        config: f.config,
        snapshotsRoot: snapsRoot,
        judge: snapshotJudge,
        logger: (level, message) => logs.push([level, message]),
      },
      { taskId, action: "run", params: { cmd: "node build.js" } },
    );
    assert.equal(out.ok, true, out.text);
    assert.equal(out.tier, 2, `注入 judge 应判第 2 档：${out.tier}/${out.rule}`);
    assert.ok(out.snapshotRef !== null && out.snapshotRef !== undefined, "第 2 档命令动手前要拍到工作区快照");
    const snaps = listSnapshots(f.db.db, taskId);
    assert.equal(snaps.length, 1, "账本里要有一条快照行，可据它恢复");

    const steps = listSteps(f.db.db, taskId);
    assert.equal(steps.length, 1);
    const argsRef = steps[0]?.args_ref;
    assert.ok(argsRef, "第 2 档 exec 步骤必须有 args_ref");
    const artifact = getArtifact(f.db.db, argsRef!);
    assert.equal(artifact.found, true, "args artifact 应存在");
    const parsed = JSON.parse(String(artifact.content)) as { snapshot?: string };
    assert.equal(parsed.snapshot, "workspace", `args artifact snapshot=${parsed.snapshot}（应 workspace）`);
    assert.ok(
      logs.some(([level, message]) => level === "info" && message.includes("命令前已给工作区拍快照")),
      `日志里要有一条已拍快照的记录：${JSON.stringify(logs)}`,
    );
  } finally {
    try {
      rmSync(snapsRoot, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响 */
    }
    f.cleanup();
  }
});
