/**
 * src/dispatch/wake.ts —— 跨进程唤醒派发器（2026-12-17 提速）。
 *
 * 为什么需要：审批决定可能由 8799 的 dot-bridge 进程写账本，派发器跑在 18789 的
 * 网关进程里。以前只能等 `dispatch.interval_ms`（默认 5s）下一次轮询，审批通过后
 * 到工人重发动作实测要多等 5s。
 *
 * 做法：在账本同目录放一个极小的 wake 文件（dispatch-wake），写方覆盖写时间戳，
 * 网关里的派发器每 250ms 读一次内容，变了就立刻叫醒自己。不依赖 Windows 目录监听
 * （fs.watch 在 Windows 上偶发丢事件），也无需开门或加网络。
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** 账本对应的唤醒文件路径（与账本同目录，避免写到别处）。 */
export function wakeFileFor(ledgerPath: string): string {
  if (typeof ledgerPath !== "string" || ledgerPath.trim() === "") return "";
  return join(dirname(ledgerPath), "dispatch-wake");
}

/**
 * 通知派发器：账本里来了新活/审批有结论，可以马上扫一轮。
 * 永不抛：唤醒失败不能让审批决定本身失败。
 */
export function signalDispatcherWake(ledgerPath: string): void {
  const file = wakeFileFor(ledgerPath);
  if (file === "") return;
  try {
    writeFileSync(file, `${Date.now()}\n`, "utf8");
  } catch {
    // 账本目录只读或别的原因写不了：派发器照旧按 interval 轮询，不影响正确性。
  }
}

/** 读当前唤醒文件内容（没有/读不到返回 null）。 */
export function readWakeStamp(ledgerPath: string): string | null {
  const file = wakeFileFor(ledgerPath);
  if (file === "") return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
