import test from "node:test";
import assert from "node:assert/strict";

import {
  ProcessExecutionAdapter,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_EXEC_MAX_OUTPUT_BYTES,
} from "./process-adapter.ts";

const adapter = new ProcessExecutionAdapter();
// cmd.exe 下带空格的可执行路径必须加引号。
const NODE = `"${process.execPath}"`;
const exec = (command: string, extra: Partial<Parameters<ProcessExecutionAdapter["execute"]>[0]> = {}) => adapter.execute({
  taskId: "t1", milestoneId: null, sessionKey: null, tool: "exec", action: "exec",
  args: { command }, target: null, workspace: null, ...extra,
});

test("process-adapter：默认值 120s / 2MiB，正常命令返回完整输出", async () => {
  assert.equal(DEFAULT_EXEC_TIMEOUT_MS, 120_000);
  assert.equal(DEFAULT_EXEC_MAX_OUTPUT_BYTES, 2 * 1024 * 1024);
  const result = await exec(`${NODE} -e "process.stdout.write('hello')"`);
  assert.equal(result.ok, true, result.text);
  assert.equal((result.data as any).stdout, "hello");
  assert.equal((result.data as any).bytes, 5);
});

test("process-adapter：缺 command 返回 missing_command", async () => {
  const result = await exec("");
  assert.equal(result.ok, false);
  assert.equal(result.error, "missing_command");
});

test("process-adapter：超时终止子进程并返回 timeout", async () => {
  const started = Date.now();
  const result = await exec(`${NODE} -e "setInterval(()=>{},1000)"`, { timeoutMs: 100 });
  assert.equal(result.ok, false);
  assert.equal(result.error, "timeout");
  assert.equal((result.data as any).reason_code, "timeout");
  assert.ok(Date.now() - started < 3000, "超时后应尽快返回，不等子进程自然退出");
});

test("process-adapter：累计 stdout+stderr 超上限终止并返回 output_too_large", async () => {
  const result = await exec(
    `${NODE} -e "process.stdout.write('A'.repeat(3000)); process.stderr.write('B'.repeat(3000))"`,
    { maxOutputBytes: 1000 },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "output_too_large");
  assert.equal((result.data as any).reason_code, "output_too_large");
  assert.ok((result.data as any).bytes <= 1000, "累计字节数不得超过上限");
});

test("process-adapter：单次请求配置优先于构造函数默认值", async () => {
  const tight = new ProcessExecutionAdapter({ timeoutMs: 60_000, maxOutputBytes: 2 * 1024 * 1024 });
  const result = await tight.execute({
    taskId: "t2", milestoneId: null, sessionKey: null, tool: "exec", action: "exec",
    args: { command: `${NODE} -e "setInterval(()=>{},1000)"` },
    target: null, workspace: null, timeoutMs: 80,
  });
  assert.equal(result.error, "timeout");
});

const requestFor = (command: string, extra: Record<string, unknown> = {}) => ({
  taskId: "t3", milestoneId: null, sessionKey: null, tool: "exec", action: "exec",
  args: { command }, target: null, workspace: null, ...extra,
}) as Parameters<ProcessExecutionAdapter["execute"]>[0];

const HANG = `${NODE} -e "setInterval(()=>{},1000)"`;
const NOISE = `${NODE} -e "process.stdout.write('A'.repeat(3000)); process.stderr.write('B'.repeat(3000))"`;
const INVALID_VALUES: unknown[] = ["50", NaN, Infinity, -1, 0, { value: 50 }];

test("process-adapter：非法 timeoutMs 回退到实例配置（字符串/NaN/Infinity/负数/0/对象）", async () => {
  const configured = new ProcessExecutionAdapter({ timeoutMs: 80, maxOutputBytes: 1000 });
  for (const value of INVALID_VALUES) {
    const result = await configured.execute(requestFor(HANG, { timeoutMs: value }));
    assert.equal(result.error, "timeout", `非法值 ${String(value)} 应回退到实例超时`);
    assert.match(result.text, /80ms/, `非法值 ${String(value)} 应使用实例超时 80ms`);
  }
});

