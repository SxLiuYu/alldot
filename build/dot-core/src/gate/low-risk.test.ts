/**
 * 只读低风险命令策略：只放行纯计算/打印的内联 python，其余（写文件/执行子进程/
 * 联网/shell 元字符/其它程序）一律交回审批。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { isLowRiskReadOnlyCommand, isSafeInlinePython } from "./low-risk.ts";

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
  ]) {
    assert.equal(isLowRiskReadOnlyCommand(cmd), true, `应放行：${cmd}`);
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
