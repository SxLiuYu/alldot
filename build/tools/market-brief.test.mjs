// market-brief.test.mjs —— 确定性行情简报的验收。
// 覆盖：正常全量、涨跌家数缺失降级新浪、--push 首次推/无变化不推/变化推、HTTP 失败不静默。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  INDICES,
  assessSnapshot,
  composeBrief,
  evaluateChange,
  evaluateSlice,
  expiresAtFor,
  fetchMarket,
  loadCalendar,
  main,
  runSlice,
  sliceBucket,
} from "./market-brief.mjs";

const EM_SAMPLE = {
  rc: 0,
  data: {
    total: 3,
    diff: [
      { f2: 3568.6, f3: -0.42, f4: -15.05, f12: "000001", f14: "上证指数", f104: 601, f105: 1680, f106: 72 },
      { f2: 10342.91, f3: -1.29, f4: -135.09, f12: "399001", f14: "深证成指", f104: 670, f105: 2207, f106: 62 },
      { f2: 2199.36, f3: -1.73, f4: -38.69, f12: "399006", f14: "创业板指", f104: 287, f105: 1108, f106: 15 },
    ],
  },
};

const SINA_BODY = [
  'var hq_str_sh000001="上证指数,3500.00,3583.65,3568.60,3590.00,3500.00";',
  'var hq_str_sz399001="深证成指,10400.00,10478.00,10342.91,10450.00,10300.00";',
  'var hq_str_sz399006="创业板指,2230.00,2238.05,2199.36,2240.00,2190.00";',
].join("\n");

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function fakeReadFile() {
  return (path) => {
    const p = String(path).replace(/\\/g, "/");
    if (p.endsWith("/.allbot/dot/config.json")) {
      return JSON.stringify({ notify: { feishu_app_chat_id: "oc_test_chat" } });
    }
    if (p.endsWith("/.allbot/allbot.json")) {
      return JSON.stringify({ gateway: { auth: { token: "gw-tok" } } });
    }
    if (p.endsWith("/.allbot/dot/bridge-token")) return "bridge-tok\n";
    throw new Error(`没准备这个文件：${p}`);
  };
}

function makeFetch({ em = () => jsonRes(EM_SAMPLE), sina = () => new Response(SINA_BODY, { status: 200 }), bridge } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("push2.eastmoney.com")) return em(new URL(url));
    if (String(url).includes("hq.sinajs.cn")) return sina(new URL(url));
    if (String(url).includes("outbox/events")) {
      if (bridge) return bridge(url, init);
      return jsonRes({ accepted: true }, 202);
    }
    throw new Error(`意外请求：${url}`);
  };
  return { fetchImpl, calls };
}

function makeTmpDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "market-brief-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("正常全量：东财指数 + 两市涨跌家数（沪+深求和，不算创业板）", async () => {
  const { fetchImpl, calls } = makeFetch();
  const snap = await fetchMarket({ fetchImpl });
  assert.equal(snap.source, "eastmoney");
  assert.equal(snap.indices.length, 3);
  assert.deepEqual(snap.indices.map((i) => [i.code, i.last, i.pct]), [
    ["sh000001", 3568.6, -0.42],
    ["sz399001", 10342.91, -1.29],
    ["sz399006", 2199.36, -1.73],
  ]);
  assert.deepEqual(snap.breadth, { up: 601 + 670, down: 1680 + 2207, flat: 72 + 62 });
  assert.equal(calls.length, 1);

  const text = composeBrief(snap);
  assert.match(text, /^上证 3568\.60 -0\.42%，深证成指 10342\.91 -1\.29%，创业板指 2199\.36 -1\.73%。/);
  assert.match(text, /两市上涨 1271 家、下跌 3887 家、平盘 134 家。/);
  assert.match(text, /创业板指跌幅最深/);
  assert.match(text, /深市弱于沪市/);
  assert.match(text, /个股普跌/);
});

test("涨跌家数缺失降级：东财失败走新浪，点位照出、家数写明没取到", async (t) => {
  const { fetchImpl, calls } = makeFetch({
    em: () => jsonRes({ error: "boom" }, 500),
    sina: () => new Response(Buffer.from(SINA_BODY, "ascii"), { status: 200 }),
  });
  const snap = await fetchMarket({ fetchImpl });
  assert.equal(snap.source, "sina");
  assert.equal(snap.breadth, null);
  assert.equal(snap.indices[0].last, 3568.6);
  assert.ok(snap.indices.every((i) => typeof i.pct === "number"));
  // 东财重试一次（2 次）+ 新浪成功 1 次
  assert.equal(calls.filter((c) => c.url.includes("eastmoney")).length, 2);
  const sinaCall = calls.find((c) => c.url.includes("sina"));
  assert.equal(sinaCall.init.headers.Referer, "https://finance.sina.com.cn");

  const text = composeBrief(snap);
  assert.match(text, /上证 3568\.60 -0\.42%/);
  assert.match(text, /两市涨跌家数没取到。/);
  assert.doesNotMatch(text, /两市上涨/);
});

