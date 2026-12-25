#!/usr/bin/env node
/**
 * build/tools/phone-relay-gateway.mjs —— 言出手机「远程网关」中继（mika-relay.v2）。
 *
 * 用途：让手机上的言出（Mika）通过互联网主动连到公网网关，charlie 的 phone /
 * phone_task 手把 MCP 地址指向网关就能 24/7 用，不再依赖局域网或 adb forward。
 *
 * 协议与 allbot-src/mobile/tools/relay/gateway.go 对齐（Apache-2.0 参考实现）：
 *   POST   /pair        {code} → {deviceToken, mcpUrl}（一次性配对码，5 分钟过期）
 *   GET    /device      WebSocket（子协议 mika-relay.v2，Bearer deviceToken）
 *   DELETE /device      Bearer deviceToken → 撤销配对
 *   POST/GET/DELETE /mcp（及 /api/v1*）→ 经 WebSocket 转给手机
 * 手机侧要求：网关必须是 HTTPS 源（根路径 /），返回的 mcpUrl 必须等于 <origin>/mcp；
 * 每个请求的 Authorization 头由手机自己的 RemoteAccess 校验，网关不碰手机访问令牌。
 *
 * 本文件零依赖（只用 Node 标准库，自己实现最小 WebSocket 服务端），
 * 部署到公网服务器上直接 `node phone-relay-gateway.mjs --listen ... --public-url ...`。
 *
 * 管理员接口（不在公网 Caddy 路由里暴露，只给本机运维用）：
 *   POST /admin/pairing-code  Authorization: Bearer <ownerKey> → {code, expiresIn}
 *   GET  /admin/status        Authorization: Bearer <ownerKey> → {paired, online}
 *   POST /admin/unpair        Authorization: Bearer <ownerKey> → 清掉已配对设备
 *
 * 用法：
 *   node build/tools/phone-relay-gateway.mjs --init-owner-key
 *   node build/tools/phone-relay-gateway.mjs --listen 127.0.0.1:18787 \
 *        --public-url https://relay.example.com --trust-proxy
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUBPROTOCOL = "mika-relay.v2";
export const MAX_BODY = 1_048_576;
export const MAX_FRAME = 2 * MAX_BODY;
export const PAIR_CODE_TTL_MS = 5 * 60_000;
export const REQUEST_TIMEOUT_MS = 65_000;

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const DEFAULT_LISTEN = "127.0.0.1:18787";
export const DEFAULT_DATA = join(homedir(), ".allbot", "dot", "phone-relay.json");
export const DEFAULT_OWNER_KEY_FILE = join(homedir(), ".allbot", "dot", "phone-relay-owner-key");

const REQUEST_HEADERS = new Set([
  "authorization", "origin", "x-mika-client", "content-type", "accept",
  "mcp-protocol-version", "mcp-method", "mcp-name", "mcp-session-id", "last-event-id",
]);
const RESPONSE_HEADERS = new Set([
  "content-type", "allow", "retry-after", "www-authenticate", "mcp-protocol-version",
]);

/** 43 字符 base64url（32 字节随机）：deviceToken / ownerKey / 请求 id 都用它。 */
export function secret() {
  return randomBytes(32).toString("base64url");
}

export function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function safeEqual(value, expectedHash) {
  if (typeof value !== "string" || value === "" || typeof expectedHash !== "string" || expectedHash === "") return false;
  const a = Buffer.from(digest(value), "utf8");
  const b = Buffer.from(expectedHash, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function safeHeaders(headers) {
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) return false;
  const entries = Object.entries(headers);
  if (entries.length > 16) return false;
  let total = 0;
  for (const [k, v] of entries) {
    if (typeof k !== "string" || typeof v !== "string") return false;
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) return false;
    total += k.length + v.length;
  }
  return total <= 8192;
}

/** 手机端接受的路径：/mcp 或 /api/v1...（见 RelayClient.kt relayPath）。 */
export function relayPath(path) {
  return path === "/mcp" || path === "/api/v1" || path.startsWith("/api/v1/");
}

/** 规范化公网源：只接受 HTTPS（或本机 HTTP 开发模式），去掉默认端口，拒绝路径/查询/片段/用户信息。 */
export function normalizeOrigin(raw, listenHost, allowLocalHttp = false) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("public-url 不是合法 URL");
  }
  const scheme = u.protocol.replace(":", "").toLowerCase();
  const localHttp = allowLocalHttp && scheme === "http" && u.hostname === "127.0.0.1" && listenHost === "127.0.0.1";
  if (scheme !== "https" && !localHttp) throw new Error("public-url 必须是 HTTPS 源（开发模式仅允许 127.0.0.1 HTTP）");
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || (u.pathname !== "" && u.pathname !== "/")) {
    throw new Error("public-url 只能写源地址（不要带路径、查询或账号）");
  }
  const host = u.hostname.toLowerCase();
  let port = u.port;
  if ((scheme === "https" && port === "443") || (scheme === "http" && port === "80")) port = "";
  const origin = `${scheme}://${host}${port === "" ? "" : `:${port}`}`;
  return { origin, hostHeader: port === "" ? host : `${host}:${port}` };
}

