/**
 * build/tools/charlie-screen/server-bridge-api.test.mjs —— 把展示屏的 Python 桥版本用例接进 node  runner。
 *
 * 真实验收在 server.test.py（假 opener）；这里只负责调度，不打真实服务。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PY_TEST = fileURLToPath(new URL("./server.test.py", import.meta.url));
const PY = process.env.DOT_PYTHON || "python";

test("charlie-screen 桥版本：默认 v2 / v1 回退 / 请求体契约（python 假 opener）", () => {
  const r = spawnSync(PY, ["-I", PY_TEST], { encoding: "utf8", timeout: 60_000, windowsHide: true });
  assert.equal(r.error, undefined, String(r.error));
  const output = `${r.stdout}\n${r.stderr}`; // unittest 把摘要写到 stderr
  assert.equal(r.status, 0, output);
  assert.match(output, /Ran 3 tests/);
  assert.match(output, /\bOK\b/);
});
