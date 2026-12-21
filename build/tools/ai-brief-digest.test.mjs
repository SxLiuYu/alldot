/**
 * build/tools/ai-brief-digest.test.mjs —— AI 动态晨报摘要脚本的验收。
 *
 * 全部用 --fixture-dir 假数据、--now 固定时间，不联网、不读主目录。
 * 钉住：RSS 2.0 / Atom / arXiv Atom / HuggingFace JSON 解析、30 小时新闻窗口、96 小时论文窗口、
 * 来源路径与标题过滤、中文来源接入、论文关键词筛选与按类排序、标题去重、
 * 跨日去重状态文件、单源失败隔离、全失败仍 exit 0、摘要不超过 7KB、忽略环境变量里的代理。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./ai_brief_digest.py", import.meta.url));
const PY = process.env.DOT_PYTHON || "python";
const NOW = "2026-12-19T12:00:00Z";

function run(args, { env = {} } = {}) {
  const r = spawnSync(PY, ["-I", SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  assert.equal(r.error, undefined, String(r.error));
  return r;
}

const ARXIV = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>arXiv Query: cs.AI OR cs.LG</title>
  <entry>
    <id>http://arxiv.org/abs/2612.00001v1</id>
    <published>2026-12-18T09:00:00Z</published>
    <updated>2026-12-18T09:00:00Z</updated>
    <title>Self-Improving Agents with Long-Term Memory</title>
    <summary>&lt;script&gt;alert(1)&lt;/script&gt;We propose an agent that improves itself using episodic memory. It reaches strong results on long tasks.</summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.00002v1</id>
    <published>2026-12-18T08:00:00Z</published>
    <updated>2026-12-18T08:00:00Z</updated>
    <title>A Study of Graph Neural Networks</title>
    <summary>We study message passing on sparse graphs and report accuracy on three benchmarks.</summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.00003v2</id>
    <published>2026-12-18T07:00:00Z</published>
    <updated>2026-12-18T07:00:00Z</updated>
    <title>Multi-Agent Tool Use and Collaboration</title>
    <summary>Several agents collaborate through tool calling and share a shared memory. We benchmark coordination.</summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.00004v1</id>
    <published>2026-12-10T09:00:00Z</published>
    <updated>2026-12-10T09:00:00Z</updated>
    <title>Old Self-Improvement Paper</title>
    <summary>A recursive self-improvement method outside the window.</summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2612.00005v1</id>
    <published>2026-12-18T06:30:00Z</published>
    <updated>2026-12-18T06:30:00Z</updated>
    <title>Tool Learning for Small Agents</title>
    <summary>We study tool use and function calling for compact agents. Code is released.</summary>
  </entry>
</feed>`;

const HF = JSON.stringify([
  { paper: { id: "2612.00001", title: "dup", summary: "x", upvotes: 3, publishedAt: "2026-12-18T00:00:00Z" }, publishedAt: "2026-12-18T00:00:00Z" },
  { paper: { id: "2612.00003", title: "dup", summary: "x", upvotes: 50, publishedAt: "2026-12-18T00:00:00Z" }, publishedAt: "2026-12-18T00:00:00Z" },
  { paper: { id: "2612.00002", title: "dup", summary: "x", upvotes: 99, publishedAt: "2026-12-18T00:00:00Z" }, publishedAt: "2026-12-18T00:00:00Z" },
]);

const OPENAI = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>OpenAI News</title>
  <item>
    <title>OpenAI launches Foo Model 2</title>
    <link>https://openai.com/index/foo</link>
    <pubDate>Fri, 19 Dec 2026 08:00:00 +0000</pubDate>
  </item>
  <item>
    <title>OpenAI Old News</title>
    <link>https://openai.com/index/old</link>
    <pubDate>Mon, 01 Dec 2026 08:00:00 +0000</pubDate>
  </item>
</channel></rss>`;

const VERGE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>The Verge AI</title>
  <item>
    <title>OpenAI launches Foo Model 2</title>
    <link>https://www.theverge.com/ai-artificial-intelligence/foo</link>
    <pubDate>Fri, 19 Dec 2026 10:00:00 +0000</pubDate>
  </item>
  <item>
    <title>Verge AI story</title>
    <link>https://www.theverge.com/ai-artificial-intelligence/story</link>
    <pubDate>Fri, 19 Dec 2026 09:00:00 +0000</pubDate>
  </item>
</channel></rss>`;

const SIMON = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Simon Willison</title>
  <entry>
    <title>Simon on Foo Model 2</title>
    <link rel="alternate" href="https://simonwillison.net/2026/foo/"/>
    <published>2026-12-19T06:00:00Z</published>
    <updated>2026-12-19T06:00:00Z</updated>
  </entry>
  <entry>
    <title>Simon Old Post</title>
    <link href="https://simonwillison.net/2026/old/"/>
    <published>2026-12-01T06:00:00Z</published>
  </entry>
</feed>`;

const DEEPMIND = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>Google DeepMind News</title>
  <item>
    <title>Gemini update</title>
    <link>https://deepmind.google/blog/gemini/</link>
    <pubDate>Fri, 18 Dec 2026 10:00:00 +0000</pubDate>
  </item>
</channel></rss>`;

const QBITAI = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>量子位</title>
  <item>
    <title>某模型发布</title>
    <link>https://www.qbitai.com/2026/12/1.html</link>
    <pubDate>Fri, 19 Dec 2026 02:00:00 +0800</pubDate>
  </item>
  <item>
    <title>腾势Z量产电车发布，自研芯片算力拉满</title>
    <link>https://www.qbitai.com/2026/12/2.html</link>
    <pubDate>Fri, 19 Dec 2026 03:00:00 +0800</pubDate>
  </item>
</channel></rss>`;

const ZHIDX = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>智东西</title>
  <item>
    <title>30B！Meta开源新模型，端侧推理提速</title>
    <link>https://www.zhidx.com/p/2026/1.html</link>
    <pubDate>Fri, 19 Dec 2026 09:30:00 +0800</pubDate>
  </item>
  <item>
    <title>新款机器人发布：搭载自研芯片，算力翻倍</title>
    <link>https://www.zhidx.com/p/2026/2.html</link>
    <pubDate>Fri, 19 Dec 2026 09:00:00 +0800</pubDate>
  </item>
</channel></rss>`;

const IFANR = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>爱范儿</title>
  <item>
    <title>ChatGPT「打电话」功能大升级</title>
    <link>https://www.ifanr.com/123456</link>
    <pubDate>Fri, 19 Dec 2026 10:15:00 +0800</pubDate>
  </item>
  <item>
    <title>秋冬通勤外套怎么选</title>
    <link>https://www.ifanr.com/123457</link>
    <pubDate>Fri, 19 Dec 2026 08:00:00 +0800</pubDate>
  </item>
</channel></rss>`;

const DEFAULT_FIXTURES = {
  "arxiv.xml": ARXIV,
  "hf.json": HF,
  "openai.xml": OPENAI,
  "verge.xml": VERGE,
  "simon.xml": SIMON,
  "deepmind.xml": DEEPMIND,
  "qbitai.xml": QBITAI,
  "zhidx.xml": ZHIDX,
  "ifanr.xml": IFANR,
};

function makeFixtures(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ai-brief-"));
  const files = { ...DEFAULT_FIXTURES, ...overrides };
  for (const [name, content] of Object.entries(files)) {
    if (content === null) continue;
    writeFileSync(join(dir, name), content, "utf8");
  }
  return dir;
}

function withFixtures(overrides, fn) {
  const dir = makeFixtures(overrides);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let at = 0;
  while (true) {
    const idx = haystack.indexOf(needle, at);
    if (idx < 0) return count;
    count += 1;
    at = idx + needle.length;
  }
}

test("解析 RSS 2.0、Atom、arXiv Atom、HuggingFace JSON：三块摘要齐全，带标题来源时间链接", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /新模型与版本动态/);
    assert.match(out, /arXiv 相关论文/);
    assert.match(out, /取不到的来源/);

    assert.match(out, /OpenAI launches Foo Model 2/);
    assert.match(out, /https:\/\/www\.theverge\.com\/ai-artificial-intelligence\/foo/);
    assert.match(out, /Verge AI story/);
    assert.match(out, /OpenAI 新闻|The Verge/);
    assert.match(out, /Simon on Foo Model 2/);
    assert.match(out, /https:\/\/simonwillison\.net\/2026\/foo\//);
    assert.match(out, /Gemini update/);
    assert.match(out, /https:\/\/deepmind\.google\/blog\/gemini\//);
    assert.match(out, /某模型发布/);
    assert.match(out, /https:\/\/www\.qbitai\.com\/2026\/12\/1\.html/);
    assert.match(out, /30B！Meta开源新模型/);
    assert.match(out, /ChatGPT「打电话」功能大升级/);

    assert.match(out, /Self-Improving Agents with Long-Term Memory/);
    assert.match(out, /https:\/\/arxiv\.org\/abs\/2612\.00001/);
    assert.doesNotMatch(out, /<script/i);
    assert.doesNotMatch(out, /alert\(1\)/);
  });
});

test("30 小时窗口：窗口外新闻和论文都不出现", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.doesNotMatch(out, /OpenAI Old News/);
    assert.doesNotMatch(out, /Simon Old Post/);
    assert.doesNotMatch(out, /Old Self-Improvement Paper/);
    assert.doesNotMatch(out, /2612\.00004/);
  });
});

test("论文关键词筛选、点赞排序与一句话摘要", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /2612\.00003/);
    assert.match(out, /2612\.00001/);
    assert.match(out, /2612\.00005/);
    assert.doesNotMatch(out, /2612\.00002/);
    assert.ok(out.indexOf("2612.00003") < out.indexOf("2612.00001"), "点赞 50 应排在点赞 3 前面");
    assert.ok(out.indexOf("2612.00001") < out.indexOf("2612.00005"), "有赞的排在无赞前面");
    assert.match(out, /We propose an agent that improves itself/);
    assert.doesNotMatch(out, /We study message passing/);
  });
});

test("标题去重：不同来源的同名条目只保留一条", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(countOccurrences(r.stdout, "OpenAI launches Foo Model 2"), 1);
  });
});

test("单个来源失败不影响其他来源，失败来源和原因写进【取不到的来源】", () => {
  withFixtures({ "deepmind.xml": null, "deepmind.fail": "timeout after 10s" }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.doesNotMatch(out, /Gemini update/);
    assert.match(out, /OpenAI launches Foo Model 2/);
    assert.match(out, /某模型发布/);
    const failSection = out.split(/取不到的来源/)[1] ?? "";
    assert.match(failSection, /DeepMind/);
    assert.match(failSection, /timeout after 10s/);
    assert.doesNotMatch(failSection, /量子位/);
  });
});

test("全部来源失败：仍然退出码 0，并说明都取不到、列出所有来源", () => {
  const allNull = Object.fromEntries(Object.keys(DEFAULT_FIXTURES).map((k) => [k, null]));
  withFixtures(allNull, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /都取不到/);
    const failSection = out.split(/取不到的来源/)[1] ?? "";
    for (const name of ["arXiv", "OpenAI", "The Verge", "Simon Willison", "量子位", "智东西", "爱范儿", "DeepMind", "HuggingFace"]) {
      assert.match(failSection, new RegExp(name), `失败清单里应有 ${name}`);
    }
    assert.match(out, /新模型与版本动态/);
    assert.match(out, /arXiv 相关论文/);
  });
});

test("摘要不超过 7KB：条目很多时自动裁剪且仍保留三块结构", () => {
  const items = [];
  for (let i = 0; i < 60; i += 1) {
    const title = `Long model release headline number ${i} ${"很长的标题".repeat(4)}`;
    const mins = String(i % 60).padStart(2, "0");
    items.push(
      `<item><title>${title}</title><link>https://openai.com/index/${i}</link>` +
        `<pubDate>Fri, 19 Dec 2026 08:${mins}:00 +0000</pubDate></item>`,
    );
  }
  const bigRss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>OpenAI News</title>${items.join("")}</channel></rss>`;

  const entries = [];
  for (let i = 0; i < 20; i += 1) {
    const id = `2612.1${String(i).padStart(4, "0")}`;
    entries.push(
      `<entry><id>http://arxiv.org/abs/${id}v1</id><published>2026-12-18T0${i % 9}:00:00Z</published>` +
        `<title>Self-Improving Memory Agent Number ${i}</title>` +
        `<summary>${"We propose a self-improving agent with memory and tool use. ".repeat(6)}</summary></entry>`,
    );
  }
  const bigArxiv = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>big</title>${entries.join("")}</feed>`;

  withFixtures({ "openai.xml": bigRss, "arxiv.xml": bigArxiv }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const bytes = Buffer.byteLength(r.stdout, "utf8");
    assert.ok(bytes > 0, "输出不能为空");
    assert.ok(bytes <= 7 * 1024, `摘要 ${bytes} 字节，超过 7KB`);
    assert.match(r.stdout, /新模型与版本动态/);
    assert.match(r.stdout, /arXiv 相关论文/);
    assert.match(r.stdout, /取不到的来源/);
  });
});

test("忽略环境变量里的代理：直连 opener 不带任何代理", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-brief-probe-"));
  try {
    const probe = join(dir, "probe.py");
    writeFileSync(
      probe,
      [
        "import importlib.util, json, sys, urllib.request",
        "spec = importlib.util.spec_from_file_location('ai_brief_digest', sys.argv[1])",
        "m = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(m)",
        "def proxies_of(opener):",
        "    out = []",
        "    for h in opener.handlers:",
        "        p = getattr(h, 'proxies', None)",
        "        if p is not None:",
        "            out.append({'type': type(h).__name__, 'proxies': dict(p)})",
        "    return out",
        "print(json.dumps({",
        "    'env': dict(urllib.request.getproxies()),",
        "    'direct': proxies_of(m.make_opener(False)),",
        "    'proxied': proxies_of(m.make_opener(True)),",
        "    'proxy_url': m.PROXY_URL,",
        "}))",
      ].join("\n"),
      "utf8",
    );
    const r = spawnSync(PY, ["-I", probe, SCRIPT], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        HTTP_PROXY: "http://127.0.0.1:1081",
        HTTPS_PROXY: "http://127.0.0.1:1081",
        ALL_PROXY: "http://127.0.0.1:1081",
        NO_PROXY: "",
      },
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout.trim());
    assert.equal(JSON.stringify(parsed.env).includes("1081"), true, "环境变量里确实有失效代理");
    for (const h of parsed.direct) {
      assert.deepEqual(h.proxies, {}, `直连 opener 的代理表必须为空，实际 ${JSON.stringify(h)}`);
    }
    assert.equal(JSON.stringify(parsed.direct).includes("1081"), false, "不能读取环境变量里的代理");
    assert.equal(parsed.proxy_url, "http://127.0.0.1:7890");
    const proxied = parsed.proxied.find((h) => h.type === "ProxyHandler");
    assert.ok(proxied, "代理 opener 应带 ProxyHandler");
    assert.deepEqual(proxied.proxies, {
      http: "http://127.0.0.1:7890",
      https: "http://127.0.0.1:7890",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("来源过滤：OpenAI 只留 /index/ 公告，Verge 排除 policy/podcast/tech 路径与政策类标题", () => {
  const openai = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>OpenAI News</title>
  <item><title>Introducing GPT-Live-1.2 with full-duplex video</title><link>https://openai.com/index/introducing-gpt-live-1-2</link><pubDate>Fri, 19 Dec 2026 08:00:00 +0000</pubDate></item>
  <item><title>How a small wealth firm puts ChatGPT to work</title><link>https://openai.com/business/customer-stories/abundance-wealth-counselors</link><pubDate>Fri, 19 Dec 2026 08:00:00 +0000</pubDate></item>
  <item><title>Qodo reviews code 1.5x as fast with 50% fewer tokens</title><link>https://openai.com/business/customer-stories/qodo</link><pubDate>Fri, 19 Dec 2026 08:00:00 +0000</pubDate></item>
  <item><title>Global post-election report</title><link>https://openai.com/index/global-post-election-report</link><pubDate>Fri, 19 Dec 2026 01:00:00 +0000</pubDate></item>
  <item><title>OpenAI launches Foo Model 2</title><link>https://openai.com/news/foo</link><pubDate>Fri, 19 Dec 2026 08:00:00 +0000</pubDate></item>
</channel></rss>`;
  const verge = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>The Verge AI</title>
  <item><title>ChatGPT's Skydive voice control is now on Windows</title><link>https://www.theverge.com/ai-artificial-intelligence/1059712/openai-chatgpt-skydive-windows-voice-control</link><pubDate>Fri, 19 Dec 2026 07:04:00 +0000</pubDate></item>
  <item><title>FTC and DOJ say that reverse acquihires need to go through antitrust review</title><link>https://www.theverge.com/policy/1059671/ftc-doj-reverse-acquihires-antitrust</link><pubDate>Fri, 19 Dec 2026 06:37:00 +0000</pubDate></item>
  <item><title>Our favorite Installer things of 2026</title><link>https://www.theverge.com/tech/1059462/best-things-installer-2026</link><pubDate>Fri, 19 Dec 2026 03:59:00 +0000</pubDate></item>
  <item><title>Signal's Meredith Whittaker warns AI could end private messaging</title><link>https://www.theverge.com/podcast/1057751/signal-meredith-whittaker-privacy-ai</link><pubDate>Fri, 19 Dec 2026 03:13:00 +0000</pubDate></item>
  <item><title>Meta's massive AI data center is putting Congress' new permitting law to the test</title><link>https://www.theverge.com/ai-artificial-intelligence/1058774/meta-ai-data-center-permitting-law</link><pubDate>Fri, 19 Dec 2026 05:01:00 +0000</pubDate></item>
  <item><title>Of course AI can't make GTA VI</title><link>https://www.theverge.com/entertainment/1059453/gta-6-ai-epic-games</link><pubDate>Fri, 19 Dec 2026 04:45:00 +0000</pubDate></item>
</channel></rss>`;
  withFixtures({ "openai.xml": openai, "verge.xml": verge }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Introducing GPT-Live-1\.2 with full-duplex video/);
    assert.match(out, /Skydive voice control is now on Windows/);
    assert.doesNotMatch(out, /wealth firm/);
    assert.doesNotMatch(out, /Qodo reviews code/);
    assert.doesNotMatch(out, /Global post-election report/);
    assert.doesNotMatch(out, /OpenAI launches Foo Model 2/);
    assert.doesNotMatch(out, /antitrust review/);
    assert.doesNotMatch(out, /Installer things/);
    assert.doesNotMatch(out, /Meredith Whittaker/);
    assert.doesNotMatch(out, /permitting law/);
    assert.doesNotMatch(out, /GTA VI/);
  });
});

test("量子位/智东西/爱范儿收紧 AI 过滤：汽车、芯片算力、机器人、非科技标题不进，AI 标题保留", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /某模型发布/);
    assert.match(out, /30B！Meta开源新模型/);
    assert.match(out, /ChatGPT「打电话」功能大升级/);
    assert.doesNotMatch(out, /腾势Z量产电车/);
    assert.doesNotMatch(out, /新款机器人发布/);
    assert.doesNotMatch(out, /秋冬通勤外套/);
    assert.match(out, /智东西/);
    assert.match(out, /爱范儿/);
  });
});

test("30 小时窗口边界：早于 30 小时排除，边界及之后保留", () => {
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>OpenAI News</title>
  <item><title>Released 30h01m ago</title><link>https://openai.com/index/a</link><pubDate>Fri, 18 Dec 2026 05:59:00 +0000</pubDate></item>
  <item><title>Released exactly 30h ago</title><link>https://openai.com/index/b</link><pubDate>Fri, 18 Dec 2026 06:00:00 +0000</pubDate></item>
  <item><title>Released 29h59m ago</title><link>https://openai.com/index/c</link><pubDate>Fri, 18 Dec 2026 06:01:00 +0000</pubDate></item>
</channel></rss>`;
  withFixtures({ "openai.xml": rss }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /Released 30h01m ago/);
    assert.match(r.stdout, /Released exactly 30h ago/);
    assert.match(r.stdout, /Released 29h59m ago/);
  });
});

test("论文单独 96 小时窗口：30 小时外的论文仍出现，超过 96 小时不出现", () => {
  const arxiv = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv</title>
  <entry><id>http://arxiv.org/abs/2612.40001v1</id><published>2026-12-17T20:00:00Z</published><updated>2026-12-17T20:00:00Z</updated>
    <title>Self-Improving Agents After One More Day</title>
    <summary>We propose a self-improving agent that learns from memory.</summary></entry>
  <entry><id>http://arxiv.org/abs/2612.40002v1</id><published>2026-12-15T08:00:00Z</published><updated>2026-12-15T08:00:00Z</updated>
    <title>Too Old Self-Improving Paper</title>
    <summary>We propose a self-improving agent outside the paper window.</summary></entry>
</feed>`;
  withFixtures({ "arxiv.xml": arxiv }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Self-Improving Agents After One More Day/);
    assert.doesNotMatch(r.stdout, /Too Old Self-Improving Paper/);
  });
});

test("跨日去重：同一 fixture 跑两遍，第二遍不重复上一期内容", () => {
  withFixtures({}, (dir) => {
    const stateDir = mkdtempSync(join(tmpdir(), "ai-brief-state-"));
    try {
      const statePath = join(stateDir, "seen.json");
      const first = run(["--fixture-dir", dir, "--now", NOW, "--state", statePath]);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /某模型发布/);
      assert.match(first.stdout, /OpenAI launches Foo Model 2/);
      assert.match(first.stdout, /2612\.00001/);
      assert.ok(existsSync(statePath), "第一遍应写出状态文件");
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(typeof state, "object");

      const second = run(["--fixture-dir", dir, "--now", NOW, "--state", statePath]);
      assert.equal(second.status, 0, second.stderr);
      const out = second.stdout;
      assert.doesNotMatch(out, /某模型发布/);
      assert.doesNotMatch(out, /OpenAI launches Foo Model 2/);
      assert.doesNotMatch(out, /30B！Meta开源新模型/);
      assert.doesNotMatch(out, /2612\.00001/);
      assert.match(out, /新模型与版本动态/);
      assert.match(out, /arXiv 相关论文/);
      assert.match(out, /最近 30 小时没有抓到新内容/);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

test("状态文件：--no-state 不读不写；损坏当空；写入失败不影响输出；超 14 天清理", () => {
  withFixtures({}, (dir) => {
    const stateDir = mkdtempSync(join(tmpdir(), "ai-brief-state-"));
    try {
      // 损坏的状态文件当空处理
      const corrupt = join(stateDir, "corrupt.json");
      writeFileSync(corrupt, "{not json", "utf8");
      const r1 = run(["--fixture-dir", dir, "--now", NOW, "--state", corrupt]);
      assert.equal(r1.status, 0, r1.stderr);
      assert.match(r1.stdout, /某模型发布/);

      // --no-state 不写文件
      const noState = join(stateDir, "no-state.json");
      const r2 = run(["--fixture-dir", dir, "--now", NOW, "--state", noState, "--no-state"]);
      assert.equal(r2.status, 0, r2.stderr);
      assert.match(r2.stdout, /某模型发布/);
      assert.equal(existsSync(noState), false, "--no-state 不应写状态文件");

      // 写入失败（路径是目录）不影响 stdout 和退出码
      const badState = join(stateDir, "is-a-dir");
      mkdtempSync(badState);
      const r3 = run(["--fixture-dir", dir, "--now", NOW, "--state", badState]);
      assert.equal(r3.status, 0, r3.stderr);
      assert.match(r3.stdout, /某模型发布/);
      assert.equal(r3.stdout, r1.stdout, "写入失败不应改变输出");

      // 超过 14 天的记录自动清理
      const statePath = join(stateDir, "seen.json");
      const first = run(["--fixture-dir", dir, "--now", NOW, "--state", statePath]);
      assert.equal(first.status, 0, first.stderr);
      const raw = JSON.parse(readFileSync(statePath, "utf8"));
      const stale = "2026-12-01T00:00:00+00:00";
      for (const key of Object.keys(raw.seen || {})) raw.seen[key] = stale;
      writeFileSync(statePath, JSON.stringify(raw), "utf8");
      const second = run(["--fixture-dir", dir, "--now", NOW, "--state", statePath]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /某模型发布/, "超过 14 天的记录应被清理，内容重新出现");
      const rewritten = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(JSON.stringify(rewritten).includes(stale), false, "旧时间戳应被清掉");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

test("论文类别标签出现在输出里：类别：自我改进、agent 记忆…", () => {
  withFixtures({}, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Self-Improving Agents with Long-Term Memory（提交 [^）]*类别：自我改进、agent 记忆）/);
    assert.match(out, /Multi-Agent Tool Use and Collaboration（提交 [^）]*类别：多模型协作、工具使用）/);
    assert.match(out, /Tool Learning for Small Agents（提交 [^）]*类别：工具使用）/);
  });
});

test("arXiv 记忆短语：memory management / memory retrieval / long-horizon memory 命中，单字 memory 不命中", () => {
  const arxiv = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv</title>
  <entry><id>http://arxiv.org/abs/2612.20001v1</id><published>2026-12-18T09:00:00Z</published><updated>2026-12-18T09:00:00Z</updated>
    <title>Long-Horizon Memory Management for Web Agents</title>
    <summary>We propose memory management techniques for long-horizon memory in agents.</summary></entry>
  <entry><id>http://arxiv.org/abs/2612.20002v1</id><published>2026-12-18T08:00:00Z</published><updated>2026-12-18T08:00:00Z</updated>
    <title>Memory Retrieval for Interactive Agents</title>
    <summary>We study memory retrieval for agents.</summary></entry>
  <entry><id>http://arxiv.org/abs/2612.20003v1</id><published>2026-12-18T07:00:00Z</published><updated>2026-12-18T07:00:00Z</updated>
    <title>GPU Memory Allocation Benchmark</title>
    <summary>We benchmark memory allocation on GPUs.</summary></entry>
</feed>`;
  withFixtures({ "arxiv.xml": arxiv }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /2612\.20001/);
    assert.match(out, /Long-Horizon Memory Management for Web Agents（提交 [^）]*类别：agent 记忆）/);
    assert.match(out, /2612\.20002/);
    assert.match(out, /Memory Retrieval for Interactive Agents（提交 [^）]*类别：agent 记忆）/);
    assert.doesNotMatch(out, /2612\.20003/);
  });
});

test("论文按类排序：每类先取点赞最高一篇，再按点赞补满 MAX_PAPERS", () => {
  const entries = [];
  // 2 篇自我改进（点赞 0 和 5），7 篇工具使用（点赞 100..94）
  entries.push(
    `<entry><id>http://arxiv.org/abs/2612.30001v1</id><published>2026-12-18T09:00:00Z</published><title>Self-Improving Method Low</title><summary>We propose a self-improving agent.</summary></entry>`,
    `<entry><id>http://arxiv.org/abs/2612.30002v1</id><published>2026-12-18T09:00:00Z</published><title>Self-Improving Method High</title><summary>We propose a self-improving agent.</summary></entry>`,
  );
  for (let i = 0; i < 7; i += 1) {
    entries.push(
      `<entry><id>http://arxiv.org/abs/2612.3010${i}v1</id><published>2026-12-18T09:00:00Z</published><title>Tool Use Benchmark ${i}</title><summary>We study tool use for agents.</summary></entry>`,
    );
  }
  const arxiv = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv</title>${entries.join("")}</feed>`;
  const hfItems = [{ paper: { id: "2612.30001", upvotes: 0 } }, { paper: { id: "2612.30002", upvotes: 5 } }];
  for (let i = 0; i < 7; i += 1) {
    hfItems.push({ paper: { id: `2612.3010${i}`, upvotes: 100 - i } });
  }
  withFixtures({ "arxiv.xml": arxiv, "hf.json": JSON.stringify(hfItems) }, (dir) => {
    const r = run(["--fixture-dir", dir, "--now", NOW]);
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout;
    assert.match(out, /Self-Improving Method High/, "自我改进类应取点赞最高的一篇");
    assert.doesNotMatch(out, /Self-Improving Method Low/, "同类低赞的应被挤掉");
    for (let i = 0; i < 7; i += 1) {
      assert.match(out, new RegExp(`Tool Use Benchmark ${i}`), `工具使用第 ${i} 篇应补满`);
    }
    assert.ok(out.indexOf("Self-Improving Method High") < out.indexOf("Tool Use Benchmark 0"), "每类先取的一篇排在补满之前");
    const paperSection = out.split(/arXiv 相关论文/)[1].split(/取不到的来源/)[0];
    const count = (paperSection.match(/^\d+\. /gm) || []).length;
    assert.equal(count, 8, `论文应恰好 8 篇（MAX_PAPERS），实际 ${count}`);
  });
});

test("--out 另存一份，内容与 stdout 一致", () => {
  withFixtures({}, (dir) => {
    const outPath = join(dir, "digest.md");
    const r = run(["--fixture-dir", dir, "--now", NOW, "--out", outPath]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(outPath, "utf8"), r.stdout);
  });
});
