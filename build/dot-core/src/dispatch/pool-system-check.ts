/**
 * 模型池 system 透传自检（Agent2API 提示词规则 + 真机口令探测）。
 *
 * 背景：charlie 发给 127.0.0.1:3065 的请求靠 Agent2API 的提示词规则
 * `client is other → passthrough` 才保得住 system 角色。规则被删、Agent2API
 * 升级重置配置、全局兜底改回非 custom、或进入降级期时，system 会被替换成
 * Agent2API 自带的提示词，而且不报错。这里提供同一份判定，供：
 *   · 网关启动时自检（index.ts）：只打日志 / warn，不阻塞启动；
 *   · 上线前脚本 build/tools/check-pool-system.mjs：读规则配置 + 可选真机口令。
 */

import { randomBytes } from "node:crypto";

import { DEFAULT_MODEL } from "./profile-models.ts";
import { readPoolEndpoint } from "./pool-endpoint.ts";

export interface PoolSystemRuleCondition {
  field?: string;
  op?: string;
  values?: unknown;
}

export interface PoolSystemRule {
  id?: string;
  name?: string;
  enabled?: boolean;
  mode?: string;
  logic?: string;
  conditions?: PoolSystemRuleCondition[];
}

export interface PoolSystemRulesPayload {
  config?: {
    rules?: PoolSystemRule[];
    fallback?: { mode?: string };
  };
  degradeActive?: boolean;
  configError?: string | null;
}

export interface PoolSystemConfigCheck {
  ok: boolean;
  /** false = 连不上 Agent2API / 超时（不是规则问题） */
  reachable: boolean;
  problems: string[];
  ruleId: string | null;
  fallbackMode: string | null;
  degradeActive: boolean;
}

