// email.py 的验收：本地假 IMAP/SMTP socket + 真实 python helper，不连外网、不真发信。
// run-tests.mjs 会把 HOME/USERPROFILE 指到临时目录，这里再显式给子进程一份临时
// HOME/config，确保永远读不到真凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, connect as netConnect } from "node:net";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, statSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createEmailRunner } from "../dot-core/src/hands/email.ts";
import { fileURLToPath } from "node:url";

const HELPER = join(dirname(fileURLToPath(import.meta.url)), "email.py");
const CRLF = "\r\n";
const WELCOME = `* OK [CAPABILITY IMAP4rev1] fake imap ready${CRLF}`;

// Node runner 端到端用例走真实 spawn（不传自定义 env），这里先关掉登录间隔。
process.env.CHARLIE_EMAIL_MIN_LOGIN_GAP = "0";

// 三封邮件：1 已读、2 未读、3 未读但 RFC822 头里伪造了 Flags: \Seen。
// 第 3 封专门钉住「seen 只能来自 FETCH FLAGS，不能来自 RFC822 头」这个 bug。
// bodystructure 是假服务器给 list 的 BODYSTRUCTURE，默认都是纯文本无附件。
// 精确附件标记来自它；厂商样本 multipart/alternative 里藏附件也靠它识别。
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
// list 的 FETCH 请求头和 BODYSTRUCTURE；read 用 BODY.PEEK[] + UID STORE。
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
    let buf = "";
    let closed = false;
    const delayedTimers = new Set();
    const welcomeDelayMs = this._hit("welcomeDelayMs", bootCtx);
    if (!this._hit("noWelcome", bootCtx)) {
      if (typeof welcomeDelayMs === "number" && welcomeDelayMs > 0) {
        const timer = setTimeout(() => {
          delayedTimers.delete(timer);
          if (!closed && !sock.destroyed) sock.write(WELCOME);
        }, welcomeDelayMs);
        delayedTimers.add(timer);
      } else {
        sock.write(WELCOME);
      }
    }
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
        const uidMode = /^UID\s+/i.test(rest);
        const cmdRest = uidMode ? rest.replace(/^UID\s+/i, "") : rest;
        const upper = cmdRest.toUpperCase();
        let command = upper.split(/\s+/)[0];
        commandIndex += 1;
        if (command === "FETCH") fetchIndex += 1;
        const seqMatch = command === "FETCH" ? /^FETCH\s+([\d,]+)\s+/i.exec(cmdRest) : null;
        const seqs = seqMatch ? seqMatch[1].split(",").map(Number) : [];
        const ctx = { phase: "command", command, uidMode, connection: index, commandIndex, fetchIndex, seqs, responsesSent };
        log.commands.push(rest);
        this.events.push({ type: "command", line: rest, uidMode });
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
          const m = /^FETCH\s+([\d,]+)\s+(.+)$/i.exec(cmdRest);
          if (!m) {
            reply(`${tag} BAD FETCH syntax`);
            continue;
          }
          const uid = Number(m[1]);
          const spec = m[2];
          const multi = /,/.test(m[1]);
          if (multi && this._hit("refuseBatch", ctx)) {
            reply(`${tag} NO batch refused`);
            continue;
          }
          const refusedSingle = Array.isArray(this.opts.refuseSingleSeq)
            ? this.opts.refuseSingleSeq.includes(uid)
            : typeof this.opts.refuseSingleSeq === "function" && this.opts.refuseSingleSeq(uid, ctx);
          if (!multi && refusedSingle) {
            reply(`${tag} NO FETCH refused`);
            continue;
          }
          const msg = this.messages.find((x) => x.uid === uid);
          if (!multi) {
            if (!msg) {
              reply(`${tag} OK FETCH done`);
              continue;
            }
            const seqNo = this.messages.indexOf(msg) + 1;
            // delayOn 用来造「第一个 FETCH 慢成功」：原命令先不回，到点后再补完整响应。
            const delayMs = this._hit("delayOn", ctx);
            if (typeof delayMs === "number" && delayMs > 0) {
              const timer = setTimeout(() => {
                delayedTimers.delete(timer);
                if (!closed && !sock.destroyed) finishSingle(msg, seqNo, spec, tag);
              }, delayMs);
              delayedTimers.add(timer);
              continue;
            }
            finishSingle(msg, seqNo, spec, tag);
            continue;
          }
          this.events.push({ type: "fetchBatch", uids: seqs, connection: index });
          const stallAt = this.opts.stallAfterResponses;
          const isStalled = () => Number.isInteger(stallAt) && responsesSent >= stallAt;
          const targetSeqs = isStalled() ? [] : (multi && this.opts.shuffleResponses === true ? [...seqs].reverse() : seqs);
          for (const s of targetSeqs) {
            if (isStalled()) break;
            if (Array.isArray(this.opts.skipSeq) && this.opts.skipSeq.includes(s)) continue;
            const item = this.messages.find((x) => x.uid === s);
            if (!item) continue;
            const seqNo = this.messages.indexOf(item) + 1;
            const responseCtx = { ...ctx, phase: "response", responsesSent: responsesSent + 1 };
            if (this._hit("dropOn", responseCtx)) { drop(); return; }
            if (multi && Array.isArray(this.opts.malformedSeq) && this.opts.malformedSeq.includes(s)) {
              reply(`* ${seqNo} FETCH (UID ${item.uid} FLAGS (${item.flags.join(" ")}))`);
              responsesSent += 1;
              continue;
            }
            const noFlags = multi && Array.isArray(this.opts.noFlagsInBatch) && this.opts.noFlagsInBatch.includes(s);
            const noStructure = multi && Array.isArray(this.opts.missingStructureSeq) && this.opts.missingStructureSeq.includes(s);
            const isSplit = multi && Array.isArray(this.opts.splitSeq) && this.opts.splitSeq.includes(s);
            const isDouble = multi && Array.isArray(this.opts.doubleLiteralSeq) && this.opts.doubleLiteralSeq.includes(s);
            if (isSplit) {
              reply(`* ${seqNo} FETCH (UID ${item.uid} FLAGS (${item.flags.join(" ")}))`);
              responsesSent += 1;
            }
            const envelope = `* ${seqNo} FETCH (UID ${item.uid} ${noFlags ? "" : `FLAGS (${item.flags.join(" ")}) `}`;
            const headerText = item.raw.split(CRLF + CRLF)[0] + CRLF + CRLF;
            const headerLit = Buffer.from(headerText, "utf8");
            reply(`${envelope}BODY[HEADER.FIELDS (SUBJECT FROM TO DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE)] {${headerLit.length}}`);
            sock.write(headerLit);
            this.events.push({
              type: "headerLiteral", uid: item.uid, length: headerLit.length,
              containsPoison: /^\* [A-Z]+\s/m.test(headerText),
            });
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
          if (!isStalled()) reply(`${tag} OK FETCH done`);
        } else if (command === "STORE") {
          const sm = /^STORE\s+([\d,]+)\s+([+-]FLAGS)\s+(.+)$/i.exec(cmdRest);
          if (!sm) {
            reply(`${tag} BAD STORE syntax`);
            continue;
          }
          const uid = Number(sm[1]);
          const adding = sm[2].toUpperCase() === "+FLAGS";
          const flags = sm[3].replace(/^\(/, "").replace(/\)$/, "").split(/\s+/).filter(Boolean);
          const item = this.messages.find((x) => x.uid === uid);
          if (!item) {
            reply(`${tag} OK STORE done`);
            continue;
          }
          for (const flag of flags) {
            const at = item.flags.indexOf(flag);
            if (adding && at < 0) item.flags.push(flag);
            if (!adding && at >= 0) item.flags.splice(at, 1);
          }
          const seqNo = this.messages.indexOf(item) + 1;
          reply(`* ${seqNo} FETCH (UID ${item.uid} FLAGS (${item.flags.join(" ")}))`);
          reply(`${tag} OK STORE done`);
          if (adding && flags.includes("\\Seen")) this.events.push({ type: "markRead", uid: item.uid });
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

// 本地假 HTTP CONNECT 代理：只记录 authority，不记录凭据；tunnel 模式转发到指定本地端口。
class FakeProxy {
  constructor(opts = {}) {
    this.opts = opts;
    this.connections = 0;
    this.authorities = [];
    this.sockets = new Set();
    this.server = createServer((sock) => this._onConnection(sock));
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
    for (const sock of this.sockets) sock.destroy();
    this.sockets.clear();
    return new Promise((resolve) => this.server.close(resolve));
  }

  _onConnection(sock) {
    this.connections += 1;
    this.sockets.add(sock);
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) return;
      sock.off("data", onData);
      const requestLine = buf.slice(0, end).toString("latin1").split(CRLF)[0];
      const match = /^CONNECT\s+(\S+)\s+HTTP\/1\.[01]$/i.exec(requestLine);
      const authority = match ? match[1] : "(bad-request)";
      this.authorities.push(authority);
      const rest = buf.slice(end + 4);
      const mode = typeof this.opts.mode === "function" ? this.opts.mode(authority) : (this.opts.mode || "tunnel");
      if (mode === "stall") return;
      if (mode === "drop") { sock.destroy(); return; }
      if (mode === "refuse") {
        sock.write("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      sock.write("HTTP/1.1 200 Connection established\r\n\r\n");
      const targetPort = Number(this.opts.targetPort ?? /:(\d+)$/.exec(authority)?.[1]);
      if (!Number.isInteger(targetPort) || targetPort <= 0) { sock.destroy(); return; }
      const upstream = netConnect({ host: "127.0.0.1", port: targetPort });
      this.sockets.add(upstream);
      upstream.on("connect", () => {
        if (rest.length) upstream.write(rest);
        sock.pipe(upstream);
        upstream.pipe(sock);
      });
      upstream.on("error", () => sock.destroy());
      sock.on("error", () => upstream.destroy());
    };
    sock.on("data", onData);
    sock.on("error", () => {});
    sock.on("close", () => this.sockets.delete(sock));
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
  // C3 的一次性标记目录隔离到本次临时目录；Node runner 的 spawn 继承 process.env。
  const previousStateDir = process.env.CHARLIE_EMAIL_RETRY_STATE_DIR;
  const stateDir = join(tmp, "retry-state");
  process.env.CHARLIE_EMAIL_RETRY_STATE_DIR = stateDir;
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
        // 测试一律关掉代理，绝不连真实的 7890；C2 专用用例显式指向本地 FakeProxy。
        proxy: false,
      },
      smtp: {
        host: "127.0.0.1", port: smtpPort, ssl: false,
        user: "test@example.com", password: "fake-password",
        from: "me@example.com", allow_recipients: ["friend@example.com"],
      },
    };
    writeFileSync(config, JSON.stringify(cfgObj), { mode: 0o600 });
    await fn({ config, configObj: cfgObj, home, helperCopy, imap, imapPort, smtp, smtpPort, tmp, stateDir });
  } finally {
    if (imap) await imap.close();
    if (smtp) await smtp.close();
    if (previousStateDir === undefined) delete process.env.CHARLIE_EMAIL_RETRY_STATE_DIR;
    else process.env.CHARLIE_EMAIL_RETRY_STATE_DIR = previousStateDir;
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
        CHARLIE_EMAIL_MIN_LOGIN_GAP: "0",
        CHARLIE_EMAIL_RETRY_STATE_DIR: process.env.CHARLIE_EMAIL_RETRY_STATE_DIR ?? "",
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
function runPythonCheck(helper, script, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", ["-I", "-X", "utf8", "-c", script, helper, ...extraArgs], {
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
      imap.events.some((e) => e.type === "command" && /UID FETCH [\d,]+ \(FLAGS BODY\.PEEK\[HEADER\.FIELDS /i.test(e.line)),
      "list 必须用 UID FETCH + BODY.PEEK[HEADER.FIELDS ...] 只取头",
    );
    assert.equal(
      imap.events.some((e) => e.type === "command" && /UID FETCH \d+ \(BODY\.PEEK\[\]\)/.test(e.line)),
      false,
      "list 任何情况下都不能下载完整正文",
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
      imap.events.some((e) => e.type === "command" && /UID FETCH 2 \(BODY\.PEEK\[\]\)/.test(e.line)),
      "peek 必须用 BODY.PEEK[]",
    );
    const after = await runHelper(helperCopy, config, home, "list");
    assert.equal(after.messages.find((m) => m.uid === "2").seen, false, "peek 后仍是未读");
  });
});

