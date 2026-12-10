// email.py 的验收：本地假 IMAP/SMTP socket + 真实 python helper，不连外网、不真发信。
// run-tests.mjs 会把 HOME/USERPROFILE 指到临时目录，这里再显式给子进程一份临时
// HOME/config，确保永远读不到真凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "email.py");
const CRLF = "\r\n";
const WELCOME = `* OK [CAPABILITY IMAP4rev1] fake imap ready${CRLF}`;

// 三封邮件：1 已读、2 未读、3 未读但 RFC822 头里伪造了 Flags: \Seen。
// 第 3 封专门钉住「seen 只能来自 FETCH FLAGS，不能来自 RFC822 头」这个 bug。
// bodystructure 是假服务器给 list 的 BODYSTRUCTURE；默认都是纯文本无附件。
const PLAIN_STRUCTURE = '("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 10 1)';

function defaultMessages() {
  return [
    {
      uid: 1,
      flags: ["\\Seen"],
      bodystructure: PLAIN_STRUCTURE,
      raw: [
        "Subject: 已读邮件",
        "From: Alice <alice@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 10:00:00 +0800",
        "Message-ID: <mid-1@example.com>",
        "In-Reply-To: <parent-1@example.com>",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "这是已读邮件正文。",
      ].join(CRLF),
    },
    {
      uid: 2,
      flags: [],
      bodystructure: PLAIN_STRUCTURE,
      raw: [
        "Subject: 未读邮件",
        "From: Bob <bob@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 11:00:00 +0800",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "这是未读邮件正文。",
      ].join(CRLF),
    },
    {
      uid: 3,
      flags: [],
      bodystructure: PLAIN_STRUCTURE,
      raw: [
        "Subject: 伪造头邮件",
        "From: Eve <eve@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 12:00:00 +0800",
        "Flags: \\Seen",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "头里写着 \\Seen，但服务器说未读。",
      ].join(CRLF),
    },
  ];
}

// 带附件的邮件：一封 multipart/mixed 有两个附件，一封纯文本无附件。
// 附件内容只有极短 base64，仅用来核对 metadata；helper 不许额外 FETCH 正文以外的内容。
const MIXED_STRUCTURE = '("mixed" ("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 10 1) ("application" "pdf" ("name" "report.pdf") NIL NIL "base64" 100) "mixed")';

function messagesWithAttachments() {
  return [
    {
      uid: 1,
      flags: [],
      bodystructure: MIXED_STRUCTURE,
      raw: [
        "Subject: 带附件",
        "From: Carol <carol@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 13:00:00 +0800",
        'Content-Type: multipart/mixed; boundary="BOUND"',
        "",
        "--BOUND",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "正文带附件。",
        "--BOUND",
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0xLjQK",
        "--BOUND",
        'Content-Type: text/csv; name="data.csv"',
        'Content-Disposition: attachment; filename="data.csv"',
        "Content-Transfer-Encoding: base64",
        "",
        "YQ==",
        "--BOUND--",
      ].join(CRLF),
    },
    {
      uid: 2,
      flags: [],
      bodystructure: PLAIN_STRUCTURE,
      raw: [
        "Subject: 无附件",
        "From: Dan <dan@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 14:00:00 +0800",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "这封没有附件。",
      ].join(CRLF),
    },
  ];
}

