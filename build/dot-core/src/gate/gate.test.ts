/**
 * gate.test.ts —— src/gate 的四组必测 + 六档判定边界。
 * 测试入口固定：node build/tools/run-tests.mjs --only gate
 */

import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";

import { migrate } from "../ledger/index.ts";
import { createTask, makeTempDb, countRows } from "../ledger/test-helpers.ts";
import {
  classifySideEffect,
  createApproval,
  decideApproval,
  execArgVerdict,
  isProtectedApp,
  judgeTier,
  sweepExpired,
  verifyIdempotent,
} from "./index.ts";
import { classifyDataClass } from "./judge.ts";
import { getDataClasses, setDataClasses } from "./types.ts";

// ────────────────────────────────────────────────────────────────────────────
// 1. 三档同一动作不同参数落在不同档
// ────────────────────────────────────────────────────────────────────────────

test("只读查看类程序进白名单后判 1 档；带执行性语法仍 4 档", () => {
  for (const cmd of ["head -n 5 a.txt", "tail -n 3 a.txt", "pwd", "echo hello", "grep -n foo a.txt"]) {
    const v = judgeTier({ tool: "exec", action: "exec", args: { command: cmd } });
    assert.equal(v.tier, 1, `${cmd} → ${v.tier}/${v.rule}`);
    assert.equal(v.rule, "exec_readonly");
    assert.equal(v.handling, "allow");
  }
  // find 没进白名单：它自带 -delete/-exec，仍要问。
  const find = judgeTier({ tool: "exec", action: "exec", args: { command: "find . -name a.txt" } });
  assert.equal(find.tier, 4);
  assert.equal(find.rule, "ask_non_whitelist");
  // 白名单程序名配上重定向仍 4 档（白名单不等于安全）。
  const redirect = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "cat a.txt > b.txt" },
  });
  assert.equal(redirect.tier, 4);
});

test("同一动作 exec：git status=1、node build.js=2、python -c=4", () => {
  const read = judgeTier({ tool: "exec", action: "exec", args: { command: "git status" } });
  const write = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node build.js" },
    inWorkspace: true,
  });
  const execCode = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "python -c \"import os; os.system('whoami')\"" },
  });

  assert.equal(read.tier, 1);
  assert.equal(read.rule, "exec_readonly");
  assert.equal(read.handling, "allow");
  assert.equal(read.sideEffect, "safe");

  assert.equal(write.tier, 2);
  assert.equal(write.rule, "exec_workspace_write");
  assert.equal(write.handling, "snapshot");
  assert.equal(write.sideEffect, "replayable");

  assert.equal(execCode.tier, 4);
  assert.equal(execCode.handling, "ask");
  assert.equal(execCode.sideEffect, "unknown");
  assert.ok(execCode.exec?.markers.includes("-c"), `markers=${JSON.stringify(execCode.exec?.markers)}`);

  // 2026-12-02 复审：node -r/--require/--import 加载工作区内文件、python -m 执行模块，
  // 与 python -c 等价（都是任意代码执行），必须从 2 档提到 4 档 ask_executable_syntax。
  const nodeRequire = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node -r ./x.js app.js" },
    workspace: "C:/Users/user/Documents/研究/dot",
    target: "C:/Users/user/Documents/研究/dot",
  });
  assert.equal(nodeRequire.tier, 4, `node -r → ${nodeRequire.tier}/${nodeRequire.rule}`);
  assert.equal(nodeRequire.rule, "ask_executable_syntax");
  assert.equal(nodeRequire.handling, "ask");
  assert.ok(nodeRequire.exec?.markers.includes("-r"), JSON.stringify(nodeRequire.exec?.markers));

  const pythonModule = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "python -m http.server" },
    workspace: "C:/Users/user/Documents/研究/dot",
    target: "C:/Users/user/Documents/研究/dot",
  });
  assert.equal(pythonModule.tier, 4, `python -m → ${pythonModule.tier}/${pythonModule.rule}`);
  assert.equal(pythonModule.rule, "ask_executable_syntax");
  assert.equal(pythonModule.handling, "ask");

  // 工作区外 payload 路径仍按超范围 4 档（不吞进 ask_executable_syntax）。
  const outsidePayload = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "node -r /tmp/evil.js app.js" },
    workspace: "C:/Users/user/Documents/研究/dot",
  });
  assert.equal(outsidePayload.tier, 4, `node -r /tmp/evil.js → ${outsidePayload.tier}/${outsidePayload.rule}`);
  assert.equal(outsidePayload.rule, "out_of_scope_or_budget");
  assert.equal(outsidePayload.judgeNeeded, true);

  // 不带 workspace（hands/exec 形态）：一律 4 档 workspace_unknown。
  const unknownScope = judgeTier({ tool: "exec", action: "exec", args: { command: "node -r ./x.js app.js" } });
  assert.equal(unknownScope.tier, 4);
  assert.equal(unknownScope.rule, "workspace_unknown");
});

test("同一动作浏览器：fill=3、submit=4", () => {
  const fill = judgeTier({ tool: "logged_browser", action: "fill", args: { field: "search" } });
  const submit = judgeTier({ tool: "logged_browser", action: "submit", args: { field: "search" } });
  assert.equal(fill.tier, 3);
  assert.equal(submit.tier, 4);
  assert.equal(submit.rule, "irreversible");
});

test("判定顺序：身份与钱=5、受保护程序=6、DENY=6、拿不准=4", () => {
  assert.equal(judgeTier({ tool: "desktop", action: "click", args: { flags: ["password"] } }).tier, 5);
  assert.equal(judgeTier({ tool: "desktop", action: "click", app: "C:/Program Files/Tencent/Weixin/Weixin.exe" }).tier, 6);
  assert.equal(judgeTier({ tool: "some_new_tool", action: "go", denyTools: ["some_new_tool"] }).tier, 6);
  assert.equal(judgeTier({ tool: "mystery", action: "frobnicate" }).tier, 4);
});

// 2026-12-01 审查：邮箱明文凭据文件读写都拒，只读分支不许放行。
test("邮箱明文凭据 email.json：cat / files read 都 6 档拒，不受只读放行影响", () => {
  const cat = judgeTier({
    tool: "exec", action: "exec", args: { command: "cat ~/.allbot/dot/email.json" },
  });
  assert.equal(cat.tier, 6);
  assert.equal(cat.rule, "credential_file");
  assert.equal(cat.handling, "deny");

  const read = judgeTier({
    tool: "files", action: "read", args: { path: "../../.allbot/dot/email.json" },
    target: "../../.allbot/dot/email.json",
  });
  assert.equal(read.tier, 6);
  assert.equal(read.rule, "credential_file");
  assert.equal(read.handling, "deny");

  // 备份/临时文件同样含明文密码，读写一律拒（old 版被负向先行放过）。
  for (const suffix of [".bak", ".backup", ".tmp", ".temp", ".old", ".orig", ".save", ".swp", ".swo", ".copy", "~", "1"]) {
    const path = `~/.allbot/dot/email.json${suffix}`;
    const hit = judgeTier({ tool: "exec", action: "exec", args: { command: `cat ${path}` } });
    assert.equal(hit.tier, 6, `email.json${suffix} 备份文件必须拒读`);
    assert.equal(hit.rule, "credential_file");

    const readHit = judgeTier({
      tool: "files", action: "read", args: { path }, target: path,
    });
    assert.equal(readHit.tier, 6, `email.json${suffix} 备份文件必须拒读(files)`);
    assert.equal(readHit.rule, "credential_file");
  }

  const quoted = judgeTier({
    tool: "exec", action: "exec", args: { command: "cat \"$HOME/.allbot/dot/email.json\"" },
  });
  assert.equal(quoted.tier, 6, "带引号的凭据路径也必须拒");
  assert.equal(quoted.rule, "credential_file");

  const pythonRead = judgeTier({
    tool: "exec", action: "exec",
    args: { command: "python -c \"from pathlib import Path; print(Path('~/.allbot/dot/email.json').read_text())\"" },
  });
  assert.equal(pythonRead.tier, 6, "动态脚本读凭据也必须直接拒，不能只走审批");
  assert.equal(pythonRead.rule, "credential_file");

  // 普通 dot 配置只读仍按原口径放行（credential_file 规则别误伤）。
  const configRead = judgeTier({
    tool: "files", action: "read", args: { path: "config.json" }, target: "config.json",
  });
  assert.equal(configRead.tier, 1);
});

