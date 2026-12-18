/**
 * src/dispatch/model-sync.ts —— 模型池换档时的引用同步（纯函数）。
 *
 * 一个模型在别处被引用四处：
 * - 工人三档 `~/.allbot/dot/models.json`（cheap / balanced / strong）；
 * - 模型审批员 `~/.allbot/dot/config.json` 的 `approvals.model_judge_model`
 *   （缺省是 DEFAULT_MODEL，未显式写进配置时生效值仍是它）；
 * - 余额探针 `keepalive.balance_probe.models`（keeper 读；对象按档位或字符串数组两种写法）；
 * - 工人侧运行时兜底（本模块只校验清单里没有的引用会报错，不改源码）。
 *
 * 网关关闭某个模型后，如果这些地方还留着旧 id，工人会收到 404 `model_not_found`，
 * 探针还会反复 429/502。这里给一条纯路：把 `from` 的每一处引用换成 `to`，或在
 * 替换值不在可用清单 / 没有可用回退 / 别处还引用清单外模型时显式报错（不改一半）。
 */

import { DEFAULT_MODEL } from "./profile-models.ts";

export type ProbeModels = Record<string, string> | string[] | null;

export interface ModelRefs {
  /** 工人三档（或任意命名的档位）→ 模型 id。 */
  tiers: Record<string, string>;
  /** 模型审批员模型；null = 没显式配置（调用方可代入 DEFAULT_MODEL 校验）。 */
  approver?: string | null;
  /** 余额探针模型；对象按档位或字符串数组。 */
  probe?: ProbeModels;
}

export interface SyncModelOptions {
  /** 被关闭 / 被换掉的模型 id。 */
  from: string;
  /** 换成哪个模型；不给就从可用清单里挑安全回退。 */
  to?: string | null;
  /** allbot.json 声明的可用模型清单；空集合按「没有清单信息」处理，不做校验。 */
  availableIds?: ReadonlySet<string> | readonly string[];
  /** 自动挑回退时的首选（例如当前 strong 档的模型）；默认 DEFAULT_MODEL。 */
  preferredFallback?: string;
  /** 是否在替换后校验其余引用都在可用清单里；默认 true（批量替换多个模型时可先关掉）。 */
  validateRemaining?: boolean;
}

export interface SyncModelResult {
  ok: boolean;
  /** 成功时是替换后的引用；失败时是原引用（不改一半）。 */
  refs: ModelRefs;
  /** 被替换的位置（如 tiers.strong / approvals.model_judge_model / keepalive.balance_probe.models.cheap）。 */
  changed: string[];
  /** 显式报错（空 = 成功）。 */
  errors: string[];
  /** 实际用的替换模型；报错时为 null。 */
  replacement: string | null;
}

export interface ModelRefLocation {
  place: string;
  model: string;
}

function toIdSet(ids: ReadonlySet<string> | readonly string[] | undefined): Set<string> | undefined {
  if (ids === undefined) return undefined;
  const set = ids instanceof Set ? new Set(ids) : new Set(ids);
  if (set.size === 0) return undefined;
  return set;
}

export function cloneModelRefs(refs: ModelRefs): ModelRefs {
  const out: ModelRefs = { tiers: { ...refs.tiers } };
  if ("approver" in refs) out.approver = refs.approver ?? null;
  if (refs.probe !== undefined) {
    out.probe = Array.isArray(refs.probe)
      ? [...refs.probe]
      : refs.probe === null
        ? null
        : { ...refs.probe };
  }
  return out;
}

/** 列出所有引用（用于报错与换档校验）。 */
export function listModelReferences(refs: ModelRefs): ModelRefLocation[] {
  const out: ModelRefLocation[] = [];
  for (const [tier, model] of Object.entries(refs.tiers)) {
    if (typeof model === "string" && model.trim() !== "") out.push({ place: `tiers.${tier}`, model: model.trim() });
  }
  if (typeof refs.approver === "string" && refs.approver.trim() !== "") {
    out.push({ place: "approvals.model_judge_model", model: refs.approver.trim() });
  }
  if (Array.isArray(refs.probe)) {
    refs.probe.forEach((model, i) => {
      if (typeof model === "string" && model.trim() !== "") {
        out.push({ place: `keepalive.balance_probe.models[${i}]`, model: model.trim() });
      }
    });
  } else if (refs.probe !== null && refs.probe !== undefined) {
    for (const [tier, model] of Object.entries(refs.probe)) {
      if (typeof model === "string" && model.trim() !== "") {
        out.push({ place: `keepalive.balance_probe.models.${tier}`, model: model.trim() });
      }
    }
  }
  return out;
}

/** 列出引用中不在可用清单里的模型（availableIds 为空/未给时恒为空）。 */
export function staleModelReferences(
  refs: ModelRefs,
  availableIds: ReadonlySet<string> | readonly string[] | undefined,
): ModelRefLocation[] {
  const ids = toIdSet(availableIds);
  if (ids === undefined) return [];
  return listModelReferences(refs).filter((ref) => !ids.has(ref.model));
}

