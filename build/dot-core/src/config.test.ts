/**
 * src/config.test.ts —— 配置加载/校验 + A.7 两条启动断言的验收。
 *
 * 这里钉住四件容易漂的事：
 * 1. config.example.json 必须与 defaultConfig() 逐字一致（B.4 的缺省值）；
 * 2. allbot.plugin.json 的 configSchema 必须与 src/config-schema.ts 描述同一批字段；
 * 3. 写错键名/类型/范围必须当场报错，不能静默忽略；
 * 4. 两条启动断言：tasks.enabled=true 与 compaction≠safeguard 都要抛。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigError,
  StartupAssertionError,
  assertStartup,
  configPathIn,
  defaultConfig,
  loadConfig,
  mergeConfig,
  parseConfig,
  startupChecks,
} from "./config.ts";
import { DOT_CORE_CONFIG_SCHEMA } from "./config-schema.ts";
import { getDataClasses, setDataClasses } from "./gate/types.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dot-core-config-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeConf(dir: string, value: unknown): string {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(value), "utf8");
  return path;
}

test("config.example.json 与 defaultConfig() 一致（B.4 缺省值）", () => {
  const example = JSON.parse(readFileSync(join(ROOT, "config.example.json"), "utf8")) as unknown;
  assert.deepEqual(JSON.parse(JSON.stringify(defaultConfig())), example);
});

test("config.example.json 能被 loadConfig 解析（顶层白名单不能漏字段）", () => {
  // 只做 deepEqual 会漏检：example 里写了解析器白名单没有的键时，
  // deepEqual 仍成立，但 loadConfig 会抛「未知字段」（2026-12-01 proactive 就是这么漏的）。
  const example = JSON.parse(readFileSync(join(ROOT, "config.example.json"), "utf8")) as unknown;
  const loaded = loadConfig(join(ROOT, "config.example.json"));
  assert.deepEqual(loaded, parseConfig(example));
  assert.equal(loaded.proactive.enabled, false);
  assert.equal(loaded.proactive.poll_interval_ms, 60000);
});

test("allbot.plugin.json 的 configSchema 与 config-schema.ts 同步", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "allbot.plugin.json"), "utf8")) as {
    id: string;
    configSchema: Record<string, unknown>;
  };
  assert.equal(manifest.id, "dot-core");

  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value === null || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "description") continue;
      out[k] = strip(v);
    }
    return out;
  };

  assert.deepEqual(strip(manifest.configSchema), strip(DOT_CORE_CONFIG_SCHEMA));
  assert.ok(
    Object.keys(DOT_CORE_CONFIG_SCHEMA.properties).includes("data_classes"),
    "config-schema.ts 必须声明 data_classes（manifest 与 schema 都漏就查不出来）",
  );
});

test("keepalive.balance_probe 能被两份校验同时接受（keeper 与 dot-core 共用 config.json）", () => {
  // schema/manifest 层：additionalProperties:false，漏了这个字段会判非法。
  const probeSchema = (DOT_CORE_CONFIG_SCHEMA.properties.keepalive as {
    properties: Record<string, unknown>;
  }).properties["balance_probe"];
  assert.ok(probeSchema, "config-schema.ts 必须声明 balance_probe");
  const manifest = JSON.parse(readFileSync(join(ROOT, "allbot.plugin.json"), "utf8")) as {
    configSchema: { properties: { keepalive: { properties: Record<string, unknown> } } };
  };
  assert.deepEqual(
    manifest.configSchema.properties.keepalive.properties["balance_probe"],
    probeSchema,
    "allbot.plugin.json 与 config-schema.ts 的 balance_probe 要逐字一致",
  );

  // 运行层：config.ts 放行但不消费这段（keeper 直接读原始 config.json），
  // 这里钉住「不抛 ConfigError」；不改运行时行为，也不断言它被复制进 out。
  assert.doesNotThrow(() =>
    parseConfig({ keepalive: { balance_probe: { enabled: true, models: ["cheap", "strong"] } } }),
  );
});

test("voice.rate 可配：缺省空串，parseConfig 接受并 trim，写错键名/类型报错", () => {
  assert.equal(defaultConfig().voice.rate, "");
  const cfg = parseConfig({ voice: { rate: " +10% " } });
  assert.equal(cfg.voice.rate, "+10%");
  assert.equal(cfg.voice.voice, defaultConfig().voice.voice);
  assert.throws(
    () => parseConfig({ voice: { rate: 10 } }),
    (err: unknown) => err instanceof ConfigError && /rate/.test((err as Error).message),
  );
  assert.throws(
    () => parseConfig({ voice: { speed: "+10%" } }),
    (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
  );
});

test("phone 只读手配置：默认值、解析白名单与非法值", () => {
  assert.deepEqual(defaultConfig().phone, {
    enabled: true,
    mcp_url: "http://127.0.0.1:8765/mcp",
    token_file: "~/.allbot/dot/phone-mcp-token",
  });
  const cfg = parseConfig({
    phone: { enabled: false, mcp_url: "http://192.168.1.5:8765/mcp", token_file: "C:/tmp/phone-token" },
  });
  assert.deepEqual(cfg.phone, {
    enabled: false,
    mcp_url: "http://192.168.1.5:8765/mcp",
    token_file: "C:/tmp/phone-token",
  });
  assert.throws(() => parseConfig({ phone: { enabled: "yes" } }), ConfigError);
  assert.throws(() => parseConfig({ phone: { mcp_url: "" } }), ConfigError);
  assert.throws(
    () => parseConfig({ phone: { token_file: 42 } }),
    (err: unknown) => err instanceof ConfigError && /未知字段|应为字符串/.test((err as Error).message),
  );
  assert.throws(
    () => parseConfig({ phone: { mcpUrl: "x" } }),
    (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
  );
});

test("配置文件不存在时返回缺省值（首次安装的正常情况）", () => {
  withTempDir((dir) => {
    const path = join(dir, "nope.json");
    assert.deepEqual(loadConfig(path), defaultConfig());
    assert.equal(configPathIn(dir), join(dir, "config.json"));
  });
});

test("配置文件覆盖部分字段，其余保持缺省", () => {
  withTempDir((dir) => {
    const path = writeConf(dir, {
      practice: { root: "C:/Users/user/Documents/练习" },
      approvals: { inline_wait_ms: 5000 },
    });
    const cfg = loadConfig(path);
    assert.equal(cfg.practice.root, "C:/Users/user/Documents/练习");
    assert.equal(cfg.approvals.inline_wait_ms, 5000);
    assert.equal(cfg.approvals.ttl_hours, 24);
    assert.equal(cfg.budget.tokens, 2000000);
  });
});

test("未知键名报错（写错字段要当场炸）", () => {
  assert.throws(
    () => parseConfig({ practise: { root: "x" } }),
    (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
  );
  assert.throws(
    () => parseConfig({ approvals: { inline_wait: 1000 } }),
    (err: unknown) => err instanceof ConfigError && (err as ConfigError).path === "config.json.approvals.inline_wait",
  );
});

test("类型/范围不对报错", () => {
  assert.throws(() => parseConfig({ vision: { enabled: "yes" } }), ConfigError);
  assert.throws(() => parseConfig({ budget: { tokens: "很多" } }), ConfigError);
  assert.throws(() => parseConfig({ keepalive: { probe_interval_min: 0 } }), ConfigError);
  assert.throws(() => parseConfig({ desktop: { human_only_apps: ["ok", 3] } }), ConfigError);
  assert.throws(
    () => parseConfig({ keepalive: { disk: { pause_gb: 2, resume_gb: 1 } } }),
    (err: unknown) => err instanceof ConfigError && /resume_gb/.test((err as Error).message),
  );
});

test("practice.root 传空串当没配（null），传数字报错", () => {
  assert.equal(parseConfig({ practice: { root: "   " } }).practice.root, null);
  assert.equal(parseConfig({ practice: { root: null } }).practice.root, null);
  assert.throws(() => parseConfig({ practice: { root: 42 } }), ConfigError);
});

test("say.enabled 默认关，能被 plugins.entries.dot-core.config 覆盖，写错键名报错", () => {
  assert.equal(defaultConfig().say.enabled, false);
  const config = parseConfig({ say: { enabled: true } }, "plugins.entries.dot-core.config");
  assert.equal(config.say.enabled, true);
  assert.throws(() => parseConfig({ say: { enabled: "yes" } }), ConfigError);
  assert.throws(
    () => parseConfig({ say: { enable: true } }),
    (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
  );
});

test("dispatch.zcode_worker 灰度开关：缺省关、解析白名单放行、max_tier 范围 0..4", () => {
  // 三处登记的坑（2026-11-29 zcode_foreman 教训）：interface/schema 里有、
  // 解析白名单漏了，配置写进去直接报「未知字段」（写进配置等于永远开不了）。
  assert.equal(defaultConfig().dispatch.zcode_worker, false);
  assert.equal(defaultConfig().dispatch.zcode_worker_max_tier, 2);
  const cfg = parseConfig({ dispatch: { zcode_worker: true, zcode_worker_max_tier: 3 } });
  assert.equal(cfg.dispatch.zcode_worker, true);
  assert.equal(cfg.dispatch.zcode_worker_max_tier, 3);
  // 5/6 档（human/deny）永不派无头工人，上限只到 4；0 = 一个都不派
  assert.throws(() => parseConfig({ dispatch: { zcode_worker_max_tier: 5 } }), ConfigError);
  assert.throws(() => parseConfig({ dispatch: { zcode_worker_max_tier: "2" } }), ConfigError);
  assert.throws(() => parseConfig({ dispatch: { zcode_worker: "yes" } }), ConfigError);
});

test("feishu.command_chat_ids 顶层能被解析，不会让整份配置被拒", () => {
  withTempDir((dir) => {
    const path = join(dir, "config.json");
    writeFileSync(
      path,
      JSON.stringify({ feishu: { command_chat_ids: [" oc_private_1 ", "oc_private_2"] }, notify: { enabled: true } }),
      "utf8",
    );
    const cfg = loadConfig(path);
    assert.deepEqual(cfg.feishu.command_chat_ids, ["oc_private_1", "oc_private_2"]);
    assert.equal(cfg.notify.enabled, true, "写飞书白名单不能把推送开关一起弄丢");
    assert.deepEqual(defaultConfig().feishu.command_chat_ids, []);
  });
});

test("notify 推送通道能被解析：空串合法、poll_sec 有范围、写错键名报错", () => {
  // 空串 = 这条通道没配。之前这里用了不存在的 strAt，整份配置读失败、
  // 所有段悄悄回落缺省（手机接入、语音一起没生效），所以专门钉一条。
  const cfg = parseConfig({
    notify: {
      enabled: true,
      feishu_webhook: "",
      wechat_python: "D:/python.exe",
      wechat_script: " C:/helper.py ",
      wechat_marker: "Charlie",
      poll_sec: 15,
    },
  });
  assert.equal(cfg.notify.enabled, true);
  assert.equal(cfg.notify.feishu_webhook, "");
  assert.equal(cfg.notify.wechat_script, "C:/helper.py", "两头空白要 trim 掉");
  assert.equal(cfg.notify.poll_sec, 15);
  assert.equal(defaultConfig().notify.enabled, false);

  assert.throws(() => parseConfig({ notify: { poll_sec: 1 } }), ConfigError);
  assert.throws(() => parseConfig({ notify: { wechat_python: 42 } }), ConfigError);
  assert.throws(
    () => parseConfig({ notify: { webhook: "x" } }),
    (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
  );
});

test("JSON 语法错误包成 ConfigError 且带上文件名", () => {
  withTempDir((dir) => {
    const path = join(dir, "config.json");
    writeFileSync(path, "{ this is not json", "utf8");
    assert.throws(
      () => loadConfig(path),
      (err: unknown) => err instanceof ConfigError && (err as ConfigError).path === path,
    );
  });
});

test("parseConfig 带 base：只盖写了的键，且不改调用方的对象", () => {
  const base = defaultConfig();
  base.approvals.ttl_hours = 7;
  base.practice.root = "D:/原来的";
  const out = parseConfig({ budget: { tokens: 5 } }, "pluginConfig", base);
  assert.equal(out.budget.tokens, 5);
  assert.equal(out.approvals.ttl_hours, 7);
  assert.equal(out.practice.root, "D:/原来的");
  assert.equal(base.budget.tokens, 2_000_000, "base 不能被 parseConfig 改掉");
});

test("mergeConfig 只盖显式字段", () => {
  const base = defaultConfig();
  const override = defaultConfig();
  override.practice.root = "D:/练习";
  const merged = mergeConfig(base, override);
  assert.equal(merged.practice.root, "D:/练习");
  assert.equal(merged.budget.tokens, base.budget.tokens);
});

test("启动断言：默认配置全过（tasks 未开、compaction 未设按 safeguard 算）", () => {
  const checks = assertStartup({});
  assert.deepEqual(checks.map((c) => c.id), ["tasks_disabled", "compaction_safeguard"]);
  assert.ok(checks.every((c) => c.ok));
});

test("启动断言：tasks.enabled=true 必须抛（两套任务源）", () => {
  const checks = startupChecks({ tasks: { enabled: true } });
  assert.equal(checks[0]?.ok, false);
  assert.throws(
    () => assertStartup({ tasks: { enabled: true } }),
    (err: unknown) => err instanceof StartupAssertionError && (err as StartupAssertionError).checks.includes("tasks_disabled"),
  );
});

test("启动断言：compaction.mode 不是 safeguard 必须抛（两套压缩）", () => {
  assert.throws(
    () => assertStartup({ agents: { defaults: { compaction: { mode: "default" } } } }),
    (err: unknown) => err instanceof StartupAssertionError && (err as StartupAssertionError).checks.includes("compaction_safeguard"),
  );
});

test("启动断言：拿不到 api.config 就拒绝加载（fail-closed）", () => {
  assert.throws(() => assertStartup(undefined), StartupAssertionError);
});

test("context 段能解析：microcompact_threshold_tokens 覆盖默认，0 保持自动算", () => {
  // 默认就是实测平衡点 24000（2026-11-30），新用户装上去直接拿到。
  assert.equal(defaultConfig().context.microcompact_threshold_tokens, 24000);
  const parsed = parseConfig({ context: { microcompact_threshold_tokens: 24000 } });
  assert.equal(parsed.context.microcompact_threshold_tokens, 24000);
  // 其余 context 字段保持缺省
  assert.equal(parsed.context.context_window, 131072);
  assert.equal(parsed.context.microcompact_enabled, true);

  const zero = parseConfig({ context: { microcompact_threshold_tokens: 0 } });
  assert.equal(zero.context.microcompact_threshold_tokens, 0);

  // 写错键名当场炸
  assert.throws(() => parseConfig({ context: { microcompact_threshhold_tokens: 1 } }), /未知|unexpected|unknown/i);
});

test("data_classes：缺省全 ask，合法值解析并进 gate，非法值报 ConfigError", () => {
  const ALL_ASK = {
    credential: "ask",
    browser_session: "ask",
    chat_db: "ask",
    trading_account: "ask",
  };
  try {
    // 缺省：defaultConfig 全 ask，parseConfig(undefined) 早退也要把模块态设成全 ask
    setDataClasses({ credential: "allow" });
    assert.deepEqual(defaultConfig().data_classes, ALL_ASK);
    assert.deepEqual(parseConfig(undefined).data_classes, ALL_ASK);
    assert.deepEqual(getDataClasses(), ALL_ASK, "parseConfig(undefined) 必须复位模块级单例");

    // 合法值：四键逐一解析，并送进 gate 单例
    const cfg = parseConfig({
      data_classes: {
        credential: "off",
        browser_session: "allow",
        chat_db: "ask",
        trading_account: "off",
      },
    });
    assert.deepEqual(cfg.data_classes, {
      credential: "off",
      browser_session: "allow",
      chat_db: "ask",
      trading_account: "off",
    });
    assert.deepEqual(getDataClasses(), cfg.data_classes, "解析完要调 setDataClasses");

    // 缺省键回落 ask（只给两键）
    assert.deepEqual(parseConfig({ data_classes: { chat_db: "off" } }).data_classes, {
      ...ALL_ASK,
      chat_db: "off",
    });

    // 非法值：取值错、键名错都当场炸
    assert.throws(
      () => parseConfig({ data_classes: { credential: "yes" } }),
      (err: unknown) => err instanceof ConfigError && /data_classes/.test((err as Error).message),
    );
    assert.throws(
      () => parseConfig({ data_classes: { credentail: "ask" } }),
      (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
    );
  } finally {
    setDataClasses(undefined); // 复位，别污染同文件后续用例
  }
});

// ────────────────────────────────────────────────────────────────────────────
// D14：14 个新配置键（默认值即安全值）的解析验收。
//
// 这一节是「配置地基」——只保证键能被 parseConfig 接受、默认值与 defaultConfig()
// 一致、越界/非法值当场炸、以及 reply 节的 first_call_timeout_ms < deadline_ms 约束。
// 每个键的「设成非默认值 → 消费点行为就变」是消费者测试，随各自 D 项的接线在
// 后续阶段补上（见本目录 reply/reply.test.ts、plan/auto-plan.test.ts、
// bridge/push.test.ts 里本批新增的 skip 骨架）。
// ────────────────────────────────────────────────────────────────────────────

test("D14：14 个新配置键默认值即安全值，且每个都能被 parseConfig 接受（非默认值生效）", () => {
  const d = defaultConfig();
  // 默认值（安全值）：逐条钉住，改默认要过这里。
  assert.equal(d.reply.deadline_ms, 150_000);
  assert.equal(d.reply.first_call_timeout_ms, 55_000);
  assert.equal(d.reply.memory_extract_enabled, true);
  assert.equal(d.reply.memory_extract_cooldown_sec, 600);
  assert.equal(d.reply.model, "");
  assert.equal(d.dispatch.max_auto_milestones, 3);
  assert.equal(d.dispatch.background_max_parallel, 3);
  assert.equal(d.dispatch.delegate_default_background, "off");
  assert.equal(d.dispatch.main_delegate_only, false);
  assert.equal(d.dispatch.zcode_usage_semantics, "snapshot");
  assert.equal(d.dispatch.zcode_live_usage, true);
  assert.equal(d.approvals.orphan_sweep_enabled, false);
  assert.equal(d.notify.child_result_when_parent_done, true);
  assert.equal(d.notify.child_result_max_per_parent, 3);
  assert.equal(d.proactive.suggest_enabled, false);
  assert.equal(d.proactive.suggest_cooldown_sec, 21_600);

  // 每个键写一个非默认值，parseConfig 必须接受并原样落到 out。
  const cases: Array<[string, Record<string, unknown>, (c: ReturnType<typeof parseConfig>) => unknown, unknown]> = [
    ["reply.deadline_ms", { reply: { deadline_ms: 120_000 } }, (c) => c.reply.deadline_ms, 120_000],
    ["reply.first_call_timeout_ms", { reply: { first_call_timeout_ms: 20_000 } }, (c) => c.reply.first_call_timeout_ms, 20_000],
    ["reply.memory_extract_enabled", { reply: { memory_extract_enabled: false } }, (c) => c.reply.memory_extract_enabled, false],
    ["reply.memory_extract_cooldown_sec", { reply: { memory_extract_cooldown_sec: 1_800 } }, (c) => c.reply.memory_extract_cooldown_sec, 1_800],
    ["reply.model", { reply: { model: " agnes-2.5-flash " } }, (c) => c.reply.model, "agnes-2.5-flash"],
    ["dispatch.max_auto_milestones", { dispatch: { max_auto_milestones: 1 } }, (c) => c.dispatch.max_auto_milestones, 1],
    ["dispatch.background_max_parallel", { dispatch: { background_max_parallel: 2 } }, (c) => c.dispatch.background_max_parallel, 2],
    ["dispatch.delegate_default_background", { dispatch: { delegate_default_background: "explore" } }, (c) => c.dispatch.delegate_default_background, "explore"],
    ["dispatch.main_delegate_only", { dispatch: { main_delegate_only: true } }, (c) => c.dispatch.main_delegate_only, true],
    ["dispatch.zcode_usage_semantics", { dispatch: { zcode_usage_semantics: "delta" } }, (c) => c.dispatch.zcode_usage_semantics, "delta"],
    ["dispatch.zcode_live_usage", { dispatch: { zcode_live_usage: false } }, (c) => c.dispatch.zcode_live_usage, false],
    ["approvals.orphan_sweep_enabled", { approvals: { orphan_sweep_enabled: false } }, (c) => c.approvals.orphan_sweep_enabled, false],
    ["notify.child_result_when_parent_done", { notify: { child_result_when_parent_done: false } }, (c) => c.notify.child_result_when_parent_done, false],
    ["notify.child_result_max_per_parent", { notify: { child_result_max_per_parent: 1 } }, (c) => c.notify.child_result_max_per_parent, 1],
    ["proactive.suggest_enabled", { proactive: { suggest_enabled: true } }, (c) => c.proactive.suggest_enabled, true],
    ["proactive.suggest_cooldown_sec", { proactive: { suggest_cooldown_sec: 3_600 } }, (c) => c.proactive.suggest_cooldown_sec, 3_600],
  ];
  for (const [name, raw, pick, expected] of cases) {
    assert.equal(pick(parseConfig(raw)), expected, `${name} 写非默认值要生效`);
  }
});

test("D14：写未知键仍报错（守住 config.ts:9 的「多出来的键直接报错」口径）", () => {
  const rejects: Array<Record<string, unknown>> = [
    { reply: { deadline: 1000 } },
    { dispatch: { max_milestones: 2 } },
    { approvals: { orphan_sweep: true } },
    { notify: { child_result_max: 1 } },
    { proactive: { suggest: true } },
  ];
  for (const raw of rejects) {
    assert.throws(
      () => parseConfig(raw),
      (err: unknown) => err instanceof ConfigError && /未知字段/.test((err as Error).message),
    );
  }
});

test("D14：reply.first_call_timeout_ms 必须小于 deadline_ms，越界/非法枚举报错", () => {
  // 首调超时 ≥ 总预算：首调就把整段预算吃掉，后面的工具轮没时间 → 当场炸。
  assert.throws(
    () => parseConfig({ reply: { deadline_ms: 30_000, first_call_timeout_ms: 30_000 } }),
    (err: unknown) => err instanceof ConfigError && /first_call_timeout_ms/.test((err as Error).message),
  );
  assert.throws(
    () => parseConfig({ reply: { deadline_ms: 30_000, first_call_timeout_ms: 50_000 } }),
    (err: unknown) => err instanceof ConfigError && /first_call_timeout_ms/.test((err as Error).message),
  );

  // 范围校验：deadline_ms 30_000..160_000、first_call_timeout_ms 5_000..55_000。
  assert.throws(() => parseConfig({ reply: { deadline_ms: 29_999 } }), ConfigError);
  assert.throws(() => parseConfig({ reply: { deadline_ms: 160_001 } }), ConfigError);
  assert.throws(() => parseConfig({ reply: { first_call_timeout_ms: 4_999 } }), ConfigError);
  assert.throws(() => parseConfig({ reply: { first_call_timeout_ms: 55_001 } }), ConfigError);

  // 枚举：delegate_default_background / zcode_usage_semantics 只认列出的值。
  assert.throws(
    () => parseConfig({ dispatch: { delegate_default_background: "always" } }),
    (err: unknown) => err instanceof ConfigError && /delegate_default_background/.test((err as Error).message),
  );
  assert.throws(
    () => parseConfig({ dispatch: { zcode_usage_semantics: "cumulative" } }),
    (err: unknown) => err instanceof ConfigError && /zcode_usage_semantics/.test((err as Error).message),
  );

  // 数值下限：max_auto_milestones / background_max_parallel / child_result_max_per_parent 至少 1。
  assert.throws(() => parseConfig({ dispatch: { max_auto_milestones: 0 } }), ConfigError);
  assert.throws(() => parseConfig({ dispatch: { background_max_parallel: 0 } }), ConfigError);
  assert.throws(() => parseConfig({ notify: { child_result_max_per_parent: 0 } }), ConfigError);
});


test("reply.model：非字符串报错，空串保持默认", () => {
  assert.equal(parseConfig({ reply: { model: "" } }).reply.model, "");
  assert.throws(
    () => parseConfig({ reply: { model: 123 } }),
    (err: unknown) => err instanceof ConfigError && /reply\.model/.test((err as Error).message),
  );
});
