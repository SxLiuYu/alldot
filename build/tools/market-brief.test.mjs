// market-brief.test.mjs —— 确定性行情简报的验收。
// 覆盖：正常全量、涨跌家数缺失降级新浪、--push 首次推/无变化不推/变化推、HTTP 失败不静默。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  composeBrief,
  evaluateChange,
  fetchMarket,
  main,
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
