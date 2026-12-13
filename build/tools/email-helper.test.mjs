// email.py 的验收：本地假 IMAP/SMTP socket + 真实 python helper，不连外网、不真发信。
// run-tests.mjs 会把 HOME/USERPROFILE 指到临时目录，这里再显式给子进程一份临时
// HOME/config，确保永远读不到真凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, statSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createEmailRunner } from "../dot-core/src/hands/email.ts";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "email.py");
const CRLF = "\r\n";
const WELCOME = `* OK [CAPABILITY IMAP4rev1] fake imap ready${CRLF}`;

// Node runner 端到端用例走真实 spawn（不传自定义 env），这里先关掉登录间隔。
process.env.ALLDOT_EMAIL_MIN_LOGIN_GAP = "0";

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
  constructor(messages = defaultMessages(), opts = {}) {
    this.messages = messages;
    this.opts = opts;
    this.events = [];
    this.server = createServer((sock) => this._onConnection(sock));
    this.connections = new Set();
    this.acceptedConnections = 0;
    this.connectionLog = [];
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

  _hit(name, ctx) {
    const value = this.opts[name];
    if (value === undefined) return false;
    return typeof value === "function" ? value(ctx) : Boolean(value);
  }

  _status(name) {
    const value = this.opts[name];
    if (value === undefined || value === "OK") return { status: "OK", text: "" };
    if (typeof value === "string") return { status: value, text: "" };
    return { status: value.status || "OK", text: value.text || "" };
  }

  _onConnection(sock) {
    this.connections.add(sock);
    this.acceptedConnections += 1;
    const index = this.acceptedConnections;
    const log = { index, openedAtMs: Date.now(), closedAtMs: null, commands: [], closedBy: "open" };
    this.connectionLog.push(log);
    sock.setEncoding("latin1");
    const bootCtx = { phase: "command", command: "", connection: index, commandIndex: 0, fetchIndex: 0, seqs: [], responsesSent: 0 };
    if (!this._hit("noWelcome", bootCtx)) sock.write(WELCOME);
    let buf = "";
    let closed = false;
    const delayedTimers = new Set();
    let commandIndex = 0;
    let fetchIndex = 0;
    let responsesSent = 0;

    const reply = (text) => sock.write(text + CRLF);
    const drop = () => { log.closedBy = "destroyed"; sock.destroy(); };

    const finishSingle = (msg, seq, spec, tag) => {
      const lit = Buffer.from(msg.raw, "utf8");
      const envelope = `* ${seq} FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(" ")})`;
      const wantsFlags = /(?:^|\(|\s)FLAGS(?:\s|\)|$)/i.test(spec);
      const wantsBody = /BODY\.PEEK\[\]|RFC822/i.test(spec);
      const wantsHeaders = /HEADER\.FIELDS/i.test(spec);
      if (wantsFlags && !wantsBody && !wantsHeaders) {
        reply(`${envelope})`);
        reply(`${tag} OK FETCH done`);
        return;
      }
      if (wantsHeaders && !wantsBody) {
        const headerText = msg.raw.split(CRLF + CRLF)[0] + CRLF + CRLF;
        const headerLit = Buffer.from(headerText, "utf8");
        reply(`${envelope} BODY[HEADER.FIELDS (SUBJECT FROM TO DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] {${headerLit.length}}`);
        sock.write(headerLit);
        const structure = msg.bodystructure ? ` BODYSTRUCTURE ${msg.bodystructure}` : "";
        reply(`${structure})`);
        reply(`${tag} OK FETCH done`);
        this.events.push({ type: "fetchHeaders", uid: msg.uid, structure: Boolean(msg.bodystructure) });
        return;
      }
      reply(`${envelope} BODY[] {${lit.length}}`);
      sock.write(lit);
      reply(`)`);
      reply(`${tag} OK FETCH done`);
      this.events.push({ type: "fetchBody", uid: msg.uid, spec });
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
        const command = upper.split(/\s+/)[0];
        commandIndex += 1;
        if (command === "FETCH") fetchIndex += 1;
        const seqMatch = command === "FETCH" ? /^FETCH\s+([\d,]+)\s+/i.exec(rest) : null;
        const seqs = seqMatch ? seqMatch[1].split(",").map(Number) : [];
        const ctx = { phase: "command", command, connection: index, commandIndex, fetchIndex, seqs, responsesSent };
        log.commands.push(rest);
        this.events.push({ type: "command", line: rest });
        if (this._hit("stallOn", ctx)) continue;
        if (this._hit("dropOn", ctx)) { drop(); return; }

        if (command === "CAPABILITY") {
          reply("* CAPABILITY IMAP4rev1");
          reply(`${tag} OK CAPABILITY done`);
        } else if (command === "LOGIN") {
          const resp = this._status("loginResponse");
          reply(`${tag} ${resp.status} ${resp.text || `LOGIN ${resp.status.toLowerCase()}`}`);
        } else if (command === "ID") {
          this.events.push({ type: "id", line: rest });
          const resp = this._status("idResponse");
          reply(`${tag} ${resp.status} ${resp.text || `ID ${resp.status.toLowerCase()}`}`);
        } else if (command === "SELECT" || command === "EXAMINE") {
          const resp = this._status("selectResponse");
          if (resp.status !== "OK") {
            reply(`${tag} ${resp.status} ${resp.text || `${command} ${resp.status.toLowerCase()}`}`);
            continue;
          }
          reply("* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)");
          reply(`* ${this.messages.length} EXISTS`);
          reply("* 0 RECENT");
          reply(`${tag} OK [READ-WRITE] SELECT done`);
        } else if (command === "SEARCH") {
          const resp = this._status("searchResponse");
          if (resp.status !== "OK") {
            reply(`${tag} ${resp.status} ${resp.text || `SEARCH ${resp.status.toLowerCase()}`}`);
            continue;
          }
          const hasSince = upper.includes("SINCE ");
          const hasBefore = upper.includes("BEFORE ");
          const since = hasSince ? /SINCE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/.exec(rest)?.[1] : undefined;
          const before = hasBefore ? /BEFORE\s+(\d{1,2}-[A-Za-z]{3}-\d{4})/.exec(rest)?.[1] : undefined;
          const parseImapDate = (str) => {
            const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(str ?? "");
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
          this.events.push({ type: "searchCriteria", line: rest });
          reply(`* SEARCH ${uidSet.join(" ")}`);
          reply(`${tag} OK SEARCH done`);
        } else if (command === "FETCH") {
          const resp = this._status("fetchResponse");
          if (resp.status !== "OK") {
            reply(`${tag} ${resp.status} ${resp.text || `FETCH ${resp.status.toLowerCase()}`}`);
            continue;
          }
          const m = /^FETCH\s+([\d,]+)\s+(.+)$/i.exec(rest);
          if (!m) {
            reply(`${tag} BAD FETCH syntax`);
            continue;
          }
          const seq = Number(m[1]);
          const spec = m[2];
          const multi = /,/.test(m[1]);
          if (multi && this._hit("refuseBatch", ctx)) {
            reply(`${tag} NO batch refused`);
            continue;
          }
          const refusedSingle = Array.isArray(this.opts.refuseSingleSeq)
            ? this.opts.refuseSingleSeq.includes(seq)
            : typeof this.opts.refuseSingleSeq === "function" && this.opts.refuseSingleSeq(seq, ctx);
          if (!multi && refusedSingle) {
            reply(`${tag} NO FETCH refused`);
            continue;
          }
          const msg = this.messages.find((x) => x.uid === seq);
          if (!multi) {
            if (!msg) {
              reply(`${tag} OK FETCH done`);
              continue;
            }
            // delayOn 用来造「第一个 FETCH 慢成功」：原命令先不回，到点后再补完整响应。
            const delayMs = this._hit("delayOn", ctx);
            if (typeof delayMs === "number" && delayMs > 0) {
              const timer = setTimeout(() => {
                delayedTimers.delete(timer);
                if (!closed && !sock.destroyed) finishSingle(msg, seq, spec, tag);
              }, delayMs);
              delayedTimers.add(timer);
              continue;
            }
            finishSingle(msg, seq, spec, tag);
            continue;
          }
          this.events.push({ type: "fetchBatch", seqs });
          const targetSeqs = multi && this.opts.shuffleResponses === true ? [...seqs].reverse() : seqs;
          for (const s of targetSeqs) {
            if (Array.isArray(this.opts.skipSeq) && this.opts.skipSeq.includes(s)) continue;
            const item = this.messages.find((x) => x.uid === s);
            if (!item) continue;
            const responseCtx = { ...ctx, phase: "response", responsesSent: responsesSent + 1 };
            if (this._hit("dropOn", responseCtx)) { drop(); return; }
            if (multi && Array.isArray(this.opts.malformedSeq) && this.opts.malformedSeq.includes(s)) {
              reply(`* ${s} FETCH (FLAGS (${item.flags.join(" ")}))`);
              responsesSent += 1;
              continue;
            }
            const noFlags = multi && Array.isArray(this.opts.noFlagsInBatch) && this.opts.noFlagsInBatch.includes(s);
            const noStructure = multi && Array.isArray(this.opts.missingStructureSeq) && this.opts.missingStructureSeq.includes(s);
            const isSplit = multi && Array.isArray(this.opts.splitSeq) && this.opts.splitSeq.includes(s);
            const isDouble = multi && Array.isArray(this.opts.doubleLiteralSeq) && this.opts.doubleLiteralSeq.includes(s);
            if (isSplit) {
              reply(`* ${s} FETCH (FLAGS (${item.flags.join(" ")}))`);
              responsesSent += 1;
            }
            const envelope = `* ${s} FETCH (UID ${item.uid} ${noFlags ? "" : `FLAGS (${item.flags.join(" ")}) `}`;
            const headerText = item.raw.split(CRLF + CRLF)[0] + CRLF + CRLF;
            const headerLit = Buffer.from(headerText, "utf8");
            reply(`${envelope}BODY[HEADER.FIELDS (SUBJECT FROM TO DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] {${headerLit.length}}`);
            sock.write(headerLit);
            const structure = item.bodystructure && !noStructure ? ` BODYSTRUCTURE ${item.bodystructure}` : "";
            reply(`${structure})`);
            this.events.push({ type: "fetchHeaders", uid: item.uid, structure: Boolean(item.bodystructure && !noStructure) });
            responsesSent += 1;
            if (isDouble) {
              reply(`${envelope}BODY[HEADER.FIELDS (SUBJECT)] {${headerLit.length}}`);
              sock.write(headerLit);
              reply(")");
              responsesSent += 1;
            }
          }
          reply(`${tag} OK FETCH done`);
        } else if (command === "CLOSE" || command === "LOGOUT") {
          if (this.opts.refuseClose === true) continue;
          if (command === "CLOSE") {
            reply(`${tag} OK CLOSE done`);
          } else {
            reply("* BYE logging out");
            reply(`${tag} OK LOGOUT done`);
            closed = true;
            log.closedBy = "client";
            sock.end();
          }
        }
      }
    });

    sock.on("error", () => { log.closedBy = "destroyed"; });
    sock.on("close", () => {
      for (const timer of delayedTimers) clearTimeout(timer);
      delayedTimers.clear();
      if (log.closedAtMs === null) {
        log.closedAtMs = Date.now();
        if (log.closedBy === "open") log.closedBy = "server";
      }
      this.connections.delete(sock);
    });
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

async function withHarness(fn, messages = defaultMessages(), opts = {}) {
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
    imap = new FakeImap(messages, opts);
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
// runHelperWith 是完整版（返回 stdout/stderr），runHelper 保持原签名只返回 out。
function runHelperWith(helper, config, home, { args = [], env = {}, killAfterMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", ["-I", "-X", "utf8", "-u", helper, "--config", config, ...args], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        PYTHONPATH: "",
        // 登录间隔是给亿邮防限流的；假 IMAP 不限流，测试里关掉免得每次登录白等 3 秒。
        ALLDOT_EMAIL_MIN_LOGIN_GAP: "0",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`helper 超时；stdout=${stdout}; stderr=${stderr}`));
    }, killAfterMs);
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
        resolve({ out: JSON.parse(lines[0]), stdout, stderr });
      } catch (err) {
        reject(new Error(`helper 输出不是合法 JSON：${stdout}；${err.message}`));
      }
    });
  });
}