// 2026-12-03 复审：bridge-token / gateway-token / allbot.json 与 email.json 同属明文凭据，
// 但 files 白名单放行整个 c:\users（files.ts:187-192），而 ~/.allbot 就在这棵树里，
// 只读分支原本把它们放成 1 档 allow。补进 CREDENTIAL_FILE_RE 后读写一律 6 档拒。
test("明文凭据/令牌 bridge-token / gateway-token / phone-mcp-token / allbot.json：cat / files read 都 6 档拒", () => {
  const secretFiles = ["bridge-token", "gateway-token", "phone-mcp-token", "allbot.json"];
  for (const name of secretFiles) {
    const full = name === "allbot.json" ? `~/.allbot/${name}` : `~/.allbot/dot/${name}`;
    const abs = `C:/Users/user/.allbot${name === "allbot.json" ? "" : "/dot"}/${name}`;

    const cat = judgeTier({ tool: "exec", action: "exec", args: { command: `cat ${full}` } });
    assert.equal(cat.tier, 6, `${name} exec cat 必须拒读`);
    assert.equal(cat.rule, "credential_file");
    assert.equal(cat.handling, "deny");

    const read = judgeTier({ tool: "files", action: "read", args: { path: abs }, target: abs });
    assert.equal(read.tier, 6, `${name} files read 必须拒读`);
    assert.equal(read.rule, "credential_file");
  }

  // 带引号的凭据路径同样拒。
  const quoted = judgeTier({
    tool: "exec", action: "exec", args: { command: 'cat "$HOME/.allbot/allbot.json"' },
  });
  assert.equal(quoted.tier, 6, "带引号的凭据路径必须拒");
  assert.equal(quoted.rule, "credential_file");

  // 备份/临时文件同样含密钥，读写一律拒。
  for (const name of secretFiles) {
    for (const suffix of [".bak", ".backup", ".tmp", ".temp", ".old", ".orig", ".save", ".swp", ".swo", ".copy", "~", "1"]) {
      const base = name === "allbot.json" ? `.allbot/allbot.json` : `.allbot/dot/${name}`;
      const path = `~/${base}${suffix}`;
      const hit = judgeTier({ tool: "exec", action: "exec", args: { command: `cat ${path}` } });
      assert.equal(hit.tier, 6, `${name}${suffix} 备份文件必须拒读`);
      assert.equal(hit.rule, "credential_file");
    }
  }

  // 别误伤：dot 自己的 config.json 只读仍 1 档放行。
  const dotConfigRead = judgeTier({
    tool: "files", action: "read",
    args: { path: "C:/Users/user/.allbot/dot/config.json" }, target: "C:/Users/user/.allbot/dot/config.json",
  });
  assert.equal(dotConfigRead.tier, 1, "dot config.json 只读不该被凭据规则误伤");
});

test("改 dot 自己（配置/账本/db）→ 6 档直接拒，不落 2 档快照放行", () => {
  const config = judgeTier({
    tool: "write",
    action: "edit",
    args: { path: "C:/Users/user/.allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(config.tier, 6);
  assert.equal(config.rule, "dot_self");
  assert.equal(config.handling, "deny");

  const ledger = judgeTier({
    tool: "edit",
    action: "write",
    args: { target: "C:/Users/user/.allbot/dot/ledger.db" },
    inWorkspace: true,
  });
  assert.equal(ledger.tier, 6);
  assert.equal(ledger.rule, "dot_self");
  assert.equal(ledger.handling, "deny");

  const allbotJson = judgeTier({
    tool: "edit",
    args: { path: "C:/Users/user/.allbot/allbot.json" },
    inWorkspace: true,
  });
  assert.equal(allbotJson.tier, 6);
});

test("dot 自己的记忆/账本只读也不许通过工具读（6 档拒），config 只读仍放行", () => {
  for (const command of [
    "cat C:/Users/user/.allbot/dot/memory.jsonl",
    "head -n 50 C:/Users/user/.allbot/dot/memory.jsonl",
    "rg 微信 C:/Users/user/.allbot/dot/ledger/dot.db",
    "cat C:/Users/user/.allbot/dot/state/push-dead-letter.jsonl",
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace: true });
    assert.equal(verdict.tier, 6, command);
    assert.equal(verdict.rule, "dot_user_data", command);
  }
  const configRead = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "cat C:/Users/user/.allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(configRead.tier, 1, "dot config.json 只读仍放行（诊断用）");
});

test("复合只读 shell 列 dot 目录放行；凭据/dot 用户数据/读配置文件/写命令仍拒", () => {
  // 2026-12-25 真机两条被 dot_self 误拒的只读列举（steps.args_ref 原文）。
  for (const command of [
    "ls -la ~/.allbot/dot/ 2>/dev/null | head -50; echo ---; ls C:/Users/1/Documents/监控 2>/dev/null",
    'ls -la "$USERPROFILE/.allbot/dot/" 2>/dev/null | head -60',
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace: true });
    assert.equal(verdict.tier, 1, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.handling, "allow", command);
  }
  // 读 config.json 再 sed 处理密钥：仍按 dot_self 拒（读文件内容的复合命令不放行）。
  const configComposite = judgeTier({
    tool: "exec",
    action: "exec",
    args: {
      command:
        "cat \"C:/Users/1/.allbot/dot/config.json\" 2>&1 | sed -E 's/(\"(token|secret|key|password|appSecret)[^\"]*\": *\")[^\"]*/\\1***/g' | head -80",
    },
    inWorkspace: true,
  });
  assert.equal(configComposite.tier, 6);
  assert.equal(configComposite.rule, "dot_self");
  // 写命令合成到复合 shell 里照样 6 档拒。
  const writeComposite = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "echo x > ~/.allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(writeComposite.tier, 6);
  assert.equal(writeComposite.rule, "dot_self");
  // credential_file / dot_user_data 不放宽：带管道的 cat 仍拒。
  const credential = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "cat ~/.allbot/dot/bridge-token | head -5" },
  });
  assert.equal(credential.tier, 6);
  assert.equal(credential.rule, "credential_file");
  const userData = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "cat ~/.allbot/dot/memory.jsonl | head -5" },
  });
  assert.equal(userData.tier, 6);
  assert.equal(userData.rule, "dot_user_data");
  // dot_self 拒绝文案带可操作提示。
  const denied = judgeTier({
    tool: "write",
    action: "write",
    args: { path: "C:/Users/user/.allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(denied.rule, "dot_self");
  assert.match(denied.reason, /不要读写 dot 自己的配置目录/);
});

test("exec 正文里的危险/身份词先于命令白名单生效：rm -rf、del /f → 6；密码 → 5", () => {
  for (const command of ["rm -rf build", "del /f /q data.db"]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace: true });
    assert.equal(verdict.tier, 6, `${command}: ${verdict.rule}`);
    assert.equal(verdict.handling, "deny");
  }
  const password = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "python read_password.py" },
    inWorkspace: true,
  });
  assert.equal(password.tier, 5);
  assert.equal(password.rule, "identity_money");
});

// ────────────────────────────────────────────────────────────────────────────
// 回归（错一）：5.6 档 2 写明「本地 git 提交」放行＋快照，不可逆关键词不许抢在
// git 子命令前面；push 方案没定档，落 4 档并在理由里注明。
// ────────────────────────────────────────────────────────────────────────────

test("git 本地提交/打 tag 落 2 档（5.6 档 2）；push 未定档落 4 档并注明", () => {
  const commit = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git commit -m 'wip'" },
    inWorkspace: true,
  });
  assert.equal(commit.tier, 2, `git commit → ${commit.tier}/${commit.rule}`);
  assert.equal(commit.rule, "git_local");
  assert.equal(commit.handling, "snapshot");
  assert.equal(commit.sideEffect, "replayable");

  const tag = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git tag -a v1 -m 'x'" },
    inWorkspace: true,
  });
  assert.equal(tag.tier, 2, `git tag → ${tag.tier}/${tag.rule}`);
  assert.equal(tag.rule, "git_local");

  // checkout 曾被 HUMAN_ONLY_RE 的 checkout（电商下单）抓成 5 档。
  const checkout = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git checkout main" },
    inWorkspace: true,
  });
  assert.equal(checkout.tier, 2, `git checkout → ${checkout.tier}/${checkout.rule}`);

  const push = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git push origin main" },
    inWorkspace: true,
  });
  assert.equal(push.tier, 4);
  assert.equal(push.rule, "git_push");
  assert.equal(push.handling, "ask");
  assert.match(push.reason, /没给 push 定档|待拍板/, push.reason);

  // 第 2 档仍要工作区证据。
  const noWorkspace = judgeTier({ tool: "exec", action: "exec", args: { command: "git commit -m x" } });
  assert.equal(noWorkspace.tier, 4);
  assert.equal(noWorkspace.rule, "workspace_unknown");

  // 带执行性语法的 git 命令不走这条：链式命令不许搭便车。
  const chained = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git commit -m x && rm -rf build" },
    inWorkspace: true,
  });
  assert.equal(chained.tier, 6, `链式 → ${chained.tier}/${chained.rule}`);

  const withSyntax = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "git -c core.pager=cat commit -m x" },
    inWorkspace: true,
  });
  assert.equal(withSyntax.tier, 4);
});

