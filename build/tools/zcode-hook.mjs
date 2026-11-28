#!/usr/bin/env node
/** ZCode -> dot-core 的薄转发钩子。判定不在本文件，网络/解析失败一律 exit 2。 */

const args = process.argv.slice(2);
let url = process.env.ALLDOT_ZCODE_HOOK_URL || "";
let token = process.env.ALLDOT_ZCODE_HOOK_TOKEN || "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--url") url = args[++i] || "";
  else if (args[i] === "--token") token = args[++i] || "";
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let event = {};
try {
  event = raw ? JSON.parse(raw) : {};
} catch {
  process.stderr.write("dot-core 钩子：输入不是 JSON，按 fail-closed 拒绝\n");
  process.exit(2);
}

const eventName = String(event.hook_event_name || event.hookEventName || event.event || "PreToolUse");
if (!url || !token) {
  process.stderr.write("dot-core 钩子：缺少 loopback URL/token，按 fail-closed 拒绝\n");
  process.exit(2);
}

try {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: raw,
    signal: AbortSignal.timeout(120_000),
  });
  const result = await response.json();
  if (!response.ok) {
    process.stderr.write(`dot-core 钩子：${result.reason || result.error || `HTTP ${response.status}`}\n`);
    process.exit(2);
  }
  const decision = String(result.decision || (result.allowed ? "allow" : "block"));
  if (decision === "allow" || decision === "approve") {
    if (eventName === "PermissionRequest") {
      emit({
        decision: "approve",
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
          permissionDecision: "allow",
        },
      });
    } else {
      emit({
        hookSpecificOutput: { hookEventName: eventName, permissionDecision: "allow" },
        permissionDecision: "allow",
      });
    }
    process.exit(0);
  }
  if (decision === "ask") {
    emit({
      hookSpecificOutput: { hookEventName: eventName, permissionDecision: "ask" },
      permissionDecision: "ask",
      reason: result.reason || "需要人工批准",
    });
    process.exit(0);
  }
  const reason = String(result.reason || "dot-core 闸门拒绝");
  process.stderr.write(`${reason}\n`);
  emit({ decision: "block", reason, hookSpecificOutput: { hookEventName: eventName, permissionDecision: "deny" } });
  process.exit(2);
} catch (error) {
  process.stderr.write(`dot-core 钩子桥不可用，按 fail-closed 拒绝：${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
