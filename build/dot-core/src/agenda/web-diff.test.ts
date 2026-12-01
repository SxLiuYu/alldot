import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWebBody, diffWeb, webContentHash } from "./web-diff.ts";

test("web-diff：忽略 nav/footer/.timestamp 后内容不变，实质变化才出 diff", () => {
  const ignore = ["nav", "footer", ".timestamp"];
  const v1 = `<html><nav>菜单</nav><main><h1>会议通知</h1><p>12-03 14:00 周会</p></main><footer>页脚</footer><span class="timestamp">12:00</span></html>`;
  const v2 = `<html><nav>不同菜单</nav><main><h1>会议通知</h1><p>12-03 14:00 周会</p></main><footer>不同页脚</footer><span class="timestamp">13:00</span></html>`;
  const n1 = normalizeWebBody(v1, { ignoreSelectors: ignore });
  const n2 = normalizeWebBody(v2, { ignoreSelectors: ignore });
  assert.equal(webContentHash(n1), webContentHash(n2), "只改噪声不算实质变化");
  assert.equal(diffWeb(n1, n2), "");

  const v3 = v2.replace("周会", "项目周会改期");
  const n3 = normalizeWebBody(v3, { ignoreSelectors: ignore });
  assert.notEqual(webContentHash(n2), webContentHash(n3));
  assert.match(diffWeb(n2, n3), /改期/);
});

test("web-diff：正文超长截断", () => {
  const long = "A".repeat(5000);
  const out = normalizeWebBody(`<div>${long}</div>`, { maxChars: 100 });
  assert.equal(out.length, 100);
});