test("真 UID：list 用 UID SEARCH/UID FETCH，read 按 UID 取信且删除后不错封", async () => {
  // UID 与序号故意错开：旧代码把 SEARCH 的序号当 uid，这里会取错信。
  const messages = defaultMessages().map((m) => ({ ...m, uid: m.uid + 100 }));
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const list = await runHelper(helperCopy, config, home, "list");
    assert.equal(list.ok, true, list.message);
    assert.deepEqual(list.messages.map((m) => m.uid), ["103", "102", "101"]);

    const beforeRead = commandLines(imap);
    assert.ok(beforeRead.some((line) => /^UID SEARCH /i.test(line)), `搜索必须用 UID SEARCH：${beforeRead}`);
    assert.ok(beforeRead.some((line) => /^UID FETCH /i.test(line)), `取信必须用 UID FETCH：${beforeRead}`);
    assert.equal(beforeRead.some((line) => /^UID STORE /i.test(line)), false, "list 不写标记");

    const read = await runHelper(helperCopy, config, home, "read", "--uid", "102", "--peek");
    assert.equal(read.uid, "102");
    assert.match(read.body, /这是未读邮件正文/);
    assert.equal(commandLines(imap).some((line) => /^UID STORE /i.test(line)), false, "peek 不写标记");

    const marked = await runHelper(helperCopy, config, home, "read", "--uid", "101");
    assert.match(marked.body, /这是已读邮件正文/);
    assert.ok(
      commandLines(imap).some((line) => /^UID STORE 101 \+FLAGS/i.test(line)),
      "非 peek 必须用 UID STORE 标已读",
    );

    imap.messages = imap.messages.filter((m) => m.uid !== 102);
    const afterDelete = await runHelper(helperCopy, config, home, "read", "--uid", "101", "--peek");
    assert.equal(afterDelete.uid, "101");
    assert.match(afterDelete.body, /这是已读邮件正文/, "删掉旧序号 2 后仍按 UID 101 取到原信");
  }, messages);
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
      imap: { host: "127.0.0.1", port: 1, ssl: false, user: "u", password: "fake-password", folder: "INBOX", timeout: 2, proxy: false },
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
    const fetches = imap.events.filter((e) => e.type === "command" && /^(?:UID )?FETCH /i.test(e.line)).map((e) => e.line);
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

// ── R12：list 取头 + FLAGS + BODYSTRUCTURE，附件标记优先用精确结构 ──────────

test("list：请求带 BODYSTRUCTURE，附件标记取精确值（multipart/alternative 里藏附件也算）", async () => {
  // 真机样本：Apple Mail 顶层 multipart/alternative，附件在内部；只按 Content-Type 估会漏标。
  const messages = [
    {
      uid: 1,
      flags: [],
      bodystructure: '("mixed" ("text" "plain" ("charset" "utf-8") NIL NIL "7bit" 10 1) ("application" "pdf" ("name" "report.pdf") NIL NIL "base64" 100) "mixed")',
      raw: [
        "Subject: Apple Mail 带附件",
        "From: carol@example.com",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 13:00:00 +0800",
        'Content-Type: multipart/alternative; boundary="ALT"',
        "",
        "--ALT",
        "Content-Type: text/plain",
        "",
        "正文带附件。",
        "--ALT",
        'Content-Type: application/pdf; name="report.pdf"',
        'Content-Disposition: attachment; filename="report.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        "JVBERi0xLjQK",
        "--ALT--",
      ].join(CRLF),
    },
    {
      uid: 2,
      flags: [],
      bodystructure: PLAIN_STRUCTURE,
      raw: [
        "Subject: 无附件",
        "From: dan@example.com",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 14:00:00 +0800",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "这封没有附件。",
      ].join(CRLF),
    },
  ];
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "BODYSTRUCTURE 里的内嵌附件要算 true");
    assert.equal(byUid["2"].has_attachments, false, "纯文本 → false");

    const fetches = fetchCommands(imap);
    const batch = fetches.find((line) => /^UID FETCH [\d,]+ \(FLAGS BODY\.PEEK\[HEADER\.FIELDS /i.test(line));
    assert.ok(batch, `list 应用 UID FETCH 取 FLAGS + 头 + BODYSTRUCTURE：${fetches}`);
    assert.match(batch, /BODYSTRUCTURE/i, "list 请求里必须有 BODYSTRUCTURE");
    assert.equal(fetches.some((line) => /BODY\.PEEK\[\]|RFC822/.test(line)), false, "list 不许请求整封正文");
    assert.equal(imap.events.filter((e) => e.type === "fetchBody").length, 0, "没有正文 FETCH");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0, "list 不标已读");
  }, messages);
});

