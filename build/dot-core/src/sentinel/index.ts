/**
 * src/sentinel/index.ts —— Sentinel 权限系统（对标 Muse 的 Sentinel permissions）。
 *
 * 2026-11-26：Muse 的 Sentinel 按服务粒度控制读/写/无 三级权限。
 * charlie 已有的 gate/policy.ts 管的是「动作安不安全」（六档），
 * Sentinel 管的是「这个服务能不能做这类事」——更粗粒度、先于 gate 生效。
 *
 * 设计：
 * - SentinelPolicy: 服务名 → { read, write, exec } 三个布尔值
 * - checkSentinel(tool, action) 在工具调用前检查，不允许直接拒绝
 * - 策略存 ~/.allbot/dot/sentinel.json，可运行时修改
 * - 默认策略：files=全部，browser=读+写，desktop=读，exec=仅白名单
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type ServicePermission = {
  /** 允许读操作。 */
  read: boolean;
  /** 允许写/修改操作。 */
  write: boolean;
  /** 允许执行命令/脚本。 */
  exec: boolean;
};

export type SentinelPolicy = Record<string, ServicePermission>;

export interface SentinelVerdict {
  /** 是否放行。 */
  allowed: boolean;
  /** 拒绝理由（allowed=false 时有值）。 */
  reason?: string;
  /** 命中的规则（服务名）。 */
  service: string;
  /** 请求的权限类别。 */
  category: "read" | "write" | "exec";
}

// ── 默认策略 ──────────────────────────────────────────────────────────────────

export const DEFAULT_SENTINEL_POLICY: SentinelPolicy = {
  files: { read: true, write: true, exec: false },
  browser: { read: true, write: true, exec: false },
  clean_browser: { read: true, write: true, exec: false },
  logged_browser: { read: true, write: true, exec: false },
  desktop: { read: true, write: true, exec: false },
  native_desktop: { read: true, write: true, exec: false },
  wechat: { read: true, write: true, exec: false },
  feishu: { read: true, write: true, exec: false },
  email: { read: true, write: true, exec: false },
  // 2026-12-17：手机两只手。phone 只读；phone_task 的 run/answer/steer/cancel 在
  // Sentinel 这一层算写（真正的审批在闸门、模型审批员与审批策略里）。漏在默认策略里时
  // Sentinel 会按「未知服务」直接拒——线上派单实测过。
  phone: { read: true, write: false, exec: false },
  phone_task: { read: true, write: true, exec: false },
  // 2026-12-18：本机 LocalMCP（把编码任务派给本机 ZCode 等引擎）。
  // agents/result 只读；dispatch/cancel 在 Sentinel 这层算写（真正的审批在闸门里）。
  localmcp: { read: true, write: true, exec: false },
  exec: { read: false, write: false, exec: true },
  terminal: { read: false, write: false, exec: true },
  // 2026-12-15：FreeHand 风格 bash 手。默认与 exec 同口径（只允许 exec 类），
  // 漏在默认策略里时 Sentinel 会按「未知服务」直接拒（真机实测）。
  bash: { read: false, write: false, exec: true },
  brain: { read: true, write: true, exec: false },
  snapshot: { read: true, write: false, exec: false },
  practice: { read: true, write: true, exec: false },
  dot_recall: { read: true, write: false, exec: false },
  skillbook: { read: true, write: false, exec: false },
  todo_rules: { read: true, write: true, exec: false },
  // 2026-12-20：天猫精灵出口手（notify/remind 都是对外播报，算写）。
  tmall: { read: true, write: true, exec: false },
  // 2026-12-20：客厅设备手（电视显示/播报、天猫精灵音箱播报，都是对外写动作）。
  devices: { read: true, write: true, exec: false },
};

// ── 动作分类映射 ──────────────────────────────────────────────────────────────

const READ_ACTIONS = new Set([
  "read", "list", "glob", "grep", "search", "view", "screenshot", "status",
  "get", "fetch", "download", "check", "query", "find", "inspect", "snapshot", "show",
  "dot_recall", "skillbook",
]);

const EXEC_TOOLS = new Set(["exec", "terminal", "shell", "command", "bash"]);

/**
 * 手机两只手的只读动作。screen / apps / notifications / notification_history / app_usage / calls / device_status / wait
 * 不在通用读词表里，不单列会被当成写动作，phone（write=false）的只读查询就被 Sentinel 误拒。
 */
const PHONE_READ_ACTIONS = new Set([
  "status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls", "list", "wait",
]);

/** 本机 LocalMCP 的只读动作（agents/result 不在通用读词表里，不单列会被误判成写）。 */
const LOCALMCP_READ_ACTIONS = new Set(["agents", "result", "list", "status"]);

const WRITE_ACTIONS = new Set([
  "write", "edit", "create", "mkdir", "copy", "move", "delete", "remove",
  "rename", "upload", "submit", "send", "post", "put", "patch", "fill",
  "type", "click", "press", "key", "input", "install", "uninstall", "update",
]);

