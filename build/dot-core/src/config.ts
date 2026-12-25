/**
 * src/config.ts —— dot-core 自己的配置（方案 B.4：`~/.allbot/dot/config.json`）。
 *
 * 为什么单独一份、不塞进 allbot.json：
 * - allbot.json 由用户/网关管，dot-core 只读它做两条启动断言（A.7），绝不回写；
 * - 这份配置全是 dot 的字段（审批等待、预算、占盘阈值、练习文件夹），
 *   混进去以后每次升级 allbot 都要重新对齐 schema。
 *
 * 校验口径：缺字段用 B.4 的缺省值补齐；**多出来的键直接报错**（写错字段名要当场
 * 炸，不能静默忽略——静默忽略等于配置没生效还没人知道）；类型/范围不对也报错。
 * 报错信息带 `config.json:键路径`，方便装的时候定位。
 *
 * 本文件不读时钟、不碰文件以外的全局状态，测试直接用临时文件。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { AccessMode } from "./bridge/access.ts";
import { DEFAULT_MODEL } from "./dispatch/profile-models.ts";
import { setDataClasses, type DataClassMode } from "./gate/types.ts";
import { PHONE_DEFAULT_MCP_URL, PHONE_DEFAULT_TOKEN_FILE } from "./phone-mcp.ts";

/** 手机接入方式：loopback=只本机，lan=局域网直连，tunnel=内网穿透，relay=自定义中继。 */
export interface MobileAccessConfig {
  mode: AccessMode;
  allowed_cidrs: string[];
}

/** 语音（ASR/TTS）上游配置。密钥不写进配置，走环境变量。 */
export interface VoiceSettings {
  enabled: boolean;
  base_url: string;
  api_key_env: string;
  voice: string;
  /** 本机 edge-tts 语速（如 "+10%"）；空串 = edge-tts 默认语速。上游 TTS 不读这个字段。 */
  rate: string;
  max_asr_seconds: number;
  max_tts_chars: number;
}

export class ConfigError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ConfigError";
    this.path = path;
  }
}

export class StartupAssertionError extends Error {
  readonly checks: readonly string[];
  constructor(message: string, checks: readonly string[] = []) {
    super(message);
    this.name = "StartupAssertionError";
    this.checks = checks;
  }
}