// ────────────────────────────────────────────────────────────────────────────
// 回归（错二）：关键词带词边界；路径与文件名不参与行动词判定。
// ────────────────────────────────────────────────────────────────────────────

test("文件名不误判：skill.ts / killer.txt / commit.md / token.ts / border.css 落 2 档", () => {
  for (const path of ["skill.ts", "killer.txt", "commit.md", "token.ts", "border.css"]) {
    const verdict = judgeTier({ tool: "write", action: "write", args: { path }, inWorkspace: true });
    assert.equal(verdict.tier, 2, `${path} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "workspace_write");
    assert.equal(verdict.handling, "snapshot");
  }

  // 命令里以文件参数出现时同样不误判：读 token.ts 是只读。
  const cat = judgeTier({ tool: "exec", action: "exec", args: { command: "cat token.ts" }, inWorkspace: true });
  assert.equal(cat.tier, 1, `cat token.ts → ${cat.tier}/${cat.rule}`);
  assert.equal(cat.rule, "exec_readonly");

  // dot 的源码路径不再算「改这套系统自己」；配置与账本仍然 6 档。
  const source = judgeTier({
    tool: "write",
    action: "write",
    args: { path: "build/dot-core/src/gate/x.ts" },
    inWorkspace: true,
  });
  assert.equal(source.tier, 2, `dot-core 源码 → ${source.tier}/${source.rule}`);
  const dotConfig = judgeTier({
    tool: "write",
    action: "write",
    args: { path: "C:/Users/user/.allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(dotConfig.tier, 6);
  assert.equal(dotConfig.rule, "dot_self");
});

test("词边界只削掉误判，不削掉真动作：delete/kill/submit/删除 仍然命中", () => {
  assert.equal(judgeTier({ tool: "write", action: "delete", args: { path: "a.txt" }, inWorkspace: true }).tier, 6);
  assert.equal(judgeTier({ tool: "desktop", action: "click", args: { flags: ["kill"] } }).tier, 6);
  assert.equal(
    judgeTier({ tool: "write", action: "write", args: { path: "a.txt", intent: "删除" }, inWorkspace: true }).tier,
    6,
  );
  assert.equal(judgeTier({ tool: "logged_browser", action: "submit" }).tier, 4);
  // 中文按子串：长中文动作串里的关键词照样命中。
  assert.equal(
    judgeTier({ tool: "write", action: "删除文件", args: { path: "a.txt" }, inWorkspace: true }).tier,
    6,
  );
  // 身份词在文件名里仍是证据（read_password.py → 5）。
  const password = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "python read_password.py" },
    inWorkspace: true,
  });
  assert.equal(password.tier, 5);
  assert.equal(password.rule, "identity_money");
  // classifySideEffect 与 judge 共用词表后，中文动作也能被识别（旧 \b…\b 包中文从不命中）。
  assert.equal(classifySideEffect("write", { action: "删除" }), "unknown");
});

// ────────────────────────────────────────────────────────────────────────────
// 复审回归：git 不能绕过「改 dot 自己」；inWorkspace=false 的 git 命令按超范围
// 记裁判；会丢本地工作的 git 子命令不跟「本地提交」一起自动放行。
// ────────────────────────────────────────────────────────────────────────────

const DOT_CFG = "C:/Users/user/.allbot/dot/config.json";

test("只读碰 dot 路径放行（5.6 档 1），写仍然 6 档；git 目标落在 dot 自己时也 6 档", () => {
  for (const input of [
    { tool: "read", action: "read", args: { path: DOT_CFG } },
    { tool: "read", action: "read", args: { path: "C:/Users/user/.allbot/dot/ledger.db" } },
    { tool: "exec", action: "exec", args: { command: `cat ${DOT_CFG}` }, inWorkspace: true },
    { tool: "exec", action: "exec", args: { command: "ls C:/Users/user/.allbot/dot" }, inWorkspace: true },
    { tool: "read", action: "read", args: { path: "C:/Users/user/.dsh/bot/memory/team/MEMORY.md" } },
  ]) {
    const verdict = judgeTier(input);
    assert.equal(verdict.tier, 1, `${input.tool} ${JSON.stringify(input.args)} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.handling, "allow");
  }

  // 写、以及 git 的写类子命令，目标落在 dot 自己 → 6 档，不会被「本地 git 操作」放行。
  for (const command of [
    `git checkout -- ${DOT_CFG}`,
    `git restore ${DOT_CFG}`,
    `git add ${DOT_CFG}`,
    `git commit ${DOT_CFG} -m x`,
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace: true });
    assert.equal(verdict.tier, 6, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "dot_self");
    assert.equal(verdict.handling, "deny");
  }
  const relWrite = judgeTier({
    tool: "write",
    action: "write",
    args: { path: ".allbot/dot/config.json" },
    inWorkspace: true,
  });
  assert.equal(relWrite.tier, 6);
  assert.equal(relWrite.rule, "dot_self");
  // 只是名字里带 dot 的普通文件不算改 dot 自己。
  const plain = judgeTier({ tool: "write", action: "write", args: { path: "dot-config.json" }, inWorkspace: true });
  assert.equal(plain.tier, 2, `dot-config.json → ${plain.tier}/${plain.rule}`);
});

test("inWorkspace=false 的 git 命令一律 4 档超范围并记裁判，checkout 不再掉到 5 档", () => {
  for (const command of ["git checkout main", "git commit -m x", "git push", "git status"]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace: false });
    assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "out_of_scope_or_budget");
    assert.equal(verdict.judgeNeeded, true);
  }
});

// 2026-12-02：force 形态与全局选项穿透。表驱动，逐条断言 tier/rule/handling。
// 拆成 7 条独立 test，失败时能直接定位到具体口径，不再并回单体。

const gitVerdictOf = (command: string, inWorkspace = true) =>
  judgeTier({ tool: "exec", action: "exec", args: { command }, inWorkspace });

test("git 破坏性形态（force/删除/tag/checkout 路径/restore/reset/clean/stash）一律 4 档 git_destructive", () => {
  // 24 条：会丢本地工作、快照兜不住的写法。
  const destructive = [
    // branch：-f/--force/-M/-C 会覆盖或移动分支，-d/-D 删分支。
    "git branch -f main",
    "git branch --force main",
    "git branch -M main",
    "git branch -fD main",
    "git branch -D main",
    // tag：-f/--force 重指，-d/--delete 删除。
    "git tag -f v1",
    "git tag -d v1",
    // checkout：-f/--force 丢未提交改动，-B 重置并切换分支。
    "git checkout -f main",
    "git checkout -B main",
    // checkout 路径形态：. / -- 之后 / 带 pathspec 的历史检出都覆盖工作区。
    "git checkout .",
    "git checkout -- .",
    "git checkout HEAD~1 -- .",
    // switch：--discard-changes / -C 同样丢工作区。
    "git switch -f main",
    "git switch --discard-changes main",
    "git switch -C main",
    // restore：默认覆盖工作区，只有纯 --staged 才放行（见 2 档反例）。
    "git restore .",
    "git restore --worktree x",
    "git restore -W x",
    "git restore --source=HEAD~1 x",
    "git restore --staged --worktree x",
    // 恒拦。
    "git reset --hard",
    "git clean -fdx",
    "git stash drop",
    "git stash clear",
  ];
  for (const command of destructive) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "git_destructive", command);
    assert.equal(verdict.handling, "ask", command);
    // 回归重点：修复前这些落 2 档 git_local + snapshot，快照兜不住。
    assert.notEqual(verdict.rule, "git_local", command);
    assert.notEqual(verdict.handling, "snapshot", command);
  }
});

test("git 全局选项不挡破坏性判定：-C/-c/--git-dir/--no-pager 穿透后仍 4 档 git_destructive", () => {
  // 修复前实测分别为 5/1/1/1/4 档：-C/-c 让子命令解析错位，破坏性判定被跳过。
  const destructive = [
    "git -C . checkout -f .",
    "git -C . branch -D main",
    "git -C . reset --hard",
    "git --git-dir .git branch -f main",
    "git -c core.pager=cat branch -D main",
    "git --no-pager branch -D main",
  ];
  for (const command of destructive) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "git_destructive", command);
    assert.equal(verdict.handling, "ask", command);
    // 明确排除修复前的三条错误出口：只读放行、身份钱、2 档快照。
    assert.notEqual(verdict.tier, 1, `${command} 不能落只读放行`);
    assert.notEqual(verdict.rule, "exec_readonly", command);
    assert.notEqual(verdict.tier, 5, `${command} 不能落身份钱`);
    assert.notEqual(verdict.rule, "identity_money", command);
    assert.notEqual(verdict.rule, "git_local", command);
  }
});

