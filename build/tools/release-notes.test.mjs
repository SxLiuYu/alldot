// release-notes.mjs 的验收：纯函数，不读真实 CHANGELOG、不发网络请求。
import test from "node:test";
import assert from "node:assert/strict";

import { extractVersionSection, buildReleaseNotes } from "./release-notes.mjs";

const SAMPLE = `# 更新日志

## [未发布]

（暂无）

## [0.3.0] - 2026-11-30

首个发布版本。

### 新增
- 自动发版

### 修复
- 修了 rg

## [0.2.0] - 2026-11-01

旧版本。
`;

test("release notes：提取指定版本段，止于下一个版本标题", () => {
  const got = extractVersionSection(SAMPLE, "0.3.0");
  assert.ok(got);
  assert.match(got, /## \[0\.3\.0\]/);
  assert.match(got, /自动发版/);
  assert.match(got, /修了 rg/);
  assert.doesNotMatch(got, /0\.2\.0/, "不能把下一个版本段带进来");
});

test("release notes：v 前缀被剥掉，notes 含版本标题与资产说明", () => {
  const notes = buildReleaseNotes(SAMPLE, "v0.3.0");
  assert.match(notes, /^Charlie v0\.3\.0/);
  assert.match(notes, /## \[0\.3\.0\]/);
  assert.match(notes, /资产：完整分发包/);
});

test("release notes：找不到版本时给兜底说明，不静默失败", () => {
  const notes = buildReleaseNotes(SAMPLE, "v9.9.9");
  assert.match(notes, /完整变更见仓库 CHANGELOG\.md/);
  assert.doesNotMatch(notes, /资产：完整分发包/, "兜底里不该混入正式段落");
});

test("release notes：CRLF 换行的 CHANGELOG 也能解析", () => {
  const crlf = SAMPLE.replace(/\n/g, "\r\n");
  const got = extractVersionSection(crlf, "0.2.0");
  assert.ok(got);
  assert.match(got, /旧版本/);
});
