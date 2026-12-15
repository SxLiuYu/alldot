// feishu-task-commands.test.mjs —— 纯逻辑验收：命令识别、短号、路径/档位、私聊限制。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTask, migrate, openLedger } from "../dot-core/src/ledger/index.ts";
import {
  buildDispatchArgs,
  findTaskByShort,
  isPrivateCommandAllowed,
  listCancelCandidates,
  normalizeCommandText,
  parseFeishuCommand,
  parseProfileFromText,
  PRIVATE_ONLY_TEXT,
  readCommandChatIds,
  resolveWorkspaceFromText,
} from "./feishu-task-commands.mjs";

const pathDeps = {
  realpathSync: (p) => String(p).replace(/\\/g, "/"),
  statSync: (p) => ({
    isFile: () => /\.md$/i.test(String(p)),
    isDirectory: () => !/\.md$/i.test(String(p)),
  }),
  homeDir: "C:/Users/user/.allbot",
  appDataDir: "C:/Users/user/AppData",
  repoRoot: "C:/Users/user/Documents/研究/dot",
};

test("normalizeCommandText：去 @、全角 #、尾部语气/标点、task_ 前缀、十六进制小写", () => {
  assert.equal(normalizeCommandText("  @_user_123 取消 ＃A1B2C3D4。吗 "), "取消 #a1b2c3d4");
  assert.equal(normalizeCommandText("task_A1B2C3D4 到哪了呢"), "#a1b2c3d4 到哪了");
  assert.equal(normalizeCommandText("有什么要批的呀"), "有什么要批的");
});

test("parseFeishuCommand：命令表命中与不命中", () => {
  assert.deepEqual(parseFeishuCommand("取消 #a1b2c3d4"), { kind: "cancel", shortId: "a1b2c3d4" });
  assert.deepEqual(parseFeishuCommand("停止任务 #a1b2c3d"), { kind: "cancel", shortId: "a1b2c3d" });
  for (const verb of ["停掉", "停下", "别跑了", "终止"]) {
    assert.deepEqual(parseFeishuCommand(`${verb} #a1b2c3d4`), { kind: "cancel", shortId: "a1b2c3d4" }, verb);
    assert.deepEqual(parseFeishuCommand(`${verb}任务`), { kind: "cancel_ambiguous", mode: "list" }, verb);
  }
  assert.deepEqual(parseFeishuCommand("算了任务"), { kind: "cancel_ambiguous", mode: "list" });
  assert.deepEqual(parseFeishuCommand("把 #a1b2c3d4 取消"), { kind: "cancel", shortId: "a1b2c3d4" });
  assert.deepEqual(parseFeishuCommand("把任务 #a1b2c3d4 停掉"), { kind: "cancel", shortId: "a1b2c3d4" });
  assert.equal(parseFeishuCommand("把 #a1b2c3d4 改成别的"), null, "「把」后面不是取消动词不算命令");
  assert.deepEqual(parseFeishuCommand("取消 #a1b2c3d4 现在"), { kind: "cancel_ambiguous", mode: "usage" });
  assert.deepEqual(parseFeishuCommand("#a1b2c3d4 进度"), { kind: "task_status", shortId: "a1b2c3d4" });
  assert.deepEqual(parseFeishuCommand("任务a1b2c3d4 详情"), { kind: "task_status", shortId: "a1b2c3d4" });
  assert.deepEqual(parseFeishuCommand("审批清单"), { kind: "approvals" });
  assert.equal(parseFeishuCommand("取消明天的会议"), null);
  assert.equal(parseFeishuCommand("a1b2c3d4 到哪了"), null, "裸短号不算命令");
  assert.equal(parseFeishuCommand("#123 到哪了"), null, "不足 6 位不算命令");
});

