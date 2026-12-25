/**
 * src/hands/wecom.test.ts —— 企业微信只读手的验收。
 *
 * 不碰真企微客户端：三本库（message / session / user）都用临时 SQLite 造，
 * 消息正文按 wx_content.py 的 protobuf 形状写入。要钉住的是：
 * 1. 动作归一、参数裁剪、缺参数在动手前拒；
 * 2. protobuf 正文能解出中文；图片/文件给占位；
 * 3. 端到端：chats / read / search 落一步 succeeded、不走审批、正文回调用方；
 * 4. 会话名模糊匹配（精确优先，其次包含）；
 * 5. 库不存在时如实「干不了」，不记账；
 * 6. status 会把「源库比解密库新」说出来。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { decideApproval, getArtifact, listApprovals, listSteps, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import type { HandDeps } from "./hand.ts";
import { defaultConfig } from "../config.ts";
import {
  createWecomHand,
  extractText,
  filterWecomParams,
  isWecomReadOnly,
  normalizeWecomAction,
  parseDriverOutcome,
  resolveConversation,
  timeOf,
  validateWecomRequest,
  WECOM_ASSISTANT_ID,
  WECOM_SELF_ID,
  WECOM_SELF_IDS,
  wecomStaleness,
  wecomStatus,
  wecomTypeLabel,
} from "./wecom.ts";
import type { WecomRefresher, WecomRefreshResult } from "./wecom.ts";

function makeFixture(): { deps: HandDeps; cleanup: () => void } {
  const tmp = makeTempDb();
  migrate(tmp.db);
  return { deps: { db: tmp.db, config: defaultConfig() }, cleanup: () => tmp.cleanup() };
}

// ── 造 protobuf 正文与三本库 ───────────────────────────────────────────────

function varint(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

/** `0a <n> 08 00 12 <m> 0a <k> <utf8 text>` —— 与 wx_content.py 描述的结构一致。 */
export function textBlob(text: string): Uint8Array {
  const inner = Buffer.from(text, "utf8");
  const innerLen = varint(inner.length);
  // inner = 0a <k> text（总长 1 + k 的 varint 长度 + 文本长度）；
  // mid = 08 00 12 <inner 长度> inner；outer = 0a <mid 长度> mid
  const mid = [0x08, 0x00, 0x12, ...varint(1 + innerLen.length + inner.length), 0x0a, ...innerLen, ...inner];
  return Uint8Array.from([0x0a, ...varint(mid.length), ...mid]);
}

interface LibraryFixture {
  dir: string;
  paths: { db_path: string; session_db_path: string; user_db_path: string; source_db_path: string };
  cleanup: () => void;
}

