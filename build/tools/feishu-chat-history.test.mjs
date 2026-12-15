// feishu-chat-history.test.mjs —— 飞书单聊直答历史落盘持久化的验收（AC2）。
//
// 覆盖：
// - 重启后同一 chat 恢复历史；
// - DOT_REPLY_HISTORY_TURNS=0（或 turns:0）关闭：不读不写；
// - 群聊不存；
// - 坏 JSON / 坏结构当空，后续仍可正常写入；
// - 目录不存在自动建；
// - 写盘失败不影响正常回复（内存历史照常生效）；
// - 落盘前按轮数/字数/会话数上限裁剪；
// - 落盘文件只存 chatId 与 { user, reply }，不存工具输出、凭据、token。

import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createChatHistoryStore,
  loadChatHistory,
  resolveChatHistoryPath,
  saveChatHistory,
} from "./feishu-chat-history.mjs";
import {
  REPLY_HISTORY_DEFAULT_TURNS,
  REPLY_HISTORY_MAX_CHATS,
} from "./feishu-ws-reply.mjs";

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "feishu-chat-history-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("AC2：默认 12 轮，重启后同一 chat 恢复历史", (t) => {
  assert.ok(REPLY_HISTORY_DEFAULT_TURNS >= 12, `默认至少 12 轮：${REPLY_HISTORY_DEFAULT_TURNS}`);
  const dir = tempDir(t);
  const filePath = join(dir, "state", "feishu-chat-history.json");
  const env = {};

  const first = createChatHistoryStore({ filePath, env });
  for (let i = 1; i <= 12; i += 1) {
    assert.equal(
      first.append("oc_1", "p2p", `第 ${i} 问`, `第 ${i} 答`),
      true,
    );
  }
  first.append("oc_2", "p2p", "另一个会话", "另一个回答");
  assert.ok(existsSync(filePath), "单聊历史要落盘");

  // 模拟进程重启：新建句柄从同一文件恢复。
  const restarted = createChatHistoryStore({ filePath, env });
  const ctx1 = restarted.context("oc_1");
  for (let i = 1; i <= 12; i += 1) {
    assert.ok(ctx1.includes(`问：第 ${i} 问`), `第 ${i} 轮用户原话要恢复`);
    assert.ok(ctx1.includes(`答：第 ${i} 答`), `第 ${i} 轮直答要恢复`);
  }
  assert.ok(restarted.context("oc_2").includes("问：另一个会话"));
});

test("AC2：DOT_REPLY_HISTORY_TURNS=0 关闭：不读不写，也没新建文件", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "history.json");
  const offEnv = { DOT_REPLY_HISTORY_TURNS: "0" };

  // 先写一份历史，确认关闭后既不读也不覆盖。
  const on = createChatHistoryStore({ filePath, env: {} });
  on.append("oc_1", "p2p", "旧问题", "旧回答");
  const before = readFileSync(filePath, "utf8");

  const off = createChatHistoryStore({ filePath, env: offEnv });
  assert.equal(off.context("oc_1"), "", "关闭历史不带上下文（即使文件里有）");
  assert.equal(off.append("oc_1", "p2p", "新问题", "新回答"), false);
  assert.equal(off.context("oc_1"), "");
  assert.equal(readFileSync(filePath, "utf8"), before, "关闭历史不写盘");

  // 全新路径：关闭时连文件都不该建。
  const freshPath = join(dir, "fresh", "history.json");
  const fresh = createChatHistoryStore({ filePath: freshPath, env: offEnv });
  assert.equal(fresh.append("oc_1", "p2p", "问", "答"), false);
  assert.equal(existsSync(freshPath), false, "关闭历史不建文件");

  // 单次 turns:0 覆盖同样关闭。
  on.append("oc_1", "p2p", "再问", "再答", { turns: 0 });
  assert.equal(on.context("oc_1", { turns: 0 }), "");
});