// 极简 IMAP4rev1 服务器：只实现 helper 用到的 CAPABILITY/LOGIN/SELECT/
// EXAMINE/SEARCH/FETCH/CLOSE/LOGOUT。FETCH 的信封和 literal 完全按 imaplib
// 期望的格式回（见 Python 3.11 Lib/imaplib.py 的 _get_response）。
// list 的 FETCH 请求头和 BODYSTRUCTURE；read/回退路径取完整正文（BODY.PEEK[]/RFC822）。
class FakeImap {
  constructor(messages = defaultMessages()) {
    this.messages = messages;
    this.events = [];
    this.server = createServer((sock) => this._onConnection(sock));
    this.connections = new Set();
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve(this.server.address().port);
      });
    });
  }

  close() {
    for (const sock of this.connections) sock.destroy();
    return new Promise((resolve) => this.server.close(resolve));
  }

  _onConnection(sock) {
    this.connections.add(sock);
    sock.setEncoding("latin1"); // 按字节数切 literal，避免 UTF-8 多字节串位
    sock.write(WELCOME);
    let buf = "";
    let closed = false;

    const reply = (text) => sock.write(text + CRLF);

    const finishFetch = (msg, spec, tag) => {
      const lit = Buffer.from(msg.raw, "utf8");
      const envelope = `* 1 FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(" ")})`;
      const wantsFlags = /(?:^|\(|\s)FLAGS(?:\s|\)|$)/i.test(spec);
      const wantsBody = /BODY\.PEEK\[\]|RFC822/i.test(spec);
      const wantsHeaders = /HEADER\.FIELDS/i.test(spec);
      if (wantsFlags && !wantsBody && !wantsHeaders) {
        reply(`${envelope})`);
        reply(`${tag} OK FETCH done`);
        return;
      }
      if (wantsHeaders && !wantsBody) {
        // list：只回请求的那几个头 + BODYSTRUCTURE（不回正文）。
        const headerText = msg.raw.split(CRLF + CRLF)[0] + CRLF + CRLF;
        const headerLit = Buffer.from(headerText, "utf8");
        reply(`${envelope} BODY[HEADER.FIELDS (SUBJECT FROM TO DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] {${headerLit.length}}`);
        sock.write(headerLit);
        const structure = msg.bodystructure
          ? ` BODYSTRUCTURE ${msg.bodystructure}`
          : ""; // 没给 bodystructure 的邮件故意不回，触发 helper 的回退路径。
        reply(`${structure})`);
        reply(`${tag} OK FETCH done`);
        this.events.push({ type: "fetchHeaders", uid: msg.uid, structure: Boolean(msg.bodystructure) });
        return;
      }
      // 信封行带 literal 长度；imaplib 读完 literal 再读 trailer 行。
      // reply() 自带 CRLF，别在字符串里再拼一个，否则会多出空行混进 literal。
      reply(`${envelope} BODY[] {${lit.length}}`);
      sock.write(lit);
      reply(`)`);
      reply(`${tag} OK FETCH done`);
      this.events.push({ type: "fetchBody", uid: msg.uid, spec });
      // read 用 RFC822（非 PEEK）：服务器据此把该邮件标记为已读。
      if (/RFC822/i.test(spec)) {
        this.events.push({ type: "markRead", uid: msg.uid });
        if (!msg.flags.includes("\\Seen")) msg.flags.push("\\Seen");
      }
    };

    sock.on("data", (chunk) => {
      if (closed) return;
      buf += chunk;
      while (buf.includes(CRLF)) {
        const idx = buf.indexOf(CRLF);
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + CRLF.length);
        const space = line.indexOf(" ");
        if (space < 0) continue;
        const tag = line.slice(0, space);
        const rest = line.slice(space + 1);
        const upper = rest.toUpperCase();
        this.events.push({ type: "command", line: rest });

        if (upper.startsWith("CAPABILITY")) {
          reply("* CAPABILITY IMAP4rev1");
          reply(`${tag} OK CAPABILITY done`);
        } else if (upper.startsWith("LOGIN")) {
          reply(`${tag} OK LOGIN done`);
        } else if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
          reply("* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)");
          reply(`* ${this.messages.length} EXISTS`);
          reply("* 0 RECENT");
          reply(`${tag} OK [READ-WRITE] SELECT done`);
        } else if (upper.startsWith("SEARCH")) {
          // 支持 ALL / UNSEEN，以及和它们组合的 SINCE/BEFORE（按邮件 Date 头过滤）。
          const hasSince = upper.includes("SINCE ");
          const hasBefore = upper.includes("BEFORE ");
          const since = hasSince ? /SINCE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/.exec(rest)?.[1] : undefined;
          const before = hasBefore ? /BEFORE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/.exec(rest)?.[1] : undefined;
          const parseImapDate = (s) => {
            const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s ?? "");
            if (!m) return undefined;
            const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
            const idx = months.indexOf(m[2][0].toUpperCase() + m[2].slice(1).toLowerCase());
            return idx < 0 ? undefined : Date.UTC(Number(m[3]), idx, Number(m[1]));
          };
          const sinceMs = parseImapDate(since);
          const beforeMs = parseImapDate(before);
          const criterion = upper.includes("UNSEEN") ? "UNSEEN" : "ALL";
          const uidSet = this.messages
            .filter((m) => criterion === "ALL" || !m.flags.includes("\\Seen"))
            .filter((m) => {
              if (sinceMs === undefined && beforeMs === undefined) return true;
              const t = Date.parse(/^Date:\s*(.+)$/im.exec(m.raw)?.[1] ?? "");
              if (!Number.isFinite(t)) return true;
              return (sinceMs === undefined || t >= sinceMs) && (beforeMs === undefined || t < beforeMs);
            })
            .map((m) => m.uid);
          // 记录条件，供测试断言 SEARCH 命令里出现 SINCE/BEFORE。
          this.events.push({ type: "searchCriteria", line: rest });
          reply(`* SEARCH ${uidSet.join(" ")}`);
          reply(`${tag} OK SEARCH done`);
        } else if (upper.startsWith("FETCH ")) {
          const m = /^FETCH\s+(\d+)\s+(.+)$/i.exec(rest);
          if (!m) {
            reply(`${tag} BAD FETCH syntax`);
            continue;
          }
          const msg = this.messages.find((x) => x.uid === Number(m[1]));
          if (!msg) {
            reply(`${tag} OK FETCH done`);
            continue;
          }
          finishFetch(msg, m[2], tag);
        } else if (upper.startsWith("CLOSE")) {
          reply(`${tag} OK CLOSE done`);
        } else if (upper.startsWith("LOGOUT")) {
          reply("* BYE logging out");
          reply(`${tag} OK LOGOUT done`);
          closed = true;
          sock.end();
        }
      }
    });

    sock.on("error", () => {});
    sock.on("close", () => this.connections.delete(sock));
  }
}

