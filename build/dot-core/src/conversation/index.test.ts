/**
 * src/conversation/index.test.ts —— 大脑「共享近期对话」存储的验收（工单 03）。
 *
 * 覆盖：
 * - 读写与跨进程恢复：按用户聚合，同一用户多轮问答接得上；
 * - 上限裁剪：默认每用户 12 轮 / 4000 字 / 200 用户，环境变量与参数可配；
 * - 坏数据容错：坏 JSON / 坏结构 / 残缺条目当空，日志记录，之后仍可正常写入；
 * - 关闭（turns=0）：不读不写不建文件；
 * - 现有飞书单聊历史一次性幂等迁入：重复执行不重复写入，旧键（chatId）可用；
 * - 任务能从 source_ref 里的用户/会话键读到同一份近期对话。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONVERSATION_DEFAULT_MAX_CHARS,
  CONVERSATION_DEFAULT_TURNS,
  CONVERSATION_MAX_USERS,
  conversationContextForTask,
  createConversationStore,
  resetSharedConversationStore,
  resolveConversationPath,
} from "./index.ts";

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "dot-conversation-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("共享近期对话：按用户读写，重启后同一用户接得上", (t) => {
  assert.equal(CONVERSATION_DEFAULT_TURNS, 12);
  assert.equal(CONVERSATION_DEFAULT_MAX_CHARS, 4000);
  const dir = tempDir(t);
  const filePath = join(dir, "state", "conversation.json");
  const store = createConversationStore({ path: filePath, env: {} });

  assert.equal(store.append("user_1", "第一句", "第一答"), true);
  assert.equal(store.append("user_1", "第二句", "第二答"), true);
  assert.equal(store.append("user_2", "别人的问题", "别人的回答"), true);
  assert.ok(existsSync(filePath), "要有落盘文件");

  const restarted = createConversationStore({ path: filePath, env: {} });
  const ctx1 = restarted.context("user_1");
  assert.ok(ctx1.includes("问：第一句"));
  assert.ok(ctx1.includes("答：第一答"));
  assert.ok(ctx1.includes("问：第二句"));
  assert.ok(ctx1.includes("答：第二答"));
  assert.ok(ctx1.indexOf("第一句") < ctx1.indexOf("第二句"), "旧的在前");
  assert.equal(ctx1.includes("别人的问题"), false, "不同用户不串");

  const ctx2 = restarted.context("user_2");
  assert.ok(ctx2.includes("问：别人的问题"));
  assert.equal(ctx2.includes("第一句"), false);

  assert.equal(store.context("user_none"), "");
  assert.equal(store.append("", "问", "答"), false);
  assert.equal(store.append("user_1", "  ", "答"), false);
  assert.equal(store.append("user_1", "问", ""), false);
});

test("共享近期对话：轮数/字数/用户数上限都收得住，且可配", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "conversation.json");
  const store = createConversationStore({ path: filePath, env: {} });
  for (let i = 1; i <= 15; i += 1) {
    store.append("user_1", `问 ${i}`, `答 ${i}`);
  }
  const reloaded = createConversationStore({ path: filePath, env: {} });
  const ctx = reloaded.context("user_1");
  assert.equal(ctx.includes("问：问 3"), false, "超过 12 轮的最旧轮次丢掉");
  assert.ok(ctx.includes("问：问 4"));
  assert.ok(ctx.includes("问：问 15"));

  // 字数：两轮渲染超 4000 字时从最旧一轮丢，上下文不超过上限。
  const charsPath = join(dir, "chars.json");
  const chars = createConversationStore({ path: charsPath, env: {} });
  chars.append("user_1", "旧问题", "旧".repeat(3000));
  chars.append("user_1", "新问题", "新".repeat(2000));
  const charsReloaded = createConversationStore({ path: charsPath, env: {} });
  const charsCtx = charsReloaded.context("user_1");
  assert.ok(charsCtx.includes("新问题"));
  assert.equal(charsCtx.includes("旧问题"), false, "超长最旧一轮被裁掉");
  assert.ok(charsCtx.length <= CONVERSATION_DEFAULT_MAX_CHARS);

  // 环境变量可配：每用户 2 轮、300 字。
  const envPath = join(dir, "env.json");
  const env = { DOT_CONVERSATION_TURNS: "2", DOT_CONVERSATION_MAX_CHARS: "300" };
  const envStore = createConversationStore({ path: envPath, env });
  envStore.append("user_1", "一", "一答");
  envStore.append("user_1", "二", "二答");
  envStore.append("user_1", "三", "三答");
  const envCtx = createConversationStore({ path: envPath, env }).context("user_1");
  assert.equal(envCtx.includes("问：一"), false);
  assert.ok(envCtx.includes("问：二"));
  assert.ok(envCtx.includes("问：三"));
  assert.ok(envCtx.length <= 300);

  // 用户数：超过 200 个只留最近使用的。
  const manyPath = join(dir, "many.json");
  const many = createConversationStore({ path: manyPath, env: {} });
  for (let i = 0; i <= CONVERSATION_MAX_USERS; i += 1) {
    many.append(`user_${i}`, `问 ${i}`, `答 ${i}`);
  }
  const manyReloaded = createConversationStore({ path: manyPath, env: {} });
  assert.equal(manyReloaded.context("user_0"), "", "最旧用户被裁掉");
  assert.ok(manyReloaded.context(`user_${CONVERSATION_MAX_USERS}`).includes("问"));
});

test("共享近期对话：坏 JSON / 坏结构 / 残缺条目当空，之后仍能正常写入", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "conversation.json");
  writeFileSync(filePath, "{ 这不是 JSON", "utf8");
  const logs: string[] = [];
  const broken = createConversationStore({ path: filePath, env: {}, log: (line) => logs.push(line) });
  assert.equal(broken.context("user_1"), "");
  assert.ok(logs.some((line) => line.includes("不是合法 JSON")), "坏 JSON 要记日志");

  assert.equal(broken.append("user_1", "修好了", "是的"), true);
  const restored = createConversationStore({ path: filePath, env: {} });
  assert.ok(restored.context("user_1").includes("问：修好了"));

  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      users: [
        { userId: "", turns: [{ user: "x", reply: "y" }] },
        { userId: "bad_turns", turns: "不是数组" },
        {
          userId: "ok_user",
          turns: [
            { user: "有效问", reply: "有效答" },
            { user: "", reply: "缺用户" },
            { user: "缺回答", reply: "" },
            null,
            { user: 1, reply: 2 },
          ],
        },
      ],
    }),
    "utf8",
  );
  const loaded = createConversationStore({ path: filePath, env: {} });
  const okCtx = loaded.context("ok_user");
  assert.ok(okCtx.includes("有效问"));
  assert.equal(okCtx.includes("缺用户"), false);
  assert.equal(loaded.context("bad_turns"), "");

  writeFileSync(filePath, JSON.stringify({ users: "不是数组" }), "utf8");
  assert.equal(createConversationStore({ path: filePath, env: {} }).context("x"), "");
  writeFileSync(filePath, "null", "utf8");
  assert.equal(createConversationStore({ path: filePath, env: {} }).context("x"), "");
});

test("共享近期对话：关闭时既不读也不写、不建文件", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "off.json");
  const off = createConversationStore({ path: filePath, env: { DOT_CONVERSATION_TURNS: "0" } });
  assert.equal(off.append("user_1", "问", "答"), false);
  assert.equal(off.context("user_1"), "");
  assert.equal(existsSync(filePath), false);

  const on = createConversationStore({ path: filePath, env: {} });
  on.append("user_1", "旧问", "旧答");
  const offAgain = createConversationStore({ path: filePath, env: { DOT_CONVERSATION_TURNS: "0" } });
  assert.equal(offAgain.context("user_1"), "", "关闭时不读已有历史");
});

test("共享近期对话：飞书单聊历史一次性幂等迁入", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "state", "conversation.json");
  const legacyPath = join(dir, "state", "feishu-chat-history.json");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(
    legacyPath,
    JSON.stringify({
      version: 1,
      chats: [
        { chatId: "oc_old_1", turns: [{ user: "旧问一", reply: "旧答一" }] },
        {
          chatId: "oc_old_2",
          turns: [
            { user: "旧问二", reply: "旧答二" },
            { user: "", reply: "坏轮次" },
          ],
        },
      ],
    }),
    "utf8",
  );

  const store = createConversationStore({ path: filePath, env: {} });
  const first = store.migrateFromFeishuHistory(legacyPath);
  assert.equal(first.migrated, true);
  assert.equal(first.users, 2);
  assert.equal(first.turns, 2);
  assert.ok(store.context("oc_old_1").includes("旧问一"));
  assert.ok(store.context("oc_old_2").includes("旧问二"));
  assert.equal(store.context("oc_old_2").includes("坏轮次"), false);

  // 重复执行（同进程 / 重启后）都不重复写入。
  const second = store.migrateFromFeishuHistory(legacyPath);
  assert.equal(second.migrated, false);
  assert.equal(second.reason, "already_migrated");
  const reloaded = createConversationStore({ path: filePath, env: {} });
  const third = reloaded.migrateFromFeishuHistory(legacyPath);
  assert.equal(third.migrated, false);
  const ctx = reloaded.context("oc_old_1");
  assert.equal(ctx.match(/问：旧问一/g)?.length, 1, "重复迁入不重复写轮次");

  // 迁入之后新写的对话不被覆盖；再次调用迁移仍幂等。
  reloaded.append("oc_old_1", "新问", "新答");
  const afterAppend = createConversationStore({ path: filePath, env: {} });
  afterAppend.migrateFromFeishuHistory(legacyPath);
  const merged = afterAppend.context("oc_old_1");
  assert.equal(merged.match(/问：旧问一/g)?.length, 1);
  assert.ok(merged.includes("问：新问"));

  // 文件不存在 / 坏 JSON：不抛、不写坏，可稍后重试。
  const missingPath = join(dir, "state", "missing.json");
  const missingResult = createConversationStore({ path: join(dir, "m.json"), env: {} }).migrateFromFeishuHistory(missingPath);
  assert.equal(missingResult.migrated, false);
  assert.equal(missingResult.reason, "missing");
  const badLegacy = join(dir, "bad-legacy.json");
  writeFileSync(badLegacy, "{坏", "utf8");
  const badResult = createConversationStore({ path: join(dir, "b.json"), env: {} }).migrateFromFeishuHistory(badLegacy);
  assert.equal(badResult.migrated, false);
  assert.equal(badResult.reason, "invalid");
});

test("共享近期对话：默认路径与覆盖，任务从 source_ref 读到同一份对话", (t) => {
  assert.equal(
    resolveConversationPath({}, "C:/Users/test"),
    join("C:/Users/test", ".allbot", "dot", "state", "conversation.json"),
  );
  assert.equal(
    resolveConversationPath({ DOT_CONVERSATION_FILE: "C:/tmp/conv.json" }, "C:/Users/test"),
    "C:/tmp/conv.json",
  );

  const dir = tempDir(t);
  const filePath = join(dir, "conversation.json");
  resetSharedConversationStore();
  const env = { ...process.env, DOT_CONVERSATION_FILE: filePath };
  const store = createConversationStore({ path: filePath, env });
  store.append("user_1", "之前说过的话", "之前的回答");
  assert.ok(
    conversationContextForTask(JSON.stringify({ via: "dot-bridge", user_id: "user_1" }), { path: filePath, env }).includes(
      "之前说过的话",
    ),
  );
  assert.ok(
    conversationContextForTask(JSON.stringify({ via: "dot-bridge", session_id: "user_1" }), { path: filePath, env }).includes(
      "之前的回答",
    ),
  );
  assert.equal(conversationContextForTask(JSON.stringify({ via: "dot-bridge" }), { path: filePath, env }), "");
  assert.equal(conversationContextForTask("不是 JSON", { path: filePath, env }), "");
  assert.equal(conversationContextForTask(null, { path: filePath, env }), "");
});

test("共享近期对话：旧历史按 chatId 迁入，任务带 user_id+session_id 也能续上", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "state", "conversation.json");
  const legacyPath = join(dir, "state", "feishu-chat-history.json");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(
    legacyPath,
    JSON.stringify({ version: 1, chats: [{ chatId: "oc_chat_1", turns: [{ user: "旧问题", reply: "旧回答" }] }] }),
    "utf8",
  );
  resetSharedConversationStore();
  const env = { ...process.env, DOT_CONVERSATION_FILE: filePath };
  const store = createConversationStore({ path: filePath, env });
  assert.equal(store.migrateFromFeishuHistory(legacyPath).migrated, true);

  // 飞书适配器发的是 user_id=open_id、session_id=chat_id；user_id 下没有内容时回落到 session_id。
  const ref = JSON.stringify({ via: "dot-bridge", channel: "feishu", user_id: "ou_user_1", session_id: "oc_chat_1" });
  const ctx = conversationContextForTask(ref, { path: filePath, env });
  assert.ok(ctx.includes("问：旧问题"), "user_id 下没历史时回落到 session_id 的迁入历史");
  assert.ok(ctx.includes("答：旧回答"));
  resetSharedConversationStore();
});