async function runHelper(helper, config, home, ...args) {
  return (await runHelperWith(helper, config, home, { args })).out;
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
      imap.events.some((e) => e.type === "command" && /FETCH [\d,]+ \(FLAGS BODY\.PEEK\[HEADER\.FIELDS /i.test(e.line)),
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
      fetchCommands.some((line) => /FETCH [\d,]+ \(FLAGS BODY\.PEEK\[HEADER\.FIELDS /i.test(line) && /BODYSTRUCTURE/i.test(line)),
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


// ────────────────────────────────────────────────────────────────────────────
// M1/M2/M3：批量取信、内层 Deadline、故障重连一次。
// ────────────────────────────────────────────────────────────────────────────

function manyMessages(n) {
  return Array.from({ length: n }, (_, i) => ({
    uid: i + 1,
    flags: i % 2 === 0 ? [] : ["\\Seen"],
    bodystructure: PLAIN_STRUCTURE,
    raw: [
      `Subject: 邮件${i + 1}`,
      `From: sender${i + 1}@example.com`,
      "To: me@example.com",
      "Date: Mon, 30 Nov 2026 10:00:00 +0800",
      "Content-Type: text/plain; charset=utf-8",
      "",
      `正文${i + 1}`,
    ].join(CRLF),
  }));
}

function fetchCommands(imap) {
  return imap.events.filter((e) => e.type === "command" && /^FETCH /i.test(e.line)).map((e) => e.line);
}

function assertCtx(out, code, step, reason, action) {
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.equal(out.error, code, JSON.stringify(out));
  assert.equal(out.action, action, JSON.stringify(out));
  assert.equal(out.step, step, JSON.stringify(out));
  assert.equal(out.reason, reason, JSON.stringify(out));
  assert.ok(out.account && out.account_label !== undefined && out.account_address !== undefined, "带账号字段");
  assert.match(out.message, /卡在「/);
  assert.match(out.message, /原因是「/);
  assert.equal(JSON.stringify(out).includes("fake-password"), false, "凭据不进错误");
}

test("M1 黄金样本：默认三封的字段、顺序、已读、附件与旧行为逐项一致", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.count, 3);
    assert.equal(out.fetch_failed, 0);
    assert.deepEqual(out.messages.map((m) => m.uid), ["3", "2", "1"]);
    const [three, two, one] = out.messages;
    assert.deepEqual(
      { uid: three.uid, subject: three.subject, from: three.from, to: three.to, date: three.date, seen: three.seen, has_attachments: three.has_attachments, message_id: three.message_id, in_reply_to: three.in_reply_to, folder: three.folder },
      { uid: "3", subject: "伪造头邮件", from: ["eve@example.com"], to: ["me@example.com"], date: "Mon, 30 Nov 2026 12:00:00 +0800", seen: false, has_attachments: false, message_id: "", in_reply_to: "", folder: "INBOX" },
    );
    assert.equal(two.subject, "未读邮件");
    assert.deepEqual(two.from, ["bob@example.com"]);
    assert.equal(two.date, "Mon, 30 Nov 2026 11:00:00 +0800");
    assert.equal(two.seen, false);
    assert.equal(two.message_id, "");
    assert.equal(two.in_reply_to, "");
    assert.equal(one.subject, "已读邮件");
    assert.deepEqual(one.from, ["alice@example.com"]);
    assert.equal(one.date, "Mon, 30 Nov 2026 10:00:00 +0800");
    assert.equal(one.seen, true);
    assert.equal(one.message_id, "<mid-1@example.com>");
    assert.equal(one.in_reply_to, "<parent-1@example.com>");
    assert.equal(one.folder, "INBOX");
  });
});

test("M1：5/20/50 封分别用 1/1/2 次批量 FETCH，FLAGS 合并在信封里，不逐封补取", async () => {
  for (const [count, batchesExpected] of [[5, 1], [20, 1], [50, 2]]) {
    await withHarness(async ({ config, home, helperCopy, imap }) => {
      const out = await runHelper(helperCopy, config, home, "list", "--limit", String(count));
      assert.equal(out.ok, true, out.message);
      assert.equal(out.count, count);
      const fetches = fetchCommands(imap);
      const batches = fetches.filter((line) => /,/.test(line.split(" ")[1] ?? ""));
      assert.equal(batches.length, batchesExpected, JSON.stringify(fetches.slice(0, 4)));
      assert.ok(batches.every((line) => /FLAGS BODY\.PEEK\[HEADER\.FIELDS/.test(line)), JSON.stringify(batches));
      assert.equal(fetches.filter((line) => /\(FLAGS\)/.test(line)).length, 0, "不该逐封补 FLAGS");
      assert.equal(imap.events.filter((e) => e.type === "fetchHeaders").length, count);
    }, manyMessages(60));
  }
});

test("M1：批量结果与 ALLDOT_EMAIL_LIST_BATCH_SIZE=1 的逐封路径逐字段相等", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const batch = await runHelper(helperCopy, config, home, "list");
    assert.equal(batch.ok, true, batch.message);
    const before = fetchCommands(imap).length;
    const { out: legacy } = await runHelperWith(helperCopy, config, home, {
      args: ["list"],
      env: { ALLDOT_EMAIL_LIST_BATCH_SIZE: "1" },
    });
    assert.equal(legacy.ok, true, legacy.message);
    assert.deepEqual(legacy, batch);
    const fetches = fetchCommands(imap).slice(before);
    assert.equal(fetches.length, 6, "三封各一次头 + 一次 FLAGS");
    assert.ok(fetches.every((line) => !/,/.test(line.split(" ")[1] ?? "")));
  });
});