test("parseFeishuCommand：触发器列/暂停/恢复，权限总览/自动同意/工具权限开关", () => {
  // 触发器
  for (const text of ["触发器", "定时任务", "有哪些触发器", "查看触发器"]) {
    assert.deepEqual(parseFeishuCommand(text), { kind: "triggers" }, text);
  }
  assert.deepEqual(parseFeishuCommand("暂停触发器 1"), { kind: "trigger_pause", target: "1" });
  assert.deepEqual(parseFeishuCommand("把触发器 每日体检 暂停"), { kind: "trigger_pause", target: "每日体检" });
  assert.deepEqual(parseFeishuCommand("触发器 2 停掉"), { kind: "trigger_pause", target: "2" });
  assert.deepEqual(parseFeishuCommand("恢复触发器 AI 动态晨报"), { kind: "trigger_resume", target: "ai 动态晨报" });
  assert.deepEqual(parseFeishuCommand("把定时任务 每日体检 打开"), { kind: "trigger_resume", target: "每日体检" });

  // 权限
  for (const text of ["权限", "权限设置", "我的权限", "当前权限"]) {
    assert.deepEqual(parseFeishuCommand(text), { kind: "permissions" }, text);
  }
  assert.deepEqual(parseFeishuCommand("自动同意调到 4"), { kind: "auto_approve_set", tier: 4 });
  assert.deepEqual(parseFeishuCommand("把自动同意调到 2 档"), { kind: "auto_approve_set", tier: 2 });
  assert.deepEqual(parseFeishuCommand("关掉自动同意"), { kind: "auto_approve_set", tier: 0 });
  assert.deepEqual(parseFeishuCommand("自动同意关闭"), { kind: "auto_approve_set", tier: 0 });
  assert.deepEqual(parseFeishuCommand("打开自动同意"), { kind: "auto_approve_help" });
  assert.deepEqual(parseFeishuCommand("禁止微信写权限"), {
    kind: "sentinel_set", service: "wechat", category: "write", allowed: false,
  });
  assert.deepEqual(parseFeishuCommand("允许浏览器读权限"), {
    kind: "sentinel_set", service: "logged_browser", category: "read", allowed: true,
  });
  assert.deepEqual(parseFeishuCommand("关闭飞书写操作"), {
    kind: "sentinel_set", service: "feishu", category: "write", allowed: false,
  });
  assert.deepEqual(parseFeishuCommand("允许终端执行"), {
    kind: "sentinel_set", service: "terminal", category: "exec", allowed: true,
  });

  // 不吞普通活
  assert.equal(parseFeishuCommand("关闭微信"), null);
  assert.equal(parseFeishuCommand("开启代理"), null);
  assert.equal(parseFeishuCommand("自动同意明天上午的会"), null);
  assert.equal(parseFeishuCommand("暂停一下"), null);
});

