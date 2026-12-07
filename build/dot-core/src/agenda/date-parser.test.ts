import test from "node:test";
import assert from "node:assert/strict";
import { parseRelativeTime, hasTimeClue, validateIsoStrict } from "./date-parser.ts";

// 北京时区 2026-12-01 16:00（周二）
const NOW = Date.parse("2026-12-01T08:00:00.000Z");

test("date-parser：绝对日期带时区转 UTC", () => {
  const r = parseRelativeTime("2026-12-03 14:00", NOW, "Asia/Shanghai");
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.start, "2026-12-03T06:00:00.000Z");
    assert.equal(r.timezone, "Asia/Shanghai");
  }
});

test("date-parser：中文数字与上午下午", () => {
  const cases: Array<[string, string]> = [
    ["明天下午两点", "2026-12-02T06:00:00.000Z"],
    ["后天上午九点半", "2026-12-03T01:30:00.000Z"],
    ["周五十点", "2026-12-04T02:00:00.000Z"],
  ];
  for (const [text, expected] of cases) {
    const r = parseRelativeTime(text, NOW, "Asia/Shanghai");
    assert.equal(r.ok, true, `${text} 应解析成功：${JSON.stringify(r)}`);
    if (r.ok) assert.equal(r.start, expected, text);
  }
});

test("date-parser：下周三按下周算，不是本周", () => {
  const r = parseRelativeTime("下周三上午10点", NOW, "Asia/Shanghai");
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.start, "2026-12-09T02:00:00.000Z");
});

test("date-parser：信息不足或非法日期不猜", () => {
  for (const text of ["明天下午", "没有时间", "10:00", "2026-02-30 10:00"]) {
    const r = parseRelativeTime(text, NOW, "Asia/Shanghai");
    assert.equal(r.ok, false, text);
  }
  assert.equal(hasTimeClue("明天下午两点"), true);
  assert.equal(hasTimeClue("尽快处理"), false);
});

test("validateIsoStrict：只认带 Z/偏移的 ISO，拒绝自动滚动与裸时间", () => {
  const ok = validateIsoStrict("2026-12-03T06:00:00+08:00");
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.start, "2026-12-02T22:00:00.000Z");
  assert.equal(validateIsoStrict("2026-12-03T06:00:00.000Z").ok, true);
  const cases = [
    "2026-12-03 06:00",       // 无时区
    "2026-12-03T06:00:00",    // 无时区
    "2026-02-30T10:00:00Z",   // 非法日期自动滚动
    "2026-12-03",             // 纯日期
    "2026-13-01T10:00:00Z",   // 非法月份
  ];
  for (const value of cases) {
    assert.equal(validateIsoStrict(value).ok, false, value);
  }
});