test("list：BODYSTRUCTURE 解析不出时不下载整封，按 Content-Type 估", async () => {
  const messages = [
    {
      uid: 1,
      flags: [],
      bodystructure: undefined,
      raw: [
        "Subject: 整封就是一个文件",
        "From: carol@example.com",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 13:00:00 +0800",
        'Content-Type: application/pdf; name="report.pdf"',
        "",
        "%PDF-1.4",
      ].join(CRLF),
    },
    {
      uid: 2,
      flags: [],
      bodystructure: undefined,
      raw: [
        "Subject: 多段但不是 mixed",
        "From: dan@example.com",
        "To: me@example.com",
        "Date: Mon, 30 Nov 2026 14:00:00 +0800",
        'Content-Type: multipart/alternative; boundary="ALT"',
        "",
        "--ALT",
        "Content-Type: text/plain",
        "",
        "正文",
        "--ALT",
        "Content-Type: text/html",
        "",
        "<p>正文</p>",
        "--ALT--",
      ].join(CRLF),
    },
  ];
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const byUid = Object.fromEntries(out.messages.map((m) => [m.uid, m]));
    assert.equal(byUid["1"].has_attachments, true, "单段 application/pdf 按有附件估");
    assert.equal(byUid["2"].has_attachments, false, "multipart/alternative 按无附件估");
    assert.equal(fetchCommands(imap).some((line) => /BODY\.PEEK\[\]|RFC822/.test(line)), false, "缺结构也不下载整封");
    assert.equal(imap.events.filter((e) => e.type === "fetchBody").length, 0);
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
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
  return imap.events.filter((e) => e.type === "command" && /^(?:UID )?FETCH /i.test(e.line)).map((e) => e.line);
}

function commandLines(imap) {
  return imap.events.filter((e) => e.type === "command").map((e) => e.line);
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
      const batches = fetches.filter((line) => /,/.test(line.split(" ")[2] ?? ""));
      assert.equal(batches.length, batchesExpected, JSON.stringify(fetches.slice(0, 4)));
      assert.ok(batches.every((line) => /FLAGS BODY\.PEEK\[HEADER\.FIELDS/.test(line)), JSON.stringify(batches));
      assert.equal(fetches.filter((line) => /\(FLAGS\)/.test(line)).length, 0, "不该逐封补 FLAGS");
      assert.equal(imap.events.filter((e) => e.type === "fetchHeaders").length, count);
    }, manyMessages(60));
  }
});

test("M1：批量结果与 CHARLIE_EMAIL_LIST_BATCH_SIZE=1 的逐封路径逐字段相等", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const batch = await runHelper(helperCopy, config, home, "list");
    assert.equal(batch.ok, true, batch.message);
    const before = fetchCommands(imap).length;
    const { out: legacy } = await runHelperWith(helperCopy, config, home, {
      args: ["list"],
      env: { CHARLIE_EMAIL_LIST_BATCH_SIZE: "1" },
    });
    assert.equal(legacy.ok, true, legacy.message);
    assert.deepEqual(legacy, batch);
    const fetches = fetchCommands(imap).slice(before);
    assert.equal(fetches.length, 6, "三封各一次头 + 一次 FLAGS");
    assert.ok(fetches.every((line) => !/,/.test(line.split(" ")[2] ?? "")));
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
      const singles = fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[2] ?? ""));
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
    assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[2] ?? "")).length, 0);
  }, defaultMessages(), { splitSeq: [2] });
});

test("M1：缺 FLAGS 只补那一封；不再因缺结构下载正文，也不重复取头", async () => {
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.seen ?? out.messages.find((m) => m.uid === "2").seen, false);
    const flagsFetches = fetchCommands(imap).filter((line) => /\(FLAGS\)/.test(line));
    assert.equal(flagsFetches.length, 1);
    assert.match(flagsFetches[0], /UID FETCH 2 /);
  }, defaultMessages(), { noFlagsInBatch: [2] });

  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    const bodies = fetchCommands(imap).filter((line) => /BODY\.PEEK\[\]/.test(line));
    assert.equal(bodies.length, 0, "任何情况下都不下载整封");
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
    assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[2] ?? "")).length, 6);
  }, defaultMessages(), { refuseBatch: true });
});

test("M1：零成功时只碰 limit 封，fetch_failed 与旧的封顶口径一致", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["list", "--limit", "5"],
      env: { CHARLIE_EMAIL_LIST_BATCH_SIZE: "3" },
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
        env: { CHARLIE_EMAIL_LIST_BATCH_SIZE: value },
      });
      assert.equal(out.ok, true, `${value}: ${out.message}`);
      assert.equal(out.count, 3);
      assert.equal(fetchCommands(imap).filter((line) => !/,/.test(line.split(" ")[2] ?? "")).length, 6);
    });
  }
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["list"],
      env: { CHARLIE_EMAIL_LIST_BATCH_SIZE: "" },
    });
    assert.equal(out.ok, true);
    assert.equal(fetchCommands(imap).filter((line) => /,/.test(line.split(" ")[2] ?? "")).length, 1);
  });
});

