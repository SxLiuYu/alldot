#!/usr/bin/env node
/**
 * 从言出（Mika）的 USB 连接信息里导入 MCP token 到 charlie 的 phone-mcp-token 文件。
 *
 * 言出 USB 连接脚本会写 /sdcard/Android/data/com.wangzan101.mika/files/mcp-usb.json，
 * 里面有 url、port、token。这里用 adb 读出它，只把 token 写进
 * ~/.allbot/dot/phone-mcp-token（一行），**不把 token 打到终端**。
 *
 * 用法：
 *   node build/tools/import-phone-token.mjs
 *   node build/tools/import-phone-token.mjs --file C:\tmp\mcp-usb.json
 *   node build/tools/import-phone-token.mjs --token-file D:\tmp\phone-token
 *
 * 前置：手机已开言出「电脑连接」的 USB 方式，adb devices 能看到手机。
 * 之后还要执行一次 `adb forward tcp:8765 tcp:8765`（言出文档里的连接步骤）。
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expandHome, PHONE_DEFAULT_TOKEN_FILE } from "../dot-core/src/phone-mcp.ts";

export const DEFAULT_USB_INFO_PATHS = [
  // 实际安装包的 applicationId 是 com.suoshou.yide；仓库文档里写的 com.wangzan101.mika 是 namespace，旧包也兼容。
  "/sdcard/Android/data/com.suoshou.yide/files/mcp-usb.json",
  "/sdcard/Android/data/com.wangzan101.mika/files/mcp-usb.json",
];
export const DEFAULT_USB_INFO_PATH = DEFAULT_USB_INFO_PATHS[0];
export const DEFAULT_TOKEN_FILE = expandHome(PHONE_DEFAULT_TOKEN_FILE);

/** 解析言出 USB 连接信息 JSON；只认带非空 token 的对象。 */
export function parseUsbInfo(text) {
  let parsed;
  try {
    parsed = JSON.parse(String(text ?? ""));
  } catch {
    throw new Error("连接信息不是 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("连接信息不是 JSON 对象");
  }
  const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
  if (token === "") throw new Error("连接信息里没有 token");
  return {
    token,
    url: typeof parsed.url === "string" ? parsed.url : "",
    port: typeof parsed.port === "number" ? parsed.port : null,
  };
}

/** 写入 token 文件（只写 token 本身，换行结尾；不打印）。mode 只对 POSIX 生效，Windows 走用户目录 ACL。 */
export function writeTokenFile(path, token) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${String(token).trim()}\n`, { encoding: "utf8", mode: 0o600 });
  return target;
}

/** 经 adb 读手机上的连接信息 JSON；给了多个路径就按顺序试，返回第一个读到的。 */
export function readUsbInfoWithAdb(adb = "adb", infoPaths = DEFAULT_USB_INFO_PATHS) {
  const paths = Array.isArray(infoPaths) ? infoPaths : [infoPaths];
  let lastError = null;
  for (const infoPath of paths) {
    const r = spawnSync(adb, ["shell", "cat", infoPath], {
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (r.error) throw new Error(`adb 没跑起来：${r.error.message}`);
    if (r.status === 0) {
      try {
        return parseUsbInfo(r.stdout);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        continue;
      }
    }
    const detail = String(r.stderr ?? "").trim().slice(0, 200);
    lastError = new Error(
      `adb 读取连接信息失败（exit ${r.status ?? "null"}）${detail ? `：${detail}` : ""}`,
    );
  }
  throw lastError ?? new Error("adb 读取连接信息失败");
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} 后面要跟一个值`);
  return value;
}

export function main(argv = process.argv.slice(2)) {
  const file = argValue(argv, "--file");
  const tokenFile = argValue(argv, "--token-file") ?? DEFAULT_TOKEN_FILE;
  const adb = argValue(argv, "--adb") ?? "adb";
  const infoPath = argValue(argv, "--info");

  let info;
  if (file !== undefined) {
    const source = resolve(file);
    if (!existsSync(source)) throw new Error(`找不到文件：${source}`);
    info = parseUsbInfo(readFileSync(source, "utf8"));
  } else {
    info = readUsbInfoWithAdb(adb, infoPath === undefined ? DEFAULT_USB_INFO_PATHS : infoPath);
  }
  const target = writeTokenFile(tokenFile, info.token);
  // 只输出不含 token 的元信息。
  const result = {
    ok: true,
    token_file: target,
    url: info.url,
    port: info.port,
    next: "确保已执行 adb forward tcp:8765 tcp:8765；Charlie 的 phone 手会读取这个 token 文件。",
  };
  console.log(JSON.stringify(result, null, 2));
  return result;
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    console.error(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