export interface DotCoreConfig {
  vision: { enabled: boolean };
  approvals: {
    inline_wait_ms: number;
    ttl_hours: number;
    /**
     * 自动同意的档位上限：0 = 关（默认）；1..4 = 这个档位及以下不用人点，直接执行并留痕。
     * 5（身份/钱）、6（危险）永远不自动 —— 那两档的含义就是「交还人手」。
     */
    auto_approve_max_tier: number;
    /**
     * 孤儿卡扫描开关（D4）：开着才把「你批过、任务却已经结束」的卡检出来告知。
     * 默认开；经桥的推送循环 `pickOptions.orphanSweepEnabled` 传进去。扫描只读，不重放。
     */
    orphan_sweep_enabled: boolean;
    /**
     * 模型审批（用户口径 2026-12-16）：一般的执行、写操作由模型判断是否同意；
     * 只有不可逆、影响大的操作才请用户批准。默认关（关着时行为与原来完全一致）。
     * 开着时，规则判不清、要问人、会被直接拒的动作，以及跑代码但拍不了快照的 exec/bash，
     * 先交给模型判断；模型说不可逆、影响大，或者给不出结论，才出请示卡。
     */
    model_judge_enabled: boolean;
    /**
     * 模型审批员用的模型 id（默认 DEFAULT_MODEL）。换档/关模型时由模型池同步一起改，
     * 避免审批员继续调已被网关关闭的模型吃 404 或反复 429/502。
     */
    model_judge_model: string;
  };
  desktop: {
    batch_actions: number;
    exclude_processes: string[];
    human_only_apps: string[];
    /** Windows-MCP 的 streamable-HTTP 地址（电脑手唯一入口）。 */
    mcp_url: string;
  };
  wechat: {
    /** 微信用的那只 MCP（streamable-HTTP）。默认指向 wechat-mcp 的 HTTP 入口 8933。 */
    enabled: boolean;
    mcp_url: string;
  };
  /**
   * 企业微信（只读）。数据来源是 D:/项目/IM/wxwork_export 的解密副本，不是官方 API。
   * 和微信不同，库是快照：读到最新要重新解密（见 wecom.ts 头部说明）。
   */
  wecom: {
    enabled: boolean;
    /** 解密后的消息库（base.db）。 */
    db_path: string;
    /** 解密后的会话库（session.db）。 */
    session_db_path: string;
    /** 解密后的用户库（user.db），给发送者显示名。 */
    user_db_path: string;
    /** 加密源库，只用来比较新旧（空串 = 不比较）。 */
    source_db_path: string;
  };
  /** 手机只读手：数据来自言出 APK 的 MCP（Streamable HTTP + Bearer token），全部动作只读。 */
  phone: { enabled: boolean; mcp_url: string; token_file: string };
  browser: {
    /** 验证码/人机验证关键词：snapshot/截图里命中就停手交还人手。 */
    captcha: { keywords: string[] };
    /** 已登录浏览器的 Playwright MCP 地址（用 --user-data-dir 指向用户 profile）。 */
    logged_mcp_url: string;
    /** 干净浏览器的 Playwright MCP 地址（--isolated，不碰用户登录态）。 */
    clean_mcp_url: string;
    /** 干净浏览器的 profile 路径；null = --isolated（不留任何状态）。 */
    clean_profile: string | null;
  };
  budget: { tokens: number };
  keepalive: {
    probe_interval_min: number;
    probe_tiers: string[];
    disk: {
      warn_gb: number;
      red_gb: number;
      pause_gb: number;
      resume_gb: number;
      hysteresis_min: number;
    };
    artifacts_max_gb: number;
    snapshots_max_gb: number;
    backups_max_gb: number;
    guard_log_max_mb: number;
  };
  /** exec 程序白名单的增量（空＝只用 gate 内置的 DEFAULT_EXEC_WHITELIST）。 */
  exec: { whitelist: string[] };
  /**
   * 派发器（取活循环）。`enabled=false` 是一键停用：看门狗那边出事时先停派发，
   * 不再从 queued 里领新任务，已经在跑的会话不受影响（它们会自己走完或超时）。
   */
  dispatch: {
    enabled: boolean;
    /** 扫 queued 的间隔，毫秒。默认 5000。 */
    interval_ms: number;
    /** 单个工人会话的上限，毫秒。超时任务转 paused。默认 600000（10 分钟）。 */
    session_timeout_ms: number;
    /** 一次扫描最多领几个任务。默认 1（严格先来先做）。 */
    max_concurrent: number;
    /** 任务锁租期，毫秒。会话期间按间隔续租，派发器死了就到点自动释放。默认 900000。 */
    lock_ttl_ms: number;
    /**
     * 编码类 delegate 是否优先交给 ZCode 工头（guarded 模式 + 钩子桥 + 同一本账）。
     * 默认关：开之前要有可用的 ZCode 二进制（ZCODE_CJS / ZCODE_EXE 或标准安装路径），
     * 关着时 delegate 仍走原来的本机子工人，行为不变。
     */
    zcode_foreman: boolean;
    /**
     * 无头 ZCode 工人灰度开关（施工单 §2c / 组 4）。默认关：关 = 100% 旧本机工人，
     * 行为不变。开 = 只把判定档 ≤ zcode_worker_max_tier 且声明了工作区的任务派给
     * 无头工人（src/dispatch/zcode-worker.ts，工作区是开工前提，没声明会被拒单），
     * 其余仍走旧工人；路由在派发侧（src/dispatch/worker-router.ts）。回退 = 这个
     * 布尔改回 false，字段是 additive，旧配置文件兼容。
     */
    zcode_worker: boolean;
    /**
     * 判定档上限（judgeTier 同一把尺，任务按代表性动作判档，见 worker-router.ts）：
     * 只有档位 ≤ 该值的任务才派无头工人；5/6（human/deny）永不派，配置写多大都不越界。
     * 默认 2（对齐决策包「tier≤2 跑一周再放量」的灰度节奏）。
     */
    zcode_worker_max_tier: number;
    /**
     * 零动手收工守门：模型一句「做完了」但全程没执行过任何动手操作（手/practice/委托）
     * 时，打回让它真做；最多打回 NO_ACTION_PUSHBACK_LIMIT 次，之后放行
     * （纯问答/纯分析任务靠这条兜底，不会无限转）。默认开：
     * 2026-11-29 真机复盘 deepseek-v4.1-flash 有时不调工具就宣布完成。
     */
    pushback_no_action: boolean;
    /**
     * 只读调研（explore 子任务）的兜底工作区。父任务没声明工作区、delegate 也没填
     * workspace 时，explore 子任务用它当根（注入前要过 files.checkRootAllowed 白名单）。
     * null = 没配，explore 子任务里的 exec/files 照旧报 workspace_missing（fail-closed）。
     * 账本统计里 workspace 用得最多的是 dot 仓库根，可把它配成这个键的值。
     */
    default_workspace: string | null;
    /**
     * 自动拆里程碑的条数上限（D3）：模型拆出的条目超过这个数就截断，被丢弃项
     * 汇总进最后一个里程碑的 done_when。默认 3（01c 实测：一句话只读被拆 3 个
     * 烧 8 万 token，收紧到「最多 3」）。经 `autoPlan` 的可选 `maxMilestones` 传进去。
     */
    max_auto_milestones: number;
    /**
     * delegate 子任务并行跑的上限（D5b）：后台队列同时在跑的子任务数上限。
     * 默认 3。经 `createLocalWorkerRuntime` 闭包层的 `backgroundStartLimit` 传进去。
     */
    background_max_parallel: number;
    /**
     * delegate 子任务默认在后台跑（D5a/D5e）：「off」= 与今天逐字一致，子任务同步阻塞
     * 父任务；「explore」/「general」= 默认进后台队列，父任务不等。默认 off（不越 U7）。
     * 说明书文字与默认规则都由这个值生成。
     */
    delegate_default_background: "off" | "explore" | "general";
    /**
     * 主工人强制 delegate 模式（方案 B）：true = 父工人（非子任务的工人）工具表只给
     * delegate + subagent_send + subagent_stop（外加只读的 recall / skillbook），不给
     * 任何真实手（files/exec/bash/browser/desktop/feishu/wechat/localmcp/phone…），
     * 系统提示词把「按手路由直接干活」换成强制规则（不能亲自执行，必须先 delegate）。
     * 子工人仍拿全手工具表，且不能 delegate（一层限制不变）。默认 false：与今天逐字一致。
     */
    main_delegate_only: boolean;
    /**
     * ZCode usage 事件语义（D7）：「snapshot」= 每个事件是累计快照（后到的覆盖先到的）；
     * 「delta」= 每个事件是增量（逐条累加）。本机源码未证（S7），默认 snapshot；
     * 部署阶段探针对账，偏差大就切这里，不改代码。四层透传到 zcode runner。
     */
    zcode_usage_semantics: "snapshot" | "delta";
    /**
     * ZCode 运行中把 token 用量写成 live 行（D7）：默认 true，靠这层显式传进 runner。
     * runner 侧默认关（`liveUsage === true` 才写）；探针那次不传 → 不写。
     * 关掉只停 live 落账，权威行照旧记。
     */
    zcode_live_usage: boolean;
  };
  /**
   * 本机工人的上下文预算治理（src/context/autocompact.ts，移植自 ZCode compact）。
   * context_window 是当前模型池模型的上下文窗口；auto compact 在「有效窗口 − 13K
   * buffer」处触发，microcompact 在阈值 90% 处先清旧工具结果。
   */
  context: {
    context_window: number;
    autocompact_enabled: boolean;
    microcompact_enabled: boolean;
    /**
     * microcompact 的绝对阈值（token 估算）。0 = 按窗口自动算（约 77K）。
     * 2026-11-30 真机：自动阈值太高，历史涨到 39K 时旧工具结果一条都没清，
     * 每轮重发全部历史，input 随步数线性涨（一个 2 函数任务烧 139 万 token）。
     * 默认值定为 24000——三组实测的平衡点：默认 77K 烧 1392k token，
     * 24000 只烧 577k（-59%）且产物更大，12000 清太频繁导致打转失败。
     * 设 0 可回到自动阈值（特殊场景才用）。
     */
    microcompact_threshold_tokens: number;
  };
  /**
   * 练习文件夹（B.4 之外的唯一一个新增字段，最小那只手要用）。
   * null = 没配，手直接拒绝执行（fail-closed），不会回落到任何默认目录。
   */
  practice: { root: string | null };
  /**
   * 说人话改写层（第 3 步 C）。默认关：关着时桥的卡片逐字不动。
   * 开着才会把 /status 的 card 与请示卡文案交给模型改写（失败仍退回原文）。
   */
  say: { enabled: boolean };
  /** 定时与主动提醒语音播报（ZHU-6）：到点读摘要 + 主动提醒结论朗读，勿扰时段不发声。 */
  voice_announce: {
    enabled: boolean;
    schedule_times: string[];
    quiet_start: string;
    quiet_end: string;
    speak_proactive: boolean;
  };
  /** 系统事件采集（TING-6）：锁屏/解锁、电源/电量、网络在线边沿采集。 */
  system_events: {
    enabled: boolean;
    interval_ms: number;
    battery_low_pct: number;
  };
  /**
   * 飞书长连接入口。command_chat_ids 是允许执行新命令/带路径任务的私聊 chat_id 白名单；
   * 留空时回落 notify.feishu_app_chat_id。只由 feishu-ws 读取，不在别处消费。
   */
  feishu: { command_chat_ids: string[] };
  /**
   * 推送到手机：把「要你批」和「任务结果」推出去。
   * 两条通道，填哪个用哪个，微信优先：wechat_python（helper 的 python）+ wechat_script；
   * 飞书只需 feishu_webhook。都没填就是关着。
   * 只推这两类，进度不推（推多了人会把通知关掉）。
   */
  notify: {
    enabled: boolean;
    feishu_webhook: string;
    wechat_python: string;
    wechat_script: string;
    wechat_marker: string;
    poll_sec: number;
    /** 公网入口前缀（例如 https://relay.example.com/dot）；配了才在推送里给一键批准链接，留空不给。 */
    approval_link_base: string;
    /**
     * 应用机器人（charlie）发推送的目标会话 chat_id；配了推送优先走应用机器人（im.v1.message），
     * 失败回落 feishu_webhook。chat_id 在和机器人单聊后从 feishu-ws 日志里取（oc_ 开头）。
     * 应用凭据不在这里填，复用 ~/.allbot/allbot.json 的 channels.feishu。
     */
    feishu_app_chat_id: string;
    /**
     * 父任务已经结束、子任务结果才回来时要不要补推一条（D5d）。默认 true。
     * 经推送循环 `pickOptions.childResultWhenParentDone` 传进去；改 false 回到今天「子任务一律不推」。
     */
    child_result_when_parent_done: boolean;
    /** 同一个父任务最多补推几条子结果（D5d）。默认 3，超过只在日志里记、不静默丢。 */
    child_result_max_per_parent: number;
  };
  /**
   * 自我优化（体检 → 提改动建议）。默认关。
   * 关着时 collectMetrics 仍可单独调用，但 propose / apply 一律不跑。
   * 开着也只到「写 pending 补丁 + 请示卡」，绝不改源码，见 src/selfimprove/。
   */
  self_improve: { enabled: boolean; max_proposals_per_day: number };
  /**
   * 主动监控（src/proactive/）。默认关：开了才会轮询触发器（含 email），
   * 触发器本身也各自有 enabled 开关。要读真邮箱必须显式开这里并配 ~/.allbot/dot/email.json。
   */
  proactive: {
    enabled: boolean;
    poll_interval_ms: number;
    /**
     * 「猜你想要」推荐（D10）：默认关（U3 未拍板）。开着只跑本地规则/模板、不调模型，
     * 由 `build/dot-core/index.ts` 守卫内注入 `onSuggestTick` 触发。
     */
    suggest_enabled: boolean;
    /** 两次推荐之间的冷却秒数（D10）。默认 21600（6 小时）。 */
    suggest_cooldown_sec: number;
    agenda: {
      enabled: boolean;
      calendarId: string;
      timezone: string;
      defaultDurationMinutes: number;
      workingHours: [string, string];
      autoCreate: false;
      ignoreCategories: string[];
      diffIgnoreSelectors: string[];
      /** 轻微重叠处理方式：保留原时间写明（默认）或给备选。 */
      minorOverlapPolicy: "keep_and_note" | "offer_alternatives";
      /** 重叠不超过这个分钟数算轻微。 */
      minorOverlapMinutes: number;
      /** 同一来源允许的模型提取次数（含失败重试）。 */
      maxExtractionsPerSource: number;
      /** 每日（UTC）agenda 提取预留上限；按天+来源原子预留。 */
      maxDailyExtractions: number;
      /** 单次提取模型的超时毫秒。 */
      extractionTimeoutMs: number;
      /** 提取失败重试的指数退避基数毫秒。 */
      retryBaseDelayMs: number;
      /** 原始正文保留天数；0 = 不自动删除。 */
      rawBodyRetentionDays: number;
      /** 提取结果 artifact 保留天数；0 = 不自动删除。 */
      extractionRetentionDays: number;
      /** 来源终态结算后是否仍保留原始正文。 */
      keepRawBodyAfterSettle: boolean;
    };
  };
  /**
   * 手机接入：默认 loopback（老安装行为不变）。
   */
  mobile_access: MobileAccessConfig;
  /**
   * 只回答通道（brain_reply）的预算与记忆提炼（D1/D9）。这是本轮新增的唯一一个根节，
   * 四个键的默认值就是安全值；值在 `build/dot-core/index.ts` 构造 `createReplyService`
   * 时传进去。`first_call_timeout_ms` 必须严格小于 `deadline_ms`（校验在 parseConfig 里）。
   */
  reply: {
    /** 单条直答的墙钟总预算，毫秒。默认 150000；范围 30000..160000。 */
    deadline_ms: number;
    /** 首调的单次模型超时，毫秒。默认 55000；范围 5000..55000，且 < deadline_ms。 */
    first_call_timeout_ms: number;
    /** 直答结束后是否提炼记忆（D9）。默认 true。 */
    memory_extract_enabled: boolean;
    /** 直答记忆提炼的冷却秒数（D9）。默认 600（10 分钟）。 */
    memory_extract_cooldown_sec: number;
    /** 直答通道用的模型 id；空串 = 沿用 DEFAULT_MODEL（deepseek-v4.1-flash）。 */
    model: string;
  };
  /** 语音：默认关，开之前要配好环境变量里的上游 key。 */
  voice: VoiceSettings;
  /**
   * ESP32（xiaozhi）OTA 的局域网入口。配了 lan_base_url 且 lan_token_file 能读到非空
   * token（且 device_id 为空或与请求的 Device-Id 头一致）时，/xz 返回局域网代理地址；
   * 否则回落到 notify.approval_link_base 的公网入口。token 值不进配置。
   */
  xiaozhi: {
    /** 局域网代理基地址（如 http://192.168.1.11:18811）；空串=不启用局域网下发。 */
    lan_base_url: string;
    /** 局域网 token 文件路径（~ 展开为家目录）；空串或读不到就回落公网。 */
    lan_token_file: string;
    /** 只给这个 Device-Id 下发局域网地址；空串=不按设备过滤。 */
    device_id: string;
    /** 运行态心跳文件路径（支持 ~）；空串=用 <dotDir>/state/xiaozhi-lan-heartbeat.json。 */
    lan_heartbeat_file: string;
    /** 心跳最大允许年龄（秒）；超过/缺失/格式坏时 /xz 回落公网。默认 80。 */
    lan_heartbeat_max_age_sec: number;
  };
  /**
   * 四类敏感数据的开关（读/改写之前是否要人批准）。默认四类全 "ask"。
   * 键名与 gate 的 DataClass、界面 4 个开关 id 写死一致；取值 ask / off / allow。
   */
  data_classes: Record<"credential" | "browser_session" | "chat_db" | "trading_account", DataClassMode>;
}