test("M1：163 的 ID 命令仍在 LOGIN 之后、SELECT 之前，构造客户端不触网、不连代理", async () => {
  await withHarness(async ({ helperCopy }) => {
    const proxy = new FakeProxy({ mode: "tunnel" });
    const proxyPort = await proxy.listen();
    try {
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
    def uid(self, command, *args): calls.append("UID:" + str(command)); return "OK", [b"1 2 3"] if str(command) == "SEARCH" else []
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
    out = m.cmd_list(Args(), "a@example.com", {"imap": {"host": "imap.163.com", "user": "u", "password": "p", "proxy": "http://127.0.0.1:${proxyPort}"}}, "a@example.com")
except m.EmailError as exc:
    out = {"error": exc.code}
print(json.dumps({"calls": calls, "error": out.get("error")}))
`;
    const raw = await runPythonCheck(helperCopy, script, [String(proxyPort)]);
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed.calls.slice(0, 3), ["CTOR", "LOGIN", "ID:ID"]);
    assert.deepEqual(parsed.calls.slice(0, 4), ["CTOR", "LOGIN", "ID:ID", "SELECT"]);
    assert.equal(proxy.connections, 0, "直连构造成功时不应触发代理");
    } finally {
      await proxy.close();
    }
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
      env: { CHARLIE_EMAIL_MIN_LOGIN_GAP: "3" },
    });
    assertCtx(out, "imap_busy", "连接", "登录间隔保护", "list");
    const stamp = join(tmpdir(), "charlie-email-127.0.0.1.login.json");
    assert.ok(existsSync(stamp), "第一次登录确实写了时间戳");
  });

  await withHarness(async ({ config, home, helperCopy }) => {
    const first = await runHelper(helperCopy, config, home, "list", "--limit", "1");
    assert.equal(first.ok, true, first.message);
    const stamp = join(tmpdir(), "charlie-email-127.0.0.1.login.json");
    const before = JSON.parse(readFileSync(stamp, "utf8")).login_ts;
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "6000", "list", "--limit", "1"],
      env: { CHARLIE_EMAIL_MIN_LOGIN_GAP: "3" },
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

test("补测：RFC822 头里的 Flags (\\Seen) 不算服务器的真 FLAGS", async () => {
  const messages = defaultMessages();
  messages[1].raw = messages[1].raw.replace("Date:", "Flags: \\Seen\r\nDate:");
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const out = await runHelper(helperCopy, config, home, "list");
    assert.equal(out.ok, true, out.message);
    assert.equal(out.messages.find((m) => m.uid === "2").seen, false, "头里的假 FLAGS 不能当已读");
    assert.equal(imap.events.filter((e) => e.type === "markRead").length, 0);
  }, messages);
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

// ── C1：逐地址共享预算建连（离线假 socket/select/时钟，不触网） ────────────────
// 假时钟只在真正等待（timeout/slow_writable）时推进；断言「各次等待之和」而非墙钟。
function c1StubScript(opts = {}) {
  const {
    addressCount = 3, rcList = [], soErrors = [], selectModes = [], budgetMs = null,
    failCreateAt = -1, proxyPort = null, tlsHost = null, timeoutSec = 5,
  } = opts;
  return [
    "import importlib.util, sys, json, socket, errno",
    "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "fake_now = [1000.0]",
    "m.time.monotonic = lambda: fake_now[0]",
    `infos = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 993)) for _ in range(${addressCount})]`,
    "m.socket.getaddrinfo = lambda *a, **kw: infos",
    "made = []; attempts = []; waits = []; wrapped = []",
    `rcList = ${JSON.stringify(rcList)}; soErrors = ${JSON.stringify(soErrors)}; selectModes = ${JSON.stringify(selectModes)}`,
    "class FakeSock:",
    "    def __init__(self, af, st, pr):",
    "        self.i = len(made); made.append(self)",
    "        raw = rcList[self.i] if self.i < len(rcList) else 0",
    "        self.rc = errno.EINPROGRESS if raw == 'progr' else (errno.ECONNREFUSED if raw == 'refused' else raw)",
    "        rawso = soErrors[self.i] if self.i < len(soErrors) else 0",
    "        self.so = errno.ECONNREFUSED if rawso == 'refused' else (10060 if rawso == 'timeout' else rawso)",
    "    def setblocking(self, flag): pass",
    "    def connect_ex(self, sa): return self.rc",
    "    def settimeout(self, t): self.last_timeout = t",
    "    def getsockopt(self, level, opt): return self.so",
    "    def close(self): pass",
    "    def fileno(self): return 100 + self.i",
    `failAt = ${failCreateAt}`,
    "def fake_socket(af, st, pr):",
    "    i = len(attempts); attempts.append(i)",
    "    if i == failAt: raise OSError(errno.ECONNREFUSED, 'refused')",
    "    return FakeSock(af, st, pr)",
    "m.socket.socket = fake_socket",
    "def fake_select(r, w, x, t):",
    "    waits.append(t)",
    "    i = len(waits) - 1",
    "    mode = selectModes[i] if i < len(selectModes) else 'timeout'",
    // 假时钟比请求的等待多走 1ms，避开 1.0-0.8-0.2 的浮点残差（真实机器也有调度开销）。
    "    fake_now[0] = round(fake_now[0] + (t + 0.001 if mode in ('timeout', 'slow_writable', 'slow_except') else 0.01), 6)",
    "    if mode in ('writable', 'slow_writable'): return [], w, []",
    "    if mode in ('except', 'slow_except'): return [], [], x",
    "    return [], [], []",
    "m.select.select = fake_select",
    `proxy = ("127.0.0.1", ${proxyPort}) if ${proxyPort !== null ? "True" : "False"} else None`,
    `deadline = m._Deadline(${budgetMs}) if ${budgetMs !== null ? "True" : "False"} else None`,
    `use_tls = ${tlsHost !== null ? "True" : "False"}`,
    "ctx = type('C', (), {'wrap_socket': lambda self, s, server_hostname=None: (wrapped.append(server_hostname), s)[1]})()",
    "client = type('K', (), {'ssl_context': ctx})()",
    "control = m._ConnectControl('imap.example.com', 993, " + String(timeoutSec) + ", use_tls, deadline, proxy)",
    "control.route = 'direct'",
    "err = None",
    "try:",
    "    control.create_socket(client)",
    "except BaseException as exc:",
    "    err = type(exc).__name__",
    "print(json.dumps({'waits': waits, 'made': len(made), 'err': err, 'sum': sum(waits),",
    "                  'usable': round(deadline.usable(), 3) if deadline else None, 'wrapped': wrapped}))",
  ].join("\n");
}

test("C1 离线：三个地址都超时时，在剩余预算内自己返回，等待之和不超预算", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 3, rcList: ["progr", "progr", "progr"], selectModes: ["timeout", "timeout", "timeout"], budgetMs: 1000,
    })));
    assert.equal(r.made, 1, `预算用完就不再开始下一个地址：${JSON.stringify(r)}`);
    assert.ok(r.sum <= 1.0 + 1e-6, `等待之和 ${r.sum} 不得超过 1000ms 预算`);
    assert.ok(r.err === "TimeoutError" || r.err === "timeout", `报连接超时：${r.err}`);
  });
});

test("C1 离线：第一个地址被拒后用更小的剩余，不再用满配置超时", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 3, rcList: ["progr", "progr", "progr"], soErrors: ["refused", 0, 0],
      selectModes: ["slow_except", "timeout", "timeout"], budgetMs: 4000, timeoutSec: 2,
    })));
    assert.equal(r.made, 2, "第二个地址确实被尝试");
    assert.ok(r.waits[1] < r.waits[0], `第二个等待应更小：${JSON.stringify(r.waits)}`);
    assert.ok(r.waits[1] < 5, "不能用配置里的 5 秒");
    assert.ok(r.sum <= 4.0 + 1e-6, `各次等待之和 ${r.sum} 应受总预算约束`);
  });
});

test("C1 离线：最后一个地址的错误作为直连主错误；同步硬错误不进 select", async () => {
  await withHarness(async ({ helperCopy }) => {
    const mixed = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 2, rcList: ["progr", "progr"], soErrors: ["refused", "timeout"],
      selectModes: ["except", "timeout"], budgetMs: 2000,
    })));
    assert.equal(mixed.err, "TimeoutError", "最后一个地址超时，主错误按它归类");
    const sync = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 2, rcList: ["refused", 0], budgetMs: 2000,
    })));
    assert.equal(sync.waits.length, 0, "connect_ex 同步返回硬错误时白等是不允许的");
    assert.equal(sync.made, 2, "该地址失败后继续下一个");
  });
});

test("C1 离线：socket 创建失败只跳过该地址，后面的地址仍被尝试", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 3, rcList: ["progr", "progr"], selectModes: ["timeout", "timeout"],
      budgetMs: 3000, failCreateAt: 0, timeoutSec: 1,
    })));
    assert.ok(r.made >= 2, `第一个地址创建失败后后面的地址仍被尝试：${JSON.stringify(r)}`);
    assert.ok(r.waits.length >= 1 && r.sum <= 3.0 + 1e-6);
  });
});

test("C1 离线：代理开启时直连只用约 2/3 预算，代理仍有剩余可用", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 2, rcList: ["progr", "progr"], selectModes: ["timeout", "timeout"],
      budgetMs: 3000, proxyPort: 9,
    })));
    assert.equal(r.made, 1);
    assert.ok(r.waits[0] <= (3000 / 1000 - 0.2) * (2 / 3) + 1e-6, `直连等待 ${r.waits[0]} 应受 2/3 份额约束`);
    assert.ok(r.usable > 0, `直连失败后代理仍应有剩余：${r.usable}`);
  });
});

test("C1 离线：直连在 2/3 份额之后才成功会被主动放弃（AC7 边界钉死）", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 1, rcList: ["progr"], soErrors: [0], selectModes: ["slow_writable"],
      budgetMs: 2000, proxyPort: 9,
    })));
    assert.equal(r.err, "TimeoutError", "超过直连份额后即使 TCP 可达也按连接超时放弃");
  });
});

test("C1 离线：无预算直连仍走 create_connection，不建总 Deadline", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "calls = []",
      "m.socket.create_connection = lambda addr, t: (calls.append([list(addr), t]), object())[1]",
      "c = m._ConnectControl('imap.example.com', 993, 5, False, None, None)",
      "c.route = 'direct'",
      "s = c.create_socket(None)",
      "print(json.dumps({'calls': calls}))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.deepEqual(r.calls, [[["imap.example.com", 993], 5]]);
  });
});

test("C1 离线：TLS 在隧道/直连上都用 IMAP host 做 SNI，不引入 insecure 开关", async () => {
  await withHarness(async ({ helperCopy }) => {
    const r = JSON.parse(await runPythonCheck(helperCopy, c1StubScript({
      addressCount: 1, rcList: [0], budgetMs: 2000, tlsHost: "imap.example.com",
    })));
    assert.deepEqual(r.wrapped, ["imap.example.com"]);
    assert.equal(r.err, null);
  });
});

test("C1 墙钟：noWelcome 在预算内自己返回；欢迎行延迟+CAPABILITY 沉默也按时返回", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const started = Date.now();
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    const elapsed = Date.now() - started;
    assertCtx(out, "imap_connect_failed", "连接", "连接超时", "list");
    assert.ok(elapsed < 1700, `noWelcome 墙钟 ${elapsed}ms 应低于 1000+700`);
  }, defaultMessages(), { noWelcome: true });

  await withHarness(async ({ config, home, helperCopy }) => {
    const started = Date.now();
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "2000", "list"] });
    const elapsed = Date.now() - started;
    assertCtx(out, "imap_connect_failed", "连接", "连接超时", "list");
    assert.ok(elapsed < 2700, `欢迎行+CAPABILITY 墙钟 ${elapsed}ms 应低于 2000+700`);
  }, defaultMessages(), { welcomeDelayMs: 1200, stallOn: (c) => c.command === "CAPABILITY" });
});

// ── C2：HTTP CONNECT 代理回退 ────────────────────────────────────────────────
test("C2 离线：账号 > 顶层 > 默认，false 关闭，坏形态在触网前 bad_config 且不回显 URL", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "def r(sec, top=m._UNSET):",
      "    try: return {'ok': m._resolve_imap_proxy(sec, top)}",
      "    except m.EmailError as e: return {'err': e.code, 'msg': e.args[0]}",
      "cases = [r({}), r({}, 'http://top.example:1234'),",
      "         r({'proxy': 'http://acc.example'}, 'http://top.example'),",
      "         r({'proxy': False}, 'http://top.example'),",
      "         r({'proxy': 'http://host'}),",
      "         r({'proxy': 'socks5://secret-host'}), r({'proxy': ''}),",
      "         r({'proxy': 'http://u:p@secret-host'}), r({'proxy': 'http://h:70000'}),",
      "         r({'proxy': 'http://h\\r\\nX'}), r({'proxy': 1})]",
      "print(json.dumps(cases))",
    ].join("\n");
    const cases = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.deepEqual(cases[0].ok, ["127.0.0.1", 7890]);
    assert.deepEqual(cases[1].ok, ["top.example", 1234]);
    assert.deepEqual(cases[2].ok, ["acc.example", 80]);
    assert.equal(cases[3].ok, null);
    assert.deepEqual(cases[4].ok, ["host", 80]);
    for (const item of cases.slice(5)) {
      assert.equal(item.err, "bad_config", JSON.stringify(item));
      assert.doesNotMatch(item.msg, /secret-host|u:p|70000/, "配置错误不回显 URL");
    }
  });
});

test("C2：账号 imap.proxy 写错不挡 send（解析只在 list/read）", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, smtp }) => {
    configObj.imap.proxy = "socks5://secret-host";
    writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
    const sent = await runHelper(helperCopy, config, home, "send",
      "--to", "friend@example.com", "--subject", "ok", "--body", "ok");
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.sent, true);
    assert.ok(smtp.events.some((e) => e.type === "DATA"));
    assert.doesNotMatch(JSON.stringify(sent), /secret-host|bad_config/);
  });
});

test("C2：直连欢迎行超时后经本地 FakeProxy 登录并取信，成功输出不加代理字段", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, imapPort }) => {
    const target = new FakeImap();
    const targetPort = await target.listen();
    const proxy = new FakeProxy({ mode: "tunnel", targetPort });
    const proxyPort = await proxy.listen();
    try {
      configObj.imap.timeout = 1;
      configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
      writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
      const { out, stderr } = await runHelperWith(helperCopy, config, home, {
        args: ["--budget-ms", "5000", "list"], killAfterMs: 90_000,
      });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.count, 3);
      assert.equal(proxy.connections, 1, "只走一次代理");
      assert.deepEqual(proxy.authorities, [`127.0.0.1:${imapPort}`], "CONNECT 目标是配置里的 IMAP 地址");
      assert.match(stderr, /"info": "imap_connection_route"[\s\S]*"route": "proxy"/);
      assert.equal(Object.hasOwn(out, "proxy_attempted"), false, "成功 JSON 不加代理字段");
      assert.equal(Object.hasOwn(out, "last_connection_route"), false);
      assert.doesNotMatch(JSON.stringify(out) + stderr, /fake-password|secret/);
      assert.equal(imapPort > 0, true);
    } finally {
      await proxy.close();
      await target.close();
    }
  }, defaultMessages(), { noWelcome: true });
});

test("C2：LOGIN 被拒不走代理，带直连路由字段且不回显服务器原文", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    const proxy = new FakeProxy({ mode: "tunnel" });
    const proxyPort = await proxy.listen();
    try {
      configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
      writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
      const { out } = await runHelperWith(helperCopy, config, home, {
        args: ["--budget-ms", "1000", "list"],
      });
      assertCtx(out, "imap_connect_failed", "登录", "服务器拒绝", "list");
      assert.equal(out.last_connection_route, "direct");
      assert.equal(out.proxy_attempted, false);
      assert.equal(proxy.connections, 0, "登录拒绝不换路");
      assert.doesNotMatch(JSON.stringify(out), /fake-password/);
    } finally {
      await proxy.close();
    }
  }, defaultMessages(), { loginResponse: { status: "NO", text: "fake-password rejected" } });
});

test("C2（B1）：直连超时后经代理登录被拒，报错写明最后走代理，不再换路", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, imap, imapPort }) => {
    // 代理后面的目标服务器登录回 NO：构造经代理成功，失败发生在 LOGIN。
    const target = new FakeImap(defaultMessages(), {
      loginResponse: { status: "NO", text: "fake-password rejected" },
    });
    const targetPort = await target.listen();
    const proxy = new FakeProxy({ mode: "tunnel", targetPort });
    const proxyPort = await proxy.listen();
    try {
      configObj.imap.timeout = 1;
      configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
      writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
      const { out, stderr } = await runHelperWith(helperCopy, config, home, {
        args: ["--budget-ms", "3000", "list"], killAfterMs: 90_000,
      });
      assertCtx(out, "imap_connect_failed", "登录", "服务器拒绝", "list");
      assert.equal(out.proxy_attempted, true, "这次确实走过代理");
      assert.equal(out.last_connection_route, "proxy");
      assert.match(out.message, /最后使用的连接方式：代理。/);
      assert.doesNotMatch(out.message, /代理未能建立可用连接/, "代理已连上，只是登录被拒");
      assert.match(stderr, /"info": "imap_connection_route"[\s\S]*"route": "proxy"/);
      assert.equal(proxy.connections, 1, "代理只被尝试一次，登录失败不再换路");
      assert.deepEqual(proxy.authorities, [`127.0.0.1:${imapPort}`], "CONNECT 目标是配置里的 IMAP 地址");
      assert.equal(target.acceptedConnections, 1, "代理后只构造并登录一次");
      assert.equal(imap.acceptedConnections, 1, "直连只尝试一次，没有第三次连接");
      assert.doesNotMatch(JSON.stringify(out) + stderr, /fake-password/);
    } finally {
      await proxy.close();
      await target.close();
    }
  }, defaultMessages(), { noWelcome: true });
});

test("C2：取信卡住只走 C3，失败 JSON 不带路由字段，代理零连接", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    const proxy = new FakeProxy({ mode: "tunnel" });
    const proxyPort = await proxy.listen();
    try {
      configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
      writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
      const { out } = await runHelperWith(helperCopy, config, home, {
        args: ["--budget-ms", "1000", "list"],
      });
      assert.equal(out.error, "imap_timeout");
      assert.equal(out.step, "取信");
      assert.equal(Object.hasOwn(out, "proxy_attempted"), false, "取信失败不带路由字段（F3）");
      assert.equal(Object.hasOwn(out, "last_connection_route"), false);
      assert.equal(proxy.connections, 0);
    } finally {
      await proxy.close();
    }
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });
});

test("C2：代理拒绝/沉默时保留直连主错误，记最后路由，不拖长时间也不回显响应原文", async () => {
  for (const mode of ["refuse", "stall", "drop"]) {
    await withHarness(async ({ config, configObj, home, helperCopy }) => {
      const proxy = new FakeProxy({ mode });
      const proxyPort = await proxy.listen();
      try {
        configObj.imap.timeout = 1;
        configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
        writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
        const started = Date.now();
        const { out, stderr } = await runHelperWith(helperCopy, config, home, {
          args: ["--budget-ms", "3000", "list"], killAfterMs: 90_000,
        });
        const elapsed = Date.now() - started;
        assertCtx(out, "imap_connect_failed", "连接", "连接超时", "list");
        assert.equal(out.proxy_attempted, true);
        assert.equal(out.last_connection_route, "proxy");
        assert.match(out.message, /代理未能建立可用连接/);
        assert.ok(elapsed < 3700, `${mode} 墙钟 ${elapsed}ms 应在预算+余量内`);
        assert.equal(proxy.connections, 1);
        assert.doesNotMatch(JSON.stringify(out) + stderr, /407|secret-host|fake-password|127\.0\.0\.1/);
      } finally {
        await proxy.close();
      }
    }, defaultMessages(), { noWelcome: true });
  }
});

test("C2：无预算同样尝试代理，失败最多多一个配置超时（可判定上界）", async () => {
  let directElapsedMs = 0;
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    configObj.imap.timeout = 1;
    configObj.imap.proxy = false;
    writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
    const started = Date.now();
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["list"], killAfterMs: 90_000 });
    directElapsedMs = Date.now() - started;
    assertCtx(out, "imap_connect_failed", "连接", "连接超时", "list");
    assert.equal(out.proxy_attempted, false);
    assert.ok(directElapsedMs < 1700, `直连对照 ${directElapsedMs}ms`);
  }, defaultMessages(), { noWelcome: true });

  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    const proxy = new FakeProxy({ mode: "stall" });
    const proxyPort = await proxy.listen();
    try {
      configObj.imap.timeout = 1;
      configObj.imap.proxy = `http://127.0.0.1:${proxyPort}`;
      writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
      const started = Date.now();
      const { out } = await runHelperWith(helperCopy, config, home, { args: ["list"], killAfterMs: 90_000 });
      const proxyElapsedMs = Date.now() - started;
      assertCtx(out, "imap_connect_failed", "连接", "连接超时", "list");
      assert.equal(out.proxy_attempted, true, "r1-B1：无预算也要记代理尝试过");
      assert.equal(out.last_connection_route, "proxy");
      assert.ok(proxyElapsedMs < directElapsedMs + 1000 + 700,
        `代理耗时 ${proxyElapsedMs}ms 对照直连 ${directElapsedMs}ms 超出上界`);
      assert.equal(proxy.connections, 1);
      assert.doesNotMatch(JSON.stringify(out), /fake-password|127\.0\.0\.1/);
    } finally {
      await proxy.close();
    }
  }, defaultMessages(), { noWelcome: true });
});