test("M1：乱序响应仍按请求倒序输出，字段不串封", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.deepEqual(out.messages.map((m) => m.uid), ["3", "2", "1"]);
    assert.deepEqual(out.messages.map((m) => m.subject), ["伪造头邮件", "未读邮件", "已读邮件"]);
    assert.deepEqual(out.messages.map((m) => m.seen), [false, false, true]);
  }, defaultMessages(), { shuffleResponses: true });
});

test("M1：漏回/格式异常/两个头字面量只让那一封逐封回退，成功不加 fetch_failed", async () => {
  for (const opts of [{ skipSeq: [2] }, { malformedSeq: [2] }, { doubleLiteralSeq: [2] }]) {
    await withHarness(async ({ config, home, helperCopy, imap }) => {
      const out = await runHelper(helperCopy, config, home, "list");
      assert.equal(out.ok, true, out.message);
      assert.equal(out.count, 3);
      assert.equal(out.fetch_failed, 0);
      assert.deepEqual(out.messages.map((m) => m.uid), ["3", "2", "1"]);
      assert.deepEqual(out.messages.map((m) => m.subject), ["伪造头邮件", "未读邮件", "已读邮件"]);
      const singles = fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[1] ?? ""));
      assert.equal(singles.length, 2, `只回退一封（头 + FLAGS）：${JSON.stringify(singles)}`);
    }, defaultMessages(), opts);
  }
});