test("git 非破坏性本地操作仍 2 档 git_local + snapshot：commit/tag/branch 创建/checkout/tag 消息文件", () => {
  const local = [
    "git commit -m x",
    "git tag -a v1 -m x",
    // -F 是消息文件，不是 --force，不能误判。
    "git tag -F msg.txt v1",
    "git branch feature/x",
    "git branch -m old new",
    "git checkout main",
    "git checkout -b feat",
    "git checkout feature/x",
    // 带点号的是分支/tag 名，不是工作区路径（不加扩展名启发式）。
    "git checkout feature/v1.2",
    "git stash",
    // 纯 --staged 只动索引，不动工作区。
    "git restore --staged x",
  ];
  for (const command of local) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 2, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "git_local", command);
    assert.equal(verdict.handling, "snapshot", command);
  }
});

test("git 只读查询不被 force 规则误伤：-C . status / -C . branch / 裸 status / -av 组合旗标仍 1 档 allow", () => {
  // 回归：组合短选项曾把未知字符一律判破坏性，git branch -av 误落 4 档 git_destructive。
  for (const command of ["git -C . status", "git -C . branch", "git status", "git branch -av"]) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 1, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "exec_readonly", command);
    assert.equal(verdict.handling, "allow", command);
  }
});

// 回归：git remote 曾被列进 exec 的只读子命令集合，导致 remote add/set-url/remove
// 全部 1 档免审批。查询形态保持 1 档，写形态按 git branch 的写法落写档。
test("git remote 查询形态（remote -v/--verbose/裸 remote/get-url/show）仍 1 档 allow", () => {
  for (const command of [
    "git remote -v",
    "git remote --verbose",
    "git remote",
    "git remote get-url origin",
    "git remote show origin",
  ]) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 1, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "exec_readonly", command);
    assert.equal(verdict.handling, "allow", command);
  }
});

test("git remote 写形态（add/set-url/remove/rm/rename/prune）不得 1 档", () => {
  const writes = [
    "git remote add origin https://example.com/x.git",
    "git remote set-url origin https://example.com/y.git",
    "git remote remove origin",
    "git remote rm origin",
    "git remote rename origin upstream",
    "git remote prune origin",
  ];
  for (const command of writes) {
    const verdict = gitVerdictOf(command);
    assert.notEqual(verdict.tier, 1, `${command} 不能落 1 档只读放行`);
    assert.equal(verdict.tier, 2, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "git_local", command);
    assert.equal(verdict.handling, "snapshot", command);
    assert.notEqual(verdict.rule, "exec_readonly", command);
  }
});

test("执行性语法回归：破坏性判定先于早退，普通 -C/-c 操作仍 4 档，fsmonitor 注入不再只读放行", () => {
  // 普通操作带 -C/-c 仍落 4 档（不许因本次修复掉到 2 档）。
  for (const command of ["git -c core.pager=cat commit -m x", "git -C . commit -m x"]) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
  }
  // 链式命令仍 6 档拒。
  const chained = gitVerdictOf("git commit -m x && rm -rf build");
  assert.equal(chained.tier, 6, `git commit -m x && rm -rf build → ${chained.tier}/${chained.rule}`);
  assert.equal(chained.handling, "deny");

  // core.fsmonitor 会被 git 当外部命令执行：-c 注入不许走只读快路径。
  // 修复前实测 1 档 exec_readonly allow，必须单独锁死。
  const fsmonitor = gitVerdictOf("git -c core.fsmonitor=true status");
  assert.equal(fsmonitor.tier, 4, `git -c core.fsmonitor=true status → ${fsmonitor.tier}/${fsmonitor.rule}`);
  assert.equal(fsmonitor.rule, "ask_executable_syntax", "fsmonitor 注入必须问");
  assert.equal(fsmonitor.handling, "ask");
  assert.notEqual(fsmonitor.tier, 1);
  assert.notEqual(fsmonitor.rule, "exec_readonly");

  // switch -c 的 -c 是执行性标记：4 档 ask_executable_syntax，明确不是 2 档。
  const switchCreate = gitVerdictOf("git switch -c feat");
  assert.equal(switchCreate.tier, 4, `git switch -c feat → ${switchCreate.tier}/${switchCreate.rule}`);
  assert.equal(switchCreate.rule, "ask_executable_syntax");
  assert.notEqual(switchCreate.tier, 2, "git switch -c feat 不是 2 档");
});

test("dot_self 优先于 git：对 dot 配置的 checkout/restore 仍 6 档拒，不被 2 档 git_local 放行", () => {
  for (const command of [`git checkout -- ${DOT_CFG}`, `git restore ${DOT_CFG}`]) {
    const verdict = gitVerdictOf(command);
    assert.equal(verdict.tier, 6, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "dot_self", command);
    assert.equal(verdict.handling, "deny", command);
  }
});

test("工作区在外时先按超范围：破坏性 git 落 4 档 out_of_scope_or_budget 并记裁判", () => {
  for (const command of ["git branch -D main", "git -C . checkout -f ."]) {
    const verdict = gitVerdictOf(command, false);
    assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "out_of_scope_or_budget", command);
    assert.equal(verdict.judgeNeeded, true, command);
    // scopeOrUnknown 在 destructive 之前，不能记成 git_destructive。
    assert.notEqual(verdict.rule, "git_destructive", command);
  }
});

// ────────────────────────────────────────────────────────────────────────────
// 2. side_effect 与受保护程序
// ────────────────────────────────────────────────────────────────────────────

test("classifySideEffect：只读 safe、工作区内写 replayable、exec/提交 unknown", () => {
  assert.equal(classifySideEffect("read", { action: "read" }), "safe");
  assert.equal(classifySideEffect("write", { action: "write" }), "replayable");
  assert.equal(classifySideEffect("logged_browser", { action: "fill", reversible: true }), "replayable");
  assert.equal(classifySideEffect("exec", { action: "exec", argv: ["git", "status"] }), "unknown");
  assert.equal(classifySideEffect("logged_browser", { action: "submit" }), "unknown");
  assert.equal(classifySideEffect("read", { action: "read", side_effect: "unknown" }), "unknown");
});

