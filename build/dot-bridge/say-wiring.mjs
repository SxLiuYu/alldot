// build/dot-bridge/say-wiring.mjs —— 8799 桥进程的「说人话」装配（抽成纯函数是为了能测）。
//
// 为什么单独一个文件（N7）：index.mjs 一 import 就建服务、读 token、起监听，测不了；
// 这里只把「开关 + 模型调用 + 个性化」装配成 say，不碰网络、不起服务。
//
// 注意：桥进程与 dot-core（18789）各有一份 PersonalizeStore。改名字/风格后，
// dot-core 下一次直答就生效；桥这边（请示卡改写）要重启桥进程才读到新值。不假装跨进程热更新。

import { join } from "node:path";

import { createSayRewriter } from "../dot-core/src/say/index.ts";
import { getPersonalizeStore, personaSegments } from "../dot-core/src/personalize/index.ts";

/**
 * 装配桥用的 say 改写器。
 * - 开关没开（dotConfig.say.enabled 不是 true）→ undefined（调用方不注入，卡片逐字不动）；
 * - 开 → createSayRewriter，personaProvider 每次改写现取 profile（同一进程改完下一次就生效）。
 * personaStore 只给测试注入；生产不传，用 <dotDir>/profile.json 的单例（尊重 --data-dir）。
 */
export function buildBridgeSay({ dotConfig, dotPaths, complete, personaStore }) {
  if (dotConfig?.say?.enabled !== true) return undefined;
  const store = personaStore ?? getPersonalizeStore(join(dotPaths.dotDir, "profile.json"));
  return createSayRewriter({
    enabled: true,
    complete,
    personaProvider: () => personaSegments(store.get()),
  });
}