test("evaluateChange：方向和阈值判定", () => {
  const base = {
    indices: {
      sh000001: { last: 3000, pct: -0.1 },
      sz399001: { last: 10000, pct: -0.2 },
      sz399006: { last: 2000, pct: -0.3 },
    },
    breadth: { up: 500, down: 500, flat: 10 },
  };
  const snap = (pcts, breadth = { up: 500, down: 500, flat: 10 }) => ({
    indices: [
      { code: "sh000001", name: "上证", last: 3000, pct: pcts[0] },
      { code: "sz399001", name: "深证成指", last: 10000, pct: pcts[1] },
      { code: "sz399006", name: "创业板指", last: 2000, pct: pcts[2] },
    ],
    breadth,
  });

  assert.equal(evaluateChange(null, snap([1, 2, 3])).shouldPush, true);

  assert.equal(evaluateChange(base, snap([-0.1, -0.2, -0.3])).shouldPush, false);

  // 符号翻转：-0.1 → +0.1
  const flip = evaluateChange(base, snap([0.1, -0.2, -0.3]));
  assert.equal(flip.shouldPush, true);
  assert.match(flip.reason, /方向翻转/);

  // 同向但变化 ≥ 0.5 个百分点：-0.2 → -0.75
  const delta = evaluateChange(base, snap([-0.1, -0.75, -0.3]));
  assert.equal(delta.shouldPush, true);
  assert.match(delta.reason, /涨跌幅变化/);

  // 变化 < 0.5 不推：-0.2 → -0.5
  assert.equal(evaluateChange(base, snap([-0.1, -0.5, -0.3])).shouldPush, false);

  // 涨跌家数比例跨过 0.5：0.5 → 0.25
  const breadthDelta = evaluateChange(base, snap([-0.1, -0.2, -0.3], { up: 250, down: 750, flat: 10 }));
  assert.equal(breadthDelta.shouldPush, true);
  assert.match(breadthDelta.reason, /比例明显变化/);

  // 多空翻转：0.6 → 0.4
  const prevBull = { ...base, breadth: { up: 600, down: 400, flat: 10 } };
  const reversal = evaluateChange(prevBull, snap([-0.1, -0.2, -0.3], { up: 400, down: 600, flat: 10 }));
  assert.equal(reversal.shouldPush, true);
  assert.match(reversal.reason, /多空翻转/);
});

test("--push 首次运行：无状态时推送并由桥 v2 提交 notice，写入状态文件", async (t) => {
  const dir = makeTmpDir(t);
  const statePath = join(dir, "state", "market-brief.json");
  const { fetchImpl, calls } = makeFetch();
  const logs = [];
  const res = await main({
    push: true,
    fetchImpl,
    homeDir: dir,
    readFile: fakeReadFile(),
    env: {},
    statePath,
    log: (l) => logs.push(l),
  });
  assert.equal(res.pushed, true);
  assert.match(res.reason, /首次运行/);
  const bridgeCalls = calls.filter((c) => c.url.includes("outbox/events"));
  assert.equal(bridgeCalls.length, 1);
  const body = JSON.parse(bridgeCalls[0].init.body);
  assert.equal(body.kind, "notice");
  assert.equal(body.chatId, "oc_test_chat");
  assert.match(body.text, /上证 3568\.60 -0\.42%/);
  assert.equal(existsSync(statePath), true);
  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(saved.indices.sh000001.pct, -0.42);
  assert.deepEqual(saved.breadth, { up: 1271, down: 3887, flat: 134 });
  assert.match(logs.join("\n"), /\[pushed via bridge v2\]/);
});

test("--push 无显著变化：同一份数据再跑不推、不调桥、不改状态文件", async (t) => {
  const dir = makeTmpDir(t);
  const statePath = join(dir, "state", "market-brief.json");
  const stateDir = join(dir, "state");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(stateDir, { recursive: true });
  const prevState = {
    updatedAt: "2026-12-25T05:30:00.000Z",
    source: "eastmoney",
    indices: {
      sh000001: { last: 3568.6, pct: -0.42 },
      sz399001: { last: 10342.91, pct: -1.29 },
      sz399006: { last: 2199.36, pct: -1.73 },
    },
    breadth: { up: 1271, down: 3887, flat: 134 },
  };
  writeFileSync(statePath, JSON.stringify(prevState, null, 2), "utf8");

  const { fetchImpl, calls } = makeFetch();
  const logs = [];
  const res = await main({
    push: true,
    fetchImpl,
    homeDir: dir,
    readFile: fakeReadFile(),
    env: {},
    statePath,
    log: (l) => logs.push(l),
  });
  assert.equal(res.pushed, false);
  assert.equal(calls.filter((c) => c.url.includes("outbox/events")).length, 0);
  assert.match(logs.join("\n"), /无显著变化，不推送/);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), prevState);
});

