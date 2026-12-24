/**
 * build/dot-bridge/say-wiring.test.mjs —— 8799 桥进程「说人话」装配的验收（D8 / N7）。
 *
 * 不起服务、不读 token：只验装配本身。
 * - 开关没开 → 返回 undefined（调用方不注入，卡片逐字不动）；
 * - 传临时 PersonalizeStore 改名字后，buildBridgeSay 造出的 say 把新名字带进提示词。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildBridgeSay } from "./say-wiring.mjs";
import { PersonalizeStore } from "../dot-core/src/personalize/index.ts";

test("开关关着 → buildBridgeSay 返回 undefined", () => {
  const say = buildBridgeSay({
    dotConfig: { say: { enabled: false } },
    dotPaths: { dotDir: "C:/tmp/not-used" },
    complete: async () => "不该被调用",
  });
  assert.equal(say, undefined);
});

test("传临时 store 改名字后，桥的 say 把新名字带进提示词", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-say-"));
  try {
    const store = new PersonalizeStore(join(dir, "profile.json"));
    const seen = [];
    const say = buildBridgeSay({
      dotConfig: { say: { enabled: true } },
      dotPaths: { dotDir: dir },
      complete: async (prompt) => {
        seen.push(prompt);
        return "改写后";
      },
      personaStore: store,
    });
    assert.equal(typeof say, "function", "开着时要造出改写器");

    // 超过改写门槛（80 字）才会真的调模型。
    const longText =
      "任务 task_9f2c1 已经排到队列里了，当前状态是 queued，等待派发；" +
      "如果 5 分钟之内还没有开始跑，看门狗会重新排队，不会自己取消；" +
      "跑起来之后每一步都会记进账本，你随时可以在状态页看到它卡在哪一步、花了多少 token。";
    await say(longText);
    assert.equal(seen.length, 1);
    assert.ok(seen[0].includes("你是 Charlie（🤖）"), "默认名字要进提示词");

    // 同一个进程里改完 store，下一次改写立刻读到新名字（不重启）。
    store.update({ name: "小助手", avatar: "🦊" });
    await say(longText);
    assert.equal(seen.length, 2);
    assert.ok(seen[1].includes("你是 小助手（🦊）"), "新名字要进提示词");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