test("process-adapter：非法 maxOutputBytes 回退到实例配置（字符串/NaN/Infinity/负数/0/对象）", async () => {
  // 超时 30s 只是兜底：本例验的是输出上限回退，node 慢启动不该被 timeout 抢先（同 :120 的坑）。
  const configured = new ProcessExecutionAdapter({ timeoutMs: 30_000, maxOutputBytes: 1000 });
  for (const value of INVALID_VALUES) {
    const result = await configured.execute(requestFor(NOISE, { maxOutputBytes: value }));
    assert.equal(result.error, "output_too_large", `非法值 ${String(value)} 应回退到实例上限`);
    assert.match(result.text, /1000 字节/, `非法值 ${String(value)} 应使用实例上限 1000 字节`);
  }
});

test("process-adapter：请求不得放大上限，timeout 与 maxOutputBytes 均被钳制到实例配置", async () => {
  const capped = new ProcessExecutionAdapter({ timeoutMs: 80, maxOutputBytes: 1000 });
  const timed = await capped.execute(requestFor(HANG, { timeoutMs: 5_000 }));
  assert.equal(timed.error, "timeout");
  assert.match(timed.text, /80ms/, "请求 5000ms 不得把上限抬到实例配置 80ms 之上");
  const largeCap = new ProcessExecutionAdapter({ timeoutMs: 30_000, maxOutputBytes: 1000 });
  const large = await largeCap.execute(requestFor(NOISE, { maxOutputBytes: 1_000_000_000 }));
  assert.equal(large.error, "output_too_large");
  assert.match(large.text, /1000 字节/, "请求放大不得把上限抬到实例配置 1000 字节之上");
});

test("process-adapter：请求可以调小上限，调小值生效", async () => {
  const roomy = new ProcessExecutionAdapter({ timeoutMs: 30_000, maxOutputBytes: 100_000 });
  const timed = await roomy.execute(requestFor(HANG, { timeoutMs: 80 }));
  assert.equal(timed.error, "timeout");
  assert.match(timed.text, /80ms/, "合法的调小值应生效");
  const limited = await roomy.execute(requestFor(NOISE, { maxOutputBytes: 1_000 }));
  assert.equal(limited.error, "output_too_large");
  assert.match(limited.text, /1000 字节/, "合法的调小值应生效");
});

test("process-adapter：实例配置非法时回退默认值，非法请求值不会生效", async () => {
  const broken = new ProcessExecutionAdapter({ timeoutMs: 0 as any, maxOutputBytes: 0 as any });
  const result = await broken.execute(requestFor(`${NODE} -e "process.stdout.write('ok')"`, {
    timeoutMs: "0", maxOutputBytes: "0",
  }));
  assert.equal(result.ok, true, result.text);
  assert.equal((result.data as any).stdout, "ok");
});

test("process-adapter：累计 stdout+stderr 超限和 timeout 仍终止子进程", async () => {
  // 超时给足 30s：限超的终止靠「先累计到 100 字节」，不靠 2s 抢跑。
  // 机器忙时 node 冷启动能超 2s——2026-12-10 全量把关实测 2014ms 被 timeout 抢先，误报。
  const capped = new ProcessExecutionAdapter({ timeoutMs: 30_000, maxOutputBytes: 100 });
  const largeStarted = Date.now();
  const tooLarge = await capped.execute(requestFor(NOISE));
  assert.equal(tooLarge.error, "output_too_large");
  assert.equal((tooLarge.data as any).reason_code, "output_too_large");
  assert.ok((tooLarge.data as any).bytes <= 100, "累计 stdout+stderr 不得超过上限");
  assert.ok(Date.now() - largeStarted < 15_000, "超限后应尽快终止，不等超时");

  const timedStarted = Date.now();
  const timed = await capped.execute(requestFor(HANG, { timeoutMs: 80 }));
  assert.equal(timed.error, "timeout");
  assert.equal((timed.data as any).reason_code, "timeout");
  assert.ok(Date.now() - timedStarted < 3_000, "超时后应尽快终止");
});