/** 读/写状态文件（只存已配对设备的 token 哈希，不存手机访问令牌）。 */
export function openStore(path) {
  let state = {};
  if (existsSync(path)) {
    state = JSON.parse(readFileSync(path, "utf8"));
    if (state === null || typeof state !== "object" || Array.isArray(state)) throw new Error("状态文件格式不对");
  }
  return {
    view: () => ({ ...state }),
    update(mutator) {
      const next = { ...state };
      mutator(next);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify(next), { encoding: "utf8", mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* Windows 忽略 */ }
      renameSync(tmp, path);
      state = next;
    },
  };
}

// ── 最小 WebSocket 服务端（RFC 6455，仅文本帧 + ping/pong/close） ──────────────

export function wsAccept(key) {
  return createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
}

export class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    this.lastSeen = Date.now();
    this.onMessage = () => {};
    this.onClose = () => {};
    socket.setNoDelay?.(true);
    socket.on("data", (chunk) => this.feed(chunk));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
  }

  finish() {
    if (this.closed) return;
    this.closed = true;
    try { this.onClose(); } catch { /* ignore */ }
    try { this.socket.destroy(); } catch { /* ignore */ }
  }

  /** 发一个帧（服务端帧不加掩码）。 */
  sendFrame(opcode, payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
      return true;
    } catch {
      this.finish();
      return false;
    }
  }

  sendText(text) {
    return this.sendFrame(0x1, Buffer.from(String(text), "utf8"));
  }

  close(code = 1000) {
    if (this.closed) return;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code, 0);
    this.sendFrame(0x8, body);
    this.finish();
  }

  feed(chunk) {
    if (this.closed) return;
    this.lastSeen = Date.now();
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      if ((b0 & 0x70) !== 0) return this.close(1002); // 扩展位必须为 0
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (!masked) return this.close(1002); // 客户端帧必须掩码
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return this.close(1009);
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_FRAME) return this.close(1009);
      if (this.buf.length < offset + 4 + len) return;
      const mask = this.buf.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = this.buf[offset + i] ^ mask[i & 3];
      this.buf = this.buf.subarray(offset + len);

      if (opcode === 0x9) { this.sendFrame(0xa, payload); continue; } // ping → pong
      if (opcode === 0xa) { continue; } // pong
      if (opcode === 0x8) { this.close(1000); return; } // close
      if (opcode === 0x2) return this.close(1003); // 不收二进制
      if (opcode === 0x1) {
        if (this.fragments.length > 0) return this.close(1002);
        if (fin) {
          this.emitText(payload);
        } else {
          this.fragments = [payload];
          this.fragmentBytes = payload.length;
        }
        continue;
      }
      if (opcode === 0x0) {
        if (this.fragments.length === 0) return this.close(1002);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_FRAME) return this.close(1009);
        this.fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          this.fragments = [];
          this.fragmentBytes = 0;
          this.emitText(whole);
        }
        continue;
      }
      return this.close(1002);
    }
  }

  emitText(payload) {
    let text;
    try {
      text = payload.toString("utf8");
    } catch {
      return this.close(1007);
    }
    try { this.onMessage(text); } catch { this.close(1011); }
  }
}

// ── 网关主体 ─────────────────────────────────────────────────────────────────

/**
 * 起一个网关实例（测试用 listenPort 0 + allowLocalHttp 可连 127.0.0.1 HTTP）。
 * @param {{base: string, hostHeader: string, dataPath: string, ownerKey: string, trustProxy?: boolean}} opts
 */