function writeLibraries(now: number): LibraryFixture {
  const dir = mkdtempSync(join(tmpdir(), "wecom-test-"));
  const dbPath = join(dir, "base.db");
  const sessionPath = join(dir, "session.db");
  const userPath = join(dir, "user.db");
  const sourcePath = join(dir, "source-message.db");

  const msg = new DatabaseSync(dbPath);
  msg.exec(
    "CREATE TABLE message_table(message_id integer primary key autoincrement, server_id integer, sequence integer, " +
      "sender_id integer, conversation_id text, content_type integer, send_time integer, flag integer, content blob)",
  );
  const insert = msg.prepare(
    "INSERT INTO message_table(sender_id, conversation_id, content_type, send_time, content) VALUES(?,?,?,?,?)",
  );
  insert.run(10000000000001, "R:1001", 2, now - 300, textBlob("明天九点开会"));
  insert.run(10000000000002, "R:1001", 2, now - 200, textBlob("好的，我准时到"));
  insert.run(10000000000003, "R:1001", 2, now - 100, textBlob("那就在三楼会议室"));
  insert.run(10000000000001, "R:1001", 4, now - 90, null);
  insert.run(10000000000001, "R:2002", 2, now - 50, textBlob("告警：容器重启了"));
  msg.close();

  const sess = new DatabaseSync(sessionPath);
  sess.exec(
    "CREATE TABLE conversation_table(id text primary key, name text, roomname_remark text, last_message_time integer)",
  );
  const conv = sess.prepare(
    "INSERT INTO conversation_table(id, name, roomname_remark, last_message_time) VALUES(?,?,?,?)",
  );
  conv.run("R:1001", "项目群", null, now - 100);
  // 真机上群名多数只在 roomname_remark（自定义群名），name 是空的。
  conv.run("R:2002", "", "告警通知群", now - 50);
  sess.close();

  const user = new DatabaseSync(userPath);
  user.exec("CREATE TABLE user_table(id integer primary key, name text)");
  user.prepare("INSERT INTO user_table(id, name) VALUES(?,?)").run(10000000000001, "测试用户");
  user.prepare("INSERT INTO user_table(id, name) VALUES(?,?)").run(10000000000002, "告警");
  user.close();

  // 源库（加密）故意写晚一点，status 应做新旧比较（mtime 比较结果这里不强制）。
  writeFileSync(sourcePath, "encrypted");

  return {
    dir,
    paths: {
      db_path: dbPath,
      session_db_path: sessionPath,
      user_db_path: userPath,
      source_db_path: sourcePath,
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("动作归一：常见叫法都认，不认识的返回 null", () => {
  assert.equal(normalizeWecomAction("list"), "chats");
  assert.equal(normalizeWecomAction("会话列表"), "chats");
  assert.equal(normalizeWecomAction("messages"), "read");
  assert.equal(normalizeWecomAction("聊天记录"), "history");
  assert.equal(normalizeWecomAction("find"), "search");
  assert.equal(normalizeWecomAction("状态"), "status");
  assert.equal(normalizeWecomAction("send"), "send");
  assert.equal(normalizeWecomAction("delete"), null);
  assert.equal(normalizeWecomAction(""), null);
});

test("参数裁剪：多余键不递，limit 有默认，since/until 归一到秒", () => {
  assert.deepEqual(filterWecomParams("status", { evil: 1 }), {});
  assert.deepEqual(filterWecomParams("chats", { limit: 5, evil: 1 }), { limit: 5 });
  assert.deepEqual(filterWecomParams("read", { name: "项目群", limit: 3, evil: 1 }), {
    limit: 3,
    name: "项目群",
  });
  assert.deepEqual(filterWecomParams("search", { keyword: "开会", days: 7, evil: 1 }), {
    limit: 50,
    days: 7,
    keyword: "开会",
  });
  assert.equal(timeOf("2026-12-01T00:00:00+08:00"), 1796054400);
  assert.equal(timeOf(1796054400), 1796054400);
  assert.equal(timeOf(1796054400000), 1796054400);
  assert.equal(timeOf("不是时间"), undefined);
});

test("缺参数在动手前拒：read/history 没名字、search 没 keyword", () => {
  assert.equal(validateWecomRequest("read", { limit: 3 })?.code, "missing_name");
  assert.equal(validateWecomRequest("history", {})?.code, "missing_name");
  assert.equal(validateWecomRequest("search", { days: 7 })?.code, "missing_keyword");
  assert.equal(validateWecomRequest("read", { conversation_id: "R:1001" }), null);
  assert.equal(validateWecomRequest("search", { keyword: "开会" }), null);
});

test("protobuf 正文：中文能解出来，非文本类型给占位", () => {
  assert.equal(extractText(textBlob("明天九点开会")), "明天九点开会");
  assert.equal(wecomTypeLabel(2), null);
  assert.equal(wecomTypeLabel(4), "[图片]");
  assert.equal(wecomTypeLabel(14), "[文件]");
  assert.match(wecomTypeLabel(99) ?? "", /99/);
});

test("会话名匹配：精确优先，其次包含；按 id 直接命中", () => {
  const convs = [
    { id: "R:1001", name: "项目群", lastTime: 2 },
    { id: "R:1002", name: "项目群（二）", lastTime: 1 },
    { id: "R:2002", name: "告警通知群", lastTime: 3 },
  ];
  assert.equal(resolveConversation(convs, "项目群")?.id, "R:1001");
  assert.equal(resolveConversation(convs, "告警")?.id, "R:2002");
  assert.equal(resolveConversation(convs, undefined, "R:1002")?.name, "项目群（二）");
  assert.equal(resolveConversation(convs, "不存在"), null);
});

test("端到端：chats 列会话，落一步 succeeded，不走审批", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "看看企业微信有哪些会话" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const out = await hand.run({ taskId, action: "chats", params: { limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /项目群/);
    assert.match(out.text, /告警通知群/);

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.tool, "wecom");
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("端到端：read 按名字读消息，发送者名、正文、图片占位都在", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "读项目群最近消息" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const out = await hand.run({ taskId, action: "read", params: { name: "项目群", limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /明天九点开会/);
    assert.match(out.text, /测试用户/);
    assert.match(out.text, /我/);
    assert.match(out.text, /\[图片\]/);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("端到端：read 按 remark 里的群名也能读到（name 为空）", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "读告警通知群" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const out = await hand.run({ taskId, action: "read", params: { name: "告警通知群", limit: 5 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /容器重启/);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("端到端：search 按关键词找，跨会话带会话名", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "找告警消息" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const out = await hand.run({ taskId, action: "search", params: { keyword: "告警", days: 30 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /告警通知群/);
    assert.match(out.text, /容器重启/);
    // 命中行要带发送者名，不能只回「用户XXXXXX」。
    assert.match(out.text, /测试用户/);

    const steps = listSteps(f.deps.db, taskId);
    assert.equal(steps[0]?.status, "succeeded");
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("读结果带数据时间：缓存新鲜时 data_as_of 有值、stale=false", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  const now = Date.now();
  const refresher: WecomRefresher = {
    staleness: () => ({ stale: false, sourceMtime: now, liveMtime: now, lagSec: 0 }),
    async refresh() { return { ok: true, skipped: true }; },
  };
  try {
    const taskId = createTask(f.deps.db, { intent: "看看企微会话的数据时间" });
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "chats", params: { limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /数据时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本地缓存）$/);
    assert.doesNotMatch(out.text, /可能不是最新/);

    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    assert.equal(art.found, true);
    const data = (JSON.parse(String(art.found ? art.content ?? "" : "")) as { data?: Record<string, unknown> }).data ?? {};
    assert.match(String(data["data_as_of"]), /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(data["stale"], false);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("读结果带数据时间：缓存超过 15 分钟未刷新就标 stale=true", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  const now = Date.now();
  const old = now - 20 * 60_000;
  const refresher: WecomRefresher = {
    staleness: () => ({ stale: false, sourceMtime: old, liveMtime: old, lagSec: 0 }),
    async refresh() { return { ok: true, skipped: true }; },
  };
  try {
    const taskId = createTask(f.deps.db, { intent: "读旧企微快照" });
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "read", params: { name: "项目群", limit: 5 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /数据时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本地缓存），可能不是最新$/);
    assert.match(out.text, /明天九点开会/);

    const art = getArtifact(f.deps.db, out.resultRef ?? "");
    const data = (JSON.parse(String(art.found ? art.content ?? "" : "")) as { data?: Record<string, unknown> }).data ?? {};
    assert.equal(data["data_as_of"], new Date(old).toISOString());
    assert.equal(data["stale"], true);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("库不存在：如实「干不了」，不写步骤、不出审批", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "读企业微信消息" });
    const hand = createWecomHand(f.deps, {
      paths: {
        db_path: join(tmpdir(), "肯定不存在", "base.db"),
        session_db_path: join(tmpdir(), "肯定不存在", "session.db"),
        user_db_path: join(tmpdir(), "肯定不存在", "user.db"),
        source_db_path: "",
      },
    });

    const out = await hand.run({ taskId, action: "chats", params: {} });
    assert.equal(out.ok, false);
    assert.match(out.text, /解密库不存在/);
    assert.equal(listSteps(f.deps.db, taskId).length, 0);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("status：条数、时间范围、源库比较都说出来", () => {
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const s = wecomStatus({
      dbPath: lib.paths.db_path,
      sessionDbPath: lib.paths.session_db_path,
      userDbPath: lib.paths.user_db_path,
      sourceDbPath: lib.paths.source_db_path,
    });
    assert.equal(s.ok, true);
    assert.equal(s.messages, 5);
    assert.equal(s.conversations, 2);
    assert.equal(s.sourcePath, lib.paths.source_db_path);
    assert.notEqual(s.note, "");
  } finally {
    lib.cleanup();
  }
});

// ── 自动刷新：快照落后先刷再读 ──────────────────────────────────────────────

interface FakeRefresher extends WecomRefresher {
  calls: number;
  forces: boolean[];
}

function fakeRefresher(
  stale: boolean,
  result: WecomRefreshResult,
  onRefresh?: () => void,
): FakeRefresher {
  const f: FakeRefresher = {
    calls: 0,
    forces: [],
    staleness: () => ({ stale, sourceMtime: stale ? 2000 : 1000, liveMtime: 1000, lagSec: stale ? 600 : 0 }),
    async refresh(force: boolean) {
      f.calls += 1;
      f.forces.push(force);
      onRefresh?.();
      return result;
    },
  };
  return f;
}

/** 往 fixture 的消息库里再插一条（模拟刷新后多了新消息）。 */
function appendMessage(lib: LibraryFixture, text: string): void {
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(lib.paths.db_path);
  try {
    db.prepare(
      "INSERT INTO message_table(sender_id, conversation_id, content_type, send_time, content) VALUES(?,?,?,?,?)",
    ).run(10000000000001, "R:1001", 2, now, textBlob(text));
  } finally {
    db.close();
  }
}

test("读之前自动刷新：快照落后 → 刷完读到新消息，结果里带刷新说明", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "读项目群最新消息" });
    const refresher = fakeRefresher(true, { ok: true, messages: 6, latest: 1796872808, elapsed: 18.4 }, () =>
      appendMessage(lib, "刚发的新安排：周三前交"),
    );
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "read", params: { name: "项目群", limit: 10 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(refresher.calls, 1);
    assert.equal(refresher.forces[0], false);
    assert.match(out.text, /周三前交/);
    assert.match(out.text, /解密库已刷新/);
    assert.match(out.text, /6 条/);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("刷新失败：照旧读快照，结果里明说滞后了多久", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "读告警群" });
    const refresher = fakeRefresher(true, { ok: false, reason: "密钥不对" });
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "read", params: { name: "告警通知群", limit: 5 } });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.match(out.text, /容器重启/);
    assert.match(out.text, /自动刷新没成功/);
    assert.match(out.text, /密钥不对/);
    assert.match(out.text, /旧快照/);
    assert.match(out.text, /滞后约 10 分钟/);
    assert.match(out.text, /数据时间：/);
    assert.match(out.text, /可能不是最新/);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("快照不落后就不刷：不白等 18 秒", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "列会话" });
    const refresher = fakeRefresher(false, { ok: true, skipped: true });
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "chats", params: {} });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(refresher.calls, 0);
    assert.doesNotMatch(out.text, /刷新/);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("refresh 动作：强制刷一次，只读 1 档不审批，结果记账", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    const taskId = createTask(f.deps.db, { intent: "把企微库刷新一下" });
    const refresher = fakeRefresher(false, {
      ok: true,
      messages: 300460,
      latest: 1796872808,
      conversations: 671,
      users: 1077,
      elapsed: 18.4,
    });
    const hand = createWecomHand(f.deps, { paths: lib.paths, refresher });

    const out = await hand.run({ taskId, action: "refresh", params: {} });
    assert.equal(out.ok, true, `${out.code}：${out.text}`);
    assert.equal(refresher.calls, 1);
    assert.match(out.text, /300460 条/);
    assert.match(out.text, /671 个/);
    assert.equal(listApprovals(f.deps.db).length, 0);
    assert.equal(listSteps(f.deps.db, taskId)[0]?.status, "succeeded");
    assert.equal(normalizeWecomAction("刷新"), "refresh");
    assert.equal(filterWecomParams("refresh", { force: true, evil: 1 })["force"], true);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("旧快照判断：没有密钥文件就一律不自动触发", () => {
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    // source 文件比 live 晚写（writeLibraries 里 source 最后写），但 keyPath 指向不存在的文件。
    const st = wecomStaleness(
      {
        dbPath: lib.paths.db_path,
        sessionDbPath: lib.paths.session_db_path,
        userDbPath: lib.paths.user_db_path,
        sourceDbPath: lib.paths.source_db_path,
      },
      { keyPath: join(lib.dir, "没有这个密钥") },
    );
    assert.equal(st.stale, false);
    assert.ok(st.sourceMtime > 0);
    assert.ok(st.liveMtime > 0);
  } finally {
    lib.cleanup();
  }
});

// ── send：企微写手 ──────────────────────────────────────────────────────────

test("动作归一：send 和中文叫法都认", () => {
  assert.equal(normalizeWecomAction("SEND"), "send");
  assert.equal(normalizeWecomAction("发送"), "send");
  assert.equal(normalizeWecomAction("发消息"), "send");
});

test("参数裁剪：send 只留 to/text/dry_run，多余键不递", () => {
  assert.deepEqual(
    filterWecomParams("send", { to: "5.245推送群", text: "测试", dry_run: true, limit: 999, evil: 1 }),
    { to: "5.245推送群", text: "测试", dry_run: true },
  );
  assert.deepEqual(filterWecomParams("send", { name: "群A", text: "hi" }), {
    to: "群A",
    text: "hi",
  });
});

test("缺参数在动手前拒：send 没 to、没 text、带换行都不行", () => {
  assert.equal(validateWecomRequest("send", {})?.code, "missing_to");
  assert.equal(validateWecomRequest("send", { to: "群A" })?.code, "missing_text");
  assert.equal(validateWecomRequest("send", { to: "群A", text: "a\nb" })?.code, "multiline_text");
  assert.equal(validateWecomRequest("send", { to: "群A", text: "ok" }), null);
});

test("副作用分类：读类才算只读，send 不算", () => {
  for (const a of ["status", "chats", "read", "history", "search", "refresh"] as const) {
    assert.equal(isWecomReadOnly(a), true, a);
  }
  assert.equal(isWecomReadOnly("send"), false);
  assert.equal(isWecomReadOnly(undefined), false);
});

test("驱动输出解析：成功拿 sent/标题，失败抛错误码", () => {
  const ok = parseDriverOutcome({
    exitCode: 0,
    stdout: 'noise\n{"ok":true,"sent":true,"verified_title":"5．24送群"}',
    stderr: "",
  });
  assert.equal(ok["sent"], true);
  assert.equal(ok["verified_title"], "5．24送群");

  assert.throws(
    () =>
      parseDriverOutcome({
        exitCode: 1,
        stdout: '{"ok":false,"error":"TITLE_MISMATCH:want=群A got=群B"}',
        stderr: "",
      }),
    /TITLE_MISMATCH/,
  );
  assert.throws(
    () => parseDriverOutcome({ exitCode: 1, stdout: "", stderr: "boom" }),
    /没有输出/,
  );
});

test("端到端：send 先出请示卡，等批准前不碰驱动", async () => {
  const f = makeFixture();
  try {
    const taskId = createTask(f.deps.db, { intent: "往测试群发一条" });
    let called = 0;
    const hand = createWecomHand(f.deps, {
      driverRunner: () => {
        called += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    const out = await hand.run({
      taskId,
      action: "send",
      params: { to: "5.245推送群", text: "charlie 写手单测" },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval", out.text);
    assert.notEqual(out.approvalId, null);
    assert.equal(called, 0, "等待批准时不许碰驱动");
    assert.equal(listApprovals(f.deps.db).length, 1);
  } finally {
    f.cleanup();
  }
});

// ── 企微发消息人工闸（2026-12-10 用户拍板）─────────────────────────────────

function askJudge(): HandDeps["judge"] {
  return () => ({
    tier: 4,
    reason: "测试注入：要人点",
    rule: "test_ask",
    handling: "ask",
    sideEffect: "unknown",
    judgeNeeded: true,
  });
}

test("send 必须出卡：自动同意开到 4 档也不自动放行（forceManualApproval）", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    f.deps.judge = askJudge();
    const taskId = createTask(f.deps.db, { intent: "往群里发通知" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const out = await hand.run({ taskId, action: "send", params: { to: "项目群", text: "测试", dry_run: true } });
    assert.equal(out.ok, false);
    assert.equal(out.code, "awaiting_approval", out.text);

    const rows = f.deps.db.prepare("SELECT status, tier FROM approvals").all() as Array<{ status: string; tier: number }>;
    assert.equal(rows.length, 1, "send 要出一张请示卡");
    assert.equal(rows[0]?.status, "pending", "send 出卡后必须等人批，不许自动同意");
    const auto = f.deps.db
      .prepare("SELECT count(*) AS n FROM events WHERE type = 'approval_auto_approved'")
      .get() as { n: number };
    assert.equal(Number(auto.n), 0, "不该有自动同意记录");
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("send 不吃「同任务同类只问一次」：批过、发过，下一条仍出卡（用户拍板：企微 send 强制人工）", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    f.deps.judge = askJudge();
    const taskId = createTask(f.deps.db, { intent: "往群里连发两条" });
    const hand = createWecomHand(f.deps, {
      paths: lib.paths,
      driverRunner: () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: "" }),
    });

    const first = await hand.run({ taskId, action: "send", params: { to: "项目群", text: "第一条", dry_run: true } });
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.equal(decideApproval(f.deps.db, first.approvalId ?? "", { decision: "approved", decidedBy: "feishu" }), true);
    // 同一条重发：沿用已批的那张单执行（subject_key 幂等），把它消耗掉。
    const retry = await hand.run({ taskId, action: "send", params: { to: "项目群", text: "第一条", dry_run: true } });
    assert.equal(retry.ok, true, retry.text);

    const second = await hand.run({ taskId, action: "send", params: { to: "项目群", text: "第二条", dry_run: true } });
    assert.equal(second.ok, false);
    assert.equal(second.code, "awaiting_approval", "企微 send 每条都要人点头，规则 3 不豁免");
    assert.notEqual(second.approvalId, first.approvalId);
    const rows = listApprovals(f.deps.db);
    assert.equal(rows.length, 2, "第二条要出自己的卡");
    assert.equal(rows.filter((r) => r.status === "pending").length, 1);
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

test("chats/read 不受影响：照旧不走审批、照常执行", async () => {
  const f = makeFixture();
  const lib = writeLibraries(Math.floor(Date.now() / 1000));
  try {
    f.deps.config.approvals.auto_approve_max_tier = 4;
    f.deps.judge = askJudge();
    const taskId = createTask(f.deps.db, { intent: "看看群消息" });
    const hand = createWecomHand(f.deps, { paths: lib.paths });

    const chats = await hand.run({ taskId, action: "chats", params: { limit: 10 } });
    assert.equal(chats.ok, true, `${chats.code}：${chats.text}`);
    const read = await hand.run({ taskId, action: "read", params: { name: "项目群", limit: 5 } });
    assert.equal(read.ok, true, `${read.code}：${read.text}`);
    assert.equal(listApprovals(f.deps.db).length, 0, "只读动作不该出卡");
  } finally {
    lib.cleanup();
    f.cleanup();
  }
});

// ── 桥 v2 迁移核对（微信手没有 HTTP 桥调用）────────────────────────────────

test("微信手：自回话应用账号仍在名单里，源码没有 v1 桥路径", () => {
  assert.equal(WECOM_ASSISTANT_ID, "36131023332812341");
  assert.ok(WECOM_SELF_IDS.includes(WECOM_ASSISTANT_ID), "charlie 自己发的消息不能被当成别人派的活");
  assert.ok(WECOM_SELF_IDS.includes(WECOM_SELF_ID));
  // 这只手读写本地解密库 + 调 wecom-driver.exe，不直连桥；没有 v1 路径可改，也没有 DOT_BRIDGE_API 开关可用。
  const src = readFileSync(new URL("./wecom.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\/dot\/bridge\/v1|\/bridge\/v1/);
  const driverSrc = readFileSync(new URL("../../../tools/wecom-driver/src/main.rs", import.meta.url), "utf8");
  assert.doesNotMatch(driverSrc, /\/dot\/bridge\/v1|\/bridge\/v1/);
});
