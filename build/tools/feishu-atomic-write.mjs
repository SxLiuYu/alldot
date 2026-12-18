// 状态文件写入的共用原子写：实现统一在大脑 build/dot-core/src/fs/atomic-write.ts。
// 这里保留旧位置参数签名（filePath, value, log, fsDeps）与布尔返回值；fsDeps 只为测试注入假 fs。

import { writeJsonAtomic as writeJsonAtomicShared } from "../dot-core/src/fs/atomic-write.ts";

export function writeJsonAtomic(filePath, value, log, fsDeps = undefined) {
  const result = writeJsonAtomicShared(filePath, value, {
    log,
    logPrefix: "飞书状态：",
    ...(fsDeps === undefined ? {} : { fsDeps }),
  });
  return result.ok;
}