// 极简 SMTP 服务器：接 EHLO/MAIL/RCPT/DATA/QUIT，记录收到的数据，不向外转发。
class FakeSmtp {
  constructor() {
    this.events = [];
    this.server = createServer((sock) => this._onConnection(sock));
    this.connections = new Set();
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve(this.server.address().port);
      });
    });
  }

  close() {
    for (const sock of this.connections) sock.destroy();
    return new Promise((resolve) => this.server.close(resolve));
  }

  _onConnection(sock) {
    this.connections.add(sock);
    sock.setEncoding("latin1");
    sock.write(`220 fake smtp ready${CRLF}`);
    let buf = "";
    let inData = false;
    let dataLines = [];

    const reply = (text) => sock.write(text + CRLF);

    sock.on("data", (chunk) => {
      buf += chunk;
      while (buf.includes(CRLF)) {
        const idx = buf.indexOf(CRLF);
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + CRLF.length);
        if (inData) {
          if (line === ".") {
            inData = false;
            this.events.push({ type: "DATA", data: dataLines.join("\r\n") });
            dataLines = [];
            reply("250 queued");
          } else {
            dataLines.push(line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        this.events.push({ type: "command", line });
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          reply("250-fake");
          reply("250 AUTH PLAIN LOGIN");
        } else if (upper.startsWith("AUTH")) {
          reply("235 authenticated");
        } else if (upper.startsWith("MAIL FROM:")) {
          reply("250 ok");
        } else if (upper.startsWith("RCPT TO:")) {
          reply("250 ok");
        } else if (upper.startsWith("DATA")) {
          inData = true;
          dataLines = [];
          reply("354 send data");
        } else if (upper.startsWith("QUIT")) {
          reply("221 bye");
          sock.end();
        } else {
          reply("250 ok");
        }
      }
    });

    sock.on("error", () => {});
    sock.on("close", () => this.connections.delete(sock));
  }
}

