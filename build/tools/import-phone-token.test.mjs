import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseUsbInfo, writeTokenFile } from "./import-phone-token.mjs";

test("parseUsbInfo：只认非空 token，返回 url/port，不丢 token 供写入", () => {
  const info = parseUsbInfo(JSON.stringify({ token: " tok-123 ", url: "http://127.0.0.1:8765/mcp", port: 8765 }));
  assert.equal(info.token, "tok-123");
  assert.equal(info.url, "http://127.0.0.1:8765/mcp");
  assert.equal(info.port, 8765);

  assert.throws(() => parseUsbInfo("not json"), /不是 JSON/);
  assert.throws(() => parseUsbInfo("[]"), /不是 JSON 对象/);
  assert.throws(() => parseUsbInfo(JSON.stringify({ token: "   " })), /没有 token/);
});

test("writeTokenFile：写入一行 token，目录不存在会创建", () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-token-"));
  try {
    const file = join(dir, "nested", "phone-mcp-token");
    const written = writeTokenFile(file, "abc.def");
    assert.equal(written, file);
    assert.equal(readFileSync(file, "utf8"), "abc.def\n");
    // 再写一次覆盖，不留旧值
    writeTokenFile(file, "new-token");
    assert.equal(readFileSync(file, "utf8"), "new-token\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeTokenFile：真实文件路径不会被当成目录", () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-token-"));
  try {
    const file = join(dir, "phone-mcp-token");
    writeFileSync(file, "old\n", "utf8");
    writeTokenFile(file, "x");
    assert.equal(readFileSync(file, "utf8"), "x\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
