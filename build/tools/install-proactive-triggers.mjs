#!/usr/bin/env node
// build/tools/install-proactive-triggers.mjs —— 幂等安装四条主动触发器。
//
// 用法：
//   node build/tools/install-proactive-triggers.mjs
//   node build/tools/install-proactive-triggers.mjs <状态目录或triggers.json完整路径>
//   node build/tools/install-proactive-triggers.mjs --dir <状态目录> [--workspace <工作区>] [--json]
//   node build/tools/install-proactive-triggers.mjs --triggers <triggers.json路径>
//
// 默认状态目录 ~/.allbot/dot；工作区默认当前目录。按名字幂等：已存在的同名触发器原样保留。
// 退出码：0 成功；1 安装失败（坏 JSON、写不进）；2 参数错误。

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { installProactiveTriggers } from "../dot-core/src/proactive/install-triggers.ts";

const USAGE = [
  "用法：node build/tools/install-proactive-triggers.mjs [状态目录或triggers.json路径] [--dir <目录> | --triggers <路径>] [--workspace <工作区>] [--json]",
  "",
  "默认状态目录 ~/.allbot/dot；工作区默认当前目录。",
].join("\n");

function parse(argv) {
  const out = { target: undefined, dir: undefined, triggers: undefined, workspace: undefined, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--dir" || a === "--triggers" || a === "--workspace") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `${a} 需要一个值` };
      }
      const key = a.slice(2);
      out[key] = value;
      i += 1;
    } else if (a.startsWith("--")) {
      return { error: `未知参数：${a}` };
    } else if (out.target === undefined) {
      out.target = a;
    } else {
      return { error: `多余的位置参数：${a}` };
    }
  }
  return out;
}

export function main(argv = process.argv.slice(2), deps = {}) {
  const homeDir = deps.homeDir ?? process.env.USERPROFILE ?? process.env.HOME ?? ".";
  const cwd = deps.cwd ?? process.cwd();
  const consoleObj = deps.consoleObj ?? console;
  const processObj = deps.processObj ?? process;

  const args = parse(argv);
  if (args.error !== undefined) {
    consoleObj.error(`参数错误：${args.error}`);
    consoleObj.error(USAGE);
    processObj.exitCode = 2;
    return { exitCode: 2, error: args.error };
  }
  if (args.help) {
    consoleObj.log(USAGE);
    processObj.exitCode = 0;
    return { exitCode: 0 };
  }

  const target = args.triggers ?? args.dir ?? args.target ?? join(homeDir, ".allbot", "dot");
  const triggersPath = args.triggers !== undefined ? resolve(cwd, args.triggers) : undefined;
  const dirOrPath = target === args.triggers ? undefined : resolve(cwd, target);
  const workspace = resolve(cwd, args.workspace ?? cwd);

  let result;
  try {
    result = installProactiveTriggers({
      ...(triggersPath !== undefined ? { triggersPath } : { target: dirOrPath }),
      workspace,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    consoleObj.error(`触发器安装失败：${message}`);
    processObj.exitCode = 1;
    return { exitCode: 1, error: message };
  }

  if (args.json) {
    consoleObj.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } else {
    consoleObj.log(
      `触发器安装完成：新建 ${result.created.length} 条，跳过 ${result.skipped.length} 条，共 ${result.total} 条（${result.path}）`,
    );
    if (result.created.length > 0) consoleObj.log(`新建：${result.created.join("、")}`);
    if (result.skipped.length > 0) consoleObj.log(`已有跳过：${result.skipped.join("、")}`);
  }
  processObj.exitCode = 0;
  return { exitCode: 0, ...result };
}

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) main();