test("C2 离线：authority 含 CR/LF 不发 CONNECT；guard/预检失败不带路由字段", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json, socket, errno",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "sent = []",
      "m.socket.getaddrinfo = lambda *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 1))]",
      "class S:",
      "    def setblocking(self, f): pass",
      "    def connect_ex(self, sa): return 0",
      "    def settimeout(self, t): pass",
      "    def recv(self, n): return b''",
      "    def sendall(self, data): sent.append(data)",
      "    def close(self): pass",
      "    def fileno(self): return 1",
      "m.socket.socket = lambda *a, **kw: S()",
      "c = m._ConnectControl('imap.example.com\\r\\nX', 993, 1, False, None, ('127.0.0.1', 1))",
      "c.route = 'proxy'",
      "err = None",
      "try: c.create_socket(None)",
      "except BaseException as e: err = type(e).__name__",
      "m._set_ctx('list', 'a', {'label': 'L', 'address': 'a@x', 'imap': {'user': 'u'}}, 'a')",
      "pre = m._ctx_fields('连接', '超过内层时限')",
      "m._ROUTE = None",
      "try: m._err_ctx('imap_busy', '别的操作占着', '连接')",
      "except m.EmailError as e: busy = e.fields",
      "print(json.dumps({'sent': sent, 'err': err, 'pre': pre, 'busy': busy}))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.deepEqual(r.sent, [], "authority 非法时不发 CONNECT");
    assert.equal(r.err, "OSError");
    for (const fields of [r.pre, r.busy]) {
      assert.equal(Object.hasOwn(fields, "proxy_attempted"), false);
      assert.equal(Object.hasOwn(fields, "last_connection_route"), false);
    }
  });
});