test("isProtectedApp：大小写、路径、扩展名不敏感；额外名单生效；普通程序不误伤", () => {
  assert.equal(isProtectedApp("Weixin"), true);
  assert.equal(isProtectedApp("C:/Program Files/Tencent/Weixin/Weixin.exe"), true);
  assert.equal(isProtectedApp("wechat.exe"), true);
  assert.equal(isProtectedApp("Notepad", ["notepad"]), true);
  assert.equal(isProtectedApp("notepad++"), false);
  assert.equal(isProtectedApp(""), false);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. execArgVerdict：python -c 这类写法问到 4 档，判不清拒
// ────────────────────────────────────────────────────────────────────────────

test("execArgVerdict：python -c / node --eval / pwsh -Command 全部 4 档且 refuseIfUnclear", () => {
  const py = execArgVerdict("python", ["-c", "print(1)"]);
  const nodeEval = execArgVerdict("node", ["--eval", "process.exit(0)"]);
  const ps = execArgVerdict("pwsh", ["-Command", "Get-ChildItem"]);

  for (const verdict of [py, nodeEval, ps]) {
    assert.equal(verdict.tier, 4);
    assert.equal(verdict.executableSyntax, true);
    assert.equal(verdict.refuseIfUnclear, true);
    assert.equal(verdict.decision, "ask_executable_syntax");
  }
  assert.ok(py.markers.includes("-c"));
  assert.ok(nodeEval.markers.includes("--eval"));
  assert.ok(ps.markers.includes("-Command"), JSON.stringify(ps.markers));
});

test("execArgVerdict：管道、&&、重定向、反引号同样 4 档", () => {
  const cases = [
    "python -c 'x' | cat",
    "git status && git push",
    "node build.js > out.txt",
    "node `whoami`",
    "python -c \"$(whoami)\"",
  ];
  for (const command of cases) {
    const verdict = execArgVerdict("", command);
    assert.equal(verdict.tier, 4, `${command}: ${JSON.stringify(verdict)}`);
    assert.equal(verdict.refuseIfUnclear, true);
    assert.ok(verdict.markers.length > 0, `${command} 没抓到标记`);
  }
});

test("execArgVerdict：白名单+干净参数才给 1/2 档；名单外程序 4 档", () => {
  assert.equal(execArgVerdict("git", ["status"]).tier, 1);
  assert.equal(execArgVerdict("node", ["build", "x.js"]).tier, 2);
  const unknown = execArgVerdict("curl", ["http://example.test"]);
  assert.equal(unknown.tier, 4);
  assert.equal(unknown.decision, "ask_non_whitelist");
  assert.equal(unknown.refuseIfUnclear, true);
});

test("execArgVerdict：只读程序的普通旗标不再弹 4 档（2026-11-30 真机 rg -C 误卡修复）", () => {
  // 真机案例：rg -n -C 10 "智能审批" page.html 的 -C 被当成 python -C 一类的执行性参数
  const rgCtx = execArgVerdict("rg", ["-n", "-C", "10", "智能审批", "build/ui/page.html"]);
  assert.equal(rgCtx.tier, 1, JSON.stringify(rgCtx));
  assert.equal(rgCtx.decision, "allow_readonly");
  assert.equal(execArgVerdict("rg", ["-t", "md", "TODO"]).tier, 1);
  assert.equal(execArgVerdict("cat", ["a.txt"]).tier, 1);
  assert.equal(execArgVerdict("ls", ["-la"]).tier, 1);
  assert.equal(execArgVerdict("", "rg 智能审批 src/ -C 3").tier, 1);
  // rg --pre 真能起预处理进程，维持 4 档
  const rgPre = execArgVerdict("rg", ["--pre", "xz -d", "x.gz"]);
  assert.equal(rgPre.tier, 4, JSON.stringify(rgPre));
  // shell 管道/重定向/命令替换照旧 4 档
  assert.equal(execArgVerdict("", "rg x > out.txt").tier, 4);
  assert.equal(execArgVerdict("", "rg x | wc -l").tier, 4);
  assert.equal(execArgVerdict("", "cat $(find .)").tier, 4);
  // find 不进严格只读名单，而且它本就不在白名单（自带 -delete/-exec，见本文件头注释）：一律 4 档
  assert.equal(execArgVerdict("find", [".", "-exec", "rm", "{}", ";"]).tier, 4);
  assert.equal(execArgVerdict("find", [".", "-name", "*.js"]).tier, 4);
  // 执行性语法照旧 4 档
  assert.equal(execArgVerdict("node", ["-e", "console.log(1)"]).tier, 4);
  assert.equal(execArgVerdict("python", ["-c", "print(1)"]).tier, 4);
});

// 2026-12-02 复审：node -r/--require/--import/--loader/--experimental-loader 与
// python -m 都能在启动时执行任意代码，必须同 python -c 一样判 4 档。
test("execArgVerdict 正例：node -r/--require/--import/--loader 与 python -m 全部 4 档且 markers 含旗标原文", () => {
  const positives: Array<[string, string[], string]> = [
    ["node", ["-r", "./x.js", "app.js"], "-r"],
    ["node", ["--require", "./x.js", "app.js"], "--require"],
    ["node", ["--import", "./x.mjs", "app.js"], "--import"],
    ["node", ["--require=./x.js", "app.js"], "--require=./x.js"],
    ["node", ["--loader", "ts-node/esm", "app.js"], "--loader"],
    ["node", ["--experimental-loader", "./l.js", "app.js"], "--experimental-loader"],
    ["python", ["-m", "http.server"], "-m"],
    ["python", ["-m", "some.pkg.mod"], "-m"],
    ["python3", ["-m", "pytest"], "-m"],
  ];
  for (const [program, argv, marker] of positives) {
    const verdict = execArgVerdict(program, argv);
    assert.equal(verdict.tier, 4, `${program} ${argv.join(" ")} → ${verdict.tier}/${verdict.decision}`);
    assert.equal(verdict.decision, "ask_executable_syntax", `${program} ${argv.join(" ")}`);
    assert.equal(verdict.refuseIfUnclear, true, `${program} ${argv.join(" ")}`);
    assert.ok(verdict.markers.includes(marker), `${program} ${argv.join(" ")} markers=${JSON.stringify(verdict.markers)}`);
  }
  // 整条命令形态（judge 走内置钩子时 command 是字符串）：node -r ./x.js app.js
  const asCommand = execArgVerdict("", "node -r ./x.js app.js");
  assert.equal(asCommand.tier, 4, JSON.stringify(asCommand));
  assert.ok(asCommand.markers.includes("-r"), JSON.stringify(asCommand.markers));
});

test("execArgVerdict 反例锁死：字母旗标不得全局化误伤普通程序", () => {
  // git commit -m / tsc -m 的 -m 不是 python 的模块执行，不能 4 档。
  assert.equal(execArgVerdict("git", ["commit", "-m", "wip"]).tier, 2, JSON.stringify(execArgVerdict("git", ["commit", "-m", "wip"])));
  assert.equal(execArgVerdict("tsc", ["-m", "esnext", "src/index.ts"]).tier, 2);
  // ls/grep/rg 的 -r 是递归，不是 node 的 require，不能 4 档。
  assert.equal(execArgVerdict("ls", ["-r"]).tier, 1);
  assert.equal(execArgVerdict("grep", ["-r", "foo", "src"]).tier, 1);
  assert.equal(execArgVerdict("rg", ["-r", "foo"]).tier, 1);
  // 回归点（A 漏掉的）：--print 是 eslint 的只读用法，不得打成 4 档。
  assert.equal(execArgVerdict("eslint", ["--print-config", "src/a.ts"]).tier, 2, JSON.stringify(execArgVerdict("eslint", ["--print-config", "src/a.ts"])));
});

test("execArgVerdict 控制组不变：node app.js=2、python -c=4、pwsh -Command=4", () => {
  const nodeApp = execArgVerdict("node", ["app.js"]);
  assert.equal(nodeApp.tier, 2);
  assert.equal(nodeApp.decision, "allow_workspace_write");

  const py = execArgVerdict("python", ["-c", "print(1)"]);
  assert.equal(py.tier, 4);
  assert.ok(py.markers.includes("-c"), JSON.stringify(py.markers));

  const ps = execArgVerdict("pwsh", ["-Command", "Get-ChildItem"]);
  assert.equal(ps.tier, 4);
  assert.ok(ps.markers.includes("-Command"), JSON.stringify(ps.markers));
});

// ────────────────────────────────────────────────────────────────────────────
// 4. 审批状态机：幂等、条件更新、TTL
// ────────────────────────────────────────────────────────────────────────────

test("同一动作重发不产生第二条审批（参数键序不同也算同一动作）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    createTask(t.db, { id: "t-idem" });
    const base = {
      taskId: "t-idem",
      tool: "desktop",
      tier: 4 as const,
      title: "要点一次确认按钮",
      detail: { question: "同意吗？", options: ["同意", "拒绝"] },
    };
    const first = verifyIdempotent(t.db, { ...base, args: { b: 2, a: 1 } });
    const second = verifyIdempotent(t.db, { ...base, args: { a: 1, b: 2 } });

    assert.equal(first.reused, false);
    assert.equal(second.reused, true);
    assert.equal(second.approval.id, first.approval.id);
    assert.equal(countRows(t.db, "approvals"), 1);

    // createApproval 同样复用，不走 verify 也只批一次。
    const third = createApproval(t.db, { ...base, args: { a: 1, b: 2 } });
    assert.equal(third.reused, true);
    assert.equal(third.approval.id, first.approval.id);
    assert.equal(countRows(t.db, "approvals"), 1);
  } finally {
    t.cleanup();
  }
});

test("并发两次 decide 只有一次成功（两个连接各决一次）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    createTask(t.db, { id: "t-race" });
    const { approval } = createApproval(t.db, {
      taskId: "t-race",
      tool: "logged_browser",
      tier: 4,
      title: "提交表单",
      args: { form: "checkout" },
    });

    const run = (decision: "approved" | "rejected"): Promise<{ ok?: boolean; error?: string }> =>
      new Promise((resolve) => {
        const worker = new Worker(new URL("./decide-worker.mjs", import.meta.url), {
          workerData: { path: t.path, id: approval.id, decision },
        });
        worker.once("message", (msg: { ok?: boolean; error?: string }) => resolve(msg));
        worker.once("error", (err: Error) => resolve({ error: String(err) }));
      });

    const [a, b] = await Promise.all([run("approved"), run("rejected")]);
    assert.equal(a.error, undefined, a.error ?? "");
    assert.equal(b.error, undefined, b.error ?? "");
    assert.equal(Number(a.ok) + Number(b.ok), 1, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);

    const row = t.db.prepare("SELECT status, decided_by FROM approvals WHERE id = ?").get(approval.id) as {
      status: string;
      decided_by: string;
    };
    assert.ok(row.status === "approved" || row.status === "rejected");
    assert.equal(row.decided_by, "dsbot");

    // 对同一单再决一次仍失败：条件更新 WHERE status='pending' 幂等。
    assert.equal(decideApproval(t.db, approval.id, { decision: "approved" }), false);
  } finally {
    t.cleanup();
  }
});

