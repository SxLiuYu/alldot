#!/usr/bin/env node
/**
 * 无真 ZCode 时的协议夹具：读取同一套 hooks 配置，按 exit 2 / ask / allow
 * 语义调用 dot-core，并输出 stream-json、subagent、resume 与结构化收尾。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";

if (process.argv.includes("--version")) {
  console.log("zcode-fixture/1.0.0");
  process.exit(0);
}

function arg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const cwd = resolve(arg("--cwd", process.cwd()));
const prompt = arg("--prompt", "");
const resumeSession = arg("--resume", null);
const scenario = process.env.ZCODE_FIXTURE_SCENARIO || "allow-write";
const statePath = process.env.ZCODE_FIXTURE_STATE || join(cwd, ".zcode-fixture-state.json");
mkdirSync(dirname(statePath), { recursive: true });

function readState() {
  try { return JSON.parse(readFileSync(statePath, "utf8")); } catch { return {}; }
}

function writeState(state) {
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath);
}

function loadActions() {
  if (process.env.ZCODE_FIXTURE_ACTIONS && existsSync(process.env.ZCODE_FIXTURE_ACTIONS)) {
    return JSON.parse(readFileSync(process.env.ZCODE_FIXTURE_ACTIONS, "utf8"));
  }
  const marker = "委派契约：\n";
  const at = prompt.lastIndexOf(marker);
  if (at >= 0) {
    try {
      const contract = JSON.parse(prompt.slice(at + marker.length));
      if (Array.isArray(contract.localActions) && contract.localActions.length > 0) {
        return { actions: contract.localActions.map((action) => ({ ...action, tool: action.tool })) };
      }
    } catch { /* use built-in scenario */ }
  }
  if (scenario === "deny-bash") {
    return { actions: [{ tool: "Bash", input: { command: "rm -rf /tmp/charlie-fixture-denied" } }] };
  }
  if (scenario === "approval-push") {
    return { actions: [{ tool: "Bash", input: { command: "git push origin main" }, permissionRequest: true }] };
  }
  if (scenario === "resume") {
    return {
      sessionId: "fixture-resume-session",
      actions: [
        { tool: "Write", input: { file_path: "resume-first.txt", content: "first" } },
        { tool: "Write", input: { file_path: "resume-second.txt", content: "second" } },
      ],
    };
  }
  if (scenario === "subagent") {
    return {
      sessionId: "fixture-parent-session",
      actions: [{
        tool: "Write",
        input: { file_path: "subagent.txt", content: "from child" },
        parentId: "fixture-parent-call-1",
        parentSessionId: "fixture-child-session",
        childSessionId: "fixture-child-session",
      }],
    };
  }
  // 组 3·审查 3：工具失败要走 PostToolUseFailure（错误记 failed，不许记成 succeeded）。
  if (scenario === "fail-once") {
    return {
      actions: [
        { tool: "Write", input: { file_path: "ok-first.txt", content: "first" } },
        { tool: "Write", input: { file_path: "fail-second.txt", content: "boom" }, fail: true, error: "ENOENT: simulated failure" },
      ],
    };
  }
  // 组 3·审查 2：同一个动作连打 5 次，第 4 次该被 REPEAT_LIMIT 判打转拒掉。
  if (scenario === "spin") {
    return {
      actions: [
        { tool: "Bash", input: { command: "ls -la same-dir" } },
        { tool: "Bash", input: { command: "ls -la same-dir" } },
        { tool: "Bash", input: { command: "ls -la same-dir" } },
        { tool: "Bash", input: { command: "ls -la same-dir" } },
        { tool: "Bash", input: { command: "ls -la same-dir" } },
      ],
    };
  }
  return {
    actions: [{ tool: "Write", input: { file_path: "fixture-result.txt", content: "zcode-fixture-ok" } }],
  };
}

const definition = loadActions();
const actions = Array.isArray(definition) ? definition : definition.actions;
const state = readState();
const sessionId = resumeSession || state.sessionId || definition.sessionId || `fixture-session-${process.pid}`;
state.sessionId = sessionId;
state.executions = Array.isArray(state.executions) ? state.executions : [];
state.completed = Array.isArray(state.completed) ? state.completed : [];
writeState(state);