/** B.4 的缺省值，逐字照抄；config.example.json 必须与本函数的输出一致（有测试）。 */
export function defaultConfig(): DotCoreConfig {
  return {
    vision: { enabled: false },
    // orphan_sweep_enabled 默认关：真实账本里有几十张历史遗留的「批过没执行」卡，默认开会在升级后第一轮
    // 连推一大批提醒；要开先清掉积压，或在配置里显式打开。
    approvals: {
      inline_wait_ms: 90000,
      ttl_hours: 24,
      auto_approve_max_tier: 0,
      orphan_sweep_enabled: false,
      model_judge_enabled: false,
      model_judge_model: DEFAULT_MODEL,
    },
    desktop: {
      batch_actions: 10,
      exclude_processes: [],
      human_only_apps: ["Weixin", "WeChat"],
      mcp_url: "http://127.0.0.1:8000/mcp",
    },
    // 微信：wechat_mcp.py 原本只跑 stdio，8933 是它的 HTTP 入口
    // （D:/项目/wechat-mcp/wechat_mcp_http.py）。服务没起时这只手调了就是「干不了」。
    wechat: { enabled: true, mcp_url: "http://127.0.0.1:8933/mcp" },
    // 企业微信：没有官方 API 通道，读的是 D:/项目/IM/wxwork_export 的解密副本。
    // 路径是这台机器的实际位置；换机器在 config.json 里改这四项即可。
    wecom: {
      enabled: true,
      db_path: "D:/项目/IM/wxwork_export/live/base.db",
      session_db_path: "D:/项目/IM/wxwork_export/live/session.db",
      user_db_path: "D:/项目/IM/wxwork_export/live/user.db",
      source_db_path: "C:/Users/user/Documents/WXWork/10000000000004/Data/message.db",
    },
    phone: {
      enabled: true,
      mcp_url: PHONE_DEFAULT_MCP_URL,
      token_file: PHONE_DEFAULT_TOKEN_FILE,
    },
    browser: {
      captcha: { keywords: ["验证码", "captcha", "滑块", "人机验证"] },
      logged_mcp_url: "http://localhost:8931/mcp",
      clean_mcp_url: "http://localhost:8932/mcp",
      clean_profile: null,
    },
    budget: { tokens: 2000000 },
    keepalive: {
      probe_interval_min: 5,
      probe_tiers: ["cheap", "balanced", "strong"],
      disk: {
        warn_gb: 5,
        red_gb: 2,
        pause_gb: 0.8,
        resume_gb: 1,
        hysteresis_min: 10,
      },
      artifacts_max_gb: 2,
      snapshots_max_gb: 5,
      backups_max_gb: 5,
      guard_log_max_mb: 50,
    },
    exec: { whitelist: [] },
    dispatch: {
      enabled: true,
      interval_ms: 5000,
      session_timeout_ms: 600000,
      max_concurrent: 1,
      lock_ttl_ms: 900000,
      zcode_foreman: false,
      zcode_worker: false,
      zcode_worker_max_tier: 2,
      pushback_no_action: true,
      default_workspace: null,
      max_auto_milestones: 3,
      background_max_parallel: 3,
      delegate_default_background: "off",
      main_delegate_only: false,
      zcode_usage_semantics: "snapshot",
      zcode_live_usage: true,
    },
    // 2026-11-30 修正：原来写 200000，但模型池里所有模型（deepseek-v4.1-flash /
    // glm-5.3-flash）声明的 contextWindow 都是 131072。按 20 万算预算，auto compact
    // 要到约 187K 才触发，而那之前模型就已经吃不下——长任务多半死在这里。
    // 取 131072 作默认，按真实窗口算「阈值 − 13K buffer」。
    context: {
      context_window: 131_072,
      autocompact_enabled: true,
      microcompact_enabled: true,
      // 24000 = 2026-11-30 三组实测的平衡点，默认就让新用户拿到；设 0 回退自动阈值。
      microcompact_threshold_tokens: 24_000,
    },
    practice: { root: null },
    say: { enabled: false },
    voice_announce: {
      enabled: true,
      schedule_times: ["09:00", "21:00"],
      quiet_start: "22:00",
      quiet_end: "08:00",
      speak_proactive: true,
    },
    system_events: { enabled: true, interval_ms: 60_000, battery_low_pct: 20 },
    feishu: { command_chat_ids: [] },
    notify: {
      enabled: false,
      feishu_webhook: "",
      wechat_python: "",
      wechat_script: "",
      wechat_marker: "Charlie",
      poll_sec: 10,
      approval_link_base: "",
      feishu_app_chat_id: "",
      child_result_when_parent_done: true,
      child_result_max_per_parent: 3,
    },
    self_improve: { enabled: true, max_proposals_per_day: 2 },
    proactive: {
      enabled: false,
      poll_interval_ms: 60_000,
      suggest_enabled: false,
      suggest_cooldown_sec: 21600,
      agenda: {
        enabled: false,
        calendarId: "charlie",
        timezone: "Asia/Shanghai",
        defaultDurationMinutes: 30,
        workingHours: ["09:00", "18:00"],
        autoCreate: false,
        ignoreCategories: ["promotion", "notification"],
        diffIgnoreSelectors: ["nav", "footer", ".timestamp"],
        minorOverlapPolicy: "keep_and_note",
        minorOverlapMinutes: 15,
        maxExtractionsPerSource: 2,
        maxDailyExtractions: 50,
        extractionTimeoutMs: 180_000,
        retryBaseDelayMs: 60_000,
        rawBodyRetentionDays: 7,
        extractionRetentionDays: 30,
        keepRawBodyAfterSettle: false,
      },
    },
    mobile_access: { mode: "loopback", allowed_cidrs: [] },
    reply: {
      deadline_ms: 150_000,
      first_call_timeout_ms: 55_000,
      memory_extract_enabled: true,
      memory_extract_cooldown_sec: 600,
      model: "",
    },
    voice: {
      enabled: false,
      base_url: "https://www.example.com",
      api_key_env: "CHARLIE_VOICE_API_KEY",
      voice: "alloy",
      rate: "",
      max_asr_seconds: 58,
      max_tts_chars: 450,
    },
    xiaozhi: {
      lan_base_url: "",
      lan_token_file: "",
      device_id: "",
      lan_heartbeat_file: "",
      lan_heartbeat_max_age_sec: 80,
    },
    data_classes: {
      credential: "ask",
      browser_session: "ask",
      chat_db: "ask",
      trading_account: "ask",
    },
  };
}

/** 默认位置：`~/.allbot/dot/config.json`（dotDir 由 bridge/paths.ts 决定，测试可换）。 */
export function configPathIn(dotDir: string): string {
  return join(dotDir, "config.json");
}

type Json = unknown;

function isPlainObject(value: Json): value is Record<string, Json> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new ConfigError(path, message);
}

function objectAt(path: string, value: Json, allowed: readonly string[]): Record<string, Json> {
  if (!isPlainObject(value)) fail(path, "应为对象");
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(`${path}.${key}`, `未知字段（允许：${allowed.join(", ") || "无"}）`);
    }
  }
  return value;
}

function boolAt(path: string, value: Json): boolean {
  if (typeof value !== "boolean") fail(path, "应为 true/false");
  return value;
}