test("M1：同一封拆两条未标记 FETCH 合并成一组，不误判格式异常", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.count, 3);
    assert.equal(out.fetch_failed, 0);
    assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[1] ?? "")).length, 0);
  }, defaultMessages(), { splitSeq: [2] });
});

test("M1：缺 FLAGS 只补那一封；缺 BODYSTRUCTURE 只那一封取完整正文，不重复取头", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.seen ?? out.messages.find((m) => m.uid === "2").seen, false);
    const flagsFetches = fetchCommands(imap).filter((line) => /\(FLAGS\)/.test(line));
    assert.equal(flagsFetches.length, 1);
    assert.match(flagsFetches[0], /FETCH 2 /);
  }, defaultMessages(), { noFlagsInBatch: [2] });

  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const bodies = fetchCommands(imap).filter((line) => /BODY\.PEEK\[\]/.test(line));
    assert.equal(bodies.length, 1);
    assert.match(bodies[0], /FETCH 2 /);
    assert.equal(imap.events.filter((e) => e.type === "fetchHeaders").length, 3, "头不重复取");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
  }, defaultMessages(), { missingStructureSeq: [2] });
});

test("M1：整批被拒只退回逐封，不把一次拒绝计成邮件失败；结果与逐封一致", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.count, 3);
    assert.equal(out.fetch_failed, 0);
    assert.deepEqual(out.messages.map((m) => m.uid), ["3", "2", "1"]);
    assert.equal(fetchCommands(imap).filter((line) => /NO batch|NO FETCH/.test(line)).length, 0, "命令事件不含应答");
    assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[1] ?? "")).length, 6);
  }, defaultMessages(), { refuseBatch: true });
});

