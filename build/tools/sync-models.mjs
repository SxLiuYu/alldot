#!/usr/bin/env node
// sync-models.mjs —— 关闭/切换一个模型时，同步替换它在配置里的引用。
//
// 换掉的引用：工人三档 ~/.allbot/dot/models.json、审批员 approvals.model_judge_model、
// 余额探针 keepalive.balance_probe.models（~/.allbot/dot/config.json）。
// 默认只演练（不写盘）；加 --apply 才写，写前留备份。换不了（替换值不在 allbot.json 清单里 /
// 没有可用回退 / 别处还引用清单外模型）就显式报错退出 1，不写一半。
//
// 用法：
//   node build/tools/sync-models.mjs --from kimi-k3.1-pro --to mimo-v2.6-pro
//   node build/tools/sync-models.mjs --from kimi-k3.1-pro --apply
//   可选：--models <models.json> --config <config.json> --allbot <allbot.json> --json

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_MODEL,
  availableModelsFromConfig,
  readTierMap,
  writeTierMap,
} from "../dot-core/src/dispatch/profile-models.ts";
import {
  extractConfigModelRefs,
  staleModelReferences,
  syncModelReferences,
} from "../dot-core/src/dispatch/model-sync.ts";

const HELP = `sync-models.mjs —— 模型池换档同步（只改 dot 的引用配置，不碰 allbot.json / 源码）

用法：node build/tools/sync-models.mjs --from <旧模型> [--to <新模型>] [--apply]
  --from <id>       被关闭/换掉的模型（必填）
  --to <id>         替换成哪个模型；不给就从可用清单挑回退（优先 DEFAULT_MODEL）
  --apply           真的写盘（默认只演练；写前备份 models.json / config.json）
  --models <path>   三档映射文件（默认 ~/.allbot/dot/models.json）
  --config <path>   dot 配置文件（默认 ~/.allbot/dot/config.json）
  --allbot <path>   可用模型清单（默认 ~/.allbot/allbot.json，只读）
  --json            只输出 JSON`;

function parseArgs(argv) {
  const out = {
    from: "",
    to: "",
    apply: false,
    models: join(homedir(), ".allbot", "dot", "models.json"),
    config: join(homedir(), ".allbot", "dot", "config.json"),
    allbot: join(homedir(), ".allbot", "allbot.json"),
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined) {
        console.error(`缺少参数值：${a}`);
        process.exit(2);
      }
      i += 1;
      return v;
    };
    if (a === "--from") out.from = next();
    else if (a === "--to") out.to = next();
    else if (a === "--apply") out.apply = true;
    else if (a === "--models") out.models = next();
    else if (a === "--config") out.config = next();
    else if (a === "--allbot") out.allbot = next();
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else {
      console.error(`未知参数：${a}`);
      process.exit(2);
    }
  }
  return out;
}

function readConfigDoc(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // 文件不在/坏 JSON：当空文档
  }
  return {};
}