const configPath = join(process.env.HOME || process.env.USERPROFILE || "", ".zcode", "cli", "config.json");
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function runHooks(event, payload) {
  const entries = config?.hooks?.events?.[event] || [];
  for (const entry of entries) {
    const hooks = Array.isArray(entry.hooks) ? entry.hooks : [entry];
    for (const hook of hooks) {
      if (hook.type !== "process" && hook.type !== "command") continue;
      const command = hook.command;
      const args = Array.isArray(hook.args) ? hook.args : [];
      const result = spawnSync(command, args, {
        input: JSON.stringify(payload),
        encoding: "utf8",
        env: process.env,
        timeout: hook.timeoutMs || 120_000,
        windowsHide: true,
      });
      if (result.error) return { decision: "block", reason: result.error.message, stdout: "", stderr: "" };
      let output = {};
      try { output = result.stdout ? JSON.parse(result.stdout) : {}; } catch { /* exit code still authoritative */ }
      const decision = String(
        output.decision || output.permissionDecision || output.hookSpecificOutput?.permissionDecision || "",
      ).toLowerCase();
      if (result.status === 2 || decision === "block" || decision === "deny") {
        return { decision: "block", reason: output.reason || result.stderr || `hook exit=${result.status}`, output };
      }
      if (decision === "ask") return { decision: "ask", reason: output.reason || "ask", output };
      if (result.status !== 0) return { decision: "block", reason: result.stderr || `hook exit=${result.status}`, output };
    }
  }
  return { decision: "allow", reason: null, output: {} };
}

function hookPayload(event, action, callId, extra = {}) {
  const childSession = action.childSessionId || null;
  return {
    hook_event_name: event,
    tool_name: action.tool,
    tool_input: action.input || {},
    tool_use_id: callId,
    session_id: childSession || sessionId,
    parent_tool_call_id: action.parentId || null,
    parent_session_id: childSession ? sessionId : action.parentSessionId || null,
    cwd,
    permission_mode: "guarded",
    ...extra,
  };
}

function executeLocal(action) {
  const input = action.input || {};
  if (/^(Write|Edit|MultiEdit|CreateFile)$/i.test(action.tool)) {
    const raw = String(input.file_path || input.path || "");
    const target = isAbsolute(raw) ? raw : resolve(cwd, raw);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, String(input.content ?? input.new_string ?? ""), "utf8");
    return { ok: true, output: `wrote ${target}` };
  }
  if (/^Read$/i.test(action.tool)) {
    const raw = String(input.file_path || input.path || "");
    const target = isAbsolute(raw) ? raw : resolve(cwd, raw);
    return { ok: existsSync(target), output: existsSync(target) ? readFileSync(target, "utf8") : "not found" };
  }
  if (/^Bash$/i.test(action.tool)) {
    return { ok: true, output: `fixture simulated: ${String(input.command || "")}` };
  }
  return { ok: true, output: `fixture executed ${action.tool}` };
}

async function executeMcp(action) {
  const mcp = action.mcp || {};
  const url = process.env.CHARLIE_ZCODE_HOOK_URL?.replace(/\/hooks$/, "/mcp") || "";
  const token = process.env.CHARLIE_ZCODE_HOOK_TOKEN || "";
  // 不用 fetch：它的 keep-alive 连接在进程 exit 时仍处于关闭中，Windows 上会触发
  // libuv 断言（exit=0xC0000409）。这里显式 Connection: close，读完即断。
  const { request } = url.startsWith("https:") ? await import("node:https") : await import("node:http");
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: `mcp-${Date.now()}`,
    method: "tools/call",
    params: { name: mcp.name, arguments: mcp.arguments || {} },
  });
  const text = await new Promise((resolvePromise, rejectPromise) => {
    const req = request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        connection: "close",
        authorization: `Bearer ${token}`,
      },
      agent: false,
    }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => resolvePromise(data));
    });
    req.on("error", rejectPromise);
    req.end(body);
  });
  const payload = JSON.parse(text);
  const result = payload.result || {};
  return {
    ok: result.isError !== true,
    output: result.content?.[0]?.text || JSON.stringify(payload),
    data: result.structuredContent || null,
  };
}

emit({ type: "session.started", session_id: sessionId, payload: { sessionId, resume: !!resumeSession } });

const executedFiles = [];
const testResults = [];
let totalInput = 0;
let totalOutput = 0;
let blocked = null;
let crashed = false;

