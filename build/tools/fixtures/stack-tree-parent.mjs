#!/usr/bin/env node
/** 停止进程树测试夹具：父进程拉起一个孙子进程并写 PID 到文件，用于验证 taskkill /T。 */
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const pidsFile = arg("--pids-file", "");
if (!pidsFile) {
  console.error("缺 --pids-file");
  process.exit(2);
}
writeFileSync(pidsFile, "");
const grandchild = spawn(process.execPath, [arg("--child", "")], { stdio: "ignore" });
appendFileSync(pidsFile, `parent=${process.pid}\nchild=${grandchild.pid}\n`);
setInterval(() => {}, 1000);
