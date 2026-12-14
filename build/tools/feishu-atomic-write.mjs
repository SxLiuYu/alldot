// 状态文件写入的共用原子写：临时文件 + 改名。
// Windows 上目标被编辑器/杀软短暂打开时 renameSync 可能 EPERM/EBUSY，
// 重试几次仍失败就退回直接写（牺牲原子性，保住数据），再失败只记日志不抛。
// fsDeps 只为测试注入假 fs；生产用真实 node:fs。

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const REAL_FS = { mkdirSync, renameSync, rmSync, writeFileSync };

export function writeJsonAtomic(filePath, value, log, fsDeps = REAL_FS) {
  const body = JSON.stringify(value);
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const cleanup = () => {
    try {
      fsDeps.rmSync(tmp, { force: true });
    } catch { /* 临时文件清不掉不影响 */ }
  };
  try {
    fsDeps.mkdirSync(dirname(filePath), { recursive: true });
  } catch (err) {
    log?.(`飞书状态：建目录失败（${String(err).slice(0, 120)}）`);
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fsDeps.writeFileSync(tmp, body, "utf8");
      fsDeps.renameSync(tmp, filePath);
      return true;
    } catch (err) {
      cleanup();
      if (attempt < 2) continue;
      log?.(`飞书状态：改名失败，退回直接写（${String(err).slice(0, 120)}）`);
      try {
        fsDeps.writeFileSync(filePath, body, "utf8");
        return true;
      } catch (err2) {
        log?.(`飞书状态：直接写也失败（${String(err2).slice(0, 120)}）`);
        return false;
      }
    }
  }
  return false;
}