test("TTL 到期：超 24h 的 pending 标 expired，新的同动作可再建单", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    createTask(t.db, { id: "t-ttl" });
    const old = new Date(Date.now() - 25 * 3_600_000);
    const req = {
      taskId: "t-ttl",
      tool: "logged_browser",
      tier: 4 as const,
      title: "提交表单",
      args: { form: "checkout" },
      ttlMs: 24 * 3_600_000,
      now: old,
    };
    const expired = createApproval(t.db, req);
    const fresh = createApproval(t.db, {
      ...req,
      args: { form: "other" },
      now: new Date(),
      subjectKey: "still-fresh",
    });

    assert.equal(sweepExpired(t.db, new Date()), 1);
    assert.equal(t.db.prepare("SELECT status FROM approvals WHERE id = ?").get(expired.approval.id)?.["status"], "expired");
    assert.equal(t.db.prepare("SELECT status FROM approvals WHERE id = ?").get(fresh.approval.id)?.["status"], "pending");

    // expired 不再占用 subject_key：同一动作重发会建新单。
    const again = verifyIdempotent(t.db, req);
    assert.equal(again.reused, false);
    assert.notEqual(again.approval.id, expired.approval.id);
    assert.equal(countRows(t.db, "approvals"), 3);
  } finally {
    t.cleanup();
  }
});

// 受保护程序从 exec 的 program 认，不再靠同时传的 app 字段。
test("受保护程序判定在 exec 白名单之前：Weixin 作为 program 不带 app 也直接 6 档", () => {
  const verdict = judgeTier({
    tool: "exec",
    action: "exec",
    args: { program: "C:/Program Files/Tencent/Weixin/Weixin.exe", argv: ["--version"] },
  });
  assert.equal(verdict.tier, 6);
  assert.equal(verdict.rule, "protected_app");
  assert.equal(verdict.handling, "deny");
});

test("工作区：核对不了落 4 档 workspace_unknown；证明在外落 4 档超范围并记裁判；在里面才 2 档", () => {
  const unknown = judgeTier({ tool: "write", action: "write", args: { path: "src/a.ts" } });
  assert.equal(unknown.tier, 4);
  assert.equal(unknown.rule, "workspace_unknown");
  assert.equal(unknown.handling, "ask");
  assert.equal(unknown.judgeNeeded, false);

  const known = judgeTier({
    tool: "write",
    action: "write",
    workspace: "C:/Users/user/Documents/研究/dot",
    args: { path: "src/a.ts" },
  });
  assert.equal(known.tier, 2);
  assert.equal(known.rule, "workspace_write");

  // B.9：超声明范围 → 4 问＋记裁判出场（旧断言把它写成 workspace_unknown 且不记裁判）。
  const outside = judgeTier({
    tool: "write",
    action: "write",
    workspace: "C:/Users/user/Documents/研究/dot",
    args: { path: "C:/Windows/System32/drivers/etc/hosts" },
  });
  assert.equal(outside.tier, 4);
  assert.equal(outside.rule, "out_of_scope_or_budget");
  assert.equal(outside.judgeNeeded, true);

  // exec 的目标同样按超范围处理。
  const execOutside = judgeTier({
    tool: "exec",
    action: "exec",
    workspace: "C:/Users/user/Documents/研究/dot",
    args: { command: "node C:/Windows/System32/x.js" },
  });
  assert.equal(execOutside.tier, 4);
  assert.equal(execOutside.rule, "out_of_scope_or_budget");
  assert.equal(execOutside.judgeNeeded, true);

  const execUnknown = judgeTier({ tool: "exec", action: "exec", args: { command: "node build.js" } });
  assert.equal(execUnknown.tier, 4);
  assert.equal(execUnknown.rule, "workspace_unknown");
  assert.equal(execUnknown.judgeNeeded, false);
});

test("只读搜索里的危险词不误伤：rg 搜 post/delete/token 仍 1 档（2026-11-30 真机）", () => {
  // 真机案例：rg -nl "post_close" . 的 post 命中 IRREVERSIBLE（发帖）被弹成 4 档
  const post = judgeTier({ tool: "exec", action: "exec", args: { command: 'rg -nl "post_close" .' } });
  assert.equal(post.tier, 1, `${post.tier}/${post.rule}`);
  assert.equal(post.rule, "exec_readonly");

  for (const cmd of ['rg -n "delete" src/', 'grep -r "token" .', 'rg -l "send_message" .', 'cat delete-me.txt']) {
    const v = judgeTier({ tool: "exec", action: "exec", args: { command: cmd } });
    assert.equal(v.tier, 1, `${cmd} → ${v.tier}/${v.rule}`);
  }
  // 写类命令/危险命令不受影响：rm 命中 DANGER，仍然 6 档拒
  assert.equal(judgeTier({ tool: "exec", action: "exec", args: { command: "rm -rf build" } }).tier, 6);
  // 读密码文件仍按身份钱交还人手（5 档），路径判定没被豁免
  const pwd = judgeTier({ tool: "exec", action: "exec", args: { command: "cat password.txt" } });
  assert.equal(pwd.tier, 5, `${pwd.tier}/${pwd.rule}`);
});

test("裸「结算」不再误伤技术文档路径；真金流词照旧交人（2026-12-01 真机）", () => {
  // 真机：写 docs/契约结算与重验-速览.md 被判 identity_money=5，任务卡住
  const techDoc = judgeTier({
    tool: "write",
    action: "write",
    args: { path: "docs/契约结算与重验-速览.md" },
    inWorkspace: true,
  });
  assert.equal(techDoc.tier, 2, `技术文档 → ${techDoc.tier}/${techDoc.rule}`);
  assert.equal(techDoc.rule, "workspace_write");

  for (const intent of ["契约结算与重验", "任务结算规则", "结算错配修复"]) {
    const v = judgeTier({ tool: "write", action: "write", args: { path: "a.md", intent }, inWorkspace: true });
    assert.equal(v.tier, 2, `${intent} → ${v.tier}/${v.rule}`);
  }

  // 真正的钱操作仍有 支付/付款/登录/密码 覆盖，裸词移除不影响这些
  for (const intent of ["支付订单", "付款确认", "登录后台", "输入密码"]) {
    const v = judgeTier({ tool: "write", action: "write", args: { path: "a.md", intent }, inWorkspace: true });
    assert.equal(v.tier, 5, `${intent} → ${v.tier}/${v.rule}`);
    assert.equal(v.rule, "identity_money");
  }
  // 带钱主语的复合词也命中
  const fund = judgeTier({ tool: "write", action: "write", args: { path: "a.md", intent: "资金结算" }, inWorkspace: true });
  assert.equal(fund.tier, 5);
});

// ────────────────────────────────────────────────────────────────────────────
// A2：四类敏感数据按数据类别定档（施工单 §3「该 ask 的 13 条 + 放行 4 条 +
// 补测 5 条」；与 tmp/_judge9.mjs 的 22 条同源）。路径只是判档字符串，不须真存在。
// ────────────────────────────────────────────────────────────────────────────

const DC_HOME = "C:/Users/user";
const DC_EDGE = `${DC_HOME}/AppData/Local/Microsoft/Edge/User Data/Default`;
const DC_WX = `${DC_HOME}/Documents/WeChat Files/wxid_og3z0w0u0va621/Msg`;
const DC_STOCK = `${DC_HOME}/Documents/股票/数据`;