test("C2 离线：TLS over CONNECT 的 SNI 用 IMAP host，不用代理 host", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json, socket",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "wrapped = []",
      "m.socket.getaddrinfo = lambda *a, **kw: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('127.0.0.1', 1))]",
      "class S:",
      "    def setblocking(self, f): pass",
      "    def connect_ex(self, sa): return 0",
      "    def settimeout(self, t): pass",
      "    def close(self): pass",
      "    def fileno(self): return 1",
      "m.socket.socket = lambda *a, **kw: S()",
      "c = m._ConnectControl('imap.example.com', 993, 1, True, None, ('127.0.0.1', 1))",
      "c.route = 'proxy'",
      "c._proxy_tunnel = lambda s: s",
      "class C:",
      "    ssl_context = type('X', (), {'wrap_socket': lambda self, s, server_hostname=None: (wrapped.append(server_hostname), s)[1]})()",
      "c.create_socket(C())",
      "print(json.dumps({'wrapped': wrapped}))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.deepEqual(r.wrapped, ["imap.example.com"]);
  });
});

// ── C3：卡住留线索，整批卡住后下一次改逐封 ──────────────────────────────────
test("C3：整批完全沉默报出步骤/模式/最后响应类型，不给半份清单，标记已武装", async () => {
  await withHarness(async ({ config, home, helperCopy, stateDir }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
    assert.equal(out.fetch_mode, "batch");
    assert.equal(out.fetch_issued, true);
    assert.equal(out.last_response_type, "NONE");
    assert.equal(out.fetch_responses_seen, 0);
    assert.equal(out.retry_fallback_armed, true);
    assert.equal(Object.hasOwn(out, "messages"), false, "不能回半份清单");
    assert.ok(existsSync(stateDir) && readdirSync(stateDir).some((f) => f.startsWith("charlie-email-retry-")));
    assert.doesNotMatch(JSON.stringify(out), /fake-password|已读邮件|伪造头邮件/);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });
});

test("C3：整批回一封后卡住，只记类型与条数；标记内容无凭据与邮件内容", async () => {
  await withHarness(async ({ config, home, helperCopy, stateDir }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
    assert.equal(out.fetch_mode, "batch");
    assert.equal(out.last_response_type, "FETCH");
    assert.equal(out.fetch_responses_seen, 1);
    assert.match(out.message, /取信方式：整批/);
    assert.match(out.message, /已安排下一次重试改用逐封取/);
    const name = readdirSync(stateDir).find((f) => f.startsWith("charlie-email-retry-"));
    assert.ok(name, "写了一次性标记");
    const raw = readFileSync(join(stateDir, name), "utf8");
    const marker = JSON.parse(raw);
    assert.deepEqual(Object.keys(marker).sort(),
      ["created", "expires", "fetch_mode", "first_error_code", "first_response_type", "v"].sort());
    assert.doesNotMatch(raw, /fake-password|伪造头邮件|已读邮件|test@example\.com/);
    assert.doesNotMatch(JSON.stringify(out), /伪造头邮件|未读邮件|已读邮件/);
  }, defaultMessages(), { stallAfterResponses: 1 });
});

test("C3：头 literal 的毒行流经 read(size) 也不改变最后响应类型（socket 级）", async () => {
  const messages = defaultMessages().map((m, i) => i === 2
    ? { ...m, raw: m.raw.replace("Content-Type: text/plain; charset=utf-8", "Content-Type: text/plain; charset=utf-8\r\n* BYE fake-response") }
    : m);
  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(out.last_response_type, "FETCH", "毒行在 literal 里不能覆盖 FETCH");
    assert.equal(out.fetch_responses_seen, 1);
    const literal = imap.events.find((e) => e.type === "headerLiteral" && e.uid === 3);
    assert.equal(literal?.containsPoison, true, "毒行确实写进了头 literal，流经了 read(size)");
    assert.doesNotMatch(JSON.stringify(out), /fake-response/);
  }, messages, { stallAfterResponses: 1 });
});

test("C3 离线：read(size) 的毒字节不参与提取，正向对照能记到真 BYE", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "ctl = m._ConnectControl('h', 993, 1, False, None, None)",
      "class Base:",
      "    def __init__(self, lines, poison): self.lines = list(lines); self.poison = poison; self.tagpre = 'A'",
      "    def readline(self): return self.lines.pop(0)",
      "    def read(self, size): return self.poison",
      "    def send(self, data): return len(data)",
      "C = type('C', (m._ConnectMixin, Base), {'_control': ctl})",
      "m._fetch_trace_begin('batch'); m._DIAG['fetch_issued'] = True",
      "c = C([b'* 3 FETCH (UID 3 FLAGS ()) BODY[HEADER.FIELDS (SUBJECT)] {21}\\r\\n', b' BODYSTRUCTURE text)\\r\\n'], b'* BYE fake-response\\r\\n')",
      "c.readline(); c.read(21); c.readline()",
      "poisoned = dict(m._DIAG)",
      "m._fetch_trace_begin('batch'); m._DIAG['fetch_issued'] = True",
      "d = C([b'* BYE fake-response\\r\\n'], b'')",
      "d.readline()",
      "print(json.dumps({'poisoned': poisoned, 'positive': m._DIAG}))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.equal(r.poisoned.last_response_type, "FETCH");
    assert.equal(r.poisoned.fetch_responses_seen, 1);
    assert.equal(r.positive.last_response_type, "BYE", "正向对照：真 BYE 必须被记下");
  });
});