export function createRelayGateway(opts) {
  const store = openStore(opts.dataPath);
  const ownerHash = digest(opts.ownerKey);
  const trustProxy = opts.trustProxy === true;
  const now = opts.now ?? (() => Date.now());

  /** @type {{ws: WsConnection, pending: Map<string, (f: any) => void>, done: boolean, close: () => void} | null} */
  let device = null;
  let pairCodeHash = "";
  let pairCodeUntil = 0;
  const limits = new Map();

  const clientOf = (req) => {
    let addr = String(req.socket.remoteAddress ?? "");
    addr = addr.replace(/^::ffff:/, "");
    const isLocal = addr === "127.0.0.1" || addr === "::1" || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.|f[cd]|fe[89ab])/i.test(addr);
    if (trustProxy && isLocal) {
      const values = req.headers["x-forwarded-for"];
      const raw = Array.isArray(values) ? values[values.length - 1] : values;
      if (typeof raw === "string" && raw.trim() !== "") {
        const parts = raw.split(",");
        addr = parts[parts.length - 1].trim();
      }
    }
    if (addr.includes(":")) {
      const parts = addr.split(":");
      addr = `${parts.slice(0, 4).join(":")}::/64`;
    }
    return addr;
  };

  const limited = (req, category, count) => {
    const t = now();
    const key = `${category}:${clientOf(req)}`;
    for (const [k, v] of limits) if (v.until <= t) limits.delete(k);
    if (limits.size >= 1024) return true;
    const cur = limits.get(key) ?? { count: 0, until: t + 60_000 };
    cur.count += 1;
    limits.set(key, cur);
    return cur.count > count;
  };

  const failure = (res, status, code) => {
    sendJson(res, status, { error: code });
  };

  const clearDevice = (deviceToken = "") => {
    const state = store.view();
    if (deviceToken !== "" && !safeEqual(deviceToken, state.device_hash)) return false;
    store.update((d) => { delete d.device_hash; });
    pairCodeHash = "";
    const old = device;
    device = null;
    old?.close();
    return true;
  };

  const handleAdmin = (req, res, path) => {
    const token = bearerOf(req);
    if (!safeEqual(token, ownerHash)) return failure(res, 401, "unauthorized");
    if (path === "/admin/pairing-code" && req.method === "POST") {
      const code = secret();
      pairCodeHash = digest(code);
      pairCodeUntil = now() + PAIR_CODE_TTL_MS;
      return sendJson(res, 200, { code, expiresIn: Math.round(PAIR_CODE_TTL_MS / 1000) });
    }
    if (path === "/admin/status" && req.method === "GET") {
      return sendJson(res, 200, {
        paired: typeof store.view().device_hash === "string",
        online: device !== null && !device.done,
      });
    }
    if (path === "/admin/unpair" && req.method === "POST") {
      clearDevice();
      return sendJson(res, 200, { ok: true });
    }
    return failure(res, 404, "not_found");
  };

  const handlePair = async (req, res) => {
    if (req.method !== "POST") return failure(res, 405, "method_not_allowed");
    if (req.headers.origin !== undefined || limited(req, "pair", 5)) return failure(res, 403, "access_denied");
    const body = await readBody(req, 16 * 1024);
    if (body === null) return failure(res, 400, "invalid_request");
    let input;
    try {
      input = JSON.parse(body.toString("utf8"));
    } catch {
      return failure(res, 400, "invalid_request");
    }
    if (input === null || typeof input !== "object" || Array.isArray(input) || typeof input.code !== "string") {
      return failure(res, 400, "invalid_request");
    }
    if (now() >= pairCodeUntil || !safeEqual(input.code, pairCodeHash)) {
      return failure(res, 403, "invalid_pairing_code");
    }
    const deviceToken = secret();
    try {
      store.update((d) => {
        if (typeof d.device_hash === "string" && d.device_hash !== "") throw new Error("already_paired");
        d.device_hash = digest(deviceToken);
      });
    } catch {
      return failure(res, 409, "pairing_unavailable");
    }
    pairCodeHash = "";
    pairCodeUntil = 0;
    return sendJson(res, 200, { deviceToken, mcpUrl: `${opts.base}/mcp` });
  };

  const handleDeviceDelete = (req, res) => {
    if (req.method !== "DELETE") return failure(res, 405, "method_not_allowed");
    if (req.headers.origin !== undefined || !safeEqual(bearerOf(req), store.view().device_hash)) {
      return failure(res, 401, "invalid_device_token");
    }
    clearDevice(bearerOf(req));
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
  };

  const handleProxy = async (req, res, path, query) => {
    if (limited(req, "relay", 240)) {
      res.setHeader("Retry-After", "60");
      return failure(res, 429, "rate_limited");
    }
    if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) {
      res.setHeader("Allow", "GET, POST, DELETE");
      return failure(res, 405, "method_not_allowed");
    }
    if (query.length > 8192) return failure(res, 414, "query_too_large");
    const body = await readBody(req, MAX_BODY);
    if (body === null) return failure(res, 413, "body_too_large");
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (REQUEST_HEADERS.has(lower) && v !== undefined) {
        headers[lower] = Array.isArray(v) ? v.join(", ") : String(v);
      }
    }
    if (!safeHeaders(headers)) return failure(res, 400, "invalid_headers");
    const link = device;
    if (link === null || link.done) return failure(res, 503, "device_offline");
    if (link.pending.size >= 8) return failure(res, 429, "device_busy");
    const id = secret();
    let replyResolve;
    const reply = new Promise((resolve) => { replyResolve = resolve; link.pending.set(id, resolve); });
    const frame = {
      type: "request",
      id,
      method: req.method,
      path,
      query,
      headers,
      body: body.toString("base64"),
      status: 0,
      client: clientOf(req),
    };
    const timer = setTimeout(() => {
      link.pending.delete(id);
      try { link.ws.sendText(JSON.stringify({ type: "cancel", id, body: "" })); } catch { /* ignore */ }
      if (!res.headersSent) failure(res, 504, "delivery_unknown");
      replyResolve(null);
    }, REQUEST_TIMEOUT_MS);
    const onGone = () => {
      clearTimeout(timer);
      link.pending.delete(id);
      if (!res.headersSent) failure(res, 502, "delivery_unknown");
      replyResolve(null);
    };
    link.gone.push(onGone);
    if (!link.ws.sendText(JSON.stringify(frame))) {
      clearTimeout(timer);
      link.pending.delete(id);
      link.gone = link.gone.filter((fn) => fn !== onGone);
      return failure(res, 502, "delivery_unknown");
    }
    const f = await reply;
    clearTimeout(timer);
    link.gone = link.gone.filter((fn) => fn !== onGone);
    if (f === null || res.headersSent) return;
    for (const [k, v] of Object.entries(f.headers ?? {})) {
      if (RESPONSE_HEADERS.has(k.toLowerCase()) && typeof v === "string") res.setHeader(k, v);
    }
    res.statusCode = f.status;
    res.end(f.body ?? Buffer.alloc(0));
  };

  const handleRequest = (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    if (opts.base.startsWith("https://")) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    const host = String(req.headers.host ?? "").toLowerCase();
    if (host !== opts.hostHeader.toLowerCase()) return failure(res, 400, "invalid_host");
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    const path = url.pathname;
    if (path === "/healthz") {
      if (req.method !== "GET") return failure(res, 405, "method_not_allowed");
      return sendJson(res, 200, { status: "ok" });
    }
    if (path === "/pair") {
      void handlePair(req, res).catch(() => { if (!res.headersSent) failure(res, 500, "gateway_error"); });
      return;
    }
    if (path === "/device") return handleDeviceDelete(req, res);
    if (path.startsWith("/admin/")) return handleAdmin(req, res, path);
    if (relayPath(path)) {
      void handleProxy(req, res, path, url.search.startsWith("?") ? url.search.slice(1) : "").catch(() => {
        if (!res.headersSent) failure(res, 500, "gateway_error");
      });
      return;
    }
    return failure(res, 404, "not_found");
  };

  const server = createServer(handleRequest);

  server.on("upgrade", (req, socket, head) => {
    const host = String(req.headers.host ?? "").toLowerCase();
    const url = new URL(req.url ?? "/", "http://gateway.invalid");
    if (host !== opts.hostHeader.toLowerCase() || url.pathname !== "/device") {
      socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (req.headers.origin !== undefined) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!safeEqual(bearerOf(req), store.view().device_hash)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const offered = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((s) => s.trim());
    if (!offered.includes(SUBPROTOCOL)) {
      socket.write("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || key === "") {
      socket.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n` +
      `Sec-WebSocket-Protocol: ${SUBPROTOCOL}\r\n\r\n`,
    );
    const ws = new WsConnection(socket);
    const link = {
      ws,
      pending: new Map(),
      gone: [],
      done: false,
      close: () => {
        if (link.done) return;
        link.done = true;
        for (const fn of link.gone) { try { fn(); } catch { /* ignore */ } }
        link.gone = [];
        for (const resolve of link.pending.values()) { try { resolve(null); } catch { /* ignore */ } }
        link.pending.clear();
        ws.close(1000);
      },
    };
    ws.onClose = () => {
      if (link.done) return;
      link.done = true;
      for (const fn of link.gone) { try { fn(); } catch { /* ignore */ } }
      link.gone = [];
      for (const resolve of link.pending.values()) { try { resolve(null); } catch { /* ignore */ } }
      link.pending.clear();
      if (device === link) device = null;
    };
    ws.onMessage = (text) => {
      let f;
      try { f = JSON.parse(text); } catch { return ws.close(1008); }
      if (f === null || typeof f !== "object" || Array.isArray(f) || f.type !== "response" ||
          typeof f.id !== "string" || f.id === "" || !safeHeaders(f.headers ?? {}) ||
          !Number.isInteger(f.status) || f.status < 200 || f.status > 599) {
        return ws.close(1008);
      }
      let body;
      try { body = typeof f.body === "string" ? Buffer.from(f.body, "base64") : Buffer.alloc(0); } catch { return ws.close(1008); }
      if (body.length > MAX_BODY) return ws.close(1008);
      const resolve = link.pending.get(f.id);
      if (resolve !== undefined) {
        link.pending.delete(f.id);
        resolve({ status: f.status, headers: f.headers ?? {}, body });
      }
    };
    const previous = device;
    device = link;
    previous?.close();
    const pinger = setInterval(() => {
      if (link.done) return;
      if (now() - ws.lastSeen > 70_000) return link.close();
      ws.sendFrame(0x9, Buffer.alloc(0));
    }, 25_000);
    pinger.unref?.();
    ws.onClose = ((orig) => () => { clearInterval(pinger); orig(); })(ws.onClose);
    if (head !== undefined && head.length > 0) ws.feed(head);
  });

  return { server, store, clearDevice, get online() { return device !== null && !device.done; } };
}

function bearerOf(req) {
  const h = req.headers.authorization;
  if (typeof h !== "string") return "";
  if (h.length > 7 && h.slice(0, 7).toLowerCase() === "bearer ") return h.slice(7).trim();
  return "";
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) { failed = true; resolve(null); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on("error", () => { if (!failed) { failed = true; resolve(null); } });
  });
}

/** 解析 --listen 地址。 */
function parseListen(raw) {
  const s = String(raw ?? "").trim();
  const idx = s.lastIndexOf(":");
  if (idx <= 0) throw new Error("--listen 要写成 host:port");
  return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
}

export async function startGateway(options) {
  const { origin: base, hostHeader } = normalizeOrigin(options.publicUrl, options.listenHost, options.allowLocalHttp === true);
  const gw = createRelayGateway({
    base,
    hostHeader,
    dataPath: options.dataPath ?? DEFAULT_DATA,
    ownerKey: options.ownerKey,
    trustProxy: options.trustProxy === true,
  });
  await new Promise((resolvePromise, reject) => {
    gw.server.once("error", reject);
    gw.server.listen(options.listenPort ?? 0, options.listenHost ?? "127.0.0.1", resolvePromise);
  });
  const addr = gw.server.address();
  return {
    port: typeof addr === "object" && addr !== null ? addr.port : 0,
    base,
    hostHeader,
    gateway: gw,
    close: () => new Promise((r) => {
      gw.clearDevice();
      gw.server.closeAllConnections?.();
      gw.server.close(() => r());
    }),
  };
}

export function createOwnerKeyFile(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) throw new Error(`owner key 已存在，不覆盖：${path}`);
  const key = secret();
  writeFileSync(path, `${key}\n`, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* Windows 忽略 */ }
  return path;
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} 后面要跟一个值`);
  return v;
}

async function main(argv) {
  const ownerFile = resolve(argValue(argv, "--owner-key-file") ?? DEFAULT_OWNER_KEY_FILE);
  if (argv.includes("--init-owner-key")) {
    const path = createOwnerKeyFile(ownerFile);
    console.log(JSON.stringify({ ok: true, owner_key_file: path }));
    return;
  }
  const listenRaw = argValue(argv, "--listen") ?? DEFAULT_LISTEN;
  const listen = parseListen(listenRaw);
  const publicUrl = argValue(argv, "--public-url");
  if (publicUrl === undefined) throw new Error("--public-url 必填（例如 https://relay.example.com）");
  const ownerKey = readFileSync(ownerFile, "utf8").trim();
  if (ownerKey.length < 32) throw new Error("owner key 不存在或太短，先用 --init-owner-key");
  const allowLocalHttp = argv.includes("--local-http");
  const { origin, hostHeader } = normalizeOrigin(publicUrl, listen.host, allowLocalHttp);
  const gw = createRelayGateway({
    base: origin,
    hostHeader,
    dataPath: resolve(argValue(argv, "--data") ?? DEFAULT_DATA),
    ownerKey,
    trustProxy: argv.includes("--trust-proxy"),
  });
  await new Promise((resolvePromise) => gw.server.listen(listen.port, listen.host, resolvePromise));
  console.log(`phone-relay gateway listening on ${listen.host}:${listen.port} (public ${origin})`);
  const stop = () => { gw.clearDevice(); gw.server.close(() => process.exit(0)); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`phone-relay gateway 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
