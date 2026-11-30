// run-dispatcher.mjs 的验收：只测纯函数（契约参数解析 / 禁词收敛 / 派活模板），
// 真机派活靠 dogfooding 端到端验。import 时脚本会打开账本但不启动常驻派发。
import test from "node:test";
import assert from "node:assert/strict";

import { parseContractArgs, normalizeForbid, CONTRACT_WORK_RULES } from "./run-dispatcher.mjs";

test("禁词收敛：裸的宽泛词换成精确模式，避免误伤「占位价」「占位符」", () => {
  for (const w of ["占位", "待补", "待填", "TODO", "FIXME"]) {
    const got = normalizeForbid(w);
    assert.match(got, /TODO\|FIXME/, `${w} 应收敛成精确模式：${got}`);
    assert.doesNotMatch(got, /^占位$/, "不能再是裸的「占位」");
  }
  // 用户显式写的正则原样尊重
  assert.equal(normalizeForbid("TODO|FIXME|待补内容"), "TODO|FIXME|待补内容");
  assert.equal(normalizeForbid("^骨架$"), "^骨架$");
  // 纯裸词拼成的正则同样收敛（手写最常见，仍会误伤「占位符」）
  const joined = normalizeForbid("待补|待填|占位|TODO");
  assert.match(joined, /待补内容/, `纯裸词正则应收敛：${joined}`);
  assert.doesNotMatch(joined, /(^|\|)占位(\||$)/, "不能再有裸的「占位」项");
  // 普通词不动
  assert.equal(normalizeForbid("没做完"), "没做完");
});

test("parseContractArgs：--forbid-content 裸词被收敛，正则原样保留", () => {
  const c = parseContractArgs([
    "--deliverable", "docs/x.md",
    "--min-bytes", "800",
    "--forbid-content", "占位",
  ]);
  assert.equal(c.deliverables.length, 1);
  assert.equal(c.deliverables[0].min_bytes, 800);
  assert.match(c.deliverables[0].content_forbid, /TODO\|FIXME/);

  const c2 = parseContractArgs([
    "--deliverable", "docs/y.md",
    "--forbid-content", "TODO|FIXME|待补内容",
  ]);
  assert.equal(c2.deliverables[0].content_forbid, "TODO|FIXME|待补内容");
});

test("派活模板：包含禁用 python -c、只读必要段落、写完收工三条", () => {
  assert.match(CONTRACT_WORK_RULES, /rg -n/);
  assert.match(CONTRACT_WORK_RULES, /sed -n/);
  assert.match(CONTRACT_WORK_RULES, /不要用 python -c/);
  assert.match(CONTRACT_WORK_RULES, /不要通读整个文件/);
  assert.match(CONTRACT_WORK_RULES, /写完交付物/);
});
