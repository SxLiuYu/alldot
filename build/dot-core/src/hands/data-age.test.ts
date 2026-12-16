/** src/hands/data-age.test.ts —— 数据时间标记的验收：新鲜/陈旧/拿不到时间三种口径。 */

import test from "node:test";
import assert from "node:assert/strict";

import { dataAge, DEFAULT_STALE_AFTER_MS, withDataAge } from "./data-age.ts";

const NOW = Date.parse("2026-12-16T09:00:00+08:00");

test("阈值常量是 15 分钟", () => {
  assert.equal(DEFAULT_STALE_AFTER_MS, 15 * 60_000);
});

test("新鲜缓存：stale=false，data_as_of 是 ISO，提示语带本地时间", () => {
  const age = dataAge({ asOf: NOW - 60_000, now: NOW });
  assert.equal(age.stale, false);
  assert.equal(age.data_as_of, new Date(NOW - 60_000).toISOString());
  assert.match(age.note, /^数据时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}（本地缓存）$/);
  assert.doesNotMatch(age.note, /可能不是最新/);
});

test("超过阈值：stale=true，提示语明说可能不是最新", () => {
  const age = dataAge({ asOf: NOW - DEFAULT_STALE_AFTER_MS - 1, now: NOW });
  assert.equal(age.stale, true);
  assert.equal(age.data_as_of, new Date(NOW - DEFAULT_STALE_AFTER_MS - 1).toISOString());
  assert.match(age.note, /，可能不是最新$/);
});

test("调用方给了 stale=true，就算缓存刚刷过也按旧数据处理", () => {
  const age = dataAge({ asOf: NOW - 1000, stale: true, now: NOW });
  assert.equal(age.stale, true);
  assert.match(age.note, /可能不是最新/);
});

test("拿不到时间：data_as_of=null、stale=true，不编时间", () => {
  for (const asOf of [null, undefined, "", "不是时间", Number.NaN]) {
    const age = dataAge({ asOf, now: NOW });
    assert.equal(age.data_as_of, null, String(asOf));
    assert.equal(age.stale, true, String(asOf));
    assert.match(age.note, /数据时间：拿不到（本地缓存），可能不是最新/);
  }
});

test("阈值可覆盖", () => {
  assert.equal(dataAge({ asOf: NOW - 16 * 60_000, now: NOW, staleAfterMs: 20 * 60_000 }).stale, false);
  assert.equal(dataAge({ asOf: NOW - 60_000, now: NOW, staleAfterMs: 30_000 }).stale, true);
});

test("withDataAge：正文附提示语，data 带结构化字段，原对象不改", () => {
  const input = { summary: "查到 2 条", data: { action: "history", hits: [1, 2] } };
  const age = dataAge({ asOf: NOW - 30 * 60_000, now: NOW });
  const out = withDataAge(input, age);
  assert.equal(out.summary, `查到 2 条\n${age.note}`);
  assert.equal(out.data.data_as_of, age.data_as_of);
  assert.equal(out.data.stale, true);
  assert.deepEqual(out.data.hits, [1, 2]);
  assert.equal("data_as_of" in input.data, false, "不能就地改原对象");
});