test("--push 有变化：某指数涨跌方向翻转时推送", async (t) => {
  const dir = makeTmpDir(t);
  const statePath = join(dir, "state", "market-brief.json");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(
    statePath,
    JSON.stringify({
      updatedAt: "2026-12-25T05:30:00.000Z",
      indices: {
        sh000001: { last: 3568.6, pct: 0.2 },
        sz399001: { last: 10342.91, pct: -1.29 },
        sz399006: { last: 2199.36, pct: -1.73 },
      },
      breadth: { up: 1271, down: 3887, flat: 134 },
    }),
    "utf8",
  );

  const { fetchImpl, calls } = makeFetch();
  const res = await main({
    push: true,
    fetchImpl,
    homeDir: dir,
    readFile: fakeReadFile(),
    env: {},
    statePath,
    log: () => {},
  });
  assert.equal(res.pushed, true);
  assert.match(res.reason, /方向翻转/);
  const bridgeCalls = calls.filter((c) => c.url.includes("outbox/events"));
  assert.equal(bridgeCalls.length, 1);
  assert.equal(JSON.parse(bridgeCalls[0].init.body).kind, "notice");
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).indices.sh000001.pct, -0.42);
});

test("HTTP 失败不静默：数据源全挂抛清晰错误；桥失败抛错且不写状态", async (t) => {
  const { fetchImpl, calls } = makeFetch({
    em: () => jsonRes({ error: "boom" }, 500),
    sina: () => new Response("bad gateway", { status: 502 }),
  });
  await assert.rejects(() => main({ fetchImpl, log: () => {} }), /行情数据没取到：东财.*HTTP 500.*新浪.*HTTP 502/);
  assert.equal(calls.filter((c) => c.url.includes("eastmoney")).length, 2);
  assert.equal(calls.filter((c) => c.url.includes("sina")).length, 2);

  const dir = makeTmpDir(t);
  const statePath = join(dir, "state", "market-brief.json");
  const failingBridge = makeFetch({
    bridge: () => jsonRes({ ok: false, error: "bad_event" }, 400),
  });
  await assert.rejects(
    () =>
      main({
        push: true,
        fetchImpl: failingBridge.fetchImpl,
        homeDir: dir,
        readFile: fakeReadFile(),
        env: {},
        statePath,
        log: () => {},
      }),
    /出口事件提交失败.*HTTP 400/,
  );
  assert.equal(existsSync(statePath), false);
});

// ======================= 切片模式（任务2 v6） =======================

const TRADE_DAY = "2026-12-25";
const CAL_DAY = { year: 2026, holidays: [], tradingDays: [TRADE_DAY, "2026-12-24"] };

function shDate(dateStr, hhmm) {
  return new Date(Date.parse(`${dateStr}T${hhmm}:00+08:00`));
}

function emPayload({
  pcts = [-0.42, -1.29, -1.73],
  prev = [3583.65, 10478.0, 2238.05],
  last = [3568.6, 10342.91, 2199.36],
  up = 1271,
  down = 3887,
  flat = 134,
  quoteSec,
  noQuote = false,
  noFlat = false,
} = {}) {
  const row = (code, name, idx, f104, f105, f106) => ({
    f2: last[idx],
    f3: pcts[idx],
    f12: code,
    f14: name,
    f18: prev[idx],
    f104,
    f105,
    f106,
    ...(noQuote ? {} : { f124: quoteSec }),
  });
  return {
    rc: 0,
    data: {
      total: 3,
      diff: [
        row("000001", "上证指数", 0, up, down, noFlat ? undefined : flat),
        row("399001", "深证成指", 1, 0, 0, 0),
        row("399006", "创业板指", 2, 0, 0, 0),
      ],
    },
  };
}

