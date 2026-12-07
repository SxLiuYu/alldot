/**
 * verify-new-mechanisms.test.mjs —— 第五组「跑一条真任务」的真模型路径验收。
 *
 * 起一个本地 OpenAI 兼容 HTTP 服务端（脚本的 --http-port 假模型池），让被验证的脚本
 * 真正走 createPoolModelComplete 的 fetch → chat/completions → tool_calls → 结构化收尾。
 * 这是真模型代码路径的端到端（HTTP 级），不是注入假 complete；账本/记忆仍 USERPROFILE 隔离。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SCRIPT = join(HERE, "verify-new-mechanisms.mjs");

/** 最小 OpenAI 兼容模型池：第 1 次给 practice.write 工具调用，第 2 次给收工文本。 */
function startFakeModelPool() {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      calls += 1;
      const message = calls === 1
        ? {
            role: "assistant",
            content: "我先写文件。",
            tool_calls: [{
              id: `call-${calls}`,
              type: "function",
              function: {
                name: "practice",
                arguments: JSON.stringify({ action: "write", path: "real-model.txt", content: "真模型路径" }),
              },
            }],
          }
        : { role: "assistant", content: "写好了：real-model.txt" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `chatcmpl-${calls}`,
        object: "chat.completion",
        created: 0,
        model: "fake",
        choices: [{ index: 0, message, finish_reason: calls === 1 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }));
    });
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolvePromise({ server, port: address.port, callCount: () => calls });
    });
  });
}

/** 异步跑子进程（不能 spawnSync：那会阻塞本进程的 HTTP 服务端事件循环）。 */
function runScript(port) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [
      "--experimental-strip-types", SCRIPT,
      "--real-model", "--http-port", String(port), "--model", "fake",
    ], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => { stdout += b.toString(); });
    child.stderr.on("data", (b) => { stderr += b.toString(); });
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

test("第五组验收补做：--real-model 走真 HTTP 模型池，任务 A 产生 worker_conclusion", { timeout: 120_000 }, async () => {
  const pool = await startFakeModelPool();
  try {
    const r = await runScript(pool.port);
    const output = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.code, 0, `真模型路径应通过；output=${output.slice(-4000)}`);
    assert.match(output, /\[模型\] 真模型池/, "必须走真模型口径（不是 scripted）");
    assert.match(output, /worker_conclusion 事件数 = 1/, "真模型任务必须产生 worker_conclusion");
    assert.ok(pool.callCount() >= 2, `真模型 HTTP 至少被调 2 次（工具调用+收尾）；实际=${pool.callCount()}`);
    assert.match(output, /真 memory\.jsonl 无本任务泄漏：通过/, "真模型路径不得把记忆写出隔离区");
    assert.match(output, /✅ 全部通过/);
  } finally {
    await new Promise((resolvePromise) => pool.server.close(() => resolvePromise()));
  }
});