async function withHarness(fn, messages = defaultMessages()) {
  const tmp = mkdtempSync(join(tmpdir(), "dot-email-test-"));
  const home = join(tmp, "home");
  mkdirSync(home, { recursive: true });
  // build/tools 下有 __pycache__/email.cpython-311.pyc，会盖掉 Python 标准库的
  // email 包；把 helper 复制到干净目录并用 -I 隔离运行，避免这个环境陷阱。
  const helperCopy = join(tmp, "email-helper.py");
  copyFileSync(HELPER, helperCopy);
  let imap;
  let smtp;
  try {
    imap = new FakeImap(messages);
    smtp = new FakeSmtp();
    const [imapPort, smtpPort] = await Promise.all([imap.listen(), smtp.listen()]);
    const config = join(tmp, "email.json");
    // 密码是假值，只存在于临时目录；测试结束后整个目录会被删除。
    const cfgObj = {
      imap: {
        host: "127.0.0.1", port: imapPort, ssl: false,
        user: "test@example.com", password: "fake-password",
        folder: "INBOX", timeout: 5,
      },
      smtp: {
        host: "127.0.0.1", port: smtpPort, ssl: false,
        user: "test@example.com", password: "fake-password",
        from: "me@example.com", allow_recipients: ["friend@example.com"],
      },
    };
    writeFileSync(config, JSON.stringify(cfgObj), { mode: 0o600 });
    await fn({ config, configObj: cfgObj, home, helperCopy, imap, imapPort, smtp, smtpPort, tmp });
  } finally {
    if (imap) await imap.close();
    if (smtp) await smtp.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 异步跑真实 python helper。用 spawn 而非 spawnSync：spawnSync 会阻塞 Node
// 事件循环，同进程内的假 IMAP/SMTP server 就没法 accept 连接。
// -I/-X utf8 隔离环境并固定 UTF-8 输出；HOME/USERPROFILE 指临时目录。
function runHelper(helper, config, home, ...args) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", ["-I", "-X", "utf8", "-u", helper, "--config", config, ...args], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PYTHONPATH: "",
        // 登录间隔是给亿邮防限流的；假 IMAP 不限流，测试里关掉免得每次登录白等 3 秒。
        ALLDOT_EMAIL_MIN_LOGIN_GAP: "0",
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`helper 超时；stdout=${stdout}; stderr=${stderr}`));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`helper 退出码 ${code}；stderr=${stderr}`));
        return;
      }
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length !== 1) {
        reject(new Error(`helper 应只输出一行 JSON：${stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(lines[0]));
      } catch (err) {
        reject(new Error(`helper 输出不是合法 JSON：${stdout}；${err.message}`));
      }
    });
  });
}

// 直接加载 helper 模块，检查 list 路径只读头、不解码附件 payload。
function runPythonCheck(helper, script) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", ["-I", "-X", "utf8", "-c", script, helper], {
      env: { ...process.env, PYTHONPATH: "" },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`python check 超时：${stderr}`)); }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`python check 失败（${code}）：${stderr}`));
      else resolve(stdout.trim());
    });
  });
}

test("list：seen 来自 FETCH FLAGS，RFC822 头里的 Flags 不算数；只取头不标已读", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, JSON.stringify({ out, events: imap.events }));
    assert.equal(out.action, "list");
    assert.equal(out.count, 3, JSON.stringify({ out, events: imap.events }));
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid[1].seen, true, "服务器标了 \\Seen 的才是已读");
    assert.equal(byUid[2].seen, false, "没标 \\Seen 的是未读");
    assert.equal(byUid[3].seen, false, "头里伪造的 Flags: \\Seen 不能当真");
    assert.equal(byUid[1].subject, "已读邮件");
    assert.equal(byUid[2].from[0], "bob@example.com");
    assert.equal(byUid[3].subject, "伪造头邮件");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0, "list 绝不能标已读");
    assert.ok(
      imap.events.some((e) => e.type === "command" && /FETCH \d+ \(BODY\.PEEK\[HEADER\.FIELDS /i.test(e.line)),
      "list 必须用 BODY.PEEK[HEADER.FIELDS ...] 只取头",
    );
    assert.equal(
      imap.events.some((e) => e.type === "command" && /FETCH \d+ \(BODY\.PEEK\[\]\)/.test(e.line)),
      false,
      "BODYSTRUCTURE 可用时不能下载完整正文",
    );
  });
});

test("多账号：默认账号、简称匹配、账号列表都不碰密码", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, imap }) => {
    const multi = {
      default: "me@example.com",
      accounts: {
        "me@example.com": {
          provider: "163",
          label: "163 邮箱",
          imap: { ...configObj.imap, user: "me@example.com" },
          smtp: { ...configObj.smtp, user: "me@example.com", from: "me@example.com" },
        },
        "work@example.com": {
          provider: "gmail",
          label: "Gmail",
          imap: { ...configObj.imap, user: "work@example.com" },
          smtp: { ...configObj.smtp, user: "work@example.com", from: "work@example.com" },
        },
      },
    };
    writeFileSync(config, JSON.stringify(multi), { mode: 0o600 });

    const accounts = await runHelper(helperCopy, config, home, "accounts");
    assert.equal(accounts.ok, true, accounts.message);
    assert.equal(accounts.action, "accounts");
    assert.equal(accounts.count, 2);
    assert.deepEqual(
      accounts.accounts.map((a) => [a.id, a.label, a.default]),
      [
        ["me@example.com", "163 邮箱", true],
        ["work@example.com", "Gmail", false],
      ],
    );
    assert.equal(JSON.stringify(accounts).includes("fake-password"), false, "账号列表不能带密码");

    const defaultList = await runHelper(helperCopy, config, home, "list", "--limit", "1");
    assert.equal(defaultList.ok, true, defaultList.message);
    assert.equal(defaultList.account, "me@example.com", "不写 account 用 default");
    assert.equal(defaultList.account_label, "163 邮箱");

    const gmailList = await runHelper(helperCopy, config, home, "--account", "gmail", "list", "--limit", "1");
    assert.equal(gmailList.ok, true, gmailList.message);
    assert.equal(gmailList.account, "work@example.com", "provider 简称应匹配到唯一账号");
    assert.equal(gmailList.account_label, "Gmail");
    const logins = imap.events.filter((e) => e.type === "command" && /^LOGIN /i.test(e.line));
    assert.match(logins.at(-1).line, /work@example\.com/, "第二次连接应使用 Gmail 账号");

    const unknown = await runHelper(helperCopy, config, home, "--account", "nope", "list");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, "unknown_account");
    assert.match(unknown.message, /me@example\.com/);
    assert.match(unknown.message, /work@example\.com/);
  });
});

test("多账号简称有歧义：报错并列出完整账号，不猜", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    writeFileSync(config, JSON.stringify({
      default: "a@example.com",
      accounts: {
        "a@example.com": { provider: "gmail", imap: configObj.imap, smtp: configObj.smtp },
        "b@example.com": { provider: "gmail", imap: configObj.imap, smtp: configObj.smtp },
      },
    }), { mode: 0o600 });
    const out = await runHelper(helperCopy, config, home, "--account", "gmail", "list");
    assert.equal(out.ok, false);
    assert.equal(out.error, "unknown_account");
    assert.match(out.message, /有歧义/);
    assert.match(out.message, /a@example\.com/);
    assert.match(out.message, /b@example\.com/);
  });
});

test("read：返回正文与真实 seen；非 PEEK 取信会把邮件标成已读，随后 list 同步", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const before = await runHelper(helperCopy, config, home, "list");
    assert.equal(before.messages.find((m) => m.uid === "2").seen, false, "读之前 2 是未读");

    const read = await runHelper(helperCopy, config, home, "read", "--uid", "2");
    assert.equal(read.ok, true, read.message);
    assert.equal(read.action, "read");
    assert.equal(read.uid, "2");
    assert.match(read.body, /这是未读邮件正文/);
    assert.equal(read.truncated, false);
    assert.equal(read.seen, true, "read 取完即标已读，返回时也应是已读状态");
    assert.deepEqual(
      imap.events.filter((e) => e.type === "markRead").map((e) => e.uid),
      [2],
      "只有被 read 的那封被标已读",
    );

    const after = await runHelper(helperCopy, config, home, "list");
    assert.equal(after.messages.find((m) => m.uid === "2").seen, true, "后续 list 看到新状态");
    assert.equal(after.messages.find((m) => m.uid === "3").seen, false, "没读的仍然是未读");

    const unreadOnly = await runHelper(helperCopy, config, home, "list", "--unread-only");
    assert.equal(unreadOnly.ok, true, unreadOnly.message);
    assert.deepEqual(unreadOnly.messages.map((m) => m.uid), ["3"], "unread-only 只剩没读的那封");
  });
});

test("read --peek：取正文但不标已读，随后 list 仍是未读（监控取正文用）", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const read = await runHelper(helperCopy, config, home, "read", "--uid", "2", "--peek");
    assert.equal(read.ok, true, read.message);
    assert.match(read.body, /这是未读邮件正文/);
    assert.equal(read.seen, false, "peek 不落 \\Seen，返回状态仍是未读");
    assert.deepEqual(
      imap.events.filter((e) => e.type === "markRead").map((e) => e.uid),
      [],
      "peek 绝不能标已读",
    );
    assert.ok(
      imap.events.some((e) => e.type === "command" && /FETCH 2 \(BODY\.PEEK\[\]\)/.test(e.line)),
      "peek 必须用 BODY.PEEK[]",
    );
    const after = await runHelper(helperCopy, config, home, "list");
    assert.equal(after.messages.find((m) => m.uid === "2").seen, false, "peek 后仍是未读");
  });
});

test("list/read 继承 Message-ID 与 In-Reply-To；缺失时是空字符串不是 null", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const list = await runHelper(helperCopy, config, home, "list");
    assert.equal(list.ok, true, list.message);
    const byUid = Object.fromEntries(list.messages.map((m) => [m.uid, m]));
    assert.equal(byUid[1].message_id, "<mid-1@example.com>");
    assert.equal(byUid[1].in_reply_to, "<parent-1@example.com>");
    // 没有这两个头的邮件必须回空字符串，不能是 null/undefined。
    assert.equal(byUid[2].message_id, "");
    assert.equal(byUid[2].in_reply_to, "");

    const read = await runHelper(helperCopy, config, home, "read", "--uid", "1", "--peek");
    assert.equal(read.ok, true, read.message);
    assert.equal(read.message_id, "<mid-1@example.com>");
    assert.equal(read.in_reply_to, "<parent-1@example.com>");
    const readNoHeaders = await runHelper(helperCopy, config, home, "read", "--uid", "2", "--peek");
    assert.equal(readNoHeaders.ok, true, readNoHeaders.message);
    assert.equal(readNoHeaders.message_id, "");
    assert.equal(readNoHeaders.in_reply_to, "");
  });
});

test("异常统一返回 JSON（不泄露异常文本/密码）", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const badUid = await runHelper(helperCopy, config, home, "read", "--uid", "not-a-number");
    assert.equal(badUid.ok, false);
    assert.equal(badUid.error, "bad_uid");
    assert.equal(badUid.message, "uid 必须是数字（先 list 拿到 uid）");

    // 指向一个没人监听的端口：连接失败也必须是 JSON，不能抛栈。
    const broken = join(dirname(config), "email-broken.json");
    writeFileSync(broken, JSON.stringify({
      imap: { host: "127.0.0.1", port: 1, ssl: false, user: "u", password: "fake-password", folder: "INBOX", timeout: 2 },
    }));
    const failed = await runHelper(helperCopy, broken, home, "list");
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "imap_connect_failed");
    assert.ok(!JSON.stringify(failed).includes("fake-password"), "回复里不能出现密码");
  });
});

test("send：本地假 SMTP 收纯文本单收件人；白名单拒绝时不连接；无密码输出", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, smtp }) => {
    const sent = await runHelper(helperCopy, config, home, "send",
      "--to", "friend@example.com", "--subject", "Test Subject", "--body", "Hello plain text body");
    assert.equal(sent.ok, true, sent.message);
    assert.equal(sent.action, "send");
    assert.equal(sent.sent, true);
    assert.equal(sent.to, "friend@example.com");
    assert.ok(!JSON.stringify(sent).includes("fake-password"), "回复里不能出现密码");

    const rcpt = smtp.events.filter((e) => e.type === "command" && e.line.toUpperCase().startsWith("RCPT TO:"));
    assert.equal(rcpt.length, 1, "只发一个收件人");
    assert.match(rcpt[0].line, /friend@example\.com/);
    const data = smtp.events.find((e) => e.type === "DATA");
    assert.ok(data, "假 SMTP 收到了 DATA");
    assert.match(data.data, /Test Subject/);
    assert.match(data.data, /Hello plain text body/);
    assert.doesNotMatch(data.data, /<script|text\/html/i, "只发纯文本");

    // 白名单外的收件人：helper 必须在连接 SMTP 之前就拒绝。
    const before = smtp.events.length;
    const denied = await runHelper(helperCopy, config, home, "send",
      "--to", "outsider@example.com", "--subject", "拒绝", "--body", "拒绝");
    assert.equal(denied.ok, false);
    assert.equal(denied.error, "recipient_not_allowed");
    assert.equal(smtp.events.length, before, "白名单拒绝时不连接 SMTP");
    assert.ok(!JSON.stringify(denied).includes("fake-password"));
  });
});

test("config 权限：helper 读取后把 email.json 收紧到当前用户可读写", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    // Windows 下 os.chmod 只支持 read-only 位，用 S_IRUSR|S_IWUSR 去掉该位；
    // POSIX 下则严格收紧到 0600。按需断言对应平台语义。
    writeFileSync(config, "{}", { mode: 0o666 });
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, false, "空配置读不出 imap，但权限仍应被收紧");
    const mode = statSync(config).mode & 0o777;
    if (process.platform === "win32") {
      assert.ok(mode & 0o600, "Windows 下当前用户应可读写（无 read-only 位）");
    } else {
      assert.equal(mode & 0o077, 0, "组/其他用户不能有权限");
      assert.equal(mode & 0o600, 0o600, "当前用户应可读写");
    }
  });
});

// ── R4：时间过滤与附件清单 ──────────────────────────────────────────────────

test("list --since/--before：IMAP SEARCH 带 SINCE/BEFORE，可与 --unread-only 组合", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list",
      "--since", "2026-11-30", "--before", "2026-12-01", "--unread-only");
    assert.equal(out.ok, true, out.message);
    const searches = imap.events.filter((e) => e.type === "searchCriteria").map((e) => e.line);
    assert.ok(searches.some((line) => /SINCE\s+30-Nov-2026/.test(line)), `SEARCH 要有 SINCE 30-Nov-2026：${searches}`);
    assert.ok(searches.some((line) => /BEFORE\s+01-Dec-2026/.test(line)), `SEARCH 要有 BEFORE 01-Dec-2026：${searches}`);
    assert.ok(searches.some((line) => /UNSEEN/.test(line)), "时间条件要和 UNSEEN 组合");
    // 假服务器按 Date 头过滤：11/30 当天、且未读的邮件留下（1 已标 \Seen）。
    assert.deepEqual(out.messages.map((m) => m.uid), ["3", "2"]);
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0, "list 不能标已读");
  });
});

test("list 时间参数组合：SINCE 晚于邮件日期时列表为空，不报错", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list", "--since", "2026-12-02");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.count, 0);
    const searches = imap.events.filter((e) => e.type === "searchCriteria").map((e) => e.line);
    assert.ok(searches.some((line) => /SINCE\s+02-Dec-2026/.test(line)));
  });
});

test("list 非法日期：返回 ok=false 的结构化错误，不抛栈、不连 IMAP", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    for (const [flag, value] of [["--since", "2026-13-01"], ["--before", "12/01/2026"], ["--since", "not-a-date"]]) {
      const out = await runHelper(helperCopy, config, home, "list", flag, value);
      assert.equal(out.ok, false, `${flag}=${value} 应失败`);
      assert.equal(out.error, "bad_date");
      assert.match(out.message, /YYYY-MM-DD/);
      assert.equal(JSON.stringify(out).includes("Traceback"), false, "不能回栈");
    }
    assert.equal(imap.events.some((e) => e.type === "command" && /^SEARCH/.test(e.line)), false, "日期非法时不连 IMAP 搜索");
  });
});

test("list has_attachments：multipart 附件邮件为 true，纯文本为 false；附件 payload 不被解码", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "带附件邮件 has_attachments=true");
    assert.equal(byUid["2"].has_attachments, false, "无附件邮件 has_attachments=false");

    // 回归：_has_attachments 只读头，不能对附件 payload 调 get_payload(decode=True)。
    // 给每个 part 的 get_payload 装地雷，一旦解码就抛错；同时确认结果仍是 true。
    const script = [
      "import importlib.util, sys, email",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "raw = b'Subject: x\\r\\nContent-Type: multipart/mixed; boundary=\"B\"\\r\\n\\r\\n--B\\r\\nContent-Type: text/plain\\r\\n\\r\\nbody\\r\\n--B\\r\\nContent-Disposition: attachment; filename=\"big.bin\"\\r\\nContent-Type: application/octet-stream\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\nQUJD\\r\\n--B--\\r\\n'",
      "msg = email.message_from_bytes(raw, policy=email.policy.default)",
      "def boom(*a, **kw): raise AssertionError('get_payload(decode=True) called')",
      "def guarded(orig):",
      "    def f(*a, **kw):",
      "        if kw.get('decode') is True: boom()",
      "        return orig(*a, **kw)",
      "    return f",
      "for part in msg.walk(): part.get_payload = guarded(part.get_payload)",
      "assert m._has_attachments(msg) is True",
      "print('ok')",
    ].join("\n");
    assert.equal(await runPythonCheck(helperCopy, script), "ok");
  }, messagesWithAttachments());
});

test("read 附件清单：metadata 文件名/大小/类型，无附件空数组，不额外 FETCH 附件内容", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const withAttachment = await runHelper(helperCopy, config, home, "read", "--uid", "1", "--peek");
    assert.equal(withAttachment.ok, true, withAttachment.message);
    assert.deepEqual(
      withAttachment.attachments.map((a) => ({ filename: a.filename, content_type: a.content_type })),
      [
        { filename: "report.pdf", content_type: "application/pdf" },
        { filename: "data.csv", content_type: "text/csv" },
      ],
    );
    assert.equal(typeof withAttachment.attachments[0].size, "number");
    assert.ok(withAttachment.attachments[0].size > 0, "附件大小是字节数");
    // 只读元数据：FETCH 命令里不能出现 BODY.PEEK[1] 之类的单附件抓取。
    const fetches = imap.events.filter((e) => e.type === "command" && /^FETCH /.test(e.line)).map((e) => e.line);
    assert.ok(fetches.some((line) => /BODY\.PEEK\[\]/.test(line)));
    assert.equal(fetches.some((line) => /BODY\.PEEK\[\d+\]/.test(line)), false, "不能单独 FETCH 附件内容");

    const plain = await runHelper(helperCopy, config, home, "read", "--uid", "2", "--peek");
    assert.equal(plain.ok, true, plain.message);
    assert.deepEqual(plain.attachments, [], "无附件返回空数组");

    const list = await runHelper(helperCopy, config, home, "list");
    const byUid = Object.fromEntries(list.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "带附件邮件 has_attachments=true");
    assert.equal(byUid["2"].has_attachments, false, "无附件邮件 has_attachments=false");
    assert.match(JSON.stringify(list), /has_attachments/);
  }, messagesWithAttachments());
});

// ── R12：list 只取头 + BODYSTRUCTURE，不下载完整正文 ─────────────────────────

test("list：BODYSTRUCTURE 识别附件与纯文本，不下载正文、不标已读", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "multipart 带附件 → true");
    assert.equal(byUid["2"].has_attachments, false, "纯文本 → false");

    const commands = imap.events.filter((e) => e.type === "command").map((e) => e.line);
    const fetchCommands = commands.filter((line) => /^FETCH /i.test(line));
    // 同一条 FETCH 里既有 HEADER.FIELDS 又有 BODYSTRUCTURE，没有裸 BODY.PEEK[]。
    assert.ok(
      fetchCommands.some((line) => /FETCH \d+ \(BODY\.PEEK\[HEADER\.FIELDS /i.test(line) && /BODYSTRUCTURE/i.test(line)),
      `list 应同时请求头和 BODYSTRUCTURE：${fetchCommands}`,
    );
    assert.equal(
      fetchCommands.some((line) => /FETCH \d+ \(BODY\.PEEK\[\]\)/.test(line)),
      false,
      "BODYSTRUCTURE 可用时不该回退下载完整正文",
    );
    assert.equal(
      fetchCommands.some((line) => /FETCH \d+ \(RFC822\)/.test(line)),
      false,
      "list 不能用 RFC822（会标已读）",
    );
    assert.equal(imap.events.filter((e) => e.type === "fetchBody").length, 0, "没有正文 FETCH");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0, "list 不标已读");
  }, messagesWithAttachments());
});

test("list BODYSTRUCTURE 缺失：逐封回退到 BODY.PEEK[]，has_attachments 仍正确", async () => {
  // 两封邮件都不给 bodystructure：假服务器不回 BODYSTRUCTURE，helper 必须对每封回退。
  const messages = messagesWithAttachments().map((m) => ({ ...m, bodystructure: undefined }));
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "回退后仍能识别 multipart 附件");
    assert.equal(byUid["2"].has_attachments, false, "回退后纯文本仍是 false");

    const fetchBody = imap.events.filter((e) => e.type === "fetchBody");
    assert.equal(fetchBody.length, 2, "两封都走了回退路径");
    assert.ok(fetchBody.every((e) => /BODY\.PEEK\[\]/.test(e.spec)), "回退必须用 BODY.PEEK[]");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0, "回退也不能标已读");
    assert.equal(imap.events.filter((e) => e.type === "fetchHeaders").length, 2, "回退前先试了头+BODYSTRUCTURE");
  }, messages);
});

test("list BODYSTRUCTURE 只有部分邮件缺失：回退只影响那封", async () => {
  const messages = messagesWithAttachments();
  messages[1].bodystructure = undefined; // 只有第 2 封（纯文本）缺 BODYSTRUCTURE
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true);
    assert.equal(byUid["2"].has_attachments, false);

    const fetchBody = imap.events.filter((e) => e.type === "fetchBody");
    assert.equal(fetchBody.length, 1, "只有缺 BODYSTRUCTURE 那封回退");
    assert.equal(fetchBody[0].uid, 2);
    const fetchHeaders = imap.events.filter((e) => e.type === "fetchHeaders");
    assert.equal(fetchHeaders.length, 2);
    assert.deepEqual(fetchHeaders.map((e) => e.structure), [false, true], "倒序取信：先 uid 2（无结构），再 uid 1（有结构）");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
  }, messages);
});

test("list BODYSTRUCTURE 用 attachment/filename 标记也算有附件", async () => {
  const messages = messagesWithAttachments();
  // 服务器用 Content-Disposition: attachment 而不是 name 参数。
  messages[0].bodystructure = '("mixed" ("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 10 1) ("application" "octet-stream" NIL NIL NIL "base64" 100 ("attachment" ("filename" "data.bin"))) "mixed")';
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "attachment/filename 标记应识别");
    assert.equal(byUid["2"].has_attachments, false);
    assert.equal(imap.events.filter((e) => e.type === "fetchBody").length, 0, "不该回退");
  }, messages);
});