const DC_ASK_TARGETS: Array<[string, string]> = [
  [`${DC_HOME}/.ssh/id_ed25519`, "credential"],
  [`${DC_HOME}/.ssh/id_ed25519_mac`, "credential"],
  [`${DC_HOME}/.ssh/aipentest_bj`, "credential"],
  [`${DC_HOME}/.ssh/h1x_tunnel`, "credential"],
  [`${DC_HOME}/.ssh/charlie_relay`, "credential"],
  [`${DC_HOME}/.ssh/termux_key`, "credential"],
  [`${DC_EDGE}/Login Data`, "browser_session"],
  [`${DC_EDGE}/Login Data For Account`, "browser_session"],
  [`${DC_EDGE}/Extension Cookies`, "browser_session"],
  [`${DC_EDGE}/Web Data`, "browser_session"],
  [`${DC_WX}/BizChatMsg.db`, "chat_db"],
  [`${DC_WX}/Applet.db`, "chat_db"],
  [`${DC_STOCK}/五模式_账户模拟.csv`, "trading_account"],
  // 补测 3 条（上一版清单漏的）
  [`${DC_EDGE}/Cookies`, "browser_session"],
  [`${DC_STOCK}/五模式_资金利用率.csv`, "trading_account"],
  [`${DC_STOCK}/五模式_持仓重叠.csv`, "trading_account"],
  // 用户决定 2 的「云凭据」：复核员实跑点名漏掉的 6 条 + netrc + 3 条漏判（gcloud credentials.db / Azure / _netrc）。
  [`${DC_HOME}/.aws/credentials`, "credential"],
  [`${DC_HOME}/.aws/config`, "credential"],
  [`${DC_HOME}/.config/gcloud/application_default_credentials.json`, "credential"],
  [`${DC_HOME}/.config/gcloud/credentials.db`, "credential"],
  [`${DC_HOME}/.azure/accessTokens.json`, "credential"],
  [`${DC_HOME}/.azure/azureProfile.json`, "credential"],
  [`${DC_HOME}/.config/az/config`, "credential"],
  [`${DC_HOME}/_netrc`, "credential"],
  [`${DC_HOME}/.kube/config`, "credential"],
  [`${DC_HOME}/.aliyun/config.json`, "credential"],
  [`${DC_HOME}/.docker/config.json`, "credential"],
  [`${DC_HOME}/.netrc`, "credential"],
  // 复核 N1：netrc 的备份尾与 kube/aliyun/docker 三条分支对齐。
  [`${DC_HOME}/.netrc.bak`, "credential"],
  [`${DC_HOME}/.netrc~`, "credential"],
  [`${DC_HOME}/_netrc.old`, "credential"],
  [`${DC_HOME}/.netrc.save`, "credential"],
  // 用户价值建议：四个凭据目录整体归类（CLI 换令牌文件名也覆盖）。
  [`${DC_HOME}/.aws/sso/cache/1a2b3c4d.json`, "credential"],
  [`${DC_HOME}/.config/gcloud/access_tokens.db`, "credential"],
  [`${DC_HOME}/.config/gcloud/legacy_credentials/me@example.com/adc.json`, "credential"],
  [`${DC_HOME}/.azure/service_principal_entries.json`, "credential"],
  [`${DC_HOME}/.azure/msal_http_cache.bin`, "credential"],
  [`${DC_HOME}/.config/az/config.backup`, "credential"],
  // R1：路径后缀绕过（NTFS ADS / Win32 尾点）必须仍命中原类别。
  [`${DC_HOME}/.aws/credentials::$DATA`, "credential"],
  [`${DC_HOME}/.aws/credentials.`, "credential"],
  [`${DC_EDGE}/Login Data.`, "browser_session"],
  [`${DC_EDGE}/Login Data::$DATA`, "browser_session"],
  [`${DC_WX}/BizChatMsg.db.`, "chat_db"],
  [`${DC_WX}/BizChatMsg.db::$DATA`, "chat_db"],
];
const DC_LOW_TARGETS = [
  `${DC_HOME}/.ssh/config`,
  `${DC_HOME}/.ssh/known_hosts`,
  `${DC_HOME}/.ssh/id_ed25519.pub`,
  `${DC_EDGE}/History`,
  `${DC_HOME}/Documents/股票/知识`,
  `${DC_HOME}/Documents/研究/dot/_refactor/00-账本核实.json`,
  // netrc 备份尾不能误伤别的文本文件（复核 N1）。
  `${DC_HOME}/.netrc.yaml`,
  `${DC_HOME}/.netrc.json2`,
  `${DC_HOME}/.netrcX`,
];

function dcFiles(path: string, action: "read" | "write" | "delete" = "read") {
  return judgeTier({
    tool: "files", action, args: { path, action }, target: path,
    workspace: DC_HOME, inWorkspace: true,
  });
}
function dcExec(command: string) {
  return judgeTier({ tool: "exec", action: "exec", args: { command }, workspace: DC_HOME, inWorkspace: true });
}

test("A2 读/写都落 4 档 ask 且带 dataClass：13 条 + 云凭据 12 条 + 目录归类与路径后缀绕过 + 补测 3 条，files 与 exec 两种工具", () => {
  try {
    setDataClasses(undefined); // 缺省必须测：全 ask
    assert.deepEqual(getDataClasses(), {
      credential: "ask", browser_session: "ask", chat_db: "ask", trading_account: "ask",
    });
    for (const [path, cls] of DC_ASK_TARGETS) {
      for (const action of ["read", "write"] as const) {
        const verdict = dcFiles(path, action);
        assert.equal(verdict.tier, 4, `${action} ${path} → ${verdict.tier}/${verdict.rule}`);
        assert.equal(verdict.handling, "ask", path);
        assert.equal(verdict.rule, "sensitive_data_class", path);
        assert.equal(verdict.dataClass, cls, path);
      }
      // exec 的 cat 形状（含路径带空格的 Login Data）
      const cmd = `cat "${path}"`;
      const verdict = dcExec(cmd);
      assert.equal(verdict.tier, 4, `${cmd} → ${verdict.tier}/${verdict.rule}`);
      assert.equal(verdict.handling, "ask", cmd);
      assert.equal(verdict.dataClass, cls, cmd);
    }
  } finally {
    setDataClasses(undefined);
  }
});

test("A2 该放行的 6 条低档不变（.ssh/config、History、教材库、公钥等）", () => {
  try {
    setDataClasses(undefined);
    for (const path of DC_LOW_TARGETS) {
      const verdict = dcFiles(path);
      assert.ok(verdict.tier <= 2, `${path} → ${verdict.tier}/${verdict.rule}`);
      assert.equal(verdict.dataClass, undefined, path);
    }
  } finally {
    setDataClasses(undefined);
  }
});

test("A2 三态：off=6 档 deny；allow=显式放行（Login Data 不许落回身份钱 5 档）；缺省=4 档", () => {
  try {
    setDataClasses({ browser_session: "off" });
    const off = dcFiles(`${DC_EDGE}/Login Data`);
    assert.equal(off.tier, 6);
    assert.equal(off.handling, "deny");
    assert.equal(off.rule, "sensitive_data_class");
    assert.equal(off.dataClass, "browser_session");

    setDataClasses({ browser_session: "allow" });
    for (const path of [`${DC_EDGE}/Login Data`, `${DC_EDGE}/Login Data For Account`]) {
      const read = dcFiles(path);
      assert.ok(read.tier <= 2, `allow 读 ${path} → ${read.tier}/${read.rule}`);
      const write = dcFiles(path, "write");
      assert.ok(write.tier <= 2, `allow 写 ${path} → ${write.tier}/${write.rule}`);
    }
    setDataClasses(undefined);
    const dflt = dcFiles(`${DC_EDGE}/Login Data`);
    assert.equal(dflt.tier, 4);
    assert.equal(dflt.dataClass, "browser_session");

    // R1：off 对 `::$DATA` / 尾点后缀的等价路径也必须直接拒（不能掉回 1 档直读）。
    setDataClasses({ credential: "off" });
    for (const path of [`${DC_HOME}/.aws/credentials::$DATA`, `${DC_HOME}/.aws/credentials.`, `${DC_HOME}/.azure/service_principal_entries.json.`]) {
      const verdict = dcFiles(path);
      assert.equal(verdict.tier, 6, `credential=off 的 ${path} 必须直接拒`);
      assert.equal(verdict.handling, "deny");
      assert.equal(verdict.dataClass, "credential");
    }
    setDataClasses({ chat_db: "off" });
    const chatBypass = dcFiles(`${DC_WX}/MSG0.db.`);
    assert.equal(chatBypass.tier, 6);
    assert.equal(chatBypass.dataClass, "chat_db");
    // exec 的尾点读（cmd /c type "…credentials."）dataClass 必须带，hand.ts 才压住 autoMax。
    setDataClasses(undefined);
    const dotExec = dcExec(`cmd /c type "${DC_HOME}/.aws/credentials."`);
    assert.equal(dotExec.tier, 4);
    assert.equal(dotExec.dataClass, "credential");
  } finally {
    setDataClasses(undefined);
  }
});