export interface PoolSystemLiveProbe {
  ok: boolean;
  codeword: string;
  reply: string;
  elapsedMs: number;
  problem?: string;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * 这条规则是否无条件覆盖「未识别客户端（other）」：启用、mode 是 passthrough，
 * 且 logic=any 时至少有一条 client is other；logic=all 时所有条件都是 client is other。
 */
function ruleCoversOther(rule: PoolSystemRule): boolean {
  if (rule.enabled === false || rule.mode !== "passthrough") return false;
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  if (conditions.length === 0) return false;
  const isClientOther = (c: PoolSystemRuleCondition): boolean =>
    c.field === "client" &&
    c.op === "is" &&
    stringArray(c.values).some((v) => v.trim().toLowerCase() === "other");
  if (!conditions.some(isClientOther)) return false;
  return rule.logic === "any" || conditions.every(isClientOther);
}

/** 条件在「客户端固定是 other」的某个请求上是否可能为真（provider/model/upstream_model 取可能值）。 */
function conditionCouldMatchOther(c: PoolSystemRuleCondition): boolean {
  const values = stringArray(c.values);
  if (values.length === 0) return false;
  if (c.field === "client") {
    const hasOther = values.some((v) => v.trim().toLowerCase() === "other");
    if (c.op === "is") return hasOther;
    if (c.op === "is_not") return !hasOther;
    return false;
  }
  // provider / model / upstream_model：不知道 charlie 每次实际走哪家、哪个模型，按「存在可能命中」算。
  return true;
}

/** 这条启用的规则是否可能命中某个 client=other 的 charlie 请求。 */
function ruleCouldMatchOther(rule: PoolSystemRule): boolean {
  if (rule.enabled === false) return false;
  const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
  if (conditions.length === 0) return false;
  return rule.logic === "any"
    ? conditions.some(conditionCouldMatchOther)
    : conditions.every(conditionCouldMatchOther);
}

/**
 * 判定 `GET /api/prompt/rules` 的返回（兼容 `{data:{...}}` 与直接 `{...}`）。
 * 判定只看影响 system 透传的几项：按 Agent2API 的顺序第一条可能命中 other 的规则不能把 other 抢走、
 * 最终有无条件覆盖 other 的 passthrough 规则、全局兜底 custom、降级期为关、配置解析错误。
 */
export function evaluatePoolSystemConfig(raw: unknown): PoolSystemConfigCheck {
  const wrapped = raw !== null && typeof raw === "object" && "data" in raw ? (raw as { data?: unknown }).data : raw;
  const data = (wrapped !== null && typeof wrapped === "object" ? wrapped : {}) as PoolSystemRulesPayload;
  const rules = Array.isArray(data.config?.rules) ? data.config.rules : [];
  const fallbackMode = typeof data.config?.fallback?.mode === "string" ? data.config.fallback.mode : null;
  const degradeActive = data.degradeActive === true;
  const problems: string[] = [];
  const configError =
    typeof data.configError === "string" && data.configError.trim() !== "" ? data.configError.trim() : null;
  if (configError !== null) {
    problems.push(`Agent2API 提示词规则配置有错：${configError}`);
  }
  if (rules.length === 0) {
    problems.push("没有收到任何提示词规则（config.rules 为空）");
  }
  const coveringIndex = rules.findIndex(ruleCoversOther);
  if (rules.length > 0 && coveringIndex === -1) {
    problems.push("没有找到「client is other → 透传客户端 system」的已启用规则");
  }
  if (coveringIndex > 0) {
    // Agent2API 的 PromptPlan::matched_rule 按数组顺序取第一条匹配的规则；排在前面的规则
    // 只要可能命中 client=other 的请求，就必须也是 passthrough，否则会盖掉后面的透传规则。
    const shadow = rules.slice(0, coveringIndex).find((rule) => ruleCouldMatchOther(rule) && rule.mode !== "passthrough");
    if (shadow !== undefined) {
      problems.push(
        `规则 ${typeof shadow.id === "string" && shadow.id !== "" ? shadow.id : shadow.name ?? "(无 id)"} ` +
          `排在透传规则之前，会先命中未识别客户端（模式 ${shadow.mode ?? "?"}）`,
      );
    }
  }
  if (fallbackMode !== "custom") {
    problems.push(`全局兜底模式是 ${fallbackMode ?? "(空)"}，不是 custom（ZCode 也会被改变）`);
  }
  if (degradeActive) {
    problems.push("Agent2API 正处于内容拦截降级期（降级期 passthrough 也会被换成中性提示词）");
  }
  const matched = coveringIndex === -1 ? null : rules[coveringIndex];
  return {
    ok: problems.length === 0,
    reachable: true,
    problems,
    ruleId: matched !== null && typeof matched?.id === "string" ? matched.id : null,
    fallbackMode,
    degradeActive,
  };
}

/** 从模型池 baseUrl（如 http://127.0.0.1:3065/v1）推出管理接口的提示词规则地址。 */
export function promptRulesUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  const base = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
  url.pathname = `${base}/api/prompt/rules`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

interface TextResponse {
  ok: boolean;
  status: number;
  text: string;
}

/** 发请求并读完正文；超时覆盖到正文读完（Agent2API 可能先回头再卡正文）。 */
async function requestText(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<TextResponse> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(url, { ...init, signal: ac.signal });
    const text = await resp.text();
    return { ok: resp.ok, status: resp.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function emptyProblems(): Pick<PoolSystemConfigCheck, "ruleId" | "fallbackMode" | "degradeActive"> {
  return { ruleId: null, fallbackMode: null, degradeActive: false };
}

function timeoutOrError(err: unknown): string {
  const e = err as Error;
  const timedOut = e.name === "AbortError" || e.name === "TimeoutError";
  return timedOut ? "超时" : `出错：${e.message}`;
}

export interface CheckPoolSystemOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 读 Agent2API 的提示词规则并判定（离线检查，不调模型）。 */
export async function checkPoolSystemConfig(opts: CheckPoolSystemOptions): Promise<PoolSystemConfigCheck> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  try {
    const resp = await requestText(
      fetchImpl,
      promptRulesUrl(opts.baseUrl),
      { headers: { authorization: `Bearer ${opts.apiKey}` } },
      timeoutMs,
    );
    if (!resp.ok) {
      return {
        ok: false,
        reachable: true,
        problems: [`查询 Agent2API 提示词规则回 HTTP ${resp.status}：${resp.text.slice(0, 160)}`],
        ...emptyProblems(),
      };
    }
    let json: unknown;
    try {
      json = JSON.parse(resp.text);
    } catch {
      return {
        ok: false,
        reachable: true,
        problems: ["Agent2API 提示词规则接口返回的不是 JSON（3065 上可能不是 Agent2API）"],
        ...emptyProblems(),
      };
    }
    return evaluatePoolSystemConfig(json);
  } catch (err) {
    return {
      ok: false,
      reachable: false,
      problems: [`查询 Agent2API 提示词规则${timeoutOrError(err)}`],
      ...emptyProblems(),
    };
  }
}

export interface LiveProbeOptions extends CheckPoolSystemOptions {
  model?: string;
}

/**
 * 真机口令探测：带 system 口令的请求走与 charlie 相同的协议与 UA（Node fetch → other），
 * 模型必须复述出口令才算 system 真透传；没有复述就是失败。
 */
export async function liveProbePoolSystem(opts: LiveProbeOptions): Promise<PoolSystemLiveProbe> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const model = opts.model ?? DEFAULT_MODEL;
  const codeword = `系统透传-${randomBytes(3).toString("hex").toUpperCase()}`;
  const startedAt = Date.now();
  const fail = (problem: string, reply = ""): PoolSystemLiveProbe => ({
    ok: false,
    codeword,
    reply,
    elapsedMs: Date.now() - startedAt,
    problem,
  });
  const body = {
    model,
    messages: [
      { role: "system", content: `你是测试助手。用户问口令时，只回答口令本身，不要多说：${codeword}` },
      { role: "user", content: "口令是什么？" },
    ],
    max_tokens: 500,
    temperature: 0,
    stream: false,
  };
  try {
    const resp = await requestText(
      fetchImpl,
      `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${opts.apiKey}`,
          "content-type": "application/json",
          // 与 charlie 的 Node fetch 一致：Agent2API 识别为未识别客户端（other）。
          "user-agent": "node",
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
    if (!resp.ok) {
      return fail(`模型池回 HTTP ${resp.status}：${resp.text.slice(0, 160)}`);
    }
    let json: { choices?: Array<{ message?: { content?: string | null } }> };
    try {
      json = JSON.parse(resp.text) as typeof json;
    } catch {
      return fail("模型池返回的不是 JSON");
    }
    const reply = String(json.choices?.[0]?.message?.content ?? "").trim();
    if (!reply.includes(codeword)) {
      return fail(`模型没有复述 system 里的口令（回复：${reply.slice(0, 80) || "(空)"}）`, reply);
    }
    return { ok: true, codeword, reply, elapsedMs: Date.now() - startedAt };
  } catch (err) {
    return fail(`真机口令探测${timeoutOrError(err)}`);
  }
}

export interface StartupCheckOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  configPath?: string;
}

/**
 * 网关启动时的轻量自检：读 local 供应商配置并查 Agent2API 提示词规则。
 * 没有配置文件（隔离测试环境 / 没配 local）返回 null；配置文件在但读不出来（key 占位符等）
 * 返回带 problems 的结果，避免悄悄不跑；任何异常都不抛。
 */
export async function checkPoolSystemAtStartup(opts: StartupCheckOptions = {}): Promise<PoolSystemConfigCheck | null> {
  let endpoint: { baseUrl: string; apiKey: string };
  try {
    endpoint =
      opts.configPath === undefined ? readPoolEndpoint() : readPoolEndpoint(opts.configPath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") return null;
    return {
      ok: false,
      reachable: false,
      problems: [`读模型池 local 供应商配置失败：${e.message}`],
      ...emptyProblems(),
    };
  }
  return checkPoolSystemConfig({
    ...endpoint,
    ...(opts.fetchImpl === undefined ? {} : { fetchImpl: opts.fetchImpl }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
}