test("M1：零成功时只碰 limit 封，fetch_failed 与旧的封顶口径一致", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["list", "--limit", "5"],
      env: { ALLDOT_EMAIL_LIST_BATCH_SIZE: "3" },
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, "imap_fetch_all_failed");
    assert.match(out.message, /一封都没取到/);
    assert.equal(JSON.stringify(out).includes("fake-password"), false);
  }, manyMessages(20), {
    malformedSeq: Array.from({ length: 20 }, (_, i) => i + 1),
    refuseSingleSeq: () => true,
  });
});

test("M1：批量开关 0/负数/非数字都回到逐封，空串走批量；退出码与单行 JSON 不变", async () => {
  for (const value of ["0", "-5", "abc"]) {
    await withHarness(async ({ config, home, helperCopy, imap }) => {
      const { out } = await runHelperWith(helperCopy, config, home, {
        args: ["list"],
        env: { ALLDOT_EMAIL_LIST_BATCH_SIZE: value },
      });
      assert.equal(out.ok, true, `${value}: ${out.message}`);
      assert.equal(out.count, 3);
      assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[1] ?? "")).length, 6);
    });
  }
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["list"],
      env: { ALLDOT_EMAIL_LIST_BATCH_SIZE: "" },
    });
    assert.equal(out.ok, true);
    assert.equal(fetchCommands(imap).filter((line) => /,/.test(line.split(" ")[1] ?? "")).length, 1);
  });
});

