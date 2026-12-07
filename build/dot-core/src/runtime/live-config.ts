/**
 * src/runtime/live-config.ts —— 少数几个「改了就想马上生效」的配置项，从文件现读。
 *
 * 为什么要单独一层：dot-core 的配置是启动时读一次的快照（loadConfig），
 * 改 config.json 要重启网关（冷启动 4~5 分钟）。可「自动同意到几档」和「四类敏感数据开关」
 * 是用户随时想开关的东西，为它们重启一次太贵。所以这里按文件读取 + 20 秒缓存：
 *   · 用户改完 config.json（或走桥 POST /settings、POST /data-classes）
 *     → 最多 20 秒后新动作就按新值判；
 *   · 文件读不到/写坏了 → 保留用户最后一次生效的四类开关，绝不因为读坏文件放宽权限。
 *
 * 只放**这两件**东西。别的配置项还是重启生效：能现读的项越多，「为什么这个改了没生效」
 * 的迷惑就越多。
 */

import { readFileSync } from "node:fs";
import { getDataClasses, setDataClasses, type DataClasses } from "../gate/types.ts";

const CACHE_MS = 20_000;
const DATA_CLASS_KEYS = ["credential", "browser_session", "chat_db", "trading_account"] as const;

export function clampAutoApproveTier(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  // 上限 4 写死：5 档（身份/钱）与 6 档（危险）永远要人点。
  return Math.max(0, Math.min(4, Math.floor(n)));
}

/**
 * 返回一个读当前「自动同意上限」的函数。
 * @param configPath  dot 自己的 config.json
 * @param fallback    启动时那份配置里的值（文件读不到时用它）
 */
export type LiveAutoApprove = (() => number) & {
  /** 判档前调用：按文件现读四类数据开关并推进 gate 模块态（20 秒缓存）。 */
  refreshDataClasses: () => void;
};

export function createLiveAutoApproveMaxTier(
  configPath: string,
  fallback: number,
): LiveAutoApprove {
  // 同一个 20 秒缓存里顺带刷新四类数据开关。缺键/非法值沿用当前模块态，
  // 不用启动值回填：用户启动后把某类拨成 off 时，半截 config.json 不能放宽它。
  const liveDataClasses = createLiveDataClasses(configPath);
  let cached: { value: number; at: number } | null = null;
  const read = (): number => {
    const now = Date.now();
    if (cached !== null && now - cached.at < CACHE_MS) return cached.value;
    // 同一把缓存窗口内也推进 gate 的模块态；文件坏/不在时退回启动值，不放宽。
    liveDataClasses();
    let value = clampAutoApproveTier(fallback);
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as { approvals?: { auto_approve_max_tier?: unknown } };
      const fromFile = raw?.approvals?.auto_approve_max_tier;
      if (fromFile !== undefined) value = clampAutoApproveTier(fromFile);
    } catch {
      // 文件不在或坏了：用 fallback（启动时的值），不放宽
    }
    cached = { value, at: now };
    return value;
  };
  const live = read as LiveAutoApprove;
  live.refreshDataClasses = () => { liveDataClasses(); };
  return live;
}

/**
 * 返回一个「按文件现读 data_classes 并推进 gate 模块态」的函数。
 *
 * 判档在跑手的进程里执行。手在拼 GateInput 前会调 refreshDataClasses()（见 hand.ts），
 * 拨开关的独立派发器进程靠这条 20 秒重读生效，不等重启。网关进程另走
 * POST /data-classes 的 setDataClasses，立即生效；这里主要服务前者。
 *
 * 文件读不到/写坏了 → 保留当前模块态（用户最后一次生效的值），不放宽；非法取值/未知键一律忽略该项，
 * 不回落 allow。启动时那份值刻意不参与：用户可能在启动后把某类从 ask 拨成 off，
 * 回落启动值会把它静默放宽成 ask。读坏文件只在原模块态上叠加，绝不放宽。
 *
 * @param configPath dot 自己的 config.json
 */
export function createLiveDataClasses(configPath: string): () => DataClasses {
  let cached: { value: DataClasses; at: number } | null = null;
  return () => {
    const now = Date.now();
    if (cached !== null && now - cached.at < CACHE_MS) return { ...cached.value };
    // 文件读不到/写坏时不回落到启动值：用户可能在启动后把某类从 ask 拨成 off，
    // 回落启动值会把 off 静默放宽成 ask。保留当前模块态才是真正「不放宽」。
    let value: DataClasses = getDataClasses();
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf8")) as { data_classes?: unknown };
      const fromFile = raw?.data_classes;
      if (fromFile !== null && typeof fromFile === "object" && !Array.isArray(fromFile)) {
        const obj = fromFile as Record<string, unknown>;
        // 缺键/非法值的项沿用当前模块态，不用启动值回填：用户可能在启动后把某类
        // 从 ask 拨成 off，手改 config.json 删掉这个键时回落启动值会静默放宽。
        value = { ...value };
        for (const key of DATA_CLASS_KEYS) {
          const v = obj[key];
          if (v === "ask" || v === "off" || v === "allow") value[key] = v;
        }
      }
    } catch {
      // 文件不在或坏了：保留当前模块态，不放宽
    }
    cached = { value, at: now };
    setDataClasses(value);
    return { ...value };
  };
}