test("AC2：群聊不存：group 类型既不记也不落盘", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "history.json");
  const store = createChatHistoryStore({ filePath, env: {} });

  assert.equal(store.append("oc_group", "group", "群里问", "群里答"), false);
  assert.equal(existsSync(filePath), false, "只有群聊消息时不建历史文件");
  assert.equal(store.context("oc_group"), "");

  assert.equal(store.append("oc_p2p", "p2p", "单聊问", "单聊答"), true);
  const raw = readFileSync(filePath, "utf8");
  assert.equal(raw.includes("oc_group"), false, "群聊不进文件");
  assert.equal(raw.includes("oc_p2p"), true);

  const restarted = createChatHistoryStore({ filePath, env: {} });
  assert.equal(restarted.context("oc_group"), "");
  assert.ok(restarted.context("oc_p2p").includes("单聊问"));
});

test("AC2：坏 JSON / 坏结构当空处理，之后仍能正常写入恢复", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "history.json");
  writeFileSync(filePath, "{ 这不是 JSON", "utf8");

  const logs = [];
  const broken = createChatHistoryStore({ filePath, env: {}, log: (...a) => logs.push(a.join(" ")) });
  assert.equal(broken.store.size, 0);
  assert.equal(broken.context("oc_1"), "");
  assert.ok(logs.some((line) => line.includes("不是合法 JSON")), "坏 JSON 要记日志");

  // 坏文件之后能覆盖恢复正常。
  assert.equal(broken.append("oc_1", "p2p", "修好了", "是的"), true);
  const restored = createChatHistoryStore({ filePath, env: {} });
  assert.ok(restored.context("oc_1").includes("问：修好了"));

  // 结构不对 / 条目残缺：当空并过滤坏轮次。
  writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      chats: [
        { chatId: "", turns: [{ user: "x", reply: "y" }] },
        { chatId: "oc_bad", turns: "不是数组" },
        {
          chatId: "oc_ok",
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
  const loaded = loadChatHistory(filePath, { env: {} });
  assert.equal(loaded.size, 1);
  assert.deepEqual(loaded.get("oc_ok"), [{ user: "有效问", reply: "有效答" }]);

  writeFileSync(filePath, JSON.stringify({ chats: "不是数组" }), "utf8");
  assert.equal(loadChatHistory(filePath, { env: {} }).size, 0);
  writeFileSync(filePath, "null", "utf8");
  assert.equal(loadChatHistory(filePath, { env: {} }).size, 0);
});

test("AC2：目录不存在自动建", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "a", "b", "c", "feishu-chat-history.json");
  assert.equal(existsSync(join(dir, "a")), false);
  const store = createChatHistoryStore({ filePath, env: {} });
  assert.equal(store.append("oc_1", "p2p", "问", "答"), true);
  assert.equal(existsSync(filePath), true, "嵌套目录要自动建出来");
  const restarted = createChatHistoryStore({ filePath, env: {} });
  assert.ok(restarted.context("oc_1").includes("问：问"));
});

test("AC2：写盘失败不影响正常回复（内存历史照常生效且不抛）", (t) => {
  const dir = tempDir(t);
  // 把目标路径做成目录：rename 覆盖目录和直接写都会失败。
  const filePath = join(dir, "history-as-dir");
  mkdirSync(filePath);
  const logs = [];
  const store = createChatHistoryStore({ filePath, env: {}, log: (...a) => logs.push(a.join(" ")) });
  assert.equal(store.append("oc_1", "p2p", "问一句", "答一句"), true, "写盘失败不该让 append 报错");
  assert.ok(store.context("oc_1").includes("问：问一句"), "内存里的历史仍可用");
  assert.ok(store.context("oc_1").includes("答：答一句"));
  assert.ok(logs.length > 0, "写盘失败要记日志");
  assert.equal(existsSync(join(filePath, "x")), false);
});