test("M1：163 的 ID 命令仍在 LOGIN 之后、SELECT 之前，构造客户端不触网", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = `
import importlib.util, sys, json
spec = importlib.util.spec_from_file_location("h", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
calls = []
class Fake:
    state = "AUTH"
    sock = type("S", (), {"settimeout": lambda self, t: None})()
    def __init__(self, *a, **kw): calls.append("CTOR")
    def login(self, u, p): calls.append("LOGIN")
    def xatom(self, name, arg): calls.append("ID:" + str(name))
    def select(self, folder, readonly=False): calls.append("SELECT"); self.state = "SELECTED"; return "OK", [b"3"]
    def search(self, charset, criterion): calls.append("SEARCH"); return "OK", [b"1 2 3"]
    def fetch(self, seqset, spec): calls.append("FETCH"); return "OK", []
    def close(self): calls.append("CLOSE")
    def logout(self): calls.append("LOGOUT")
m.imaplib.IMAP4 = Fake
m.imaplib.IMAP4_SSL = Fake
m._ImapSessionGuard = lambda host: type("G", (), {"acquire": lambda self, deadline=None: None, "release": lambda self: None})()
m._throttle_login = lambda path, deadline=None: None
m._mark_login = lambda path: None
class Args:
    folder = None
    limit = 20
    unread_only = False
    since = None
    before = None
try:
    out = m.cmd_list(Args(), "a@example.com", {"imap": {"host": "imap.163.com", "user": "u", "password": "p"}}, "a@example.com")
except m.EmailError as exc:
    out = {"error": exc.code}
print(json.dumps({"calls": calls, "error": out.get("error")}))
`;
    const raw = await runPythonCheck(helperCopy, script);
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed.calls.slice(0, 3), ["CTOR", "LOGIN", "ID:ID"]);
    assert.deepEqual(parsed.calls.slice(0, 4), ["CTOR", "LOGIN", "ID:ID", "SELECT"]);
  });
});

test("M2：FETCH 卡住在内层预算内返回 imap_timeout，带邮箱/步骤/原因，不是半份清单", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "1000", "list"],
    });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
    assert.equal(out.error, "imap_timeout");
    assert.equal(JSON.stringify(out).includes("ok\":true"), false);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });
});

test("M2：read 的 FETCH、SELECT、SEARCH、欢迎行卡住都按步骤说清，凭据不进错误", async () => {
  const cases = [
    { args: ["--budget-ms", "1000", "read", "--uid", "2", "--peek"], opts: { stallOn: (c) => c.command === "FETCH" }, step: "取信" },
    { args: ["--budget-ms", "1000", "list"], opts: { stallOn: (c) => c.command === "SELECT" || c.command === "EXAMINE" }, step: "选文件夹" },
    { args: ["--budget-ms", "1000", "list"], opts: { stallOn: (c) => c.command === "SEARCH" }, step: "搜索" },
    { args: ["--budget-ms", "1000", "list"], opts: { noWelcome: true }, step: "连接" },
  ];
  for (const item of cases) {
    await withHarness(async ({ config, home, helperCopy }) => {
      const { out } = await runHelperWith(helperCopy, config, home, { args: item.args });
      assert.equal(out.error, item.step === "连接" ? "imap_connect_failed" : "imap_timeout", `${item.step}: ${JSON.stringify(out)}`);
      assert.equal(out.step, item.step, JSON.stringify(out));
      assert.ok(out.reason);
      assert.equal(JSON.stringify(out).includes("fake-password"), false);
    }, defaultMessagesFor(item.opts), item.opts);
  }
});

// 05-r2 S1：只卡第一个 FETCH 的旧用例抓不到 read 的第二条 I/O。
// 这里让第一个 FETCH 慢成功、第二个 FETCH 卡住，钉住「FLAGS 之前重查预算」的墙钟上界。
test("M2 补测：read 第一个 FETCH 慢成功、第二个卡住时仍在预算内返回", async () => {
  const budgetMs = 2000;
  const firstFetchDelayMs = 1200;
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const startedAt = Date.now();
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", String(budgetMs), "read", "--uid", "2", "--peek"],
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(out.error, "imap_timeout", JSON.stringify(out));
    assert.ok(["连接超时", "超过内层时限"].includes(out.reason), JSON.stringify(out));
    assert.equal(out.step, "取信", JSON.stringify(out));
    assert.equal(out.action, "read", JSON.stringify(out));
    assert.ok(out.account && out.account_label !== undefined && out.account_address !== undefined, "带账号字段");
    assert.ok(
      imap.events.some((e) => e.type === "fetchBody" && e.uid === 2),
      "第一个 FETCH 确实慢成功，不是直接卡死",
    );
    assert.ok(elapsedMs >= firstFetchDelayMs, `第一个 FETCH 的延迟确实发生：${elapsedMs}ms`);
    assert.ok(
      elapsedMs < budgetMs + 700,
      `第二个 FETCH 不能沿用第一次的旧超时、越过 ${budgetMs}ms 预算：${elapsedMs}ms`,
    );
    assert.equal(JSON.stringify(out).includes("fake-password"), false);
  }, defaultMessages(), {
    delayOn: (c) => (c.command === "FETCH" && c.connection === 1 && c.fetchIndex === 1 ? firstFetchDelayMs : 0),
    stallOn: (c) => c.command === "FETCH" && c.connection === 1 && c.fetchIndex === 2,
  });
});