for (let index = 0; index < actions.length; index += 1) {
  if (state.completed.includes(index)) continue;
  const action = actions[index];
  const callId = action.callId || `fixture-call-${index}`;
  if (action.childSessionId) {
    emit({
      type: "subagent.started",
      session_id: action.childSessionId,
      parent_session_id: sessionId,
      parent_tool_call_id: action.parentId || callId,
      payload: { sessionId: action.childSessionId, parentSessionId: sessionId, parentToolCallId: action.parentId || callId },
    });
  }
  emit({ type: "tool.updated", session_id: sessionId, payload: { kind: "scheduled", toolName: action.tool, toolCallId: callId } });

  if (!action.mcp) {
    const pre = runHooks("PreToolUse", hookPayload("PreToolUse", action, callId));
    let permission = pre;
    if (pre.decision === "ask" || action.permissionRequest) {
      permission = runHooks("PermissionRequest", hookPayload("PermissionRequest", action, callId));
    }
    if (permission.decision === "block") {
      blocked = permission.reason || "blocked by dot-core";
      state.lastBlocked = { index, reason: blocked, at: new Date().toISOString() };
      writeState(state);
      emit({
        type: "tool.updated",
        session_id: sessionId,
        payload: { kind: "batch", successCount: 0, errorCount: 1, toolCallIds: [callId] },
      });
      break;
    }
  }

  const result = action.mcp
    ? await executeMcp(action)
    : action.fail
      ? { ok: false, output: String(action.error ?? "ENOENT: simulated failure") }
      : executeLocal(action);
  state.executions.push({ index, callId, tool: action.tool, at: new Date().toISOString(), ok: result.ok });
  state.completed.push(index);
  writeState(state);
  if (!action.mcp) {
    if (result.ok) {
      runHooks("PostToolUse", hookPayload("PostToolUse", action, callId, {
        tool_response: { ok: result.ok, output: result.output },
      }));
    } else {
      // 工具失败走 PostToolUseFailure：契约是字符串 error、没有 tool_response
      // （hooks-runtime-contract.md:143-152）。走 PostToolUse 会把失败记成 succeeded。
      runHooks("PostToolUseFailure", hookPayload("PostToolUseFailure", action, callId, {
        error: String(result.output),
        is_interrupt: false,
      }));
    }
  }
  emit({
    type: "tool.updated",
    session_id: sessionId,
    payload: { kind: "batch", successCount: result.ok ? 1 : 0, errorCount: result.ok ? 0 : 1, toolCallIds: [callId] },
  });
  if (action.input?.file_path || action.input?.path) executedFiles.push(String(action.input.file_path || action.input.path));
  if (action.test) testResults.push({ command: action.test.command || "fixture-test", ok: result.ok, output: result.output });
  const usage = action.usage || { inputTokens: 10 + index, outputTokens: 5 + index };
  totalInput += Number(usage.inputTokens || 0);
  totalOutput += Number(usage.outputTokens || 0);

  // kill -9 续跑验收用（组 3）：做完 N 个动作就挂住，等测试从外部硬杀进程组。
  // pid 落到 ZCODE_FIXTURE_PID_FILE，测试按 pid taskkill /F /T（Windows 上的 kill -9）。
  const hangAfter = Number(process.env.ZCODE_FIXTURE_HANG_AFTER || "0");
  if (hangAfter > 0 && state.executions.length >= hangAfter) {
    writeState(state);
    if (process.env.ZCODE_FIXTURE_PID_FILE) {
      writeFileSync(process.env.ZCODE_FIXTURE_PID_FILE, String(process.pid), "utf8");
    }
    process.stderr.write(`fixture hanging after ${state.executions.length} actions (pid ${process.pid})\n`);
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }

  if (scenario === "resume" && index === 0 && process.env.ZCODE_FIXTURE_CRASH !== "0") {
    crashed = true;
    emit({
      type: "turn.completed",
      session_id: sessionId,
      usage: {
        inputTokens: totalInput,
        outputTokens: totalOutput,
        totalTokens: totalInput + totalOutput,
        eventId: `fixture-turn-${sessionId}-${state.executions.length}`,
      },
    });
    writeState(state);
    process.stderr.write("fixture simulated crash after first tool\n");
    process.exit(17);
  }
}

if (blocked) {
  emit({ type: "result", session_id: sessionId, response: `blocked: ${blocked}`, usage: { inputTokens: totalInput, outputTokens: totalOutput } });
  process.exit(2);
}
if (crashed) process.exit(17);

const finish = definition.finish || {
  summary: `fixture 完成 ${state.executions.length} 次工具执行`,
  files: [...new Set(executedFiles)],
  tests: testResults,
  cost: { tokens: totalInput + totalOutput, amount: 0 },
  sessionId,
};
emit({
  type: "result",
  session_id: sessionId,
  response: JSON.stringify(finish),
  usage: { inputTokens: totalInput, outputTokens: totalOutput, totalTokens: totalInput + totalOutput, eventId: `fixture-result-${sessionId}-${state.executions.length}` },
  structured_output: finish,
});
writeState(state);
// 用 exitCode 而不是 process.exit()：MCP 请求的 keep-alive/关闭句柄还在收尾时
// 立刻 exit 会在 Windows 触发 libuv 断言（UV_HANDLE_CLOSING），表现为 0xC0000409。
process.exitCode = 0;