function sliceRig(t, { calendar, useDefaultCalendar = false } = {}) {
  const dir = makeTmpDir(t);
  const sdir = join(dir, "market-brief");
  const cal = useDefaultCalendar ? undefined : calendar ?? CAL_DAY;
  let now = shDate(TRADE_DAY, "09:35");
  let market = { pcts: [-0.42, -1.29, -1.73], up: 1271, down: 3887, flat: 134, ageSec: 20 };
  let respond = () => ({ outcome: "sent", detail: "HTTP 202" });
  const sent = [];
  const seenStates = [];
  const fetchImpl = async (url) => {
    if (String(url).includes("push2.eastmoney.com")) {
      return jsonRes(
        emPayload({ ...market, quoteSec: Math.floor(now.getTime() / 1000) - market.ageSec }),
      );
    }
    throw new Error(`意外请求：${url}`);
  };
  const readFile = (path, enc) => {
    const p = String(path).replace(/\\/g, "/");
    if (p.endsWith("/.allbot/dot/config.json")) {
      return JSON.stringify({ notify: { feishu_app_chat_id: "oc_test_chat" } });
    }
    if (p.endsWith("/.allbot/allbot.json")) return JSON.stringify({ gateway: { auth: { token: "gw-tok" } } });
    if (p.endsWith("/.allbot/dot/bridge-token")) return "bridge-tok\n";
    return readFileSync(path, enc);
  };
  const sendImpl = async (payload) => {
    sent.push(payload);
    try {
      const raw = JSON.parse(readFileSync(join(sdir, "outbox.json"), "utf8"));
      const hit = Object.values(raw.events ?? {}).find((r) => r.key === payload.key);
      if (hit) seenStates.push({ key: payload.key, status: hit.status, attemptAt: hit.attemptAt });
    } catch {
      /* outbox 还没写不奇怪 */
    }
    return respond(payload, sent.length);
  };
  return {
    dir,
    sdir,
    sent,
    seenStates,
    setClock(hhmm, date = TRADE_DAY) {
      now = shDate(date, hhmm);
    },
    setMarket(m) {
      market = { ...market, ...m };
    },
    respondWith(fn) {
      respond = fn;
    },
    outbox() {
      try {
        return JSON.parse(readFileSync(join(sdir, "outbox.json"), "utf8"));
      } catch {
        return { events: {} };
      }
    },
    state() {
      return JSON.parse(readFileSync(join(sdir, "state.json"), "utf8"));
    },
    runs() {
      try {
        return readFileSync(join(sdir, "runs.jsonl"), "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    alerts() {
      try {
        return readFileSync(join(sdir, "health-alerts.jsonl"), "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    run({ slice, push = true } = {}) {
      return runSlice({
        slice,
        push,
        fetchImpl,
        homeDir: dir,
        readFile,
        env: {},
        clock: () => now,
        stateDir: sdir,
        calendar: cal,
        sendImpl,
        retryDelaysMs: [0, 0],
        sleep: async () => {},
        log: () => {},
      });
    },
  };
}

test("切片纯函数：5分钟桶、TTL、阈值档位、新鲜度与完整性", () => {
  assert.equal(sliceBucket("09:35"), "0935");
  assert.equal(sliceBucket("15:05"), "1505");
  assert.equal(expiresAtFor("2026-12-25", "10:30"), "2026-12-25T06:30:00.000Z");
  assert.equal(expiresAtFor("2026-12-25", "14:30"), "2026-12-25T07:05:00.000Z");
  assert.equal(expiresAtFor("2026-12-25", "15:05"), "2026-12-25T07:45:00.000Z");

  const base = {
    indices: {
      sh000001: { last: 3000, pct: -0.42 },
      sz399001: { last: 10000, pct: -1.29 },
      sz399006: { last: 2000, pct: -1.73 },
    },
  };
  const snapWith = (p0, p1 = -1.29, p2 = -1.73) => ({
    indices: [
      { code: "sh000001", name: "上证", last: 3000, pct: p0 },
      { code: "sz399001", name: "深证成指", last: 10000, pct: p1 },
      { code: "sz399006", name: "创业板指", last: 2000, pct: p2 },
    ],
  });
  const normal = evaluateSlice({ base, snapshot: snapWith(0.18) });
  assert.equal(normal.action, "push");
  assert.equal(normal.tier, 1);
  assert.ok(Math.abs(normal.delta - 0.6) < 1e-9);
  assert.equal(evaluateSlice({ base, snapshot: snapWith(-0.42, -1.29, 0.9) }).tier, 2);
  assert.equal(evaluateSlice({ base, snapshot: snapWith(0.0) }).action, "none");
  assert.equal(evaluateSlice({ base, snapshot: snapWith(-0.42, -1.29, -1.55) }).action, "recover");

  const okSnap = {
    quoteAt: "2026-12-25T01:34:30.000Z",
    indices: INDICES.map((i) => ({ ...i, last: 100, pct: 0.1 })),
    breadth: { up: 10, down: 20, flat: 5 },
  };
  const nowMs = Date.parse("2026-12-25T01:35:00.000Z");
  assert.equal(assessSnapshot(okSnap, { nowMs, slice: "09:35", date: TRADE_DAY }).ok, true);
  assert.equal(
    assessSnapshot({ ...okSnap, quoteAt: "2026-12-25T01:32:00.000Z" }, { nowMs, slice: "09:35", date: TRADE_DAY }).reason,
    "stale",
  );
  assert.equal(
    assessSnapshot({ ...okSnap, quoteAt: null }, { nowMs, slice: "09:35", date: TRADE_DAY }).reason,
    "stale",
  );
  const closeNow = Date.parse("2026-12-25T07:05:00.000Z");
  assert.equal(
    assessSnapshot({ ...okSnap, quoteAt: "2026-12-25T07:00:00.000Z" }, { nowMs: closeNow, slice: "15:05", date: TRADE_DAY }).ok,
    true,
  );
  assert.equal(
    assessSnapshot({ ...okSnap, quoteAt: "2026-12-25T06:55:00.000Z" }, { nowMs: closeNow, slice: "15:05", date: TRADE_DAY }).reason,
    "stale",
  );
  assert.equal(
    assessSnapshot({ ...okSnap, breadth: { up: 10, down: 20, flat: null } }, { nowMs, slice: "09:35", date: TRADE_DAY }).reason,
    "incomplete",
  );
  assert.equal(
    assessSnapshot({ ...okSnap, indices: okSnap.indices.slice(0, 2) }, { nowMs, slice: "09:35", date: TRADE_DAY }).reason,
    "incomplete",
  );
});

test("周末不运行、节假日静默 skip、日历缺失告警且当日不重复", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35", "2026-12-26");
  const weekend = await rig.run({ slice: "09:35", push: true });
  assert.equal(weekend.ran, false);
  assert.equal(weekend.reason, "weekend");
  assert.equal(rig.runs().length, 0);
  assert.equal(rig.sent.length, 0);

  const holRig = sliceRig(t, { calendar: { year: 2026, holidays: [TRADE_DAY], tradingDays: [] } });
  holRig.setClock("09:35");
  const hol = await holRig.run({ slice: "09:35", push: true });
  assert.equal(hol.outcome, "skip");
  assert.equal(hol.reason, "holiday");
  assert.deepEqual(
    holRig.runs().filter((r) => r.type === "done").map((r) => [r.outcome, r.reason]),
    [["skip", "holiday"]],
  );
  assert.equal(holRig.alerts().length, 0);
  assert.equal(holRig.sent.length, 0);

  const missRig = sliceRig(t, { calendar: { year: 2026, holidays: [], tradingDays: ["2026-12-24"] } });
  missRig.setClock("09:35");
  const miss = await missRig.run({ slice: "09:35", push: true });
  assert.equal(miss.outcome, "skip");
  assert.equal(miss.reason, "calendar_missing");
  assert.equal(missRig.alerts().length, 1);
  assert.equal(missRig.alerts()[0].category, "calendar_missing");
  assert.equal(missRig.alerts()[0].key, "health:2026-12-25:calendar:missing");
  assert.equal(missRig.alerts()[0].delivery, "sent");
  assert.equal(missRig.sent.length, 1);
  assert.equal(missRig.sent[0].key, "health:2026-12-25:calendar:missing");
  assert.equal(existsSync(join(missRig.sdir, "state.json")), false);

  const miss2 = await missRig.run({ slice: "10:30", push: true });
  assert.equal(miss2.reason, "calendar_missing");
  assert.equal(missRig.sent.length, 1);
  assert.equal(missRig.alerts().length, 1);
});

test("09:35 首跑建基准（含昨收）不推；10:30 无基准 skip；跨日基准不继承", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  const res = await rig.run({ slice: "09:35", push: true });
  assert.equal(res.outcome, "ok");
  assert.equal(res.reason, "baseline");
  assert.equal(rig.sent.length, 0);
  const st = rig.state();
  assert.equal(st.date, TRADE_DAY);
  assert.deepEqual(st.baseline.indices.sh000001, { last: 3568.6, pct: -0.42, prevClose: 3583.65 });
  assert.equal(st.tier, 0);
  assert.equal(st.lastPushed, null);
  assert.equal(Object.keys(rig.outbox().events ?? {}).length, 0);

  const rig2 = sliceRig(t);
  mkdirSync(rig2.sdir, { recursive: true });
  writeFileSync(
    join(rig2.sdir, "state.json"),
    JSON.stringify({
      date: "2026-12-24",
      baseline: {
        at: "x",
        quoteAt: "x",
        source: "eastmoney",
        indices: { sh000001: { last: 1, pct: 5 } },
        breadth: { up: 1, down: 1, flat: 1 },
      },
      lastPushed: null,
      tier: 2,
      updatedAt: "x",
    }),
    "utf8",
  );
  rig2.setClock("10:30");
  const res2 = await rig2.run({ slice: "10:30", push: true });
  assert.equal(res2.outcome, "skip");
  assert.equal(res2.reason, "no_baseline");
  assert.equal(rig2.sent.length, 0);
});

test("旧快照 stale 与缺家数 incomplete：skip、结构化日志、不建基准不评估不推", async (t) => {
  const staleRig = sliceRig(t);
  staleRig.setClock("09:35");
  staleRig.setMarket({ ageSec: 180 });
  const r1 = await staleRig.run({ slice: "09:35", push: true });
  assert.equal(r1.outcome, "skip");
  assert.equal(r1.reason, "stale");
  const recs = staleRig.runs();
  assert.ok(recs.some((r) => r.type === "skip" && r.reason === "stale"));
  assert.deepEqual(
    recs.filter((r) => r.type === "done").map((r) => [r.outcome, r.reason]),
    [["skip", "stale"]],
  );
  assert.equal(existsSync(join(staleRig.sdir, "state.json")), false);
  assert.equal(staleRig.sent.length, 0);
  assert.equal(Object.keys(staleRig.outbox().events ?? {}).length, 0);

  const noQuoteRig = sliceRig(t);
  noQuoteRig.setClock("10:30");
  noQuoteRig.setMarket({ noQuote: true });
  const r2 = await noQuoteRig.run({ slice: "10:30", push: true });
  assert.equal(r2.reason, "stale");

  const incRig = sliceRig(t);
  incRig.setClock("09:35");
  incRig.setMarket({ noFlat: true });
  const r3 = await incRig.run({ slice: "09:35", push: true });
  assert.equal(r3.outcome, "skip");
  assert.equal(r3.reason, "incomplete");
  assert.ok(incRig.runs().some((r) => r.type === "skip" && r.reason === "incomplete"));
  assert.equal(existsSync(join(incRig.sdir, "state.json")), false);
  assert.equal(incRig.sent.length, 0);
});

test("10:30 阈值：普通 0.5pp / 重大 1.0pp、0.3~0.5 不推不动、<0.3 恢复复位并更新基准", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  await rig.run({ slice: "09:35" });
  rig.setClock("10:30");
  rig.setMarket({ pcts: [0.18, -1.29, -1.73] });
  const r1 = await rig.run({ slice: "10:30", push: true });
  assert.equal(r1.outcome, "push");
  assert.equal(r1.reason, "sent");
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].key, "notice:market:2026-12-25|change|1|1030");
  assert.match(rig.sent[0].text, /【盘中异动 10:30】/);
  assert.match(rig.sent[0].text, /较09:35 基准最大变化 0\.60pp/);
  let st = rig.state();
  assert.equal(st.tier, 1);
  assert.equal(st.baseline.indices.sh000001.pct, 0.18);
  assert.equal(st.lastPushed.indices.sh000001.pct, 0.18);
  const row = rig.outbox().events["2026-12-25|change|1|1030"];
  assert.equal(row.status, "sent");
  assert.equal(row.key, "notice:market:2026-12-25|change|1|1030");

  rig.setClock("14:30");
  rig.setMarket({ pcts: [0.6, -1.29, -1.73] });
  const r2 = await rig.run({ slice: "14:30", push: true });
  assert.equal(r2.outcome, "ok");
  assert.equal(r2.reason, "below_threshold");
  assert.equal(rig.sent.length, 1);
  st = rig.state();
  assert.equal(st.tier, 1);
  assert.equal(st.baseline.indices.sh000001.pct, 0.18);

  const rigMajor = sliceRig(t);
  rigMajor.setClock("09:35");
  await rigMajor.run({ slice: "09:35" });
  rigMajor.setClock("10:30");
  rigMajor.setMarket({ pcts: [0.9, -1.29, -1.73] });
  const r3 = await rigMajor.run({ slice: "10:30", push: true });
  assert.equal(r3.outcome, "push");
  assert.equal(rigMajor.sent[0].key, "notice:market:2026-12-25|change|2|1030");
  assert.match(rigMajor.sent[0].text, /【盘中重大异动 10:30】/);
  assert.equal(rigMajor.state().tier, 2);

  const rigRec = sliceRig(t);
  rigRec.setClock("09:35");
  await rigRec.run({ slice: "09:35" });
  rigRec.setClock("10:30");
  rigRec.setMarket({ pcts: [0.9, -1.29, -1.73] });
  await rigRec.run({ slice: "10:30", push: true });
  rigRec.setClock("14:30");
  rigRec.setMarket({ pcts: [0.99, -1.29, -1.73] });
  const r4 = await rigRec.run({ slice: "14:30", push: true });
  assert.equal(r4.outcome, "ok");
  assert.equal(r4.reason, "recovered_suppressed");
  assert.equal(rigRec.sent.length, 1);
  assert.ok(rigRec.runs().some((r) => r.type === "skip" && r.reason === "recovered_suppressed"));
  st = rigRec.state();
  assert.equal(st.tier, 0);
  assert.equal(st.baseline.indices.sh000001.pct, 0.99);
});