test("C3 端到端：第一次整批卡住、第二次逐封取 → 完整列表，恰好两次连接", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.count, 3);
    assert.equal(imap.acceptedConnections, 2);
    assert.equal(imap.events.some((e) => e.type === "fetchBatch" && e.connection === 2), false,
      "第二个连接不能再发多序号 FETCH");
    assert.ok(imap.events.some((e) => e.type === "fetchHeaders" && e.uid === 3), "逐封路径确实发生");
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("C3：两次 helper 的原始输出里，成功那次带 fetch_retry=single_after_batch", async () => {
  await withHarness(async ({ config, home, helperCopy }) => {
    const first = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(first.out.error, "imap_timeout");
    const second = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(second.out.ok, true, JSON.stringify(second.out));
    assert.equal(second.out.fetch_retry, "single_after_batch");
    assert.equal(second.out.count, 3);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("C3 端到端：两次都卡住 → 第二次是 single，字段写明已改逐封，恰好两次", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, false);
    assert.equal(out.error, "imap_timeout");
    assert.equal(out.retried_with, "single");
    assert.equal(out.previous_fetch_mode, "batch");
    assert.equal(out.fetch_mode, "single");
    assert.equal(out.fetch_issued, true);
    assert.match(out.message, /已改用逐封取/);
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });
});

test("C3 端到端：第二次失败在取信之前，只带重入字段、不带 fetch_mode", async () => {
  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.ok, false);
    assert.equal(out.retried_with, "single");
    assert.equal(out.previous_fetch_mode, "batch");
    assert.equal(Object.hasOwn(out, "fetch_mode"), false);
    assert.match(out.message, /本次未走到取信/);
    assert.equal(imap.acceptedConnections, 2);
  }, defaultMessages(), {
    stallOn: (c) => (c.command === "FETCH" && c.connection === 1) || (c.command === "CAPABILITY" && c.connection === 2),
  });
});

test("C3 离线：预算在发出 FETCH 前耗尽，记 fetch_issued=false 且不武装", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json, time",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "now = [5000.0]; m.time.monotonic = lambda: now[0]",
      "class S: ",
      "    def settimeout(self, t): pass",
      "class C: state = 'SELECTED'; sock = S()",
      "deadline = m._Deadline(200)",
      "now[0] += 10",
      "m._set_ctx('list', 'a', {'label': 'L', 'address': 'a@x', 'imap': {'user': 'u'}}, 'a')",
      "fields = None",
      "try: m._fetch_batch(C(), ['1', '2'], 5, deadline, None)",
      "except m.EmailError as e: fields = e.fields; msg = str(e)",
      "m._set_ctx('read', 'a', {'label': 'L', 'address': 'a@x', 'imap': {'user': 'u'}}, 'a')",
      "read_fields = None",
      "try: m._begin_step(C(), 5, deadline, '取信')",
      "except m.EmailError as e: read_fields = e.fields",
      "print(json.dumps({'fields': fields, 'msg': msg, 'read_fields': read_fields, 'armed': m._ARMED}))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.equal(r.fields.fetch_mode, "batch");
    assert.equal(r.fields.fetch_issued, false);
    assert.equal(r.fields.last_response_type, "NONE");
    assert.match(r.msg, /请求尚未发出/);
    assert.equal(Object.hasOwn(r.fields, "retry_fallback_armed"), false);
    assert.equal(r.armed, null);
    assert.equal(Object.hasOwn(r.read_fields, "fetch_mode"), false, "read 的跟踪尚未开始时不带取信诊断");
  });
});

test("C3 离线：main 兜底路径也带齐诊断字段（r2-B2 的 sink 覆盖）", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json, io, contextlib, email",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "class S:",
      "    def settimeout(self, t): pass",
      "class C:",
      "    state = 'SELECTED'; sock = S()",
      "    def select(self, *a, **kw): return 'OK', [b'3']",
      "    def search(self, *a, **kw): return 'OK', [b'1 2 3']",
      "    def fetch(self, seqset, spec): raise RuntimeError('boom')",
      "    def uid(self, command, *a, **kw):",
      "        if str(command).upper() == 'SEARCH': return 'OK', [b'1 2 3']",
      "        raise RuntimeError('boom')",
      "    def close(self): pass",
      "    def logout(self): pass",
      "class G:",
      "    def acquire(self, deadline=None): pass",
      "    def release(self): pass",
      "m._load_config = lambda p: {}",
      "m._select_account = lambda cfg, req: ('a', {'imap': {'host': 'h', 'user': 'u', 'password': 'p'}}, 'a')",
      "m._ImapSessionGuard = lambda host: G()",
      "m._throttle_login = lambda path, deadline=None: None",
      "m._mark_login = lambda path: None",
      "m._connect_imap = lambda section, deadline=None, imap_proxy=m._UNSET: C()",
      "m.sys.argv = ['email.py', '--config', 'x', '--budget-ms', '2000', 'list']",
      "buf = io.StringIO()",
      "with contextlib.redirect_stdout(buf): m.main()",
      "print(buf.getvalue().strip())",
    ].join("\n");
    const out = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.equal(out.ok, false);
    assert.equal(out.error, "unexpected");
    assert.equal(out.step, "取信");
    assert.equal(out.fetch_mode, "batch");
    assert.equal(out.fetch_issued, true);
  });
});

test("C3：单封/read 卡住不写整批标记；整批标记消费后第三次回到批量", async () => {
  await withHarness(async ({ config, home, helperCopy, stateDir, imap }) => {
    const read = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "1000", "read", "--uid", "2", "--peek"],
    });
    assert.equal(read.out.fetch_mode, "single");
    assert.equal(read.out.fetch_issued, true);
    assert.equal(Object.hasOwn(read.out, "retry_fallback_armed"), false);
    assert.ok(!existsSync(stateDir) || readdirSync(stateDir).length === 0, "单封不写标记");
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });

  await withHarness(async ({ config, home, helperCopy, imap }) => {
    const first = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(first.out.error, "imap_timeout", "第一次整批卡住");
    const afterFirst = imap.events.length;
    const second = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(second.out.ok, true, JSON.stringify(second.out));
    assert.equal(second.out.fetch_retry, "single_after_batch");
    const fetches2 = imap.events.slice(afterFirst)
      .filter((e) => e.type === "command" && /^(?:UID )?FETCH /i.test(e.line)).map((e) => e.line);
    assert.ok(fetches2.length > 0 && fetches2.every((line) => !/^UID FETCH \d+,/.test(line)),
      `第二次确实逐封：${JSON.stringify(fetches2)}`);
    const afterSecond = imap.events.length;
    const third = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(third.out.ok, true, JSON.stringify(third.out));
    assert.equal(Object.hasOwn(third.out, "fetch_retry"), false, "标记消费后不再有 fetch_retry");
    assert.ok(imap.events.slice(afterSecond).some((e) => e.type === "fetchBatch" && e.connection === 3),
      "第三次同请求重新走批量");
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("C3：状态目录不可写时保留原始错误，retry_fallback_armed=false", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy, tmp }) => {
    const badDir = join(tmp, "not-a-directory");
    writeFileSync(badDir, "x");
    const { out } = await runHelperWith(helperCopy, config, home, {
      args: ["--budget-ms", "1000", "list"],
      env: { CHARLIE_EMAIL_RETRY_STATE_DIR: badDir },
    });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
    assert.equal(out.retry_fallback_armed, false);
    assert.match(out.message, /临时目录不可写/);
    assert.equal(configObj.imap.proxy, false);
  }, defaultMessages(), { stallAfterResponses: 1 });
});

test("C3：不传预算时诊断仍出现；第二次逐封被拒保留 imap_fetch_all_failed", async () => {
  await withHarness(async ({ config, configObj, home, helperCopy }) => {
    configObj.imap.timeout = 1;
    writeFileSync(config, JSON.stringify(configObj), { mode: 0o600 });
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["list"], killAfterMs: 90_000 });
    assertCtx(out, "imap_timeout", "取信", "连接超时", "list");
    assert.equal(out.fetch_mode, "batch", "诊断不随预算 opt-in");
    assert.ok(["NONE", "FETCH"].includes(out.last_response_type));
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" });

  await withRunnerHarness(async ({ runner, imap }) => {
    const out = await runner("list", { limit: 5 });
    assert.equal(out.error, "imap_fetch_all_failed", JSON.stringify(out));
    assert.equal(out.retried_with, "single");
    assert.equal(out.previous_fetch_mode, "batch");
    assert.match(out.message, /一封都没取到/);
    assert.equal(imap.acceptedConnections, 2, "不额外增加重试层");
  }, defaultMessages(), {
    stallOn: (c) => c.command === "FETCH" && c.connection === 1,
    refuseSingleSeq: (_seq, ctx) => ctx.connection === 2,
  });
});