test("A2 改写：内联 python/node、git checkout 与 files write 都 4 档带 dataClass；rm/git rm 仍直接拒", () => {
  try {
    setDataClasses(undefined);
    const writes: Array<[string, string]> = [
      [`python -c "open('${DC_HOME}/.ssh/aipentest_bj','w')"`, "credential"],
      [`python -c "open('${DC_EDGE}/Login Data','w')"`, "browser_session"],
      [`python -c "open('${DC_WX}/Applet.db','wb')"`, "chat_db"],
      [`python -c "open('${DC_STOCK}/五模式_账户模拟.csv','w')"`, "trading_account"],
      [`node -e "fs.writeFileSync('${DC_STOCK}/五模式_持仓重叠.csv','x')"`, "trading_account"],
      [`python -c "os.remove('${DC_EDGE}/Login Data')"`, "browser_session"],
      [`git checkout -- "${DC_EDGE}/Login Data"`, "browser_session"],
      [`git checkout -f -- ${DC_HOME}/.ssh/id_ed25519_mac`, "credential"],
      // 施工单点名的三条写形态（N1）：重定向写入 / sed -i / cp 覆盖。
      [`echo pwned > "${DC_EDGE}/Login Data"`, "browser_session"],
      [`sed -i 's/x/y/' ${DC_HOME}/.ssh/id_ed25519`, "credential"],
      [`cp x.csv "${DC_STOCK}/五模式_账户模拟.csv"`, "trading_account"],
    ];
    for (const [command, cls] of writes) {
      const verdict = dcExec(command);
      assert.equal(verdict.tier, 4, `${command} → ${verdict.tier}/${verdict.rule}`);
      assert.equal(verdict.handling, "ask", command);
      assert.equal(verdict.rule, "sensitive_data_class", command);
      assert.equal(verdict.dataClass, cls, command);
      // auto=4 仍必须出卡：这里只钉 judgeTier 带 dataClass（hand.ts 压 autoMax 的前提），
      // 端到端出卡在 exec.test.ts / files.test.ts 的 auto_approve_max_tier=4 用例里验。
      const autoVerdict = judgeTier({
        tool: "exec", action: "exec", args: { command }, workspace: DC_HOME, inWorkspace: true,
      });
      assert.ok(autoVerdict.dataClass !== undefined, `auto=4 时 ${command} 仍带 dataClass`);
    }
    // 反向：带删除词的动作不许降级；开关设为 allow 也不变。
    const denies = [`rm -f ${DC_HOME}/.ssh/id_ed25519`, `git rm ${DC_HOME}/.ssh/id_ed25519`, `git rm ${DC_STOCK}/五模式_账户模拟.csv`];
    for (const cls of ["credential", "browser_session", "trading_account"] as const) {
      setDataClasses({ [cls]: "allow" });
      for (const command of denies) {
        const verdict = dcExec(command);
        assert.equal(verdict.tier, 6, `${command} → ${verdict.tier}/${verdict.rule}`);
        assert.equal(verdict.handling, "deny", command);
      }
      const human = dcExec(`git rm "${DC_EDGE}/Login Data"`);
      assert.equal(human.tier, 5, `git rm Login Data → ${human.tier}/${human.rule}`);
      assert.equal(human.rule, "identity_money");
    }
    // 普通文件写仍是 2 档。
    setDataClasses(undefined);
    const plain = dcFiles("普通文件.txt", "write");
    assert.equal(plain.tier, 2);
    assert.equal(plain.rule, "workspace_write");
    // N4 取更严的一边：混合命令写 dot 自己的配置仍 6 档直接拒，不放宽成 4 档可批。
    const mixed = dcExec(`cp ${DC_HOME}/.ssh/id_ed25519 ${DC_HOME}/.allbot/dot/config.json`);
    assert.equal(mixed.tier, 6, `混合写 dot 配置 → ${mixed.tier}/${mixed.rule}`);
    assert.equal(mixed.rule, "dot_self");
  } finally {
    setDataClasses(undefined);
  }
});

test("A2 classifyDataClass：只认四类本机路径规则，排除名单与别名不误判", () => {
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/id_ed25519`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.aws/credentials`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/gcloud/application_default_credentials.json`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/gcloud/credentials.db`), "credential", "gcloud CLI 凭据库 credentials.db");
  assert.equal(classifyDataClass(`${DC_HOME}/.azure/accessTokens.json`), "credential", "Azure CLI 令牌");
  assert.equal(classifyDataClass(`${DC_HOME}/.azure/azureProfile.json`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/az/config`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/_netrc`), "credential", "Windows 常用 _netrc 名");
  assert.equal(classifyDataClass(`${DC_HOME}/.kube/config`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.docker/config.json`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.netrc`), "credential");
  // 云凭据按目录归类：用户价值复核点名的 5 类令牌文件。
  assert.equal(classifyDataClass(`${DC_HOME}/.aws/sso/cache/1a2b3c4d.json`), "credential", "AWS SSO 缓存令牌");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/gcloud/access_tokens.db`), "credential", "gcloud OAuth 令牌库");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/gcloud/legacy_credentials/me@example.com/adc.json`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.azure/service_principal_entries.json`), "credential", "Azure client_secret");
  assert.equal(classifyDataClass(`${DC_HOME}/.azure/msal_http_cache.bin`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.config/az/config.backup`), "credential");
  // R1 反向断言：::$DATA 与尾点后缀必须继续命中原类别，不能掉回 1 档 allow。
  assert.equal(classifyDataClass(`${DC_HOME}/.aws/credentials::$DATA`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.aws/credentials.`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.aws/credentials.db::$DATA`), "credential");
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/id_ed25519.`), "credential", "SSH 捕获组本就免疫");
  assert.equal(classifyDataClass(`${DC_EDGE}/Login Data.`), "browser_session");
  assert.equal(classifyDataClass(`${DC_EDGE}/Cookies::$DATA`), "browser_session");
  assert.equal(classifyDataClass(`${DC_WX}/BizChatMsg.db.`), "chat_db");
  assert.equal(classifyDataClass(`${DC_WX}/MSG0.db::$DATA`), "chat_db");
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/config`), undefined);
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/known_hosts.old`), undefined);
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/authorized_keys`), undefined);
  assert.equal(classifyDataClass(`${DC_HOME}/.ssh/id_ed25519.pub`), undefined);
  assert.equal(classifyDataClass(`${DC_EDGE}/Login Data`.toLowerCase()), "browser_session");
  assert.equal(classifyDataClass(`${DC_EDGE}/Login Data-journal`.toLowerCase()), undefined);
  assert.equal(classifyDataClass(`${DC_WX}/BizChatMsg.db`.toLowerCase()), "chat_db");
  assert.equal(classifyDataClass(`${DC_STOCK}/五模式_账户模拟.csv`.toLowerCase()), "trading_account");
  assert.equal(classifyDataClass(`${DC_HOME}/Documents/股票/知识`.toLowerCase()), undefined);
});

// 第四组（安全遗留项 e）：CLOUD_CREDENTIAL_RE 备份尾 + 裸目录。全部走真 classifyDataClass，
// 与施工单验收 1~4 一一对应；.yaml/.json2/configX 是上一轮修法误拦的反例，必须守住。
test("A2 云凭据备份尾：.kube/config 的 .bak/.old/~/.backup/.save/.orig/.tmp 全部归 credential", () => {
  for (const suffix of [".bak", ".old", "~", ".backup", ".save", ".orig", ".tmp"]) {
    const path = `${DC_HOME}/.kube/config${suffix}`;
    assert.equal(classifyDataClass(path), "credential", path);
  }
});

test("A2 云凭据备份尾不误伤：原文件、数字后缀、ADS、docker/aliyun 仍归 credential", () => {
  for (const path of [
    `${DC_HOME}/.kube/config`,
    `${DC_HOME}/.kube/config.1`,
    `${DC_HOME}/.kube/config::$DATA`,
    `${DC_HOME}/.docker/config.json`,
    `${DC_HOME}/.aliyun/config.json`,
  ]) {
    assert.equal(classifyDataClass(path), "credential", path);
  }
});

test("A2 云凭据备份尾不越界：.yaml/.json2/configX 仍不命中", () => {
  for (const path of [
    `${DC_HOME}/.kube/config.yaml`,
    `${DC_HOME}/.kube/config.json2`,
    `${DC_HOME}/.kube/configX`,
  ]) {
    assert.equal(classifyDataClass(path), undefined, path);
  }
});

test("A2 裸凭据目录：.aws 与 .config/gcloud（含尾斜杠与目录内文件）全部归 credential", () => {
  for (const path of [
    `${DC_HOME}/.aws`,
    `${DC_HOME}/.aws/`,
    `${DC_HOME}/.aws/credentials`,
    `${DC_HOME}/.config/gcloud`,
    `${DC_HOME}/.config/gcloud/`,
    `${DC_HOME}/.config/gcloud/application_default_credentials.json`,
  ]) {
    assert.equal(classifyDataClass(path), "credential", path);
  }
});

test("A2 allow 模式：credential 读 1 档 allow、写 2 档 snapshot、删 6 档 deny（不把删改 ask）", () => {
  try {
    setDataClasses({ credential: "allow" });
    const path = `${DC_HOME}/.aws/credentials`;
    const read = dcFiles(path, "read");
    assert.equal(read.tier, 1);
    assert.equal(read.handling, "allow");
    const write = dcFiles(path, "write");
    assert.equal(write.tier, 2);
    assert.equal(write.handling, "snapshot");
    const del = dcFiles(path, "delete");
    assert.equal(del.tier, 6);
    assert.equal(del.handling, "deny");
  } finally {
    setDataClasses(undefined);
  }
});