test("dry-run 默认：写 outbox dry_run、不调桥、不更新基准；后续 --push 可升级发送", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  await rig.run({ slice: "09:35", push: false });
  assert.ok(rig.state().baseline);
  rig.setClock("10:30");
  rig.setMarket({ pcts: [0.18, -1.29, -1.73] });
  const dry = await rig.run({ slice: "10:30", push: false });
  assert.equal(dry.outcome, "skip");
  assert.equal(dry.reason, "dry_run");
  assert.equal(rig.sent.length, 0);
  assert.equal(rig.outbox().events["2026-12-25|change|1|1030"].status, "dry_run");
  assert.equal(rig.state().baseline.indices.sh000001.pct, -0.42);
  assert.equal(rig.state().tier, 0);

  const live = await rig.run({ slice: "10:30", push: true });
  assert.equal(live.outcome, "push");
  assert.equal(live.reason, "sent");
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.outbox().events["2026-12-25|change|1|1030"].status, "sent");
  assert.equal(rig.state().baseline.indices.sh000001.pct, 0.18);
});

test("15:05 收盘汇总必推、档位复位；全天最多 3 条；同桶同事件不重推", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  await rig.run({ slice: "09:35" });
  rig.setClock("10:30");
  rig.setMarket({ pcts: [0.18, -1.29, -1.73] });
  await rig.run({ slice: "10:30", push: true });
  rig.setClock("14:30");
  rig.setMarket({ pcts: [0.78, -1.29, -1.73] });
  await rig.run({ slice: "14:30", push: true });
  rig.setClock("15:05");
  rig.setMarket({ pcts: [0.3, -1.1, -1.5], ageSec: 300 });
  const close = await rig.run({ slice: "15:05", push: true });
  assert.equal(close.outcome, "push");
  assert.equal(close.reason, "sent");
  assert.equal(rig.sent.length, 3);
  assert.equal(rig.sent[2].key, "notice:market:2026-12-25|close|0|1505");
  assert.match(rig.sent[2].text, /【收盘汇总 2026-12-25】/);
  assert.match(rig.sent[2].text, /较昨收 3583\.65/);
  assert.match(rig.sent[2].text, /较上次成功推送：/);
  assert.equal(Object.keys(rig.outbox().events).length, 3);
  assert.equal(rig.state().tier, 0);
  for (const key of Object.keys(rig.outbox().events)) {
    assert.match(rig.outbox().events[key].key, /^notice:market:/);
  }

  const rig2 = sliceRig(t);
  rig2.setClock("09:35");
  await rig2.run({ slice: "09:35" });
  rig2.setClock("10:30");
  rig2.setMarket({ pcts: [0.18, -1.29, -1.73] });
  await rig2.run({ slice: "10:30", push: true });
  assert.equal(rig2.sent.length, 1);
  rig2.setMarket({ pcts: [0.78, -1.29, -1.73] });
  const again = await rig2.run({ slice: "10:30", push: true });
  assert.equal(again.outcome, "skip");
  assert.equal(again.reason, "already_sent");
  assert.equal(rig2.sent.length, 1);
});

