// reload-check.mjs 的验收：纯函数 + 临时目录，不碰真实网关进程。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { collectCoreFiles, latestCoreMtime, gatewayPidFromNetstat, needsReload } from "./reload-check.mjs";

const NETSTAT = `  TCP    127.0.0.1:18789        0.0.0.0:0              LISTENING       73304
  TCP    127.0.0.1:8799         0.0.0.0:0              LISTENING       12345
  TCP    [::1]:18789            [::]:0                 LISTENING       73304
  UDP    0.0.0.0:5353           *:*                                     9999
`;

test("gatewayPidFromNetstat：只认 18789 监听，IPv4/IPv6 都算", () => {
  assert.equal(gatewayPidFromNetstat(NETSTAT), 73304);
  assert.equal(gatewayPidFromNetstat(""), null);
  assert.equal(gatewayPidFromNetstat("  TCP 0.0.0.0:18789 0.0.0.0:0 TIME_WAIT 1"), null);
});

test("needsReload：代码改在网关启动之后才提示重启", () => {
  const t0 = Date.parse("2026-12-01T01:00:00Z");
  assert.equal(needsReload(t0 + 1, t0), true);
  assert.equal(needsReload(t0 - 1, t0), false);
  assert.equal(needsReload(t0, t0), false, "同一毫秒不算改动");
  assert.equal(needsReload(NaN, t0), null);
  assert.equal(needsReload(t0, NaN), null);
});

test("collectCoreFiles / latestCoreMtime：抓运行时文件，排除测试与声明文件", () => {
  const root = mkdtempSync(join(tmpdir(), "dot-reload-"));
  try {
    mkdirSync(join(root, "src", "gate"), { recursive: true });
    mkdirSync(join(root, "src", "hands"), { recursive: true });
    writeFileSync(join(root, "index.ts"), "export {};\n", "utf8");
    writeFileSync(join(root, "src", "gate", "keywords.ts"), "export {};\n", "utf8");
    writeFileSync(join(root, "src", "gate", "keywords.test.ts"), "test();\n", "utf8");
    writeFileSync(join(root, "src", "hands", "exec.ts"), "export {};\n", "utf8");
    // 2026-12-01：白名单漏了 proactive，改了它却误报不用重启。补一条钉住。
    mkdirSync(join(root, "src", "proactive"), { recursive: true });
    writeFileSync(join(root, "src", "proactive", "index.ts"), "export {};\n", "utf8");
    mkdirSync(join(root, "src", "mcp", "__fixtures__"), { recursive: true });
    writeFileSync(join(root, "src", "mcp", "__fixtures__", "fake.ts"), "export {};\n", "utf8");
    // 用未来时间：其余文件创建时间是「现在」，固定过去时间会被它们盖过。
    const newer = Date.parse("2030-01-01T02:00:00Z");
    utimesSync(join(root, "src", "hands", "exec.ts"), newer / 1000, newer / 1000);

    const files = collectCoreFiles(root);
    const names = files.map((f) => f.split(/[\\/]/).pop());
    assert.ok(names.includes("keywords.ts"));
    assert.ok(names.includes("exec.ts"));
    assert.ok(names.includes("index.ts"));
    assert.equal(names.includes("keywords.test.ts"), false, "测试文件不算运行时代码");
    assert.ok(files.some((f) => f.replace(/\\/g, "/").includes("src/proactive/index.ts")), "proactive 必须扫到");
    assert.equal(names.includes("fake.ts"), false, "fixture 目录不算运行时代码");
    assert.equal(latestCoreMtime(files), newer);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