function classifyAction(tool: string, action?: string): "read" | "write" | "exec" {
  const t = tool.toLowerCase();
  const a = (action ?? "").toLowerCase();

  // 先按 action 分类（action 比工具名更准确）
  if (a === "exec") return "exec";
  if (t === "phone" || t === "phone_task") return PHONE_READ_ACTIONS.has(a) ? "read" : "write";
  if (t === "localmcp") return LOCALMCP_READ_ACTIONS.has(a) ? "read" : "write";
  if (READ_ACTIONS.has(a)) return "read";
  if (WRITE_ACTIONS.has(a)) return "write";

  // action 没给或不认识，再按工具名
  if (EXEC_TOOLS.has(t)) return "exec";
  if (READ_ACTIONS.has(t)) return "read";
  return "write"; // 不清楚的一律当写操作管（宁严勿松）
}

// ── Sentinel 核心 ─────────────────────────────────────────────────────────────

export class Sentinel {
  private readonly policyPath: string;
  private policy: SentinelPolicy;
  /** 上次成功加载的文件指纹；用于 check() 前的按需重载。 */
  private loadedStat: { mtimeMs: number; size: number } | null = null;

  constructor(policyPath?: string) {
    this.policyPath = policyPath ?? join(homedir(), ".allbot", "dot", "sentinel.json");
    this.policy = { ...DEFAULT_SENTINEL_POLICY };
    this.load();
  }

  private load(): boolean {
    if (!existsSync(this.policyPath)) return false;
    try {
      const raw = readFileSync(this.policyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SentinelPolicy>;
      // 合并：用户配置覆盖默认
      this.policy = { ...DEFAULT_SENTINEL_POLICY, ...parsed } as SentinelPolicy;
      const st = statSync(this.policyPath);
      this.loadedStat = { mtimeMs: st.mtimeMs, size: st.size };
      return true;
    } catch { /* 坏文件用默认 */ return false; }
  }

  /** 策略文件变动时重载；stat/解析失败都保持当前内存值。 */
  private reloadIfChanged(): void {
    let st: { mtimeMs: number; size: number };
    try {
      const s = statSync(this.policyPath);
      st = { mtimeMs: s.mtimeMs, size: s.size };
    } catch {
      return; // 读不到文件，保持内存值
    }
    const prev = this.loadedStat;
    if (prev !== null && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return;
    // 先解析再替换内存值：解析失败时旧策略继续生效。
    if (!existsSync(this.policyPath)) return;
    try {
      const raw = readFileSync(this.policyPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SentinelPolicy>;
      this.policy = { ...DEFAULT_SENTINEL_POLICY, ...parsed } as SentinelPolicy;
      this.loadedStat = st;
    } catch { /* 损坏/读失败：保持旧策略和旧指纹，下次还会再试 */ }
  }

  save(): void {
    mkdirSync(dirname(this.policyPath), { recursive: true });
    writeFileSync(this.policyPath, JSON.stringify(this.policy, null, 2), "utf8");
    try {
      const st = statSync(this.policyPath);
      this.loadedStat = { mtimeMs: st.mtimeMs, size: st.size };
    } catch { /* 保存后取不到指纹就算了 */ }
  }

  /** 检查工具调用是否被 Sentinel 允许。 */
  check(tool: string, action?: string): SentinelVerdict {
    this.reloadIfChanged();
    const service = normalizeServiceName(tool);
    const category = classifyAction(tool, action);

    const perm = this.policy[service];
    if (!perm) {
      // 未知服务：默认全拒（宁严勿松）
      return {
        allowed: false,
        reason: `未知服务 "${service}" 未在 Sentinel 策略中注册`,
        service,
        category,
      };
    }

    const allowed = category === "read" ? perm.read : category === "write" ? perm.write : perm.exec;

    return {
      allowed,
      reason: allowed ? undefined : `服务 "${service}" 的 ${category} 权限已被 Sentinel 禁止`,
      service,
      category,
    };
  }

  /** 修改某服务的权限。 */
  setPermission(service: string, perm: Partial<ServicePermission>): void {
    const key = normalizeServiceName(service);
    this.policy[key] = {
      read: perm.read ?? this.policy[key]?.read ?? false,
      write: perm.write ?? this.policy[key]?.write ?? false,
      exec: perm.exec ?? this.policy[key]?.exec ?? false,
    };
    this.save();
  }

  /** 获取某服务的权限。 */
  getPermission(service: string): ServicePermission | undefined {
    return this.policy[normalizeServiceName(service)];
  }

  /** 列出所有策略。 */
  listPolicy(): SentinelPolicy {
    return { ...this.policy };
  }

  /** 重置为默认策略。 */
  reset(): void {
    this.policy = { ...DEFAULT_SENTINEL_POLICY };
    this.save();
  }
}

// ── 工具函数 ──────────────────────────────────────────────────────────────────

function normalizeServiceName(tool: string): string {
  return tool.toLowerCase().trim().replace(/[-_\s]+/g, "_");
}

// ── 全局单例 ──────────────────────────────────────────────────────────────────

let globalSentinel: Sentinel | null = null;

export function getSentinel(policyPath?: string): Sentinel {
  if (globalSentinel === null) globalSentinel = new Sentinel(policyPath);
  return globalSentinel;
}