function defaultMessagesFor(opts) {
  return defaultMessages();
}

test("M2：LOGIN 被 NO 且服务器回显密码样原文，输出只回固定原因", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assertCtx(out, "imap_connect_failed", "登录", "服务器拒绝", "list");
    assert.equal(JSON.stringify(out).includes("fake-password"), false);
  }, defaultMessages(), { loginResponse: { status: "NO", text: "fake-password rejected" } });
});

test("M2：收尾 CLOSE/LOGOUT 不回时仍按预算返回主结果，guard 不在关键路径卡死", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(out.ok, true, out.message);
    assert.equal(out.count, 3);
  }, defaultMessages(), { refuseClose: true });
});

test("M2：--budget-ms abc 不崩，stdout 一行 JSON，stderr 有 bad_budget_ms", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out, stderr } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "abc", "list"] });
    assert.equal(out.ok, true, out.message);
    assert.match(stderr, /"warning": "bad_budget_ms"/);
  });
});

test("M2：不传预算时保持逐步超时语义，结果与传预算一致且错误也带三件事", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    configObj.imap.timeout = 1;
    writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
    const plain = await runHelper(helperCopy, config, home, "list");
    assertCtx(plain, "imap_connect_failed", "连接", "连接超时", "list");
  }, defaultMessages(), { noWelcome: true });

  await withHarness(async ({ config, home, helperCopy }) => {
    const plain = await runHelper(helperCopy, config, home, "list");
    const withBudget = await runHelper(helperCopy, config, home, "--budget-ms", "5000", "list");
    assert.deepEqual(withBudget, plain);
  });
});

test("M2：登录间隔等不完报 imap_busy；等得完时两次登录戳至少差 3 秒", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    await runHelper(helperCopy, config, home, "list", "--limit", "1");
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "1000", "list"],
      env: { ALLDOT_EMAIL_MIN_LOGIN_GAP: "3" },
    });
    assertCtx(out, "imap_busy", "连接", "登录间隔保护", "list");
    const stamp = join(tmpdir(), "alldot-email-127.0.0.1.login.json");
    assert.ok(existsSync(stamp), "第一次登录确实写了时间戳");
  });

  await withHarness(async ({ config, home, helperCopy }) => {
    const first = await runHelper(helperCopy, config, home, "list", "--limit", "1");
    assert.equal(first.ok, true, first.message);
    const stamp = join(tmpdir(), "alldot-email-127.0.0.1.login.json");
    const before = JSON.parse(readFileSync(stamp, "utf8")).login_ts;
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "6000", "list", "--limit", "1"],
      env: { ALLDOT_EMAIL_MIN_LOGIN_GAP: "3" },
    });
    assert.equal(out.ok, true, out.message);
    const after = JSON.parse(readFileSync(stamp, "utf8")).login_ts;
    assert.ok(after - before >= 3, `两次登录间隔至少 3 秒：${after - before}`);
  });
});

test("M3 Python 级：第一次 FETCH 卡住返回 imap_timeout，不变成 imap_fetch_all_failed", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("M3 Python 级：批量响应中途断线 → imap_io_error，不返回半份清单", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assertCtx(out, "imap_io_error", "取信", "服务器断开连接", "list");
    assert.equal(Object.prototype.hasOwnProperty.call(out, "messages"), false);
  }, defaultMessages(), { dropOn: (c) => c.phase === "response" && c.responsesSent === 1 });
});

async function withRunnerHarness(fn, messages, opts) {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const runner = createEmailRunner({
      python: "python",
      configPath: config,
      helperPath: helperCopy,
      timeoutMs: 4000,
      retryBackoffMs: 0,
    });
    await fn({ runner, imap, config, home, helperCopy });
  }, messages, opts);
}

test("M3 端到端：第一次连接 FETCH 卡住、第二次正常 → 完整列表，恰好 2 次连接", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.count, 3);
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("M3 端到端：第一次批量中途断线、第二次正常 → 完整列表，恰好 2 次连接", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.count, 3);
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), { dropOn: (c) => c.connection === 1 && c.phase === "response" && c.responsesSent === 1 });
});