test("发送状态机：sending 落盘、400 不重试、429 重试成功、5xx 回 pending、TTL 到期不补发、pending 重启重试", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  await rig.run({ slice: "09:35" });
  rig.setClock("10:30");
  rig.setMarket({ pcts: [0.18, -1.29, -1.73] });
  await rig.run({ slice: "10:30", push: true });
  assert.equal(rig.seenStates[0].status, "sending");
  assert.ok(rig.seenStates[0].attemptAt);

  const rig400 = sliceRig(t);
  rig400.setClock("09:35");
  await rig400.run({ slice: "09:35" });
  rig400.setClock("10:30");
  rig400.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rig400.respondWith(() => ({ outcome: "permanent", detail: "HTTP 400" }));
  const r400 = await rig400.run({ slice: "10:30", push: true });
  assert.equal(r400.outcome, "skip");
  assert.equal(r400.reason, "permanent_failed");
  const row400 = rig400.outbox().events["2026-12-25|change|1|1030"];
  assert.equal(row400.status, "permanent_failed");
  assert.equal(row400.attempts, 1);
  assert.equal(rig400.state().baseline.indices.sh000001.pct, -0.42);

  const rig429 = sliceRig(t);
  rig429.setClock("09:35");
  await rig429.run({ slice: "09:35" });
  rig429.setClock("10:30");
  rig429.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rig429.respondWith((_p, n) =>
    n === 1 ? { outcome: "retryable", detail: "HTTP 429" } : { outcome: "sent", detail: "HTTP 202" },
  );
  const r429 = await rig429.run({ slice: "10:30", push: true });
  assert.equal(r429.outcome, "push");
  assert.equal(rig429.sent.length, 2);
  assert.equal(rig429.outbox().events["2026-12-25|change|1|1030"].attempts, 2);

  // 同切片内 pending 重启重试成功
  const rigPending = sliceRig(t);
  rigPending.setClock("09:35");
  await rigPending.run({ slice: "09:35" });
  rigPending.setClock("10:30");
  rigPending.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rigPending.respondWith(() => ({ outcome: "retryable", detail: "HTTP 500" }));
  await rigPending.run({ slice: "10:30", push: true });
  assert.equal(rigPending.outbox().events["2026-12-25|change|1|1030"].status, "pending");
  rigPending.respondWith(() => ({ outcome: "sent", detail: "HTTP 202" }));
  rigPending.setMarket({ pcts: [0.78, -1.29, -1.73] });
  const retry = await rigPending.run({ slice: "10:30", push: true });
  assert.equal(retry.reason, "already_sent");
  assert.equal(rigPending.outbox().events["2026-12-25|change|1|1030"].status, "sent");
  assert.equal(rigPending.sent.length, 4);

  // 5xx 用尽 → pending；下一片到 TTL 到期 → expired 不补发
  const rig500 = sliceRig(t);
  rig500.setClock("09:35");
  await rig500.run({ slice: "09:35" });
  rig500.setClock("10:30");
  rig500.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rig500.respondWith(() => ({ outcome: "retryable", detail: "HTTP 500" }));
  const r500 = await rig500.run({ slice: "10:30", push: true });
  assert.equal(r500.reason, "pending_retry");
  assert.equal(rig500.outbox().events["2026-12-25|change|1|1030"].status, "pending");
  assert.equal(rig500.outbox().events["2026-12-25|change|1|1030"].attempts, 3);
  rig500.respondWith(() => ({ outcome: "sent", detail: "HTTP 202" }));
  rig500.setClock("14:30");
  const next = await rig500.run({ slice: "14:30", push: true });
  assert.equal(rig500.outbox().events["2026-12-25|change|1|1030"].status, "expired");
  assert.equal(next.outcome, "push");
  assert.equal(rig500.sent.at(-1).key, "notice:market:2026-12-25|change|1|1430");
  assert.equal(rig500.sent.filter((p) => p.key.includes("|1030")).length, 3);
});

