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
function defaultMessages() {
  return [
    {
      uid: 1,
      flags: ["\\Seen"],
      raw: [
        "Subject: 已读邮件",
        "From: Alice <alice@example.com>",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 10:00:00 +0800",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "这是已读邮件正文。",
      ].join(CRLF),
    },
    {
      uid: 2,
      flags: [],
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

// 极简 IMAP4rev1 服务器：只实现 helper 用到的 CAPABILITY/LOGIN/SELECT/
// EXAMINE/SEARCH/FETCH/CLOSE/LOGOUT。FETCH 的信封和 literal 完全按 imaplib
// 期望的格式回（见 Python 3.11 Lib/imaplib.py 的 _get_response）。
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
      if (wantsFlags && !wantsBody) {
        reply(`${envelope})`);
        reply(`${tag} OK FETCH done`);
        return;
      }
      // 信封行带 literal 长度；imaplib 读完 literal 再读 trailer 行。
      // reply() 自带 CRLF，别在字符串里再拼一个，否则会多出空行混进 literal。
      reply(`${envelope} BODY[] {${lit.length}}`);
      sock.write(lit);
      reply(`)`);
      reply(`${tag} OK FETCH done`);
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
          const criterion = upper.includes("UNSEEN") ? "UNSEEN" : "ALL";
          const uidSet = this.messages
            .filter((m) => criterion === "ALL" || !m.flags.includes("\\Seen"))
            .map((m) => m.uid);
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

test("list：seen 来自 FETCH FLAGS，RFC822 头里的 Flags 不算数；BODY.PEEK 不标已读", async () => {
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
      imap.events.some((e) => e.type === "command" && /FETCH \d+ \(BODY\.PEEK\[\]\)/.test(e.line)),
      "list 必须用 BODY.PEEK[] 取正文",
    );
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
