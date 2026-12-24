/**
 * src/reply/computer-query.test.ts —— 直答通道 query_computer 只读工具的验收。
 *
 * 不碰真 SSH/真蓝牙：固定命令用假 execFile 注入，端口探活用假 probePort。
 * 钉住：本机 status/蓝牙/局域网/进程/白名单目录；PC2 探针调用参数与失败文案；
 * 缓存与单飞；超时；截断与脱敏；白名单越界/隐藏目录拒绝；只读工具无写动作。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  COMPUTER_QUERY_TOOL_NAME,
  COMPUTER_MAX_LIST_LINES,
  COMPUTER_MAX_SUMMARY_CHARS,
  createComputerQueryToolRunner,
  type ExecFileFn,
  type ExecFileOut,
} from "./computer-query.ts";
import { isToolFailureText } from "./index.ts";

const LONG_SECRET = "SECRETTOKEN0123456789abcdefghijklmnopqrstuvwxyz";

interface ExecCall {
  file: string;
  args: string[];
  timeoutMs: number;
}

function makeExec(
  handler: (file: string, args: string[], timeoutMs: number) => ExecFileOut | Promise<ExecFileOut>,
): { calls: ExecCall[]; execFile: ExecFileFn } {
  const calls: ExecCall[] = [];
  const execFile: ExecFileFn = async (file, args, opts) => {
    calls.push({ file, args, timeoutMs: opts.timeoutMs });
    return handler(file, args, opts.timeoutMs);
  };
  return { calls, execFile };
}

function tasklistCsv(rows: Array<{ name: string; pid: string; memKb: number }>): string {
  return rows.map((r) => `"${r.name}","${r.pid}","Console","1","${r.memKb.toLocaleString("en-US")} K"`).join("\r\n");
}

function toolDefProps(runner: ReturnType<typeof createComputerQueryToolRunner>): {
  name: string;
  props: Record<string, { enum?: string[] }>;
} {
  const fn = (runner.tools[0] as { function: { name: string; parameters: { properties: Record<string, { enum?: string[] }> } } })
    .function;
  return { name: fn.name, props: fn.parameters.properties };
}

test("query_computer：工具定义只读，动作与 host 枚举正确", () => {
  const runner = createComputerQueryToolRunner({ execFile: makeExec(() => ({ stdout: "", stderr: "" })).execFile });
  const { name, props } = toolDefProps(runner);
  assert.equal(name, COMPUTER_QUERY_TOOL_NAME);
  assert.deepEqual(props["action"]?.enum, ["status", "bluetooth", "lan", "processes", "dir", "window", "clipboard", "search", "power", "windows"]);
  assert.deepEqual(props["host"]?.enum, ["local", "pc2"]);
  const json = JSON.stringify(runner.tools);
  assert.ok(!json.includes("exec"), "工具定义里不能带任意命令动作");
  assert.ok(!json.includes("write"), "工具定义只读");
});

test("本机 status：主机/系统/内存/磁盘/端口/进程/蓝牙齐全，≤1500 字、≤15 行，长串脱敏", async () => {
  const { execFile } = makeExec((file) => {
    if (file === "powershell") {
      return {
        stdout: JSON.stringify({
          ok: true,
          service: "Running",
          radios: ["Generic Bluetooth Radio"],
          paired: ["AirPods Pro", `dev-${LONG_SECRET}`],
        }),
        stderr: "",
      };
    }
    if (file === "tasklist") {
      return {
        stdout: tasklistCsv([
          { name: "node.exe", pid: "100", memKb: 120000 },
          { name: "explorer.exe", pid: "200", memKb: 50000 },
        ]),
        stderr: "",
      };
    }
    return { stdout: "", stderr: "" };
  });
  const runner = createComputerQueryToolRunner({
    execFile,
    probePort: async (p) => p === 8799 || p === 18789 || p === 8178,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const out = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "status" }));
  assert.ok(!out.startsWith("电脑查询失败"), out);
  assert.ok(out.includes("本机电脑状态（"), out);
  assert.match(out, /系统：Windows /);
  assert.ok(out.includes("内存：已用"), out);
  assert.ok(out.includes("磁盘："), out);
  assert.ok(out.includes("IPv4："), out);
  assert.ok(out.includes("8799 开") && out.includes("18789 开") && out.includes("8178 开"), out);
  assert.ok(out.includes("18801 关"), out);
  assert.ok(out.includes("node.exe 有") && out.includes("explorer.exe 有") && out.includes("python.exe 无"), out);
  assert.ok(out.includes("蓝牙：服务 Running；适配器 1 个；已配对 2 个"), out);
  assert.ok(!out.includes(LONG_SECRET), "长串要脱敏");
  assert.ok(out.length <= COMPUTER_MAX_SUMMARY_CHARS, `摘要 ${out.length} 字超 1500`);
  assert.ok(out.split("\n").length <= COMPUTER_MAX_LIST_LINES, "行数 ≤15");
});

test("本机 status：固定命令超时/失败时优雅降级（部分查不到，不整体失败）", async () => {
  const { execFile } = makeExec((file) => {
    if (file === "powershell") throw Object.assign(new Error("ETIMEDOUT"), { killed: true });
    if (file === "tasklist") throw new Error("tasklist failed");
    return { stdout: "", stderr: "" };
  });
  const runner = createComputerQueryToolRunner({
    execFile,
    probePort: async () => false,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const out = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "status" }));
  assert.ok(out.startsWith("本机电脑状态（"), out);
  assert.ok(out.includes("关键进程：查不到"), out);
  assert.ok(out.includes("蓝牙：查不到"), out);
  assert.ok(out.includes("备注："), out);
});

test("本机蓝牙：已配对设备可 query 过滤；超时折成「电脑查询失败：…」", async () => {
  const { execFile } = makeExec((file) => {
    if (file === "pnputil") {
      return {
        stdout: [
          "Microsoft PnP 工具",
          "",
          "实例 ID:                BTHENUM\\{0000110c}\\7&331aeee&0&90ADF7667281_C00000000",
          "设备描述:         vivo X9s Avrcp 传输",
          "状态:                     已断开连接",
          "",
          "实例 ID:                USB\\VID_0A12&PID_0001\\5&1932DDEF&0&2",
          "设备描述:         Generic Bluetooth Radio",
          "状态:                     已启动",
        ].join("\r\n"),
        stderr: "",
      };
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        service: "Stopped",
        radios: ["Radio A"],
        paired: Array.from({ length: 30 }, (_, i) => `Device-${i}`).concat(["AirPods Pro"]),
      }),
      stderr: "",
    };
  });
  const runner = createComputerQueryToolRunner({ execFile, home: mkdtempSync(join(tmpdir(), "cq-home-")) });
  const filtered = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "bluetooth", query: "airpods" }),
  );
  assert.ok(filtered.includes("已配对设备（1 个"), filtered);
  assert.ok(filtered.includes("- AirPods Pro"), filtered);
  assert.ok(!filtered.includes("Device-0"), filtered);
  assert.ok(filtered.split("\n").length <= COMPUTER_MAX_LIST_LINES, "蓝牙列表 ≤15 行");

  const full = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "bluetooth" }));
  assert.ok(full.includes("已配对设备（31 个"), full);
  assert.ok(full.includes("Generic Bluetooth Radio（已启动）"), "本机适配器由 pnputil 补上");
  assert.ok(!full.includes("vivo X9s"), "服务条目不算适配器");
  assert.ok(full.split("\n").length <= COMPUTER_MAX_LIST_LINES, `列表超过 15 行：${full}`);

  const slow = createComputerQueryToolRunner({
    execFile: async () => {
      throw Object.assign(new Error("ETIMEDOUT"), { killed: true });
    },
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const timeoutOut = await slow.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "bluetooth" }));
  assert.match(timeoutOut, /^电脑查询失败：/);
  assert.ok(timeoutOut.includes("超时"), timeoutOut);
  assert.ok(isToolFailureText(timeoutOut), "失败文本要能被 isToolFailureText 认出");
});

test("本机局域网：网卡 + 邻居表，query 只过滤输出", async () => {
  const arpOut = [
    "",
    "Interface: 172.16.82.250 --- 0xa",
    "  Internet Address      Physical Address      Type",
    "  172.16.82.175         be-2c-c9-1c-87-ff     dynamic",
    "  192.168.1.20          aa-bb-cc-dd-ee-01     dynamic",
  ].join("\r\n");
  const { calls, execFile } = makeExec((file) => {
    assert.equal(file, "arp");
    return { stdout: arpOut, stderr: "" };
  });
  const runner = createComputerQueryToolRunner({ execFile, home: mkdtempSync(join(tmpdir(), "cq-home-")) });
  const all = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "lan" }));
  assert.ok(all.includes("本机局域网："), all);
  assert.ok(all.includes("网卡："), all);
  assert.ok(all.includes("172.16.82.175（be-2c-c9-1c-87-ff，dynamic）"), all);
  assert.ok(all.includes("192.168.1.20"), all);
  assert.ok(all.split("\n").length <= COMPUTER_MAX_LIST_LINES);
  assert.equal(calls[0]?.args.join(" "), "-a", "arp 用固定只读参数");

  const filtered = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "lan", query: "192.168" }),
  );
  assert.ok(filtered.includes("172.16.82.175") === false, "不匹配的邻居不出现");
  assert.ok(filtered.includes("192.168.1.20"), filtered);
  assert.ok(filtered.includes("过滤「192.168」"), filtered);
});

test("本机进程：limit 服务端强制上限 20，输出 ≤15 行，只返回名/PID/内存", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    name: i % 2 === 0 ? `node.exe` : `worker${i}.exe`,
    pid: String(1000 + i),
    memKb: (i + 1) * 1000,
  }));
  const { calls, execFile } = makeExec(() => ({ stdout: tasklistCsv(rows), stderr: "" }));
  let now = 1_000_000;
  const runner = createComputerQueryToolRunner({
    execFile,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
    now: () => now,
  });
  const out = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "processes", limit: 999 }),
  );
  assert.ok(out.includes("匹配 40 个"), out);
  assert.ok(!out.includes("CommandLine") && !out.includes("命令行"), "不返回命令行");
  const itemLines = out.split("\n").filter((l) => l.startsWith("- "));
  assert.ok(itemLines.length <= 14, `进程列表行数 ${itemLines.length}`);
  assert.ok(out.includes("内存 "), out);
  assert.ok(calls[0]?.args.join(" ") === "/FO CSV /NH", "tasklist 参数固定");
  assert.equal(calls[0]?.timeoutMs, 3000, "本地命令超时 3s（冷启动偶尔超 2s）");
  assert.ok(out.includes("worker39.exe"), "按内存降序应出现最大的 worker39");

  // 缓存 5s：同一参数第二次不再 spawn；过了 5s 再 spawn。
  await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "processes", limit: 999 }));
  assert.equal(calls.length, 1, "5s 内命中缓存");
  now += 5001;
  await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "processes", limit: 999 }));
  assert.equal(calls.length, 2, "5s 后重新查询");

  const filtered = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "processes", query: "worker3" }),
  );
  assert.ok(filtered.includes("worker3"), filtered);
  assert.ok(!filtered.includes("node.exe"), "query 过滤掉不匹配进程");
});

test("本机 dir：白名单根内列目录和大小，不读正文；拒绝根外/隐藏/相对路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "cq-dir-"));
  try {
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, "a.txt"), "SECRET_FILE_BODY", "utf8");
    for (let i = 0; i < 20; i += 1) writeFileSync(join(root, `f${String(i).padStart(2, "0")}.txt`), "x", "utf8");
    const { execFile } = makeExec(() => ({ stdout: "", stderr: "" }));
    const runner = createComputerQueryToolRunner({
      execFile,
      roots: [root],
      home: root,
      localCacheTtlMs: 100,
    });
    const out = await runner.run(
      COMPUTER_QUERY_TOOL_NAME,
      JSON.stringify({ host: "local", action: "dir", path: root, limit: 5 }),
    );
    assert.ok(out.includes("本机目录："), out);
    assert.ok(out.includes("- [目录] sub"), out);
    assert.ok(!out.includes(".hidden"), "隐藏目录不列出");
    assert.ok(!out.includes("SECRET_FILE_BODY"), "不读文件正文");
    assert.ok(out.includes("显示 5 项"), out);
    assert.ok(out.split("\n").length <= COMPUTER_MAX_LIST_LINES);

    const fileOut = await runner.run(
      COMPUTER_QUERY_TOOL_NAME,
      JSON.stringify({ host: "local", action: "dir", path: join(root, "a.txt") }),
    );
    assert.ok(fileOut.includes("[文件] a.txt（16 B）"), fileOut);
    assert.ok(!fileOut.includes("SECRET_FILE_BODY"), "单文件也只给大小不读正文");

    for (const badPath of [root, join(root, ".hidden"), "C:\\Windows", "relative\\path", ""]) {
      const args = badPath === "" ? { host: "local", action: "dir" } : { host: "local", action: "dir", path: badPath };
      if (badPath === root && badPath !== "") continue; // root 本身合法，下面单独测
      const bad = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify(args));
      assert.match(bad, /^电脑查询失败：/, `${badPath} 应被拒：${bad}`);
      assert.ok(isToolFailureText(bad), bad);
    }
    const hidden = await runner.run(
      COMPUTER_QUERY_TOOL_NAME,
      JSON.stringify({ host: "local", action: "dir", path: join(root, ".hidden") }),
    );
    assert.ok(hidden.includes("隐藏"), hidden);
    const outside = await runner.run(
      COMPUTER_QUERY_TOOL_NAME,
      JSON.stringify({ host: "local", action: "dir", path: "C:\\Windows" }),
    );
    assert.ok(outside.includes("不在允许的目录"), outside);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("本机 window：返回前台窗口标题/进程/PID，query 不匹配标明，PC2 拒绝", async () => {
  const { calls, execFile } = makeExec((file, args) => {
    assert.equal(file, "powershell");
    assert.ok(args.includes("-Command"), "固定 PowerShell 脚本");
    return {
      stdout: JSON.stringify({ ok: true, pid: "4242", title: "记事本 - 备忘", process: "notepad.exe" }),
      stderr: "",
    };
  });
  const runner = createComputerQueryToolRunner({ execFile, home: mkdtempSync(join(tmpdir(), "cq-home-")) });
  const out = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "window" }));
  assert.ok(out.includes("本机当前窗口："), out);
  assert.ok(out.includes("- 标题：记事本 - 备忘"), out);
  assert.ok(out.includes("- 进程：notepad.exe（PID 4242）"), out);
  const mismatch = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "window", query: "chrome" }),
  );
  assert.ok(mismatch.includes("不匹配过滤「chrome」"), mismatch);
  assert.ok(mismatch.includes("notepad.exe"), "不匹配仍给出实际窗口");
  const pc2 = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "window" }));
  assert.match(pc2, /^电脑查询失败：PC2 只支持/);
  assert.equal(calls.length, 2, "PC2 拒绝不启动命令");
});

test("本机 clipboard：读取文本、脱敏、截断、空剪贴板、坏格式与超时", async () => {
  const text = `看看这个链接 https://example.com/a?token=${LONG_SECRET}`;
  let mode: "text" | "empty" | "long" | "bad" | "timeout" = "text";
  const { execFile } = makeExec((file, args) => {
    assert.equal(file, "powershell");
    assert.ok(args.includes("-Sta"), "剪贴板查询要 -Sta");
    if (mode === "timeout") throw Object.assign(new Error("ETIMEDOUT"), { killed: true });
    if (mode === "bad") return { stdout: "not-a-format", stderr: "" };
    if (mode === "empty") return { stdout: "0|", stderr: "" };
    if (mode === "long") {
      const shown = "字".repeat(1200);
      return { stdout: `5000|${Buffer.from(shown, "utf8").toString("base64")}`, stderr: "" };
    }
    return { stdout: `${text.length}|${Buffer.from(text, "utf8").toString("base64")}`, stderr: "" };
  });
  const runner = createComputerQueryToolRunner({
    execFile,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
    localCacheTtlMs: 0,
  });
  const run = () => runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "clipboard" }));
  const got = await run();
  assert.ok(got.startsWith("本机剪贴板文本（共 "), got);
  assert.ok(got.includes("https://example.com/a"), got);
  assert.ok(!got.includes(LONG_SECRET), "长串要脱敏");
  mode = "empty";
  assert.ok((await run()).includes("空（没有可读文本）"));
  mode = "long";
  const long = await run();
  assert.ok(long.includes("共 5000 字，只显示前 1200 字"), long);
  assert.ok(long.length <= COMPUTER_MAX_SUMMARY_CHARS, `超 1500 字：${long.length}`);
  mode = "bad";
  assert.match(await run(), /^电脑查询失败：剪贴板结果读不懂/);
  mode = "timeout";
  assert.match(await run(), /^电脑查询失败：本机剪贴板查询超时/);
});

test("本机 search：按文件名在白名单根内查找，跳过隐藏/node_modules，query 必填，limit 生效", async () => {
  const root = mkdtempSync(join(tmpdir(), "cq-search-"));
  try {
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, ".hidden"));
    mkdirSync(join(root, "node_modules"));
    writeFileSync(join(root, "项目报告.pdf"), "x", "utf8");
    writeFileSync(join(root, "sub", "报告附件.docx"), "xx", "utf8");
    writeFileSync(join(root, "sub", "other.txt"), "x", "utf8");
    writeFileSync(join(root, ".hidden", "报告隐藏.txt"), "x", "utf8");
    writeFileSync(join(root, ".secret-report.txt"), "x", "utf8");
    writeFileSync(join(root, "node_modules", "报告依赖.txt"), "x", "utf8");
    const { execFile } = makeExec(() => ({ stdout: "", stderr: "" }));
    const runner = createComputerQueryToolRunner({ execFile, roots: [root], home: root });
    const run = (args: Record<string, unknown>) =>
      runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "search", ...args }));

    const out = await run({ query: "报告", path: root });
    assert.ok(out.includes("本机文件搜索：关键词「报告」"), out);
    assert.ok(out.includes("命中 2 项"), out);
    assert.ok(out.includes("[文件] 项目报告.pdf"), out);
    assert.ok(out.includes("[文件] 报告附件.docx"), out);
    assert.ok(!out.includes("隐藏"), "隐藏目录/文件不搜");
    assert.ok(!out.includes("报告依赖"), "node_modules 跳过");
    assert.ok(!out.includes("other.txt"), "不匹配不出现");
    assert.ok(out.split("\n").length <= COMPUTER_MAX_LIST_LINES);

    const limited = await run({ query: "报告", path: root, limit: 1 });
    assert.ok(limited.includes("命中 2 项，显示 1 项"), limited);
    const scoped = await run({ query: "附件", path: join(root, "sub") });
    assert.ok(scoped.includes("报告附件.docx"), scoped);
    assert.ok(!scoped.includes("项目报告.pdf"), scoped);

    assert.match(await run({}), /^电脑查询失败：search 需要 query/);
    const hidden = await run({ query: "x", path: join(root, ".hidden") });
    assert.match(hidden, /^电脑查询失败：/);
    assert.ok(hidden.includes("隐藏"), hidden);
    const pc2 = await runner.run(
      COMPUTER_QUERY_TOOL_NAME,
      JSON.stringify({ host: "pc2", action: "search", query: "x" }),
    );
    assert.match(pc2, /^电脑查询失败：PC2 只支持/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PC2：用固定 ssh 参数调探针，解析 status/bluetooth/lan，缓存 15s 并单飞", async () => {
  let bluetoothHits = 0;
  const { calls, execFile } = makeExec(async (file, args) => {
    assert.equal(file, "ssh");
    const action = args[args.length - 1];
    if (action === "status") {
      return {
        stdout: JSON.stringify({
          ok: true,
          action: "status",
          host: "PC2-HOME",
          os: "Microsoft Windows 10 Pro 10.0.19045",
          uptime_sec: 100000,
          mem_total_mb: 16384,
          mem_free_mb: 6000,
          disks: [{ drive: "C:", total_gb: 200, free_gb: 50.5 }],
          ipv4: ["Ethernet 192.168.1.9"],
          open_ports: [8799, 18789, 9999],
          processes_present: ["node.exe", "explorer.exe"],
          bluetooth: { service: "Running", radios: ["Radio A"], paired: ["PC2-Phone", "AirPods Pro"] },
        }),
        stderr: "",
      };
    }
    if (action === "bluetooth") {
      bluetoothHits += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        stdout: JSON.stringify({
          ok: true,
          action: "bluetooth",
          service: "Running",
          radios: ["Radio A"],
          paired: ["PC2-Phone", "AirPods Pro"],
        }),
        stderr: "",
      };
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        action: "lan",
        interfaces: [{ name: "Ethernet", ipv4: "192.168.1.9", netmask: "255.255.255.0" }],
        neighbors: [
          { ip: "192.168.1.20", mac: "AA-BB-CC-DD-EE-01", state: "Reachable" },
          { ip: "192.168.1.21", mac: "aa-bb-cc-dd-ee-02", state: "Stale" },
        ],
      }),
      stderr: "",
    };
  });
  let now = 5_000_000;
  const runner = createComputerQueryToolRunner({
    execFile,
    sshBinary: "ssh",
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
    now: () => now,
  });

  const status = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.ok(status.includes("PC2电脑状态（PC2-HOME）："), status);
  assert.ok(status.includes("8799 开") && status.includes("18789 开") && status.includes("18801 关"), status);
  assert.ok(status.includes("node.exe 有") && status.includes("python.exe 无"), status);
  assert.ok(status.includes("已配对 2 个"), status);
  const sshArgs = calls[0]!.args;
  assert.ok(sshArgs.includes("-F"), sshArgs.join(" "));
  assert.ok(sshArgs.includes("BatchMode=yes"), sshArgs.join(" "));
  assert.ok(sshArgs.includes("ConnectTimeout=5"), sshArgs.join(" "));
  assert.ok(sshArgs.includes("pc2"), sshArgs.join(" "));
  assert.ok(sshArgs.includes("C:\\ProgramData\\alldot\\limb-probe.ps1"), sshArgs.join(" "));
  assert.equal(sshArgs[sshArgs.length - 1], "status");
  assert.equal(calls[0]?.timeoutMs, 9000, "PC2 连接+探针总超时 ≤9s");

  const bt = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "pc2", action: "bluetooth", query: "airpods" }),
  );
  assert.ok(bt.includes("PC2蓝牙："), bt);
  assert.ok(bt.includes("AirPods Pro") && !bt.includes("PC2-Phone"), bt);
  assert.equal(bluetoothHits, 1);

  const lan = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "pc2", action: "lan", query: "Reachable" }),
  );
  assert.ok(lan.includes("PC2局域网："), lan);
  assert.ok(lan.includes("192.168.1.9/255.255.255.0"), lan);
  assert.ok(lan.includes("192.168.1.20") && !lan.includes("192.168.1.21"), lan);

  // 缓存 15s：同一 action 两次调用只起一次 ssh（上面 status 已缓存）。
  const sshBefore = calls.length;
  await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.equal(calls.length, sshBefore, "15s 内命中 PC2 缓存");
  now += 14_999;
  await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.equal(calls.length, sshBefore, "14.999s 仍在缓存内");
  now += 2;
  await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.equal(calls.length, sshBefore + 1, "超过 15s 重新探");

  // 单飞：并发两次 bluetooth（新 runner，避免缓存）只起一次 ssh。
  const flyExec = makeExec(async (file, args) => {
    await new Promise((r) => setTimeout(r, 20));
    return {
      stdout: JSON.stringify({ ok: true, action: "bluetooth", service: "Running", radios: [], paired: ["X"] }),
      stderr: "",
    };
  });
  const flyRunner = createComputerQueryToolRunner({
    execFile: flyExec.execFile,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const [a, b] = await Promise.all([
    flyRunner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "bluetooth" })),
    flyRunner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "bluetooth" })),
  ]);
  assert.ok(a.includes("PC2蓝牙") && b.includes("PC2蓝牙"));
  assert.equal(flyExec.calls.length, 1, "同一轮并发只起一次 ssh");
});

test("PC2 不通/探针报错/坏 JSON：固定失败文案，脱敏且单行", async () => {
  const unreachable = createComputerQueryToolRunner({
    execFile: async () => {
      throw Object.assign(new Error("ssh exit 255"), { stderr: "ssh: connect to host 127.0.0.1 port 2202: Connection refused" });
    },
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const down = await unreachable.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.equal(down, "电脑查询失败：PC2 隧道不通或电脑没开机。");
  assert.ok(isToolFailureText(down), "失败文案匹配 isToolFailureText");

  const probeErr = createComputerQueryToolRunner({
    execFile: async () => ({
      stdout: JSON.stringify({ ok: false, error: `boom token=${LONG_SECRET}` }),
      stderr: "",
    }),
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const boom = await probeErr.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "lan" }));
  assert.match(boom, /^电脑查询失败：PC2 探针报错：/);
  assert.ok(!boom.includes(LONG_SECRET), "探针错误里的长串要脱敏");
  assert.equal(boom.split("\n").length, 1, "stderr/错误只留一行摘要");

  const badJson = createComputerQueryToolRunner({
    execFile: async () => ({ stdout: "not json at all", stderr: "" }),
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
  });
  const broken = await badJson.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "status" }));
  assert.ok(broken.includes("读不懂"), broken);
});

test("参数校验：坏 JSON/未知 host/未知动作/PC2 不支持 processes 和 dir 均折成失败文本", async () => {
  const { calls, execFile } = makeExec(() => ({ stdout: "{}", stderr: "" }));
  const runner = createComputerQueryToolRunner({ execFile, home: mkdtempSync(join(tmpdir(), "cq-home-")) });
  const run = (raw: string) => runner.run(COMPUTER_QUERY_TOOL_NAME, raw);
  assert.match(await run("not-json"), /^电脑查询失败：/);
  assert.match(await run(JSON.stringify({ host: "mac", action: "status" })), /^电脑查询失败：/);
  assert.match(await run(JSON.stringify({ host: "local", action: "send" })), /^电脑查询失败：query_computer 只读/);
  assert.match(await run(JSON.stringify({ host: "pc2", action: "processes" })), /^电脑查询失败：PC2 只支持/);
  assert.match(await run(JSON.stringify({ host: "pc2", action: "dir", path: "C:\\" })), /^电脑查询失败：PC2 只支持/);
  assert.equal(calls.length, 0, "被拒的请求不该起 ssh/命令");
  assert.match(await runner.run("query_other", "{}"), /^没有这个工具：query_other/);
});

test("输出截断：超长列表被限制在 1500 字 / 15 行内", async () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    name: `very-long-process-name-${i}-${"x".repeat(180)}.exe`,
    pid: String(i),
    memKb: i,
  }));
  const { execFile } = makeExec(() => ({ stdout: tasklistCsv(rows), stderr: "" }));
  const runner = createComputerQueryToolRunner({ execFile, home: mkdtempSync(join(tmpdir(), "cq-home-")) });
  const out = await runner.run(
    COMPUTER_QUERY_TOOL_NAME,
    JSON.stringify({ host: "local", action: "processes", limit: 20 }),
  );
  assert.ok(out.length <= COMPUTER_MAX_SUMMARY_CHARS, `超 1500 字：${out.length}`);
  assert.ok(out.split("\n").length <= COMPUTER_MAX_LIST_LINES, "超 15 行");
});

test("本机 power：电池百分比/接电源/空闲/开机时长，无电池台式机，PC2 拒绝", async () => {
  let present = true;
  const { calls, execFile } = makeExec((file, args) => {
    assert.equal(file, "powershell");
    const script = String(args[args.length - 1] ?? "");
    assert.ok(script.includes("Win32_Battery"), "固定 PowerShell 电源脚本");
    return {
      stdout: JSON.stringify(
        present
          ? { ok: true, idle_sec: 600, uptime_sec: 90000, battery: true, battery_pct: 85, on_ac: true }
          : { ok: true, idle_sec: 12, uptime_sec: 3600, battery: false, battery_pct: null, on_ac: null },
      ),
      stderr: "",
    };
  });
  const runner = createComputerQueryToolRunner({
    execFile,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
    localCacheTtlMs: 0,
  });
  const run = () => runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "power" }));
  const withBat = await run();
  assert.ok(withBat.includes("本机电源与空闲："), withBat);
  assert.ok(withBat.includes("- 电源：电池 85%（已接电源）"), withBat);
  assert.ok(withBat.includes("- 空闲：10 分钟"), withBat);
  assert.ok(withBat.includes("- 开机：运行 1 天 1 小时"), withBat);
  present = false;
  const noBat = await run();
  assert.ok(noBat.includes("- 电源：未检测到电池"), noBat);
  assert.ok(noBat.includes("- 空闲：不足 1 分钟（刚刚有操作）"), noBat);
  const pc2 = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "power" }));
  assert.match(pc2, /^电脑查询失败：PC2 只支持/);
  assert.equal(calls.length, 2, "PC2 拒绝不启动命令");
});

test("本机 windows：列出可见窗口、query 过滤、limit、坏结果与 PC2 拒绝", async () => {
  const windows = [
    { pid: "4242", title: "记事本 - 备忘", process: "notepad.exe" },
    { pid: "5151", title: "Chrome - 文档", process: "chrome.exe" },
    { pid: "6262", title: "另一个 Chrome 窗口", process: "chrome.exe" },
    { pid: "7373", title: "命令提示符", process: "cmd.exe" },
  ];
  let mode: "ok" | "bad" | "empty" = "ok";
  const { calls, execFile } = makeExec((file, args) => {
    assert.equal(file, "powershell");
    assert.ok(String(args[args.length - 1] ?? "").includes("EnumWindows"), "固定 PowerShell 窗口枚举脚本");
    if (mode === "bad") return { stdout: "not-json", stderr: "" };
    if (mode === "empty") return { stdout: "[]", stderr: "" };
    return { stdout: JSON.stringify(windows), stderr: "" };
  });
  const runner = createComputerQueryToolRunner({
    execFile,
    home: mkdtempSync(join(tmpdir(), "cq-home-")),
    localCacheTtlMs: 0,
  });
  const run = (args: Record<string, unknown>) =>
    runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "windows", ...args }));
  const all = await run({});
  assert.ok(all.includes("本机可见窗口（共 4 个）："), all);
  assert.ok(all.includes("- 记事本 - 备忘 [notepad.exe]（PID 4242）"), all);
  const filtered = await run({ query: "chrome" });
  assert.ok(filtered.includes("匹配「chrome」2 个，共 4 个"), filtered);
  assert.ok(filtered.includes("Chrome - 文档") && filtered.includes("另一个 Chrome 窗口"), filtered);
  assert.ok(!filtered.includes("命令提示符"), filtered);
  const limited = await run({ query: "chrome", limit: 1 });
  assert.ok(limited.includes("还有 1 个"), limited);
  const none = await run({ query: "edge" });
  assert.ok(none.includes("没有匹配「edge」的窗口（共 4 个）"), none);
  mode = "empty";
  assert.ok((await run({})).includes("没找到带标题的可见窗口"), "空列表");
  mode = "bad";
  assert.match(await run({}), /^电脑查询失败：窗口列表结果读不懂/);
  const pc2 = await runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "pc2", action: "windows" }));
  assert.match(pc2, /^电脑查询失败：PC2 只支持/);
  assert.equal(calls.length, 6, "PC2 拒绝不启动命令");
});

test("本机 search content=true：搜文本文件内容、跳过隐藏/node_modules/二进制、limit 与无匹配", async () => {
  const root = mkdtempSync(join(tmpdir(), "cq-content-"));
  try {
    mkdirSync(join(root, "sub"));
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, ".hidden"));
    writeFileSync(join(root, "账单.txt"), "第一行\n这里有 发票 号码 123\n", "utf8");
    writeFileSync(join(root, "sub", "note.md"), "备注：发票还没开", "utf8");
    writeFileSync(join(root, "other.bin"), "发票", "utf8");
    writeFileSync(join(root, "node_modules", "skip.txt"), "发票", "utf8");
    writeFileSync(join(root, ".hidden", "skip.txt"), "发票", "utf8");
    writeFileSync(join(root, "发票清单.txt"), "空的", "utf8");
    const runner = createComputerQueryToolRunner({
      execFile: async () => ({ stdout: "", stderr: "" }),
      home: mkdtempSync(join(tmpdir(), "cq-home-")),
      roots: [root],
    });
    const run = (args: Record<string, unknown>) =>
      runner.run(COMPUTER_QUERY_TOOL_NAME, JSON.stringify({ host: "local", action: "search", query: "发票", path: root, ...args }));
    const all = await run({ content: true });
    assert.ok(all.includes("本机文件内容搜索：关键词「发票」"), all);
    assert.ok(all.includes("命中 2 个文件"), all);
    assert.ok(all.includes("[文件] 账单.txt:2 「这里有 发票 号码 123」"), all);
    assert.ok(all.includes("[文件] note.md:1 「备注：发票还没开」"), all);
    assert.ok(!all.includes("other.bin") && !all.includes("node_modules") && !all.includes(".hidden"), all);
    const limited = await run({ content: true, limit: 1 });
    assert.ok(limited.includes("命中 2 个文件，显示 1 处"), limited);
    const none = await run({ content: true, query: "根本不存在的词" });
    assert.ok(none.includes("没有匹配的文件内容"), none);
    const byName = await run({ query: "发票清单", content: false });
    assert.ok(byName.includes("本机文件搜索：关键词「发票清单」"), byName);
    assert.ok(byName.includes("发票清单.txt"), byName);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