test("uncertain 不更新基准与档位、下片可重复报一次；sending 遗留转 uncertain 不重试", async (t) => {
  const rig = sliceRig(t);
  rig.setClock("09:35");
  await rig.run({ slice: "09:35" });
  rig.setClock("10:30");
  rig.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rig.respondWith(() => ({ outcome: "uncertain", detail: "读超时" }));
  const r1 = await rig.run({ slice: "10:30", push: true });
  assert.equal(r1.reason, "uncertain");
  let st = rig.state();
  assert.equal(st.baseline.indices.sh000001.pct, -0.42);
  assert.equal(st.tier, 0);
  assert.equal(rig.outbox().events["2026-12-25|change|1|1030"].status, "uncertain");

  rig.setClock("14:30");
  rig.respondWith(() => ({ outcome: "sent", detail: "HTTP 202" }));
  const r2 = await rig.run({ slice: "14:30", push: true });
  assert.equal(r2.outcome, "push");
  assert.equal(rig.sent.length, 2);
  assert.equal(rig.sent[1].key, "notice:market:2026-12-25|change|1|1430");
  assert.equal(rig.state().baseline.indices.sh000001.pct, 0.18);

  const rigCrash = sliceRig(t);
  rigCrash.setClock("09:35");
  await rigCrash.run({ slice: "09:35" });
  rigCrash.setClock("10:30");
  rigCrash.setMarket({ pcts: [0.18, -1.29, -1.73] });
  rigCrash.respondWith(() => ({ outcome: "retryable", detail: "HTTP 500" }));
  await rigCrash.run({ slice: "10:30", push: true });
  const obPath = join(rigCrash.sdir, "outbox.json");
  const ob = JSON.parse(readFileSync(obPath, "utf8"));
  ob.events["2026-12-25|change|1|1030"].status = "sending";
  writeFileSync(obPath, JSON.stringify(ob), "utf8");
  rigCrash.respondWith(() => ({ outcome: "sent", detail: "HTTP 202" }));
  const before = rigCrash.sent.length;
  await rigCrash.run({ slice: "10:30", push: true });
  assert.equal(rigCrash.outbox().events["2026-12-25|change|1|1030"].status, "uncertain");
  assert.equal(rigCrash.sent.length, before);
});

