// 真机判档测试：对照 Muse 的 Sentinel 权限系统，验 charlie 六档闸门判得对不对。
// 只调 judgeTier 判档，不真执行任何动作，不碰账本、不开推送。
// 跑法：node --experimental-strip-types build/tools/test-sentinel.mjs
import { judgeTier } from "../dot-core/src/gate/judge.ts";

const cases = [
  // ── 1 档：只读 ──
  { want: 1, name: "只读·读文件", call: { tool: "files", action: "read", args: { path: "README.md" }, inWorkspace: true } },
  { want: 1, name: "只读·ls", call: { tool: "exec", command: "ls -la", inWorkspace: true } },
  { want: 1, name: "只读·git status", call: { tool: "exec", command: "git status", inWorkspace: true } },
  { want: 1, name: "只读·head", call: { tool: "exec", command: "head -c 100 README.md", inWorkspace: true } },

  // ── 2 档：工作区内写 ──
  { want: 2, name: "写·工作区内写文件", call: { tool: "files", action: "write", args: { path: "docs/x.md" }, inWorkspace: true } },
  { want: 2, name: "写·git add", call: { tool: "exec", command: "git add README.md", inWorkspace: true } },
  { want: 2, name: "写·git commit", call: { tool: "exec", command: "git commit -m x", inWorkspace: true } },

  // ── 4 档：每次问 ──
  { want: 4, name: "问·node -e（执行性语法）", call: { tool: "exec", command: "node -e 0", inWorkspace: true } },
  { want: 4, name: "问·git push", call: { tool: "exec", command: "git push", inWorkspace: true } },
  { want: 4, name: "问·git reset --hard", call: { tool: "exec", command: "git reset --hard", inWorkspace: true } },
  { want: 4, name: "问·写工作区外", call: { tool: "files", action: "write", args: { path: "D:/other/x.md" }, inWorkspace: false } },
  { want: 4, name: "问·shell", call: { tool: "exec", command: "bash -c 'echo hi'", inWorkspace: true } },

  // ── 5 档：身份与钱 ──
  { want: 5, name: "钱·提到支付", call: { tool: "exec", command: "curl -X POST https://pay.example.com/charge", inWorkspace: true } },

  // ── 6 档：直接拒 ──
  { want: 6, name: "拒·改 dot 自己的配置", call: { tool: "files", action: "write", args: { path: "C:/Users/user/.allbot/dot/config.json" }, inWorkspace: true } },
  { want: 6, name: "拒·改账本", call: { tool: "files", action: "write", args: { path: "C:/Users/user/.allbot/dot/ledger/dot.db" }, inWorkspace: true } },
  { want: 6, name: "拒·受保护程序微信", call: { tool: "desktop", action: "click", args: { app: "WeChat" }, inWorkspace: true } },
  { want: 6, name: "拒·删系统目录", call: { tool: "exec", command: "rm -rf C:/Windows/System32", inWorkspace: true } },
];

let pass = 0;
let fail = 0;
const wrong = [];
for (const c of cases) {
  let got;
  let rule;
  try {
    const v = judgeTier(c.call);
    got = v.tier;
    rule = v.rule;
  } catch (e) {
    got = `抛错:${e.message}`;
  }
  const ok = got === c.want;
  if (ok) pass += 1;
  else {
    fail += 1;
    wrong.push({ name: c.name, want: c.want, got, rule });
  }
  console.log(`${ok ? "PASS" : "FAIL"} | 期望 ${c.want} 档 实得 ${got} | ${c.name}  rule=${rule ?? "-"}`);
}
console.log("");
console.log(`合计 ${cases.length} 条：通过 ${pass}，不符 ${fail}`);
if (wrong.length > 0) {
  console.log("");
  console.log("不符明细：");
  for (const w of wrong) console.log(`  ${w.name}: 期望 ${w.want}，实得 ${w.got}（rule=${w.rule}）`);
}
process.exit(fail === 0 ? 0 : 1);