function numberAt(path: string, value: Json, min = -Infinity, max = Infinity): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail(path, "应为数字");
  if (value < min || value > max) fail(path, `应在 ${min}..${max} 之间`);
  return value;
}

function stringListAt(path: string, value: Json): string[] {
  if (!Array.isArray(value)) fail(path, "应为字符串数组");
  return value.map((item, i) => {
    if (typeof item !== "string") fail(`${path}[${i}]`, "应为字符串");
    return item;
  });
}

/** 非空字符串；地址类字段用它（空串等于没配，但这里选择当场报错而不是静默回落）。 */
function nonEmptyStringAt(path: string, value: Json): string {
  if (typeof value !== "string") fail(path, "应为字符串");
  const trimmed = value.trim();
  if (trimmed === "") fail(path, "不能是空字符串");
  return trimmed;
}

/**
 * 普通字符串，允许空串（空 = 没配）。推送通道的几个路径用它：
 * 用户可能只配飞书、微信留空，空串必须合法。
 */
function stringAt(path: string, value: Json): string {
  if (typeof value !== "string") fail(path, "应为字符串");
  return value.trim();
}

function recordAt(path: string, value: Json): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, "应为对象");
  return { ...value };
}

/**
 * 把「用户写的那份 JSON」叠到 base（默认是 B.4 的缺省值）上并逐键校验。
 * 只盖显式写了的键；写错键名/类型/范围会抛 ConfigError。
 *
 * base 参数给两处用：
 * - `plugins.entries.dot-core.config`（api.pluginConfig）叠在 dot/config.json 的结果之上；
 * - 测试里构造一个非缺省的底。
 */
const VOICE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function trimVoiceTime(s: string): string {
  return s.trim();
}

function isVoiceTimeText(s: string): boolean {
  return VOICE_TIME_RE.test(s);
}

function parseVoiceHhmm(p: string, v: Json): string {
  const s = stringAt(p, v);
  if (!isVoiceTimeText(s)) fail(p, "应为 HH:mm 时间格式");
  return s;
}

function parseVoiceAnnounceScheduleTimes(p: string, raw: Json): string[] {
  const list = stringListAt(p, raw);
  if (!list.every((s) => isVoiceTimeText(s.trim()))) fail(p, "每项必须是 HH:mm 时间格式");
  return [...new Set(list.map(trimVoiceTime))].sort();
}

function applyVoiceAnnounceFields(va: Record<string, Json>, basePath: string, out: DotCoreConfig): void {
  if (va["enabled"] !== undefined) out.voice_announce.enabled = boolAt(`${basePath}.enabled`, va["enabled"]);
  if (va["schedule_times"] !== undefined) {
    out.voice_announce.schedule_times = parseVoiceAnnounceScheduleTimes(`${basePath}.schedule_times`, va["schedule_times"]);
  }
  if (va["quiet_start"] !== undefined) out.voice_announce.quiet_start = parseVoiceHhmm(`${basePath}.quiet_start`, va["quiet_start"]);
  if (va["quiet_end"] !== undefined) out.voice_announce.quiet_end = parseVoiceHhmm(`${basePath}.quiet_end`, va["quiet_end"]);
  if (va["speak_proactive"] !== undefined) out.voice_announce.speak_proactive = boolAt(`${basePath}.speak_proactive`, va["speak_proactive"]);
}

function parseVoiceAnnounceSection(raw: Json, basePath: string, out: DotCoreConfig): void {
  const va = objectAt(basePath, raw, ["enabled", "schedule_times", "quiet_start", "quiet_end", "speak_proactive"]);
  applyVoiceAnnounceFields(va, basePath, out);
}

function parseSystemEventsSection(raw: Json, basePath: string, out: DotCoreConfig): void {
  const se = objectAt(basePath, raw, ["enabled", "interval_ms", "battery_low_pct"]);
  if (se["enabled"] !== undefined) out.system_events.enabled = boolAt(`${basePath}.enabled`, se["enabled"]);
  if (se["interval_ms"] !== undefined) {
    out.system_events.interval_ms = Math.floor(numberAt(`${basePath}.interval_ms`, se["interval_ms"], 10_000, 3_600_000));
  }
  if (se["battery_low_pct"] !== undefined) {
    out.system_events.battery_low_pct = Math.floor(numberAt(`${basePath}.battery_low_pct`, se["battery_low_pct"], 1, 99));
  }
}

function parseExtendedConfigSections(root: Record<string, Json>, path: string, out: DotCoreConfig): void {
  if (root["voice_announce"] !== undefined) parseVoiceAnnounceSection(root["voice_announce"], `${path}.voice_announce`, out);
  if (root["system_events"] !== undefined) parseSystemEventsSection(root["system_events"], `${path}.system_events`, out);
}

function mergeVoiceAnnounceSection(base: DotCoreConfig["voice_announce"], override: DotCoreConfig["voice_announce"]): DotCoreConfig["voice_announce"] {
  return {
    ...base,
    ...override,
    schedule_times: [...(override.schedule_times ?? base.schedule_times)],
  };
}