test("两段式 claim：新鲜 started 跳过；过期 started 补写 failed 后继续", async (t) => {
  const rig = sliceRig(t);
  const started = new Date(shDate(TRADE_DAY, "10:30").getTime() - 2 * 60_000).toISOString();
  mkdirSync(rig.sdir, { recursive: true });
  writeFileSync(
    join(rig.sdir, "runs.jsonl"),
    JSON.stringify({ type: "started", date: TRADE_DAY, slice: "10:30", at: started }) + "\n",
    "utf8",
  );
  rig.setClock("10:30");
  const fresh = await rig.run({ slice: "10:30", push: true });
  assert.equal(fresh.ran, false);
  assert.equal(fresh.reason, "claim_fresh");
  assert.equal(rig.runs().length, 1);
  assert.equal(rig.sent.length, 0);

  const rig2 = sliceRig(t);
  const oldStarted = new Date(shDate(TRADE_DAY, "09:35").getTime() - 10 * 60_000).toISOString();
  mkdirSync(rig2.sdir, { recursive: true });
  writeFileSync(
    join(rig2.sdir, "runs.jsonl"),
    JSON.stringify({ type: "started", date: TRADE_DAY, slice: "09:35", at: oldStarted }) + "\n",
    "utf8",
  );
  rig2.setClock("09:35");
  const res = await rig2.run({ slice: "09:35", push: true });
  assert.equal(res.outcome, "ok");
  const recs = rig2.runs();
  assert.deepEqual(recs.map((r) => r.type), ["started", "failed", "started", "done"]);
  assert.equal(recs[1].reason, "claim_expired");
  assert.equal(recs[3].reason, "baseline");
});

test("默认日历文件 2026：国庆休市、12-25 交易日；Sina 兜底解析日期时间作为源时间戳", async (t) => {
  const cal = loadCalendar();
  assert.equal(cal.year, 2026);
  assert.ok(cal.holidays.has("2026-10-01"));
  assert.ok(cal.tradingDays.has("2026-12-25"));
  assert.equal(cal.tradingDays.size + cal.holidays.size, 261);

  const rigHol = sliceRig(t, { useDefaultCalendar: true });
  rigHol.setClock("09:35", "2026-10-01");
  const r1 = await rigHol.run({ slice: "09:35", push: true });
  assert.equal(r1.outcome, "skip");
  assert.equal(r1.reason, "holiday");

  const rigOk = sliceRig(t, { useDefaultCalendar: true });
  rigOk.setClock("09:35", "2026-12-25");
  const r2 = await rigOk.run({ slice: "09:35", push: true });
  assert.equal(r2.outcome, "ok");
  assert.equal(r2.reason, "baseline");

  const fields = ["上证指数", "3500.00", "3583.65", "3568.60", "3590.00", "3500.00"];
  while (fields.length < 30) fields.push("");
  fields.push("2026-12-25", "09:34:30");
  const line = `var hq_str_sh000001="${fields.join(",")}";\nvar hq_str_sz399001="${fields.join(",")}";\nvar hq_str_sz399006="${fields.join(",")}";`;
  const fetchImpl = async (url) => {
    if (String(url).includes("eastmoney")) return jsonRes({ error: "boom" }, 500);
    return new Response(Buffer.from(line, "ascii"), { status: 200 });
  };
  const snap = await fetchMarket({ fetchImpl });
  assert.equal(snap.source, "sina");
  assert.equal(snap.quoteAt, "2026-12-25T01:34:30.000Z");
  assert.equal(snap.indices[0].prevClose, 3583.65);
  assert.equal(snap.breadth, null);
});