test("AC2：文件只存 chatId 与 { user, reply }，不存工具输出/凭据/token", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "history.json");
  const store = createChatHistoryStore({ filePath, env: {} });
  store.append("oc_1", "p2p", "邮箱里有几封新邮件", "3 封。");

  const data = JSON.parse(readFileSync(filePath, "utf8"));
  assert.deepEqual(Object.keys(data).sort(), ["chats", "version"]);
  assert.equal(data.chats.length, 1);
  assert.deepEqual(Object.keys(data.chats[0]).sort(), ["chatId", "turns"]);
  assert.deepEqual(data.chats[0].turns, [{ user: "邮箱里有几封新邮件", reply: "3 封。" }]);
  for (const turn of data.chats[0].turns) {
    assert.deepEqual(Object.keys(turn).sort(), ["reply", "user"], "只存用户原话与直答正文");
  }
  const raw = readFileSync(filePath, "utf8");
  assert.equal(raw.includes("tool"), false);
  assert.equal(raw.includes("token"), false);
  assert.equal(raw.includes("chat_type"), false);
});

test("AC2：上限裁剪：轮数、字数、会话数都收得住", (t) => {
  const dir = tempDir(t);
  const filePath = join(dir, "history.json");
  const env = {};

  // 轮数：写 15 轮，落盘/恢复只留最近 12 轮。
  const turnsStore = createChatHistoryStore({ filePath, env });
  for (let i = 1; i <= 15; i += 1) {
    turnsStore.append("oc_turns", "p2p", `问 ${i}`, `答 ${i}`);
  }
  const reloadedTurns = createChatHistoryStore({ filePath, env });
  const keptTurns = reloadedTurns.store.get("oc_turns");
  assert.equal(keptTurns.length, 12);
  const ctxTurns = reloadedTurns.context("oc_turns");
  assert.equal(ctxTurns.includes("问：问 3"), false, "最旧的 3 轮丢掉");
  assert.ok(ctxTurns.includes("问：问 4"));
  assert.ok(ctxTurns.includes("问：问 15"));

  // 字数：两轮渲染超过 4000 字，落盘前从最旧一轮丢。
  const charsPath = join(dir, "chars.json");
  const charsStore = createChatHistoryStore({ filePath: charsPath, env });
  charsStore.append("oc_chars", "p2p", "旧问题", "旧".repeat(3000));
  charsStore.append("oc_chars", "p2p", "新问题", "新".repeat(2000));
  const reloadedChars = createChatHistoryStore({ filePath: charsPath, env });
  assert.equal(reloadedChars.store.get("oc_chars").length, 1, "超长最旧一轮被裁掉");
  assert.ok(reloadedChars.context("oc_chars").includes("新问题"));
  assert.ok(reloadedChars.context("oc_chars").includes("旧问题") === false);
  assert.ok(reloadedChars.context("oc_chars").length <= 4000, "上下文不超过 4000 字");

  // 会话数：超过 200 个会话只保留最近使用的 200 个（LRU）。
  const manyPath = join(dir, "many.json");
  const many = new Map();
  for (let i = 0; i <= REPLY_HISTORY_MAX_CHATS; i += 1) {
    many.set(`oc_${i}`, [{ user: `问 ${i}`, reply: `答 ${i}` }]);
  }
  assert.equal(saveChatHistory(manyPath, many, { env }), true);
  const reloadedMany = loadChatHistory(manyPath, { env });
  assert.equal(reloadedMany.size, REPLY_HISTORY_MAX_CHATS);
  assert.equal(reloadedMany.has("oc_0"), false, "最旧的会话被裁掉");
  assert.equal(reloadedMany.has(`oc_${REPLY_HISTORY_MAX_CHATS}`), true);
});

test("AC2：默认路径是 ~/.allbot/dot/state/feishu-chat-history.json，可注入覆盖", () => {
  assert.equal(
    resolveChatHistoryPath({}, "C:/Users/test"),
    join("C:/Users/test", ".allbot", "dot", "state", "feishu-chat-history.json"),
  );
  assert.equal(
    resolveChatHistoryPath({ DOT_FEISHU_HISTORY_FILE: "C:/tmp/h.json" }, "C:/Users/test"),
    "C:/tmp/h.json",
  );
});
