/**
 * 回归：老的通知转发通道已下线，相关标识不许再出现在 build/ 里。
 * 字符串拆开拼，避免测试文件自己命中扫描。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const BUILD = join(process.cwd(), "build");
const FORBIDDEN = [
  ["老端口", "879" + "7"],
  ["老工具名", "send_to_" + "bot"],
  ["老客户端", "Bridge" + "Notify" + "Client"],
];

const TEXT_EXT = new Set([".ts", ".mjs", ".js", ".ps1", ".json", ".md", ".html", ".txt"]);
// 历史审计记录（gitignored）冻结不改，和 docs/adr/ 一样；只扫现行源码与文档。
const SKIP_DIR = new Set(["node_modules", ".git", "dist", "out", "记录", "target"]);

function sourceFiles(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIR.has(name)) sourceFiles(p, out);
      continue;
    }
    if (/\.(test|spec)\.(ts|mjs|js)$/.test(name)) continue;
    if (!TEXT_EXT.has(name.slice(name.lastIndexOf(".")))) continue;
    out.push(p);
  }
}

test("老通道客户端文件已删除，请示卡正文 helper 有独立落点", () => {
  const dir = join(process.cwd(), "build", "dot-core", "src", "bridge");
  assert.equal(existsSync(join(dir, "notify" + ".ts")), false, "老客户端文件不该还在");
  assert.equal(existsSync(join(dir, "approval-notice.ts")), true, "正文渲染 helper 应独立存在");
});

test("build/ 源码与文档不再出现老通道端口/工具名/客户端", () => {
  const files: string[] = [];
  sourceFiles(BUILD, files);
  assert.ok(files.length > 100, "扫描范围不能缩水");
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const [label, needle] of FORBIDDEN) {
      assert.equal(
        text.includes(needle),
        false,
        `${relative(process.cwd(), file)} 不应再出现${label}`,
      );
    }
  }
});