export function parseConfig(raw: Json, path = "config.json", base?: DotCoreConfig): DotCoreConfig {
  const out = base === undefined ? defaultConfig() : cloneConfig(base);
  // 模块级单例：缺省早退也要复位，否则测试之间/进程里的上一个用例值会留下来。
  setDataClasses(out.data_classes);
  if (raw === undefined) return out;
  const root = objectAt(path, raw, [
    "vision",
    "approvals",
    "desktop",
    "wechat",
    "wecom",
    "phone",
    "browser",
    "budget",
    "keepalive",
    "exec",
    "dispatch",
    "context",
    "practice",
    "say",
    "voice_announce",
    "system_events",
    "feishu",
    "notify",
    "self_improve",
    "proactive",
    "mobile_access",
    "reply",
    "voice",
    "xiaozhi",
    "data_classes",
  ]);

  if (root["vision"] !== undefined) {
    const v = objectAt(`${path}.vision`, root["vision"], ["enabled"]);
    if (v["enabled"] !== undefined) out.vision.enabled = boolAt(`${path}.vision.enabled`, v["enabled"]);
  }

  if (root["approvals"] !== undefined) {
    const a = objectAt(`${path}.approvals`, root["approvals"], [
      "inline_wait_ms",
      "ttl_hours",
      "auto_approve_max_tier",
      "orphan_sweep_enabled",
      "model_judge_enabled",
      "model_judge_model",
    ]);
    if (a["inline_wait_ms"] !== undefined) {
      out.approvals.inline_wait_ms = numberAt(
        `${path}.approvals.inline_wait_ms`,
        a["inline_wait_ms"],
        0,
        30 * 60 * 1000,
      );
    }
    if (a["ttl_hours"] !== undefined) {
      out.approvals.ttl_hours = numberAt(`${path}.approvals.ttl_hours`, a["ttl_hours"], 1, 24 * 30);
    }
    if (a["auto_approve_max_tier"] !== undefined) {
      // 上限只到 4：5/6 档（身份钱、危险）永远要人点，配置写多大都不越界。
      out.approvals.auto_approve_max_tier = numberAt(
        `${path}.approvals.auto_approve_max_tier`,
        a["auto_approve_max_tier"],
        0,
        4,
      );
    }
    if (a["orphan_sweep_enabled"] !== undefined) {
      out.approvals.orphan_sweep_enabled = boolAt(`${path}.approvals.orphan_sweep_enabled`, a["orphan_sweep_enabled"]);
    }
    if (a["model_judge_enabled"] !== undefined) {
      out.approvals.model_judge_enabled = boolAt(`${path}.approvals.model_judge_enabled`, a["model_judge_enabled"]);
    }
    if (a["model_judge_model"] !== undefined) {
      out.approvals.model_judge_model = nonEmptyStringAt(
        `${path}.approvals.model_judge_model`,
        a["model_judge_model"],
      );
    }
  }

  if (root["desktop"] !== undefined) {
    const d = objectAt(`${path}.desktop`, root["desktop"], [
      "batch_actions",
      "exclude_processes",
      "human_only_apps",
      "mcp_url",
    ]);
    if (d["batch_actions"] !== undefined) {
      out.desktop.batch_actions = numberAt(`${path}.desktop.batch_actions`, d["batch_actions"], 1, 100);
    }
    if (d["exclude_processes"] !== undefined) {
      out.desktop.exclude_processes = stringListAt(`${path}.desktop.exclude_processes`, d["exclude_processes"]);
    }
    if (d["human_only_apps"] !== undefined) {
      out.desktop.human_only_apps = stringListAt(`${path}.desktop.human_only_apps`, d["human_only_apps"]);
    }
    if (d["mcp_url"] !== undefined) {
      out.desktop.mcp_url = nonEmptyStringAt(`${path}.desktop.mcp_url`, d["mcp_url"]);
    }
  }

  if (root["wechat"] !== undefined) {
    const w = objectAt(`${path}.wechat`, root["wechat"], ["enabled", "mcp_url"]);
    if (w["enabled"] !== undefined) out.wechat.enabled = boolAt(`${path}.wechat.enabled`, w["enabled"]);
    if (w["mcp_url"] !== undefined) {
      out.wechat.mcp_url = nonEmptyStringAt(`${path}.wechat.mcp_url`, w["mcp_url"]);
    }
  }

  if (root["wecom"] !== undefined) {
    const w = objectAt(`${path}.wecom`, root["wecom"], [
      "enabled",
      "db_path",
      "session_db_path",
      "user_db_path",
      "source_db_path",
    ]);
    if (w["enabled"] !== undefined) out.wecom.enabled = boolAt(`${path}.wecom.enabled`, w["enabled"]);
    if (w["db_path"] !== undefined) {
      out.wecom.db_path = nonEmptyStringAt(`${path}.wecom.db_path`, w["db_path"]);
    }
    if (w["session_db_path"] !== undefined) {
      out.wecom.session_db_path = nonEmptyStringAt(`${path}.wecom.session_db_path`, w["session_db_path"]);
    }
    if (w["user_db_path"] !== undefined) {
      out.wecom.user_db_path = nonEmptyStringAt(`${path}.wecom.user_db_path`, w["user_db_path"]);
    }
    if (w["source_db_path"] !== undefined) {
      out.wecom.source_db_path = stringAt(`${path}.wecom.source_db_path`, w["source_db_path"]);
    }
  }

  if (root["phone"] !== undefined) {
    const p = objectAt(`${path}.phone`, root["phone"], ["enabled", "mcp_url", "token_file"]);
    if (p["enabled"] !== undefined) out.phone.enabled = boolAt(`${path}.phone.enabled`, p["enabled"]);
    if (p["mcp_url"] !== undefined) out.phone.mcp_url = nonEmptyStringAt(`${path}.phone.mcp_url`, p["mcp_url"]);
    if (p["token_file"] !== undefined) out.phone.token_file = nonEmptyStringAt(`${path}.phone.token_file`, p["token_file"]);
  }

  if (root["browser"] !== undefined) {
    const b = objectAt(`${path}.browser`, root["browser"], [
      "captcha",
      "logged_mcp_url",
      "clean_mcp_url",
      "clean_profile",
    ]);
    if (b["captcha"] !== undefined) {
      const captcha = objectAt(`${path}.browser.captcha`, b["captcha"], ["keywords"]);
      if (captcha["keywords"] !== undefined) {
        out.browser.captcha.keywords = stringListAt(
          `${path}.browser.captcha.keywords`,
          captcha["keywords"],
        );
      }
    }
    if (b["logged_mcp_url"] !== undefined) {
      out.browser.logged_mcp_url = nonEmptyStringAt(`${path}.browser.logged_mcp_url`, b["logged_mcp_url"]);
    }
    if (b["clean_mcp_url"] !== undefined) {
      out.browser.clean_mcp_url = nonEmptyStringAt(`${path}.browser.clean_mcp_url`, b["clean_mcp_url"]);
    }
    if (b["clean_profile"] !== undefined) {
      const value = b["clean_profile"];
      if (value === null) out.browser.clean_profile = null;
      else if (typeof value === "string") out.browser.clean_profile = value.trim() === "" ? null : value;
      else fail(`${path}.browser.clean_profile`, "应为字符串或 null");
    }
  }

  if (root["budget"] !== undefined) {
    const b = objectAt(`${path}.budget`, root["budget"], ["tokens"]);
    if (b["tokens"] !== undefined) out.budget.tokens = numberAt(`${path}.budget.tokens`, b["tokens"], 1);
  }

  if (root["keepalive"] !== undefined) {
    const k = objectAt(`${path}.keepalive`, root["keepalive"], [
      "probe_interval_min",
      "probe_tiers",
      "disk",
      "artifacts_max_gb",
      "snapshots_max_gb",
      "backups_max_gb",
      "guard_log_max_mb",
      // 2026-11-26 加：keeper 的三档余额探针配置（balance_probe.enabled/models）。
      // dot-core 自己不用这个字段，但 keeper 从同一份 config.json 的 keepalive 段读它；
      // 不放行的话 keeper 配了会被 dot-core 的校验拒掉（ConfigError）。
      "balance_probe",
    ]);
    if (k["probe_interval_min"] !== undefined) {
      out.keepalive.probe_interval_min = numberAt(
        `${path}.keepalive.probe_interval_min`,
        k["probe_interval_min"],
        1,
        24 * 60,
      );
    }
    if (k["probe_tiers"] !== undefined) {
      out.keepalive.probe_tiers = stringListAt(`${path}.keepalive.probe_tiers`, k["probe_tiers"]);
    }
    if (k["disk"] !== undefined) {
      const disk = objectAt(`${path}.keepalive.disk`, k["disk"], [
        "warn_gb",
        "red_gb",
        "pause_gb",
        "resume_gb",
        "hysteresis_min",
      ]);
      const diskOut = out.keepalive.disk;
      if (disk["warn_gb"] !== undefined) diskOut.warn_gb = numberAt(`${path}.keepalive.disk.warn_gb`, disk["warn_gb"], 0);
      if (disk["red_gb"] !== undefined) diskOut.red_gb = numberAt(`${path}.keepalive.disk.red_gb`, disk["red_gb"], 0);
      if (disk["pause_gb"] !== undefined) diskOut.pause_gb = numberAt(`${path}.keepalive.disk.pause_gb`, disk["pause_gb"], 0);
      if (disk["resume_gb"] !== undefined) diskOut.resume_gb = numberAt(`${path}.keepalive.disk.resume_gb`, disk["resume_gb"], 0);
      if (disk["hysteresis_min"] !== undefined) {
        diskOut.hysteresis_min = numberAt(`${path}.keepalive.disk.hysteresis_min`, disk["hysteresis_min"], 0, 24 * 60);
      }
      if (diskOut.resume_gb < diskOut.pause_gb) {
        fail(`${path}.keepalive.disk`, "resume_gb 不能小于 pause_gb（否则盘一紧一松会来回抖）");
      }
    }
    for (const key of ["artifacts_max_gb", "snapshots_max_gb", "backups_max_gb"] as const) {
      if (k[key] !== undefined) out.keepalive[key] = numberAt(`${path}.keepalive.${key}`, k[key], 0);
    }
    if (k["guard_log_max_mb"] !== undefined) {
      out.keepalive.guard_log_max_mb = numberAt(`${path}.keepalive.guard_log_max_mb`, k["guard_log_max_mb"], 0);
    }
  }

  if (root["exec"] !== undefined) {
    const e = objectAt(`${path}.exec`, root["exec"], ["whitelist"]);
    if (e["whitelist"] !== undefined) out.exec.whitelist = stringListAt(`${path}.exec.whitelist`, e["whitelist"]);
  }

  if (root["dispatch"] !== undefined) {
    const d = objectAt(`${path}.dispatch`, root["dispatch"], [
      "enabled",
      "interval_ms",
      "session_timeout_ms",
      "max_concurrent",
      "lock_ttl_ms",
      // 2026-11-29 补：interface 与 schema 里都有 zcode_foreman，这里漏了放行，
      // 配置文件里写它会报「未知字段」（写进配置等于永远开不了）。
      "zcode_foreman",
      "zcode_worker",
      "zcode_worker_max_tier",
      "pushback_no_action",
      "default_workspace",
      "max_auto_milestones",
      "background_max_parallel",
      "delegate_default_background",
      "main_delegate_only",
      "zcode_usage_semantics",
      "zcode_live_usage",
    ]);
    if (d["enabled"] !== undefined) out.dispatch.enabled = boolAt(`${path}.dispatch.enabled`, d["enabled"]);
    if (d["interval_ms"] !== undefined) {
      out.dispatch.interval_ms = numberAt(`${path}.dispatch.interval_ms`, d["interval_ms"], 200, 600000);
    }
    if (d["session_timeout_ms"] !== undefined) {
      out.dispatch.session_timeout_ms = numberAt(
        `${path}.dispatch.session_timeout_ms`,
        d["session_timeout_ms"],
        1000,
        24 * 3600 * 1000,
      );
    }
    if (d["max_concurrent"] !== undefined) {
      out.dispatch.max_concurrent = Math.floor(
        numberAt(`${path}.dispatch.max_concurrent`, d["max_concurrent"], 1, 8),
      );
    }
    if (d["lock_ttl_ms"] !== undefined) {
      out.dispatch.lock_ttl_ms = numberAt(`${path}.dispatch.lock_ttl_ms`, d["lock_ttl_ms"], 60000, 24 * 3600 * 1000);
    }
    if (out.dispatch.lock_ttl_ms < out.dispatch.interval_ms) {
      fail(`${path}.dispatch.lock_ttl_ms`, "不能小于 interval_ms（否则锁会比扫描间隔先过期）");
    }
    if (d["zcode_foreman"] !== undefined) {
      out.dispatch.zcode_foreman = boolAt(`${path}.dispatch.zcode_foreman`, d["zcode_foreman"]);
    }
    if (d["zcode_worker"] !== undefined) {
      out.dispatch.zcode_worker = boolAt(`${path}.dispatch.zcode_worker`, d["zcode_worker"]);
    }
    if (d["zcode_worker_max_tier"] !== undefined) {
      // 上限只到 4：5/6 档（身份钱、危险）永远不派无头工人（auto_approve_max_tier 同款口径）。
      out.dispatch.zcode_worker_max_tier = Math.floor(
        numberAt(`${path}.dispatch.zcode_worker_max_tier`, d["zcode_worker_max_tier"], 0, 4),
      );
    }
    if (d["pushback_no_action"] !== undefined) {
      out.dispatch.pushback_no_action = boolAt(`${path}.dispatch.pushback_no_action`, d["pushback_no_action"]);
    }
    if (d["default_workspace"] !== undefined) {
      const value = d["default_workspace"];
      if (value === null) out.dispatch.default_workspace = null;
      else if (typeof value === "string") out.dispatch.default_workspace = value.trim() === "" ? null : value.trim();
      else fail(`${path}.dispatch.default_workspace`, "应为字符串或 null");
    }
    if (d["max_auto_milestones"] !== undefined) {
      // 至少 1：0 等于不许拆里程碑（与 D3 的「少于 1 判失败」矛盾）。
      out.dispatch.max_auto_milestones = Math.floor(
        numberAt(`${path}.dispatch.max_auto_milestones`, d["max_auto_milestones"], 1, 10),
      );
    }
    if (d["background_max_parallel"] !== undefined) {
      out.dispatch.background_max_parallel = Math.floor(
        numberAt(`${path}.dispatch.background_max_parallel`, d["background_max_parallel"], 1, 8),
      );
    }
    if (d["delegate_default_background"] !== undefined) {
      const v = nonEmptyStringAt(`${path}.dispatch.delegate_default_background`, d["delegate_default_background"]);
      if (v !== "off" && v !== "explore" && v !== "general") {
        fail(`${path}.dispatch.delegate_default_background`, "只能是 off / explore / general");
      }
      out.dispatch.delegate_default_background = v;
    }
    if (d["main_delegate_only"] !== undefined) {
      out.dispatch.main_delegate_only = boolAt(`${path}.dispatch.main_delegate_only`, d["main_delegate_only"]);
    }
    if (d["zcode_usage_semantics"] !== undefined) {
      const v = nonEmptyStringAt(`${path}.dispatch.zcode_usage_semantics`, d["zcode_usage_semantics"]);
      if (v !== "snapshot" && v !== "delta") {
        fail(`${path}.dispatch.zcode_usage_semantics`, "只能是 snapshot 或 delta");
      }
      out.dispatch.zcode_usage_semantics = v;
    }
    if (d["zcode_live_usage"] !== undefined) {
      out.dispatch.zcode_live_usage = boolAt(`${path}.dispatch.zcode_live_usage`, d["zcode_live_usage"]);
    }
  }

  if (root["context"] !== undefined) {
    const c = objectAt(`${path}.context`, root["context"], [
      "context_window",
      "autocompact_enabled",
      "microcompact_enabled",
      "microcompact_threshold_tokens",
    ]);
    if (c["context_window"] !== undefined) {
      out.context.context_window = numberAt(`${path}.context.context_window`, c["context_window"], 8192, 1_000_000);
    }
    if (c["autocompact_enabled"] !== undefined) {
      out.context.autocompact_enabled = boolAt(`${path}.context.autocompact_enabled`, c["autocompact_enabled"]);
    }
    if (c["microcompact_enabled"] !== undefined) {
      out.context.microcompact_enabled = boolAt(`${path}.context.microcompact_enabled`, c["microcompact_enabled"]);
    }
    if (c["microcompact_threshold_tokens"] !== undefined) {
      out.context.microcompact_threshold_tokens = numberAt(
        `${path}.context.microcompact_threshold_tokens`,
        c["microcompact_threshold_tokens"],
        0,
        1_000_000,
      );
    }
  }

  if (root["practice"] !== undefined) {
    const p = objectAt(`${path}.practice`, root["practice"], ["root"]);
    if (p["root"] !== undefined) {
      const value = p["root"];
      if (value === null) out.practice.root = null;
      else if (typeof value === "string") out.practice.root = value.trim() === "" ? null : value;
      else fail(`${path}.practice.root`, "应为字符串或 null");
    }
  }

  if (root["say"] !== undefined) {
    const s = objectAt(`${path}.say`, root["say"], ["enabled"]);
    if (s["enabled"] !== undefined) out.say.enabled = boolAt(`${path}.say.enabled`, s["enabled"]);
  }

  parseExtendedConfigSections(root, path, out);

  if (root["feishu"] !== undefined) {
    const f = objectAt(`${path}.feishu`, root["feishu"], ["command_chat_ids"]);
    if (f["command_chat_ids"] !== undefined) {
      // 白名单里的 id 去掉首尾空白、丢掉空串（feishu-ws 读到的是同一口径的结果）。
      out.feishu.command_chat_ids = stringListAt(`${path}.feishu.command_chat_ids`, f["command_chat_ids"])
        .map((id) => id.trim())
        .filter((id) => id !== "");
    }
  }

  if (root["notify"] !== undefined) {
    const n = objectAt(`${path}.notify`, root["notify"], [
      "enabled",
      "feishu_webhook",
      "wechat_python",
      "wechat_script",
      "wechat_marker",
      "poll_sec",
      "approval_link_base",
      "feishu_app_chat_id",
      "child_result_when_parent_done",
      "child_result_max_per_parent",
    ]);
    if (n["enabled"] !== undefined) out.notify.enabled = boolAt(`${path}.notify.enabled`, n["enabled"]);
    if (n["feishu_webhook"] !== undefined) {
      out.notify.feishu_webhook = stringAt(`${path}.notify.feishu_webhook`, n["feishu_webhook"]);
    }
    if (n["wechat_python"] !== undefined) {
      out.notify.wechat_python = stringAt(`${path}.notify.wechat_python`, n["wechat_python"]);
    }
    if (n["wechat_script"] !== undefined) {
      out.notify.wechat_script = stringAt(`${path}.notify.wechat_script`, n["wechat_script"]);
    }
    if (n["wechat_marker"] !== undefined) {
      out.notify.wechat_marker = stringAt(`${path}.notify.wechat_marker`, n["wechat_marker"]);
    }
    if (n["poll_sec"] !== undefined) {
      out.notify.poll_sec = numberAt(`${path}.notify.poll_sec`, n["poll_sec"], 5, 600);
    }
    if (n["approval_link_base"] !== undefined) {
      out.notify.approval_link_base = stringAt(`${path}.notify.approval_link_base`, n["approval_link_base"]).replace(/\/+$/, "");
    }
    if (n["feishu_app_chat_id"] !== undefined) {
      out.notify.feishu_app_chat_id = stringAt(`${path}.notify.feishu_app_chat_id`, n["feishu_app_chat_id"]).trim();
    }
    if (n["child_result_when_parent_done"] !== undefined) {
      out.notify.child_result_when_parent_done = boolAt(
        `${path}.notify.child_result_when_parent_done`,
        n["child_result_when_parent_done"],
      );
    }
    if (n["child_result_max_per_parent"] !== undefined) {
      // 至少 1：0 等于永远不补推（要关就关上面那个开关，别用 0 表达）。
      out.notify.child_result_max_per_parent = Math.floor(
        numberAt(`${path}.notify.child_result_max_per_parent`, n["child_result_max_per_parent"], 1, 20),
      );
    }
  }

  if (root["self_improve"] !== undefined) {
    const si = objectAt(`${path}.self_improve`, root["self_improve"], [
      "enabled",
      "max_proposals_per_day",
    ]);
    if (si["enabled"] !== undefined) {
      out.self_improve.enabled = boolAt(`${path}.self_improve.enabled`, si["enabled"]);
    }
    if (si["max_proposals_per_day"] !== undefined) {
      out.self_improve.max_proposals_per_day = Math.floor(
        numberAt(`${path}.self_improve.max_proposals_per_day`, si["max_proposals_per_day"], 0, 20),
      );
    }
  }

  if (root["proactive"] !== undefined) {
    const pr = objectAt(`${path}.proactive`, root["proactive"], [
      "enabled",
      "poll_interval_ms",
      "suggest_enabled",
      "suggest_cooldown_sec",
      "agenda",
    ]);
    if (pr["enabled"] !== undefined) out.proactive.enabled = boolAt(`${path}.proactive.enabled`, pr["enabled"]);
    if (pr["poll_interval_ms"] !== undefined) {
      out.proactive.poll_interval_ms = Math.floor(
        numberAt(`${path}.proactive.poll_interval_ms`, pr["poll_interval_ms"], 1000, 24 * 3600 * 1000),
      );
    }
    if (pr["suggest_enabled"] !== undefined) {
      out.proactive.suggest_enabled = boolAt(`${path}.proactive.suggest_enabled`, pr["suggest_enabled"]);
    }
    if (pr["suggest_cooldown_sec"] !== undefined) {
      out.proactive.suggest_cooldown_sec = Math.floor(
        numberAt(`${path}.proactive.suggest_cooldown_sec`, pr["suggest_cooldown_sec"], 0, 7 * 24 * 3600),
      );
    }
    if (pr["agenda"] !== undefined) {
      const ag = objectAt(`${path}.proactive.agenda`, pr["agenda"], [
        "enabled",
        "calendarId",
        "timezone",
        "defaultDurationMinutes",
        "workingHours",
        "autoCreate",
        "ignoreCategories",
        "diffIgnoreSelectors",
        "minorOverlapPolicy",
        "minorOverlapMinutes",
        "maxExtractionsPerSource",
        "maxDailyExtractions",
        "extractionTimeoutMs",
        "retryBaseDelayMs",
        "rawBodyRetentionDays",
        "extractionRetentionDays",
        "keepRawBodyAfterSettle",
      ]);
      const a = out.proactive.agenda;
      if (ag["enabled"] !== undefined) a.enabled = boolAt(`${path}.proactive.agenda.enabled`, ag["enabled"]);
      if (ag["calendarId"] !== undefined) a.calendarId = nonEmptyStringAt(`${path}.proactive.agenda.calendarId`, ag["calendarId"]);
      if (ag["timezone"] !== undefined) a.timezone = nonEmptyStringAt(`${path}.proactive.agenda.timezone`, ag["timezone"]);
      if (ag["defaultDurationMinutes"] !== undefined) {
        a.defaultDurationMinutes = Math.floor(
          numberAt(`${path}.proactive.agenda.defaultDurationMinutes`, ag["defaultDurationMinutes"], 5, 24 * 60),
        );
      }
      if (ag["workingHours"] !== undefined) {
        const wh = stringListAt(`${path}.proactive.agenda.workingHours`, ag["workingHours"]);
        if (wh.length !== 2) fail(`${path}.proactive.agenda.workingHours`, "必须是两个时间字符串，如 [\"09:00\", \"18:00\"]");
        a.workingHours = [wh[0]!, wh[1]!];
      }
      if (ag["autoCreate"] !== undefined) {
        if (boolAt(`${path}.proactive.agenda.autoCreate`, ag["autoCreate"]) !== false) {
          fail(`${path}.proactive.agenda.autoCreate`, "第一版固定为 false，不允许自动创建日程");
        }
      }
      if (ag["ignoreCategories"] !== undefined) a.ignoreCategories = stringListAt(`${path}.proactive.agenda.ignoreCategories`, ag["ignoreCategories"]);
      if (ag["diffIgnoreSelectors"] !== undefined) a.diffIgnoreSelectors = stringListAt(`${path}.proactive.agenda.diffIgnoreSelectors`, ag["diffIgnoreSelectors"]);
      if (ag["minorOverlapPolicy"] !== undefined) {
        const v = nonEmptyStringAt(`${path}.proactive.agenda.minorOverlapPolicy`, ag["minorOverlapPolicy"]);
        if (v !== "keep_and_note" && v !== "offer_alternatives") {
          fail(`${path}.proactive.agenda.minorOverlapPolicy`, "只能是 keep_and_note 或 offer_alternatives");
        }
        a.minorOverlapPolicy = v;
      }
      if (ag["minorOverlapMinutes"] !== undefined) {
        a.minorOverlapMinutes = Math.floor(numberAt(`${path}.proactive.agenda.minorOverlapMinutes`, ag["minorOverlapMinutes"], 1, 240));
      }
      // 阶段 E：预算/超时/退避必须为正数，保留天数允许 0（表示不自动删除）。
      if (ag["maxExtractionsPerSource"] !== undefined) {
        a.maxExtractionsPerSource = Math.floor(numberAt(`${path}.proactive.agenda.maxExtractionsPerSource`, ag["maxExtractionsPerSource"], 1, 1000));
      }
      if (ag["maxDailyExtractions"] !== undefined) {
        a.maxDailyExtractions = Math.floor(numberAt(`${path}.proactive.agenda.maxDailyExtractions`, ag["maxDailyExtractions"], 1, 1_000_000));
      }
      if (ag["extractionTimeoutMs"] !== undefined) {
        a.extractionTimeoutMs = Math.floor(numberAt(`${path}.proactive.agenda.extractionTimeoutMs`, ag["extractionTimeoutMs"], 1000, 3_600_000));
      }
      if (ag["retryBaseDelayMs"] !== undefined) {
        a.retryBaseDelayMs = Math.floor(numberAt(`${path}.proactive.agenda.retryBaseDelayMs`, ag["retryBaseDelayMs"], 1000, 3_600_000));
      }
      if (ag["rawBodyRetentionDays"] !== undefined) {
        a.rawBodyRetentionDays = Math.floor(numberAt(`${path}.proactive.agenda.rawBodyRetentionDays`, ag["rawBodyRetentionDays"], 0, 3650));
      }
      if (ag["extractionRetentionDays"] !== undefined) {
        a.extractionRetentionDays = Math.floor(numberAt(`${path}.proactive.agenda.extractionRetentionDays`, ag["extractionRetentionDays"], 0, 3650));
      }
      if (ag["keepRawBodyAfterSettle"] !== undefined) {
        a.keepRawBodyAfterSettle = boolAt(`${path}.proactive.agenda.keepRawBodyAfterSettle`, ag["keepRawBodyAfterSettle"]);
      }
    }
  }

  if (root["mobile_access"] !== undefined) {
    const m = objectAt(`${path}.mobile_access`, root["mobile_access"], ["mode", "allowed_cidrs"]);
    if (m["mode"] !== undefined) {
      const v = nonEmptyStringAt(`${path}.mobile_access.mode`, m["mode"]);
      if (v !== "loopback" && v !== "lan" && v !== "tunnel" && v !== "relay") {
        fail(`${path}.mobile_access.mode`, "只能是 loopback / lan / tunnel / relay");
      }
      out.mobile_access.mode = v as AccessMode;
    }
    if (m["allowed_cidrs"] !== undefined) {
      out.mobile_access.allowed_cidrs = stringListAt(
        `${path}.mobile_access.allowed_cidrs`,
        m["allowed_cidrs"],
      );
    }
  }

  if (root["reply"] !== undefined) {
    const r = objectAt(`${path}.reply`, root["reply"], [
      "deadline_ms",
      "first_call_timeout_ms",
      "memory_extract_enabled",
      "memory_extract_cooldown_sec",
      "model",
    ]);
    if (r["deadline_ms"] !== undefined) {
      out.reply.deadline_ms = Math.floor(numberAt(`${path}.reply.deadline_ms`, r["deadline_ms"], 30_000, 160_000));
    }
    if (r["first_call_timeout_ms"] !== undefined) {
      out.reply.first_call_timeout_ms = Math.floor(
        numberAt(`${path}.reply.first_call_timeout_ms`, r["first_call_timeout_ms"], 5_000, 55_000),
      );
    }
    // 首调超时必须小于总预算（否则首调就把整段预算吃掉，后面的工具轮没时间）。
    if (out.reply.first_call_timeout_ms >= out.reply.deadline_ms) {
      fail(`${path}.reply.first_call_timeout_ms`, "必须小于 reply.deadline_ms");
    }
    if (r["memory_extract_enabled"] !== undefined) {
      out.reply.memory_extract_enabled = boolAt(
        `${path}.reply.memory_extract_enabled`,
        r["memory_extract_enabled"],
      );
    }
    if (r["memory_extract_cooldown_sec"] !== undefined) {
      out.reply.memory_extract_cooldown_sec = Math.floor(
        numberAt(`${path}.reply.memory_extract_cooldown_sec`, r["memory_extract_cooldown_sec"], 0, 7 * 24 * 3600),
      );
    }
    if (r["model"] !== undefined) {
      out.reply.model = stringAt(`${path}.reply.model`, r["model"]);
    }
  }

  if (root["voice"] !== undefined) {
    const v = objectAt(`${path}.voice`, root["voice"], [
      "enabled",
      "base_url",
      "api_key_env",
      "voice",
      "rate",
      "max_asr_seconds",
      "max_tts_chars",
    ]);
    if (v["enabled"] !== undefined) out.voice.enabled = boolAt(`${path}.voice.enabled`, v["enabled"]);
    if (v["base_url"] !== undefined) {
      out.voice.base_url = nonEmptyStringAt(`${path}.voice.base_url`, v["base_url"]);
    }
    if (v["api_key_env"] !== undefined) {
      out.voice.api_key_env = nonEmptyStringAt(`${path}.voice.api_key_env`, v["api_key_env"]);
    }
    if (v["voice"] !== undefined) out.voice.voice = nonEmptyStringAt(`${path}.voice.voice`, v["voice"]);
    if (v["rate"] !== undefined) out.voice.rate = stringAt(`${path}.voice.rate`, v["rate"]);
    if (v["max_asr_seconds"] !== undefined) {
      out.voice.max_asr_seconds = numberAt(`${path}.voice.max_asr_seconds`, v["max_asr_seconds"], 1, 600);
    }
    if (v["max_tts_chars"] !== undefined) {
      out.voice.max_tts_chars = numberAt(`${path}.voice.max_tts_chars`, v["max_tts_chars"], 1, 2000);
    }
  }

  if (root["xiaozhi"] !== undefined) {
    const x = objectAt(`${path}.xiaozhi`, root["xiaozhi"], [
      "lan_base_url",
      "lan_token_file",
      "device_id",
      "lan_heartbeat_file",
      "lan_heartbeat_max_age_sec",
    ]);
    if (x["lan_base_url"] !== undefined) {
      out.xiaozhi.lan_base_url = stringAt(`${path}.xiaozhi.lan_base_url`, x["lan_base_url"]).replace(/\/+$/, "");
    }
    if (x["lan_token_file"] !== undefined) {
      out.xiaozhi.lan_token_file = stringAt(`${path}.xiaozhi.lan_token_file`, x["lan_token_file"]);
    }
    if (x["device_id"] !== undefined) {
      out.xiaozhi.device_id = stringAt(`${path}.xiaozhi.device_id`, x["device_id"]);
    }
    if (x["lan_heartbeat_file"] !== undefined) {
      out.xiaozhi.lan_heartbeat_file = stringAt(
        `${path}.xiaozhi.lan_heartbeat_file`,
        x["lan_heartbeat_file"],
      );
    }
    if (x["lan_heartbeat_max_age_sec"] !== undefined) {
      out.xiaozhi.lan_heartbeat_max_age_sec = numberAt(
        `${path}.xiaozhi.lan_heartbeat_max_age_sec`,
        x["lan_heartbeat_max_age_sec"],
        1,
        3600,
      );
    }
  }

  if (root["data_classes"] !== undefined) {
    const d = objectAt(`${path}.data_classes`, root["data_classes"], [
      "credential",
      "browser_session",
      "chat_db",
      "trading_account",
    ]);
    for (const key of ["credential", "browser_session", "chat_db", "trading_account"] as const) {
      const value = d[key];
      if (value === undefined) continue;
      if (value !== "ask" && value !== "off" && value !== "allow") {
        fail(`${path}.data_classes.${key}`, "只能是 ask / off / allow");
      }
      out.data_classes[key] = value;
    }
  }

  // 解析完把取值送进 gate：判档在跑手的进程里读模块级单例，光有 out 里的值不够。
  setDataClasses(out.data_classes);
  return out;
}