function writeJsonWithBackup(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  let backupPath = null;
  if (existsSync(path)) {
    backupPath = `${path}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(path, backupPath);
  }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
  return backupPath;
}

function setConfigRefs(doc, refs, oldApprover, oldProbe) {
  const next = JSON.parse(JSON.stringify(doc));
  const newApprover = refs.approver ?? oldApprover;
  if (newApprover !== oldApprover) {
    const approvals = next.approvals && typeof next.approvals === "object" && !Array.isArray(next.approvals) ? { ...next.approvals } : {};
    approvals.model_judge_model = newApprover;
    next.approvals = approvals;
  }
  const newProbe = refs.probe ?? null;
  if (oldProbe !== null && newProbe !== null && JSON.stringify(newProbe) !== JSON.stringify(oldProbe)) {
    const keepalive = next.keepalive && typeof next.keepalive === "object" && !Array.isArray(next.keepalive) ? { ...next.keepalive } : {};
    const probe = keepalive.balance_probe && typeof keepalive.balance_probe === "object" && !Array.isArray(keepalive.balance_probe)
      ? { ...keepalive.balance_probe }
      : {};
    probe.models = newProbe;
    keepalive.balance_probe = probe;
    next.keepalive = keepalive;
  }
  return next;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (opts.from.trim() === "") {
    console.error("必须给 --from <旧模型 id>");
    return 2;
  }
  let availableIds = [];
  try {
    const raw = JSON.parse(readFileSync(opts.allbot, "utf8"));
    availableIds = availableModelsFromConfig(raw).models.map((m) => m.id);
  } catch {
    availableIds = [];
  }
  const tiers = readTierMap({ path: opts.models }).tiers;
  const doc = readConfigDoc(opts.config);
  const cfgRefs = extractConfigModelRefs(doc);
  const oldApprover = cfgRefs.approver ?? DEFAULT_MODEL;
  let refs = { tiers: { ...tiers }, approver: oldApprover, probe: cfgRefs.probe };
  const changed = [];
  const errors = [];

  const mappings = [{ from: opts.from, to: opts.to || undefined }];
  // 显式 --from 没给 --to 时自动回退；先关掉“其余引用”校验，最后统一查。
  let replacement = null;
  for (const m of mappings) {
    const r = syncModelReferences(refs, {
      from: m.from,
      ...(m.to === undefined ? {} : { to: m.to }),
      availableIds,
      preferredFallback: tiers.strong ?? DEFAULT_MODEL,
      validateRemaining: false,
    });
    if (!r.ok) {
      errors.push(...r.errors);
      break;
    }
    refs = r.refs;
    changed.push(...r.changed);
    replacement = r.replacement;
  }
  if (errors.length === 0) {
    const staleList = staleModelReferences(refs, availableIds);
    for (let i = 0; i < staleList.length; i += 1) {
      const r = syncModelReferences(refs, {
        from: staleList[i].model,
        availableIds,
        preferredFallback: tiers.strong ?? DEFAULT_MODEL,
        validateRemaining: i === staleList.length - 1,
      });
      if (!r.ok) {
        errors.push(...r.errors);
        break;
      }
      refs = r.refs;
      changed.push(...r.changed);
    }
  }
  if (errors.length > 0) {
    const out = { ok: false, from: opts.from, to: opts.to || null, errors, applied: false };
    if (opts.json) console.log(JSON.stringify(out, null, 2));
    else console.error(`同步失败：${errors.join("；")}`);
    return 1;
  }
  const nextDoc = setConfigRefs(doc, refs, oldApprover, cfgRefs.probe);
  const configChanged = JSON.stringify(nextDoc) !== JSON.stringify(doc);
  const tiersChanged = JSON.stringify(refs.tiers) !== JSON.stringify(tiers);
  const result = {
    ok: true,
    from: opts.from,
    to: opts.to || null,
    replacement,
    changed,
    tiers_changed: tiersChanged,
    config_changed: configChanged,
    dry_run: !opts.apply,
    applied: false,
    models_path: opts.models,
    config_path: opts.config,
  };
  if (opts.apply) {
    if (tiersChanged) {
      const w = writeTierMap(refs.tiers, { path: opts.models });
      if (!w.ok) {
        result.ok = false;
        result.error = `写不进 ${opts.models}：${w.error ?? "未知错误"}`;
        if (opts.json) console.log(JSON.stringify(result, null, 2));
        else console.error(result.error);
        return 1;
      }
    }
    if (configChanged) writeJsonWithBackup(opts.config, nextDoc);
    result.applied = true;
  }
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else if (!opts.apply) {
    console.log(`演练通过：替换 ${opts.from} → ${replacement}，会改 ${changed.length} 处 ${changed.length ? `（${changed.join("、")}）` : "（无引用）"}。加 --apply 才写盘。`);
  } else {
    console.log(`已同步：替换 ${opts.from} → ${replacement}，改了 ${changed.length} 处 ${changed.length ? `（${changed.join("、")}）` : "（无引用）"}。`);
  }
  return 0;
}

process.exitCode = main();