test("M3 端到端：两次都卡住 → imap_timeout 带步骤原因，恰好 2 次，无外层 timeout", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, false);
    assert.equal(out.error, "imap_timeout", JSON.stringify(out));
    assert.equal(out.step, "取信");
    assert.ok(out.reason);
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });
});

test("M3 端到端：两次都断线 → imap_io_error；先卡住后断线 → 如实报第二次错误", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.error, "imap_io_error", JSON.stringify(out));
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), { dropOn: (c) => c.command === "FETCH" });

  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.error, "imap_io_error", JSON.stringify(out));
    assert.notEqual(out.error, "imap_timeout");
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), {
    stallOn: (c) => c.command === "FETCH" && c.connection === 1,
    dropOn: (c) => c.command === "FETCH" && c.connection === 2,
  });
});

// ── r2 返工：SEARCH 回 NO 的上下文、tagged BAD 的归一与重试 ────────────────────

test("M2：SEARCH 回 NO 报 imap_search_failed，带邮箱/步骤/原因，不再是旧文案", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["list"] });
    assertCtx(out, "imap_search_failed", "搜索", "服务器拒绝", "list");
    assert.match(out.message, /邮箱「/);
    assert.match(out.message, /卡在「搜索」/);
    assert.equal(JSON.stringify(out).includes("IMAP 搜索失败"), false);
  }, defaultMessages(), { searchResponse: "NO" });
});

test("M2/M3：select/search/read 取信的 tagged BAD 按步骤报明确拒绝， reason=服务器拒绝、不当断开", async () => {
  const cases = [
    { args: ["list"], opts: { selectResponse: "BAD" }, code: "imap_folder_failed", step: "选文件夹", action: "list" },
    { args: ["list"], opts: { searchResponse: "BAD" }, code: "imap_search_failed", step: "搜索", action: "list" },
    { args: ["read", "--uid", "2", "--peek"], opts: { fetchResponse: "BAD" }, code: "imap_fetch_failed", step: "取信", action: "read" },
  ];
  for (const item of cases) {
    await withHarness(async ({ config, home, helperCopy }) => {
      const { out } = await runHelperWith(helperCopy, config, home, { args: item.args });
      assertCtx(out, item.code, item.step, "服务器拒绝", item.action);
      assert.equal(JSON.stringify(out).includes("服务器断开连接"), false, JSON.stringify(out));
    }, defaultMessages(), item.opts);
  }
});

test("M3 端到端：明确拒绝（BAD）不进入可重试集，恰好一次连接", async () => {
  for (const [opts, code] of [
    [{ selectResponse: "BAD" }, "imap_folder_failed"],
    [{ searchResponse: "BAD" }, "imap_search_failed"],
  ]) {
    await withRunnerHarness(async ({ runner, imap }) => {
      const out = await runner("list", { limit: 5 });
      assert.equal(out.ok, false, JSON.stringify(out));
      assert.equal(out.error, code, JSON.stringify(out));
      assert.equal(out.reason, "服务器拒绝", JSON.stringify(out));
      assert.equal(imap.acceptedConnections, 1, `${code} 不该重连`);
    }, defaultMessages(), opts);
  }
});

test("补测：BODYSTRUCTURE 文本里的 FLAGS (\\Seen) 不算服务器的真 FLAGS", async () => {
  const messages = defaultMessages();
  messages[1].bodystructure = '("text" "plain" ("FLAGS" "(\\Seen)") NIL NIL "7bit" 10 1)';
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.messages.find((m) => m.uid === "2").seen, false, "结构文本里的 FLAGS 不能当已读");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
  }, messages);
});

test("补测：--budget-ms 50 按 MIN_BUDGET_MS=200 钳位，不产生更短的内层时限", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "assert m.MIN_BUDGET_MS == 200",
      "assert m._parse_budget_ms('50') == 200",
      "assert m._parse_budget_ms('0') == 200",
      "print('ok')",
    ].join("\n");
    assert.equal(await runPythonCheck(helperCopy, script), "ok");
  });
});

test("补测：整批 FETCH 回 BAD 时逐封回退，最终 imap_fetch_all_failed，不归一成会话断开", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["list"] });
    assertCtx(out, "imap_fetch_all_failed", "取信", "逐封都被拒或读不懂", "list");
    assert.match(out.message, /一封都没取到/);
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
  }, defaultMessages(), { fetchResponse: "BAD" });
});