test("findTaskByShort：用真账本；唯一命中、撞号、查不到、子任务也算并标子任务", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-short-"));
  const db = openLedger(join(dir, "dot.db"));
  try {
    migrate(db);
    const parent = createTask(db, { id: "task_parent0000000000", intent: "父任务", declared: {}, source: "test" });
    const child = createTask(db, {
      id: "task_a1b2c3d4abcdef",
      intent: "子任务甲",
      parent_id: parent.id,
      declared: {},
      source: "test",
    });

    const hit = findTaskByShort(db, "a1b2c3d4");
    assert.equal(hit.ok, true);
    assert.equal(hit.taskId, child.id);
    assert.equal(hit.isChild, true);

    createTask(db, { id: "task_a1b2c3ffffffff", intent: "另一个撞号任务", declared: {}, source: "test" });
    const clash = findTaskByShort(db, "a1b2c3");
    assert.equal(clash.ok, false, "前缀不够长时撞号");
    assert.match(clash.message, /撞号/);

    const miss = findTaskByShort(db, "deadbeef");
    assert.equal(miss.ok, false);
    assert.match(miss.message, /没找到 #deadbeef/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listCancelCandidates：只列顶层非终态任务，带短号/状态/意图", () => {
  const text = listCancelCandidates([
    { id: "task_a1b2c3d4abcdef", state: "running", intent: "整理本月清单", parent_id: null },
    { id: "task_b2c3d4e5abcdef", state: "done", intent: "已做完", parent_id: "" },
    { id: "task_c3d4e5f6abcdef", state: "paused", intent: "子任务", parent_id: "task_parent" },
  ]);
  assert.match(text, /#a1b2c3d4 running 整理本月清单/);
  assert.equal(text.includes("已做完"), false);
  assert.equal(text.includes("子任务"), false);
  assert.equal(listCancelCandidates([]), "现在没有能叫停的任务。");
});

test("resolveWorkspaceFromText：引号/裸路径/文件取目录/不存在/禁用目录/多个取第一个", () => {
  const dir = resolveWorkspaceFromText('把 "D:/项目/A" 里的文件整理一下', pathDeps);
  assert.deepEqual(dir, { found: true, ok: true, workspace: "D:/项目/A" });

  const bare = resolveWorkspaceFromText("把 D:/项目/B 里的文件整理一下", pathDeps);
  assert.deepEqual(bare, { found: true, ok: true, workspace: "D:/项目/B" });

  const file = resolveWorkspaceFromText("读一下 D:/项目/C/清单.md", pathDeps);
  assert.deepEqual(file, { found: true, ok: true, workspace: "D:/项目/C" });

  const missing = resolveWorkspaceFromText('去 "D:/没有这个目录" 看看', {
    ...pathDeps,
    realpathSync: () => { throw new Error("ENOENT"); },
  });
  assert.deepEqual(missing, { found: true, ok: false, message: "没这个目录：D:/没有这个目录，任务没建" });

  const forbidden = resolveWorkspaceFromText('去 "C:/Users/user/Documents/研究/dot/src" 看看', pathDeps);
  assert.deepEqual(forbidden, { found: true, ok: false, message: "这个目录不能当工作区" });

  const first = resolveWorkspaceFromText('先去 "D:/项目/A" 再去 "D:/项目/B"', pathDeps);
  assert.equal(first.workspace, "D:/项目/A");

  assert.deepEqual(resolveWorkspaceFromText("整理一下桌面", pathDeps), { found: false });

  const notPath = resolveWorkspaceFromText('把“周报”改成“日报”', pathDeps);
  assert.deepEqual(notPath, { found: false }, "引号里不是路径就不能当路径处理");
});

test("buildDispatchArgs：workspace/profile 真进 argv，且是数组", () => {
  const args = buildDispatchArgs("整理清单", "D:/项目/A", "strong");
  assert.deepEqual(args, [
    "build/tools/run-dispatcher.mjs",
    "dispatch",
    "整理清单",
    "--workspace",
    "D:/项目/A",
    "--profile",
    "strong",
  ]);
  assert.equal(Array.isArray(args), true);
});

test("parseProfileFromText：只认显式档位词", () => {
  assert.equal(parseProfileFromText("用省钱档整理一下"), "cheap");
  assert.equal(parseProfileFromText("cheap 档跑一遍"), "cheap");
  assert.equal(parseProfileFromText("认真档跑一遍"), "strong");
  assert.equal(parseProfileFromText("STRONG 档跑一遍"), "strong");
  assert.equal(parseProfileFromText("仔细一点，省钱地做"), "balanced");
});

test("readCommandChatIds：优先顶层白名单，空则回落通知目标，读失败只回落旧目标", () => {
  const path = "C:/fake/config.json";
  assert.deepEqual(
    readCommandChatIds(path, {
      loadConfig: () => ({
        feishu: { command_chat_ids: [" oc_one ", " ", "oc_two"] },
        notify: { feishu_app_chat_id: "oc_notify" },
      }),
    }),
    ["oc_one", "oc_two"],
  );
  assert.deepEqual(
    readCommandChatIds(path, {
      loadConfig: () => ({
        feishu: { command_chat_ids: [] },
        notify: { feishu_app_chat_id: " oc_notify " },
      }),
    }),
    ["oc_notify"],
  );

  const logs = [];
  const fallback = readCommandChatIds(path, {
    loadConfig: () => { throw new Error("bad config"); },
    readFileSync: () => JSON.stringify({
      feishu: { command_chat_ids: ["oc_should_not_use"] },
      notify: { feishu_app_chat_id: "oc_old" },
    }),
    log: (...args) => logs.push(args),
  });
  assert.deepEqual(fallback, ["oc_old"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /回落 notify.feishu_app_chat_id/);
});

test("私聊限制：p2p + 白名单才生效", () => {
  const ids = ["oc_allowed"];
  assert.equal(isPrivateCommandAllowed({ chat_type: "p2p", chat_id: "oc_allowed" }, ids), true);
  assert.equal(isPrivateCommandAllowed({ chat_type: "p2p", chat_id: "oc_other" }, ids), false);
  assert.equal(isPrivateCommandAllowed({ chat_type: "group", chat_id: "oc_allowed" }, ids), false);
  assert.equal(isPrivateCommandAllowed({ chat_type: "p2p", chat_id: "oc_allowed" }, []), false);
  assert.equal(PRIVATE_ONLY_TEXT, "这个命令只在私聊里用");
});