export interface LoadConfigOptions {
  /** 文件不存在时是否当成「全缺省」而不是报错。默认 true（首次安装没有文件是正常的）。 */
  missingOk?: boolean;
}

/** 读一份配置文件。JSON 语法错误也包成 ConfigError，带文件名和行列号。 */
export function loadConfig(path: string, opts: LoadConfigOptions = {}): DotCoreConfig {
  const missingOk = opts.missingOk ?? true;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" && missingOk) {
      setDataClasses(defaultConfig().data_classes);
      return defaultConfig();
    }
    throw new ConfigError(path, `读不到：${(err as Error).message}`);
  }

  let raw: Json;
  try {
    raw = JSON.parse(stripBom(text)) as Json;
  } catch (err) {
    throw new ConfigError(path, `JSON 语法错误：${(err as Error).message}`);
  }
  return parseConfig(raw, path);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 深拷贝一份配置（parseConfig 的 base 用它，避免把调用方的对象改掉）。 */
export function cloneConfig(config: DotCoreConfig): DotCoreConfig {
  return {
    vision: { ...config.vision },
    approvals: { ...config.approvals },
    desktop: {
      ...config.desktop,
      exclude_processes: [...config.desktop.exclude_processes],
      human_only_apps: [...config.desktop.human_only_apps],
    },
    wechat: { ...config.wechat },
    wecom: { ...config.wecom },
    phone: { ...config.phone },
    browser: {
      captcha: { keywords: [...config.browser.captcha.keywords] },
      logged_mcp_url: config.browser.logged_mcp_url,
      clean_mcp_url: config.browser.clean_mcp_url,
      clean_profile: config.browser.clean_profile,
    },
    budget: { ...config.budget },
    keepalive: {
      ...config.keepalive,
      probe_tiers: [...config.keepalive.probe_tiers],
      disk: { ...config.keepalive.disk },
    },
    exec: { whitelist: [...config.exec.whitelist] },
    dispatch: { ...config.dispatch },
    context: { ...config.context },
    practice: { ...config.practice },
    say: { ...config.say },
    voice_announce: { ...config.voice_announce, schedule_times: [...config.voice_announce.schedule_times] },
    system_events: { ...config.system_events },
    feishu: { command_chat_ids: [...config.feishu.command_chat_ids] },
    notify: { ...config.notify },
    self_improve: { ...config.self_improve },
    proactive: {
      ...config.proactive,
      agenda: {
        ...config.proactive.agenda,
        workingHours: [...config.proactive.agenda.workingHours],
        ignoreCategories: [...config.proactive.agenda.ignoreCategories],
        diffIgnoreSelectors: [...config.proactive.agenda.diffIgnoreSelectors],
      },
    },
    mobile_access: { ...config.mobile_access, allowed_cidrs: [...config.mobile_access.allowed_cidrs] },
    reply: { ...config.reply },
    voice: { ...config.voice },
    xiaozhi: { ...config.xiaozhi },
    data_classes: { ...config.data_classes },
  };
}