// ── 复核 r1 阻断 F1/F2 的回归防线（设计 §7.3 / §7.4）────────────────────────
test("C2（F1）：直连被拒进入代理；generic OSError/abort/gaierror/TLS/IMAP 错误不进代理", async () => {
  await withHarness(async ({ helperCopy }) => {
    const proxy = new FakeProxy({ mode: "tunnel" });
    const proxyPort = await proxy.listen();
    try {
      const script = [
        "import importlib.util, sys, json, socket, ssl",
        "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
        "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
        "port = int(sys.argv[2])",
        "cases = [('refused', 'ConnectionRefusedError'), ('generic_os', 'OSError'),",
        "         ('abort', 'IMAP4.abort'), ('gaierror', 'gaierror'),",
        "         ('tls', 'SSLError'), ('cert', 'CertificateError'),",
        "         ('imap_error', 'IMAP4.error')]",
        "results = []",
        "for name, kind in cases:",
        "    calls = []",
        "    class FakeSock:",
        "        def settimeout(self, t): pass",
        "        def close(self): pass",
        "    class FakeClient:",
        "        sock = FakeSock()",
        "        state = 'AUTH'",
        "        def login(self, u, p): calls.append('LOGIN')",
        "        def close(self): pass",
        "        def logout(self): pass",
        "    def make_exc():",
        "        if kind == 'ConnectionRefusedError': return ConnectionRefusedError('refused')",
        "        if kind == 'OSError': return OSError('generic')",
        "        if kind == 'IMAP4.abort': return m.imaplib.IMAP4.abort('abort')",
        "        if kind == 'gaierror': return socket.gaierror('dns')",
        "        if kind == 'SSLError': return ssl.SSLError('tls')",
        "        if kind == 'CertificateError': return ssl.CertificateError('cert')",
        "        return m.imaplib.IMAP4.error('reject')",
        "    def fake_build(control, configured_timeout):",
        "        builds = [c for c in calls if isinstance(c, tuple) and c[0] == 'BUILD']",
        "        calls.append(('BUILD', control.route, control.proxy))",
        "        if not builds: raise make_exc()",
        "        return FakeClient()",
        "    m._build_tracked_client = fake_build",
        "    m._report_proxy_route = lambda: calls.append('PROXY_REPORT')",
        "    m._ImapSessionGuard = lambda host: type('G', (), {'acquire': lambda self, deadline=None: None, 'release': lambda self: None})()",
        "    m._throttle_login = lambda path, deadline=None: None",
        "    m._mark_login = lambda path: None",
        "    m._ROUTE = None",
        "    m._CTX['step'] = ''",
        "    section = {'host': 'imap.example.com', 'port': 143, 'ssl': False,",
        "               'user': 'u', 'password': 'fake-password', 'timeout': 5}",
        "    try:",
        "        m._connect_imap(section, None, ('127.0.0.1', port))",
        "        outcome = 'ok'",
        "    except m.EmailError as e:",
        "        outcome = {'code': e.code, 'message': str(e)}",
        "    builds = [list(c[1:]) for c in calls if isinstance(c, tuple) and c[0] == 'BUILD']",
        "    results.append({'name': name, 'builds': builds,",
        "                    'login': calls.count('LOGIN'),",
        "                    'reported': 'PROXY_REPORT' in calls,",
        "                    'route': m._ROUTE, 'outcome': outcome})",
        "print(json.dumps(results))",
      ].join("\n");
      const rows = JSON.parse(await runPythonCheck(helperCopy, script, [String(proxyPort)]));
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
      const refused = byName.refused;
      assert.deepEqual(refused.builds,
        [["direct", ["127.0.0.1", proxyPort]], ["proxy", ["127.0.0.1", proxyPort]]],
        `直连被拒必须再以 proxy 路由构造一次：${JSON.stringify(refused)}`);
      assert.equal(refused.reported, true, "被拒后写出代理路由 info 行");
      assert.deepEqual(refused.route, { proxy_attempted: true, last_connection_route: "proxy" });
      assert.equal(refused.login, 1, "只有构造成功的路由登录一次");
      assert.equal(refused.outcome, "ok");
      for (const name of ["generic_os", "abort", "gaierror", "tls", "cert", "imap_error"]) {
        const r = byName[name];
        assert.deepEqual(r.builds, [["direct", ["127.0.0.1", proxyPort]]],
          `${name} 不触发代理：${JSON.stringify(r)}`);
        assert.equal(r.reported, false, `${name} 不写代理路由 info 行`);
        assert.deepEqual(r.route, { proxy_attempted: false, last_connection_route: "direct" });
        assert.equal(r.outcome.code, "imap_connect_failed", `${name}: ${JSON.stringify(r)}`);
        assert.match(r.outcome.message, /最后使用的连接方式：直连。/);
        assert.doesNotMatch(r.outcome.message, /fake-password/);
        assert.equal(r.login, 0, `${name} 不应进入登录`);
      }
      assert.equal(proxy.connections, 0, "离线桩替换了构造，不应真的连代理");
    } finally {
      await proxy.close();
    }
  });
});

test("C3（F2）：过期的一次性标记不生效并被删除，第二次仍走整批", async () => {
  await withHarness(async ({ config, home, helperCopy, imap, stateDir }) => {
    const first = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(first.out.retry_fallback_armed, true, "第一次整批卡住写标记");
    const name = readdirSync(stateDir).find((f) => f.startsWith("charlie-email-retry-"));
    assert.ok(name, "标记文件存在");
    const markerPath = join(stateDir, name);
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    marker.expires = 1; // 固定改成过去时间，不依赖真实时钟也不等待 TTL
    writeFileSync(markerPath, JSON.stringify(marker));
    const { out } = await runHelperWith(helperCopy, config, home, { args: ["--budget-ms", "1000", "list"] });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(Object.hasOwn(out, "fetch_retry"), false, "过期标记不得切成逐封取");
    assert.equal(Object.hasOwn(out, "retried_with"), false, "过期标记不得留下重入字段");
    assert.equal(existsSync(markerPath), false, "过期标记被消费时删除");
    assert.ok(imap.events.some((e) => e.type === "fetchBatch" && e.connection === 2), "第二次仍走整批取");
    assert.doesNotMatch(JSON.stringify(out), /fake-password/);
  }, defaultMessages(), { stallOn: (c) => c.command === "FETCH" && c.connection === 1 });
});

test("C3（F2 离线）：一次性标记按账号/查询/文件夹/limit/动作隔离，不串也不误删", async () => {
  await withHarness(async ({ helperCopy }) => {
    const script = [
      "import importlib.util, sys, json, os",
      "spec = importlib.util.spec_from_file_location('h', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "sec = {'host': 'imap.example.com', 'port': 143, 'ssl': False, 'user': 'u'}",
      "def ctx(account, criterion='ALL', folder='INBOX', limit=20, action='list'):",
      "    return m._retry_marker_context(action, account, sec, folder, limit, criterion)",
      "a = ctx('acct-A')",
      "peers = {'account': ctx('acct-B'), 'query': ctx('acct-A', 'UNSEEN'),",
      "         'folder': ctx('acct-A', 'ALL', 'Other'),",
      "         'limit': ctx('acct-A', 'ALL', 'INBOX', 5),",
      "         'action': ctx('acct-A', 'ALL', 'INBOX', 20, 'read')}",
      "fps = [a['fingerprint']] + [p['fingerprint'] for p in peers.values()]",
      "r = {'armed': m._arm_retry_fallback(a, 'imap_timeout', 'NONE', 'batch'),",
      "     'fingerprints_unique': len(set(fps)) == len(fps)}",
      "for key, peer in peers.items():",
      "    r['consume_' + key] = m._consume_retry_marker(peer)",
      "    r['a_survives_' + key] = os.path.exists(a['path'])",
      "r['consume_self'] = m._consume_retry_marker(a)",
      "r['a_removed'] = not os.path.exists(a['path'])",
      "print(json.dumps(r))",
    ].join("\n");
    const r = JSON.parse(await runPythonCheck(helperCopy, script));
    assert.equal(r.armed, true, "标记写入成功");
    assert.equal(r.fingerprints_unique, true, "账号/查询/文件夹/limit/动作都进指纹");
    for (const key of ["account", "query", "folder", "limit", "action"]) {
      assert.equal(r["consume_" + key], false, `${key} 不同不得串标记`);
      assert.equal(r["a_survives_" + key], true, `${key} 不同不得删掉别人的标记`);
    }
    assert.equal(r.consume_self, true, "同指纹可消费");
    assert.equal(r.a_removed, true, "消费后标记被删除");
  });
});