function pickReplacement(opts: SyncModelOptions, ids: Set<string> | undefined): { to: string | null; error: string | null } {
  const from = opts.from.trim();
  const explicit = (opts.to ?? "").trim();
  if (explicit !== "") {
    if (explicit === from) return { to: null, error: `替换模型和原模型相同：${from}` };
    if (ids !== undefined && !ids.has(explicit)) {
      return { to: null, error: `替换模型 ${explicit} 不在可用清单里（allbot.json 没声明）` };
    }
    return { to: explicit, error: null };
  }
  const candidates: string[] = [];
  if (opts.preferredFallback !== undefined && opts.preferredFallback.trim() !== "") {
    candidates.push(opts.preferredFallback.trim());
  }
  candidates.push(DEFAULT_MODEL);
  if (ids !== undefined) candidates.push(...[...ids].sort());
  const picked = candidates.find((c) => c !== from && (ids === undefined || ids.has(c)));
  if (picked === undefined) {
    return { to: null, error: `没有可用的替换模型可以替代 ${from}（可用清单里没有别的模型）` };
  }
  return { to: picked, error: null };
}

/**
 * 把一个模型的引用全部换成另一个。
 * 校验顺序：先定替换值（显式 to 必须在可用清单里；不给 to 时挑 available 内回退），
 * 再替换，最后把替换后仍不在可用清单里的引用逐条报错；任何报错都不返回改了一半的 refs。
 */
export function syncModelReferences(refs: ModelRefs, opts: SyncModelOptions): SyncModelResult {
  const from = (opts.from ?? "").trim();
  const original = cloneModelRefs(refs);
  if (from === "") {
    return { ok: false, refs: original, changed: [], errors: ["要替换的模型 id 是空的"], replacement: null };
  }
  const ids = toIdSet(opts.availableIds);
  const picked = pickReplacement({ ...opts, from }, ids);
  if (picked.to === null) {
    return { ok: false, refs: original, changed: [], errors: [picked.error ?? "没有可用的替换模型"], replacement: null };
  }
  const to = picked.to;
  const next = cloneModelRefs(refs);
  const changed: string[] = [];

  for (const [tier, model] of Object.entries(next.tiers)) {
    if (model === from) {
      next.tiers[tier] = to;
      changed.push(`tiers.${tier}`);
    }
  }
  if (typeof next.approver === "string" && next.approver === from) {
    next.approver = to;
    changed.push("approvals.model_judge_model");
  }
  if (Array.isArray(next.probe)) {
    next.probe = next.probe.map((model, i) => {
      if (model !== from) return model;
      changed.push(`keepalive.balance_probe.models[${i}]`);
      return to;
    });
  } else if (next.probe !== null && next.probe !== undefined) {
    const probe = { ...next.probe };
    for (const [tier, model] of Object.entries(probe)) {
      if (model !== from) continue;
      probe[tier] = to;
      changed.push(`keepalive.balance_probe.models.${tier}`);
    }
    next.probe = probe;
  }

  if (ids !== undefined && opts.validateRemaining !== false) {
    const stale = staleModelReferences(next, ids);
    if (stale.length > 0) {
      return {
        ok: false,
        refs: original,
        changed: [],
        errors: stale.map((s) => `${s.place} 仍引用不可用模型 ${s.model}（不在可用清单里）`),
        replacement: null,
      };
    }
  }

  return { ok: true, refs: next, changed, errors: [], replacement: to };
}

export interface ConfigModelRefs {
  approver: string | null;
  probe: ProbeModels;
}

/** 从 config.json 的解析结果里取审批员与探针引用（不改文件、不认识就返回 null）。 */
export function extractConfigModelRefs(doc: unknown): ConfigModelRefs {
  const out: ConfigModelRefs = { approver: null, probe: null };
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return out;
  const root = doc as Record<string, unknown>;
  const approvals = root["approvals"];
  if (approvals !== null && typeof approvals === "object" && !Array.isArray(approvals)) {
    const value = (approvals as Record<string, unknown>)["model_judge_model"];
    if (typeof value === "string" && value.trim() !== "") out.approver = value.trim();
  }
  const keepalive = root["keepalive"];
  if (keepalive !== null && typeof keepalive === "object" && !Array.isArray(keepalive)) {
    const probe = (keepalive as Record<string, unknown>)["balance_probe"];
    if (probe !== null && typeof probe === "object" && !Array.isArray(probe)) {
      const models = (probe as Record<string, unknown>)["models"];
      if (Array.isArray(models)) {
        const arr = models.filter((m): m is string => typeof m === "string" && m.trim() !== "").map((m) => m.trim());
        out.probe = arr;
      } else if (models !== null && typeof models === "object") {
        const obj: Record<string, string> = {};
        for (const [tier, model] of Object.entries(models as Record<string, unknown>)) {
          if (typeof model === "string" && model.trim() !== "") obj[tier] = model.trim();
        }
        out.probe = obj;
      }
    }
  }
  return out;
}