/**
 * 用 base 打底、把 override 盖上去（逐字段浅合并，disk 单独合）。
 * 只给测试与未来的「分层配置」用；生产路径只有「文件 → pluginConfig」两层。
 */
export function mergeConfig(base: DotCoreConfig, override: DotCoreConfig): DotCoreConfig {
  return {
    vision: { ...base.vision, ...override.vision },
    approvals: { ...base.approvals, ...override.approvals },
    desktop: { ...base.desktop, ...override.desktop },
    wechat: { ...base.wechat, ...override.wechat },
    wecom: { ...base.wecom, ...override.wecom },
    phone: { ...base.phone, ...override.phone },
    browser: {
      ...base.browser,
      ...override.browser,
      captcha: { ...base.browser.captcha, ...override.browser.captcha },
    },
    budget: { ...base.budget, ...override.budget },
    keepalive: {
      ...base.keepalive,
      ...override.keepalive,
      disk: { ...base.keepalive.disk, ...override.keepalive.disk },
    },
    exec: { ...base.exec, ...override.exec },
    dispatch: { ...base.dispatch, ...override.dispatch },
    context: { ...base.context, ...override.context },
    practice: { ...base.practice, ...override.practice },
    say: { ...base.say, ...override.say },
    voice_announce: mergeVoiceAnnounceSection(base.voice_announce, override.voice_announce),
    system_events: { ...base.system_events, ...override.system_events },
    feishu: { ...base.feishu, ...override.feishu },
    notify: { ...base.notify, ...override.notify },
    self_improve: { ...base.self_improve, ...override.self_improve },
    proactive: {
      ...base.proactive,
      ...override.proactive,
      agenda: { ...base.proactive.agenda, ...override.proactive.agenda },
    },
    mobile_access: { ...base.mobile_access, ...override.mobile_access },
    reply: { ...base.reply, ...override.reply },
    voice: { ...base.voice, ...override.voice },
    xiaozhi: { ...base.xiaozhi, ...override.xiaozhi },
    data_classes: { ...base.data_classes, ...override.data_classes },
  };
}

