/**
 * 只读低风险命令策略：只放行纯计算/打印的内联 python，其余（写文件/执行子进程/
 * 联网/shell 元字符/其它程序）一律交回审批。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { isLowRiskReadOnlyCommand, isSafeInlinePython, lowRiskAllowLine } from "./low-risk.ts";
import { judgeTier } from "./judge.ts";

test("只读低风险：纯计算/打印的内联 python 放行（含 py -3 写法与引号内分号）", () => {
  assert.equal(isLowRiskReadOnlyCommand('python -c "import datetime; print(datetime.datetime.now())"'), true);
  assert.equal(isLowRiskReadOnlyCommand("python3 -c 'import math; print(round(math.pi, 2))'"), true);
  assert.equal(isLowRiskReadOnlyCommand('py -3 -c "print(1); print(2)"'), true);
  assert.equal(isSafeInlinePython("import json; print(json.dumps({'a': 1}))"), true);
});

test("写/危险/不可逆/联网/shell 元字符/其它程序一律不放行", () => {
  const rejected: Array<[string, string]> = [
    ['python -c "open(\'a.txt\', \'w\').write(\'x\')"', "写文件"],
    ['python -c "import os; os.system(\'whoami\')"', "执行子进程"],
    ['python -c "import subprocess; print(1)"', "不在安全模块白名单"],
    ['python -c "import socket; print(1)"', "联网模块"],
    ['python -c "__import__(\'os\')"', "动态反射"],
    ['python -c "print(1)" > out.txt', "重定向"],
    ['python -c "print(1)" | cat', "管道"],
    ['python script.py', "脚本不是 -c"],
    ['node -e "1 + 1"', "非 python"],
    ['python -c "import json; json.dump({}, open(\'a.json\', \'w\'))"', "写盘"],
  ];
  for (const [cmd, why] of rejected) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), false, `${why}：${cmd}`);
  }
  assert.equal(isSafeInlinePython("import datetime\nprint(datetime.date.today())"), true);
  assert.equal(isSafeInlinePython("import datetime\nopen('x')"), false);
});

test("只读低风险：echo/date/pwd 等无副作用的只读命令放行", () => {
  for (const cmd of [
    "echo hi",
    'echo "今天 12:00"',
    "date",
    'date "+%Y-%m-%d %H:%M"',
    "pwd",
    "whoami",
    "uname -s",
    "ls -la",
    "ls /tmp",
  ]) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), true, `应放行：${cmd}`);
  }
});

test("只读低风险：复合只读 shell（ls/echo/head）放行，写重定向与读文件程序仍拒", () => {
  for (const cmd of [
    "ls -la ~/.allbot/dot/ 2>/dev/null | head -50; echo ---; ls C:/Users/1/Documents/监控 2>/dev/null",
    'ls -la "$USERPROFILE/.allbot/dot/" 2>/dev/null | head -60',
    "echo hi && pwd",
  ]) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), true, `应放行：${cmd}`);
  }
  for (const cmd of [
    "cat C:/Users/1/.allbot/dot/config.json 2>&1 | sed -E 's/token/x/' | head -80",
    "echo hi > ~/.allbot/dot/config.json",
    "ls -la | xargs rm",
    "cat a.txt | head -5",
  ]) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), false, `不能放行：${cmd}`);
  }
});

test("只读低风险：写/删除/网络/外部脚本/命令替换一律不放行", () => {
  for (const cmd of [
    "echo hi > out.txt",
    "echo hi >> out.txt",
    "date -s 2026-01-01",
    "date 12/18/2026",
    "echo $(rm -rf /)",
    "echo `id`",
    "echo hi && rm -rf /",
    "echo hi; date",
    "echo hi | sh",
    "curl https://example.com",
    "rm -rf /tmp/x",
    "bash script.sh",
    "sh -c 'echo hi'",
    "python script.py",
    "node -e 'console.log(1)'",
  ]) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), false, `不能放行：${cmd}`);
  }
});

test("档位判定入口：只读低风险命令直接判低危放行，不建审批卡，结果里能列一行", () => {
  for (const cmd of [
    'python -c "import datetime; print(datetime.datetime.now())"',
    "date",
    'date "+%Y-%m-%d"',
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command: cmd } });
    assert.equal(verdict.tier, 1, `${cmd} → ${verdict.tier}/${verdict.rule}`);
    assert.equal(verdict.rule, "low_risk_readonly", cmd);
    assert.equal(verdict.handling, "allow", cmd);
    assert.equal(verdict.sideEffect, "safe", cmd);
    assert.equal(verdict.reason, lowRiskAllowLine(cmd), cmd);
    assert.match(verdict.reason, /^已自动放行：/, cmd);
  }
  // ls 本来就走闸门只读白名单（exec_readonly），同样不建卡；低危判定也认它。
  const ls = judgeTier({ tool: "exec", action: "exec", args: { command: "ls -la" } });
  assert.equal(ls.tier, 1);
  assert.equal(ls.handling, "allow");
  assert.equal(isLowRiskReadOnlyCommand("ls -la"), true);
});

test("档位判定入口：写/危险/敏感数据仍不放行，低危规则不越权", () => {
  for (const cmd of [
    'python -c "open(\'a.txt\', \'w\').write(\'x\')"',
    'python -c "import os; os.system(\'whoami\')"',
    "date -s 2026-01-01",
    "echo hi > out.txt",
  ]) {
    const verdict = judgeTier({ tool: "exec", action: "exec", args: { command: cmd } });
    assert.notEqual(verdict.rule, "low_risk_readonly", cmd);
    assert.notEqual(verdict.handling, "allow", cmd);
  }
  // 敏感数据路径在档位处先拦，ls 不搭低危便车。
  const sensitive = judgeTier({
    tool: "exec",
    action: "exec",
    args: { command: "ls C:/Users/user/.ssh/id_ed25519" },
  });
  assert.notEqual(sensitive.rule, "low_risk_readonly");
});
