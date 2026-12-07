/**
 * build/tools/wechat-helper.test.mjs —— 真实 helper 的只读验收。
 *
 * 只有一个历史窗口的真实读取（2026-11-09 → 2026-11-11），外加一次 --limit 1
 * 的截断标记验证；不 unlock、不改微信数据、不断言具体正文，也不把正文打印到
 * 测试输出。wxdb.py 不在时整个文件跳过；缺失目录用临时路径测 wxdb_missing。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HELPER = fileURLToPath(new URL("./wechat_read.py", import.meta.url));
const REAL_DIR = "D:/项目/wechat-mcp/dbdecrypt";

function runHelper(args) {
  const result = spawnSync(process.env.DOT_PYTHON || "python", ["-I", HELPER, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 90_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  const lines = String(result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

if (!existsSync(join(REAL_DIR, "wxdb.py"))) {
  test.skip("wxdb.py 不存在，跳过真实历史窗口读取", () => {});
} else {
  test("真实 helper 读历史窗口：结构正确、有发送者字段，不打印正文", () => {
    const out = runHelper(["--since", "2026-11-09", "--until", "2026-11-11", "--dbdecrypt", REAL_DIR]);
    assert.equal(out.ok, true, out.message || "helper 失败");
    assert.equal(out.action, "read");
    assert.deepEqual(out.window, { since: "2026-11-09", until: "2026-11-11" });
    assert.ok(Array.isArray(out.chats));
    assert.ok(Array.isArray(out.chats.flatMap((c) => c.messages)));
    const all = out.chats.flatMap((c) => c.messages);
    assert.ok(all.length > 0, "历史窗口应有消息");
    assert.ok(all.some((m) => "ts" in m && "sender_name" in m && "is_me" in m));
    assert.equal(typeof out.totals.chats, "number");
    assert.equal(typeof out.totals.messages, "number");
    assert.equal(typeof out.totals.senders, "number");
    // 只断言计数，不碰正文/发送者取值。
    assert.ok(out.totals.messages >= 1);
  });

  test("--limit 1 截断标记：每条 ≤1，至少一会话被标记且原窗口条数 >1（只比数字）", () => {
    const baseArgs = ["--since", "2026-11-09", "--until", "2026-11-11", "--dbdecrypt", REAL_DIR];
    const full = runHelper(baseArgs);
    assert.equal(full.ok, true, full.message || "helper 失败");
    const limited = runHelper([...baseArgs, "--limit", "1"]);
    assert.equal(limited.ok, true, limited.message || "helper 失败");
    assert.equal(typeof limited.totals.truncatedChats, "number");

    const fullCounts = new Map(full.chats.map((c) => [c.name, c.messages.length]));
    let anyTruncated = false;
    for (const chat of limited.chats) {
      assert.ok(chat.messages.length <= 1, "每个会话消息长度不超过 1");
      assert.equal(typeof chat.truncated, "boolean");
      if (chat.truncated) {
        anyTruncated = true;
        // 只用不带 limit 的结果比较条数，不打印正文/发送者。
        assert.ok((fullCounts.get(chat.name) || 0) > 1, "被标记会话在原窗口的条数应 >1");
      }
    }
    assert.ok(anyTruncated, "历史窗口应有会话被截断标记");
    assert.ok(limited.totals.truncatedChats >= 1);
    assert.deepEqual(limited.window, { since: "2026-11-09", until: "2026-11-11" });
  });
}

test("不存在的 dbdecrypt 目录：ok:false、error=wxdb_missing", () => {
  const temp = mkdtempSync(join(tmpdir(), "wxdb-missing-"));
  try {
    const out = runHelper(["--dbdecrypt", temp]);
    assert.equal(out.ok, false);
    assert.equal(out.error, "wxdb_missing");
    assert.equal(typeof out.message, "string");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

const isDirectRun = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) void 0;