/** config.example.json 的形状：与 defaultConfig() 完全一致（有测试守着）。 */
export function exampleConfig(): DotCoreConfig {
  return defaultConfig();
}

// ────────────────────────────────────────────────────────────────────────────
// A.7 两条启动断言
//
// 只读 api.config（allbot.json 的解析结果），不回写、不修配置。断言失败就抛：
// 插件 register() 抛异常，allbot 视为插件加载失败（B.3 的 fail-closed 前提）。
// ────────────────────────────────────────────────────────────────────────────

/** 断言要看的最小配置面；从 api.config 里原样取，不做类型体操。 */
export interface AllbotConfigSlice {
  tasks?: { enabled?: boolean };
  agents?: { defaults?: { compaction?: { mode?: string } } };
  compaction?: { mode?: string };
}

export interface StartupCheck {
  id: string;
  ok: boolean;
  detail: string;
}

/**
 * 两条启动断言（A.7 表格「两套任务」「两套压缩」两行）：
 * 1. allbot 自带 tasks 必须关：开着就是两套任务源，跑腿工的步骤归不到账本。
 * 2. 压缩模式必须是 safeguard（未设也算过：defaults.ts:363-379 会补成 safeguard）。
 *    ds-bot 侧用的不是这个压缩器，这里只钉住 allbot 这一半。
 */
export function startupChecks(config: AllbotConfigSlice | undefined): StartupCheck[] {
  if (config === undefined || config === null || typeof config !== "object") {
    throw new StartupAssertionError("api.config 不存在，无法做 A.7 启动断言，拒绝加载 dot-core");
  }

  const tasksEnabled = config.tasks?.enabled === true;
  const mode = config.agents?.defaults?.compaction?.mode ?? config.compaction?.mode ?? "safeguard";

  return [
    {
      id: "tasks_disabled",
      ok: !tasksEnabled,
      detail: tasksEnabled
        ? "allbot tasks.enabled=true：会出现两套任务源（A.7），必须在 allbot.json 里关掉"
        : "allbot tasks.enabled 未开（默认关）",
    },
    {
      id: "compaction_safeguard",
      ok: mode === "safeguard",
      detail:
        mode === "safeguard"
          ? "compaction.mode=safeguard"
          : `compaction.mode=${mode}：工人会话必须用 safeguard（A.7），改回或者在 allbot.json 里删掉该键`,
    },
  ];
}

/** 跑断言；有不通过的一次性抛出，消息里带上全部失败项。 */
export function assertStartup(config: AllbotConfigSlice | undefined): StartupCheck[] {
  const checks = startupChecks(config);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    throw new StartupAssertionError(
      `A.7 启动断言未通过：\n${failed.map((c) => `- ${c.id}：${c.detail}`).join("\n")}`,
      failed.map((c) => c.id),
    );
  }
  return checks;
}
