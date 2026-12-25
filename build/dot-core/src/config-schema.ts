/**
 * src/config-schema.ts —— dot 配置的 JSON Schema（给 allbot 的插件清单用）。
 *
 * 为什么要单独一份：`allbot.plugin.json` 的 configSchema 是**清单**，allbot 读它做
 * 装载期校验；`src/config.ts` 的解析器是**运行时**校验（连范围、键名都查）。
 * 两者必须描述同一份字段，所以字段名/缺省值只在这里写一次，manifest 与文档照抄，
 * 有测试比对（src/config.test.ts）。
 */

import { defaultConfig } from "./config.ts";

const D = defaultConfig();

export const DOT_CORE_CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    vision: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: {
          type: "boolean",
          default: D.vision.enabled,
          description: "预留开关，当前版本不生效（没有消费点，开了也不会启用视觉能力）",
        },
      },
    },
    approvals: {
      type: "object",
      additionalProperties: false,
      properties: {
        inline_wait_ms: { type: "number", default: D.approvals.inline_wait_ms },
        ttl_hours: { type: "number", default: D.approvals.ttl_hours },
        auto_approve_max_tier: { type: "number", default: D.approvals.auto_approve_max_tier },
        orphan_sweep_enabled: {
          type: "boolean",
          default: D.approvals.orphan_sweep_enabled,
          description: "孤儿卡扫描开关：检出「你批过、任务已结束」的卡并告知；默认关，只读不重放。打开前先处理掉历史积压的卡，否则第一轮会把积压的卡逐张推给你",
        },
        model_judge_enabled: {
          type: "boolean",
          default: D.approvals.model_judge_enabled,
          description: "模型审批：一般的执行、写操作由模型判断是否同意，只有不可逆、影响大的操作才请用户批准。默认关；模型给不出结论时一律请用户批准",
        },
        model_judge_model: {
          type: "string",
          default: D.approvals.model_judge_model,
          description: "模型审批员用的模型 id（默认 deepseek-v4.1-flash）；换档/关模型时同步改，避免调已关闭的模型吃 404 或反复 429/502",
        },
      },
    },
    desktop: {
      type: "object",
      additionalProperties: false,
      properties: {
        batch_actions: { type: "number", default: D.desktop.batch_actions },
        exclude_processes: { type: "array", items: { type: "string" }, default: D.desktop.exclude_processes },
        human_only_apps: { type: "array", items: { type: "string" }, default: D.desktop.human_only_apps },
        mcp_url: {
          type: "string",
          default: D.desktop.mcp_url,
          description: "Windows-MCP 的 streamable-HTTP 地址",
        },
      },
    },
    wechat: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: {
          type: "boolean",
          default: D.wechat.enabled,
          description: "微信那只手（wechat-mcp 的 HTTP 入口）默认开；服务没起时调了就是干不了",
        },
        mcp_url: {
          type: "string",
          default: D.wechat.mcp_url,
          description: "wechat-mcp 的 streamable-HTTP 地址（默认 http://127.0.0.1:8933/mcp）",
        },
      },
    },
    wecom: {
      type: "object",
      additionalProperties: false,
      description: "企业微信那只只读手：读 D:/项目/IM/wxwork_export 的解密副本（不是官方 API）。库是快照，读到最新要重新解密",
      properties: {
        enabled: {
          type: "boolean",
          default: D.wecom.enabled,
          description: "企业微信只读手默认开；库不存在时调了就是「干不了」，不影响别的工具",
        },
        db_path: {
          type: "string",
          default: D.wecom.db_path,
          description: "解密后的消息库（base.db）绝对路径",
        },
        session_db_path: {
          type: "string",
          default: D.wecom.session_db_path,
          description: "解密后的会话库（session.db）绝对路径；缺了只能按 conversation_id 读",
        },
        user_db_path: {
          type: "string",
          default: D.wecom.user_db_path,
          description: "解密后的用户库（user.db）绝对路径；给发送者显示名，缺了显示用户号",
        },
        source_db_path: {
          type: "string",
          default: D.wecom.source_db_path,
          description: "加密源库路径，只用来比较新旧；空串=不比较",
        },
      },
    },
    phone: {
      type: "object",
      additionalProperties: false,
      description: "手机只读手：数据来自言出 APK 的 MCP（Streamable HTTP + Bearer token），status/screen/apps/notifications/calls 全部只读",
      properties: {
        enabled: {
          type: "boolean",
          default: D.phone.enabled,
          description: "手机只读手默认开；没连上言出 APK 或没配 token 时调了就是「干不了」，不影响别的工具",
        },
        mcp_url: {
          type: "string",
          default: D.phone.mcp_url,
          description: "言出 APK 的 Streamable HTTP MCP 地址；USB 方式默认 http://127.0.0.1:8765/mcp（需 adb forward tcp:8765 tcp:8765），局域网方式改成对应地址",
        },
        token_file: {
          type: "string",
          default: D.phone.token_file,
          description: "Bearer token 文件路径（~ 展开为家目录）；每次调用现读并 trim，文件不存在或为空就如实报「干不了」",
        },
      },
    },
    browser: {
      type: "object",
      additionalProperties: false,
      properties: {
        captcha: {
          type: "object",
          additionalProperties: false,
          properties: {
            keywords: {
              type: "array",
              items: { type: "string" },
              default: D.browser.captcha.keywords,
              description: "snapshot/截图里命中就停手交还人手的验证码关键词",
            },
          },
        },
        logged_mcp_url: { type: "string", default: D.browser.logged_mcp_url },
        clean_mcp_url: { type: "string", default: D.browser.clean_mcp_url },
        clean_profile: {
          type: ["string", "null"],
          default: D.browser.clean_profile,
          description: "干净浏览器 profile；null=--isolated，不留任何状态",
        },
      },
    },
    budget: {
      type: "object",
      additionalProperties: false,
      properties: { tokens: { type: "number", default: D.budget.tokens } },
    },
    keepalive: {
      type: "object",
      additionalProperties: false,
      properties: {
        probe_interval_min: { type: "number", default: D.keepalive.probe_interval_min },
        probe_tiers: { type: "array", items: { type: "string" }, default: D.keepalive.probe_tiers },
        disk: {
          type: "object",
          additionalProperties: false,
          properties: {
            warn_gb: { type: "number", default: D.keepalive.disk.warn_gb },
            red_gb: { type: "number", default: D.keepalive.disk.red_gb },
            pause_gb: { type: "number", default: D.keepalive.disk.pause_gb },
            resume_gb: { type: "number", default: D.keepalive.disk.resume_gb },
            hysteresis_min: { type: "number", default: D.keepalive.disk.hysteresis_min },
          },
        },
        artifacts_max_gb: { type: "number", default: D.keepalive.artifacts_max_gb },
        snapshots_max_gb: { type: "number", default: D.keepalive.snapshots_max_gb },
        backups_max_gb: { type: "number", default: D.keepalive.backups_max_gb },
        guard_log_max_mb: { type: "number", default: D.keepalive.guard_log_max_mb },
        // keeper 从同一份 config.json 读这段；dot-core 运行时不使用，但不能判非法。
        balance_probe: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabled: { type: "boolean" },
            models: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
    exec: {
      type: "object",
      additionalProperties: false,
      properties: { whitelist: { type: "array", items: { type: "string" }, default: D.exec.whitelist } },
    },
    dispatch: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: D.dispatch.enabled },
        interval_ms: { type: "number", default: D.dispatch.interval_ms },
        session_timeout_ms: { type: "number", default: D.dispatch.session_timeout_ms },
        max_concurrent: { type: "number", default: D.dispatch.max_concurrent },
        lock_ttl_ms: { type: "number", default: D.dispatch.lock_ttl_ms },
        zcode_foreman: {
          type: "boolean",
          default: D.dispatch.zcode_foreman,
          description: "编码类 delegate 优先交给 ZCode 工头（guarded + 钩子桥 + 同一本账）；默认关，关着走本机子工人",
        },
        zcode_worker: {
          type: "boolean",
          default: D.dispatch.zcode_worker,
          description: "无头 ZCode 工人灰度开关：开着才把判定档 ≤ zcode_worker_max_tier 且声明了工作区的任务派给无头工人，其余仍走本机工人；默认关，回退把它改回 false 即可",
        },
        zcode_worker_max_tier: {
          type: "number",
          default: D.dispatch.zcode_worker_max_tier,
          description: "只把 judgeTier 判定档 ≤ 该值（0..4）的任务派无头工人；5/6 档（human/deny）永不派。默认 2",
        },
        pushback_no_action: {
          type: "boolean",
          default: D.dispatch.pushback_no_action,
          description: "零动手收工守门：全程没执行过任何动手操作就宣布完成时打回重做（最多 2 次，之后放行）；默认开",
        },
        default_workspace: {
          type: ["string", "null"],
          default: D.dispatch.default_workspace,
          description: "explore 子任务的兜底工作区（过白名单后注入）；null=没配，没声明工作区的只读调研照旧报 workspace_missing",
        },
        max_auto_milestones: {
          type: "number",
          default: D.dispatch.max_auto_milestones,
          description: "自动拆里程碑的条数上限（超出截断，被丢弃项汇总进最后一个里程碑的 done_when）；默认 3",
        },
        background_max_parallel: {
          type: "number",
          default: D.dispatch.background_max_parallel,
          description: "delegate 子任务后台并行跑的上限；默认 3",
        },
        delegate_default_background: {
          type: "string",
          enum: ["off", "explore", "general"],
          default: D.dispatch.delegate_default_background,
          description: "delegate 子任务默认在后台跑：off=与今天一致（同步阻塞），explore/general=默认进后台队列；默认 off",
        },
        main_delegate_only: {
          type: "boolean",
          default: D.dispatch.main_delegate_only,
          description: "主工人强制 delegate 模式（方案 B）：父工人只给 delegate + 子任务管理工具（可保留只读 recall/skillbook），不给真实手，提示词强制必须先 delegate；子工人仍拿全手。默认关",
        },
        zcode_usage_semantics: {
          type: "string",
          enum: ["snapshot", "delta"],
          default: D.dispatch.zcode_usage_semantics,
          description: "ZCode usage 事件语义：snapshot=累计快照（覆盖），delta=增量（累加）；本机未证，默认 snapshot，部署探针对账后按需切",
        },
        zcode_live_usage: {
          type: "boolean",
          default: D.dispatch.zcode_live_usage,
          description: "ZCode 运行中把 token 用量写成 live 行；默认 true。关掉只停 live 落账，权威行照旧记",
        },
      },
    },
    context: {
      type: "object",
      additionalProperties: false,
      properties: {
        context_window: {
          type: "number",
          default: D.context.context_window,
          description: "模型池模型的上下文窗口（token）；auto compact 与 microcompact 的分母",
        },
        autocompact_enabled: {
          type: "boolean",
          default: D.context.autocompact_enabled,
          description: "超过阈值时把历史换成模型写的结构化摘要（保留 system 与锚点）",
        },
        microcompact_enabled: {
          type: "boolean",
          default: D.context.microcompact_enabled,
          description: "到达阈值 90% 时先清旧的工具结果（保留最近 5 组）",
        },
        microcompact_threshold_tokens: {
          type: "number",
          default: D.context.microcompact_threshold_tokens,
          description: "清理旧工具结果的绝对阈值（token 估算）；默认 24000（实测平衡点），0=按窗口自动算",
        },
      },
    },
    practice: {
      type: "object",
      additionalProperties: false,
      properties: {
        root: {
          type: ["string", "null"],
          default: D.practice.root,
          description: "练习文件夹绝对路径；null=没配，最小那只手拒绝执行",
        },
      },
    },
    say: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: {
          type: "boolean",
          default: D.say.enabled,
          description: "说人话改写层开关；默认关，关着时桥的卡片逐字不动",
        },
      },
    },
    voice_announce: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: D.voice_announce.enabled, description: "定时与主动提醒语音播报总开关；勿扰时段不发声" },
        schedule_times: {
          type: "array",
          items: { type: "string" },
          default: D.voice_announce.schedule_times,
          description: "每天定时播报摘要的 HH:mm 时间点；空数组=不跑定时播报",
        },
        quiet_start: { type: "string", default: D.voice_announce.quiet_start, description: "勿扰开始 HH:mm（跨午夜支持，默认 22:00）" },
        quiet_end: { type: "string", default: D.voice_announce.quiet_end, description: "勿扰结束 HH:mm（默认 08:00）" },
        speak_proactive: { type: "boolean", default: D.voice_announce.speak_proactive, description: "主动任务非静默结果是否自动语音朗读；【不推送】/【无新增】不读" },
      },
    },
    system_events: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: { type: "boolean", default: D.system_events.enabled, description: "系统事件采集开关（锁屏/电源电量/网络在线边沿记录，只读本机状态）" },
        interval_ms: { type: "number", default: D.system_events.interval_ms, description: "系统事件采样间隔毫秒，默认 60000，范围 10000..3600000" },
        battery_low_pct: { type: "number", default: D.system_events.battery_low_pct, description: "低电量提醒阈值百分比，默认 20" },
      },
    },
    feishu: {
      type: "object",
      additionalProperties: false,
      description: "飞书长连接入口；只由 feishu-ws 读取，留空时命令白名单回落 notify.feishu_app_chat_id",
      properties: {
        command_chat_ids: {
          type: "array",
          items: { type: "string" },
          default: D.feishu.command_chat_ids,
          description: "允许执行新命令/带路径任务的私聊 chat_id（oc_ 开头）；空数组=用 notify.feishu_app_chat_id",
        },
      },
    },
    notify: {
      type: "object",
      additionalProperties: false,
      // 这三个段（notify / voice / mobile_access）只有 dot-bridge 读，源是
      // ~/.allbot/dot/config.json；写进 plugins.entries.dot-core.config 不生效。
      description: "推送配置：只在 ~/.allbot/dot/config.json 里生效，插件配置（plugins.entries.dot-core.config）里写了不生效",
      properties: {
        enabled: {
          type: "boolean",
          default: D.notify.enabled,
          description: "把「要你批」和「任务结果」推到手机开关；默认关，配好 webhook 再开",
        },
        feishu_webhook: {
          type: "string",
          default: D.notify.feishu_webhook,
          description: "飞书自定义机器人 webhook 地址；不填则走微信通道",
        },
        wechat_python: {
          type: "string",
          default: D.notify.wechat_python,
          description: "微信 helper 用的 python.exe；填了才启用微信通道",
        },
        wechat_script: {
          type: "string",
          default: D.notify.wechat_script,
          description: "微信 helper 脚本路径（build/tools/wechat-notify.py）",
        },
        wechat_marker: {
          type: "string",
          default: D.notify.wechat_marker,
          description: "发送前用来确认当前会话对不对的标记文字（默认 Charlie）",
        },
        poll_sec: {
          type: "number",
          default: D.notify.poll_sec,
          description: "轮询账本的间隔秒数；只推审批与任务结果，不推进度",
        },
        approval_link_base: {
          type: "string",
          default: D.notify.approval_link_base,
          description: "公网入口前缀（如 https://relay.example.com/dot）；配了才在审批推送里附一键批准链接",
        },
        feishu_app_chat_id: {
          type: "string",
          default: D.notify.feishu_app_chat_id,
          description: "应用机器人发推送的目标会话 chat_id（oc_ 开头）；配了推送优先走应用机器人，失败回落 webhook。凭据复用 allbot.json 的 channels.feishu。也必须填和机器人单聊的会话 id：飞书手的 send_file/send_image 只发到这里，配成群 id 会被当成「发给用户本人」跳过模型审批",
        },
        child_result_when_parent_done: {
          type: "boolean",
          default: D.notify.child_result_when_parent_done,
          description: "父任务已结束、子任务结果才回来时补推一条；默认 true，改 false 回到今天「子任务一律不推」",
        },
        child_result_max_per_parent: {
          type: "number",
          default: D.notify.child_result_max_per_parent,
          description: "同一个父任务最多补推几条子结果；默认 3，超出只在日志里记不静默丢",
        },
      },
    },
    self_improve: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: {
          type: "boolean",
          default: D.self_improve.enabled,
          description: "自我优化开关；默认开（2026-11-25 按用户要求改为默认开），关着时只允许体检，不许出提案、不许写补丁。开着也只写账本提案与请示卡，绝不改源码",
        },
        max_proposals_per_day: {
          type: "number",
          default: D.self_improve.max_proposals_per_day,
          description: "每天最多落几条提案（按 UTC 日期算）",
        },
      },
    },
    proactive: {
      type: "object",
      additionalProperties: false,
      properties: {
        enabled: {
          type: "boolean",
          default: D.proactive.enabled,
          description: "主动监控总开关；默认关。开了才轮询触发器（文件/定时/网页/邮件），触发器本身也各有 enabled 开关",
        },
        poll_interval_ms: {
          type: "number",
          default: D.proactive.poll_interval_ms,
          description: "主动监控轮询间隔毫秒；默认 60000",
        },
        suggest_enabled: {
          type: "boolean",
          default: D.proactive.suggest_enabled,
          description: "「猜你想要」推荐开关；默认关。开着只跑本地规则/模板、不调模型",
        },
        suggest_cooldown_sec: {
          type: "number",
          default: D.proactive.suggest_cooldown_sec,
          description: "两次推荐之间的冷却秒数；默认 21600（6 小时）",
        },
        agenda: {
          type: "object",
          additionalProperties: false,
          description: "主动值班：邮件/网页变化转飞书日程建议。第一版只出草稿，必须人工审批",
          properties: {
            enabled: { type: "boolean", default: false, description: "议程链路总开关；默认关" },
            calendarId: { type: "string", default: "charlie", description: "目标飞书日历 ID" },
            timezone: { type: "string", default: "Asia/Shanghai", description: "时间解释时区" },
            defaultDurationMinutes: { type: "number", default: 30, description: "默认会议时长分钟" },
            workingHours: {
              type: "array", items: { type: "string" }, minItems: 2, maxItems: 2,
              default: ["09:00", "18:00"], description: "工作时段 [开始, 结束]",
            },
            autoCreate: { type: "boolean", enum: [false], default: false, description: "第一版固定 false，不允许自动建日程" },
            ignoreCategories: {
              type: "array", items: { type: "string" },
              default: ["promotion", "notification"], description: "默认不建日程的事项类别",
            },
            diffIgnoreSelectors: {
              type: "array", items: { type: "string" },
              default: ["nav", "footer", ".timestamp"], description: "网页 diff 归一化时忽略的选择器",
            },
            minorOverlapPolicy: {
              type: "string", enum: ["keep_and_note", "offer_alternatives"], default: "keep_and_note",
              description: "轻微重叠处理方式：保留原时间并写明冲突，或给备选时间",
            },
            minorOverlapMinutes: {
              type: "number", default: 15, description: "重叠不超过这个分钟数算轻微",
            },
            maxExtractionsPerSource: {
              type: "number", default: D.proactive.agenda.maxExtractionsPerSource, minimum: 1, maximum: 1000,
              description: "同一来源最多提取次数（含失败重试）；默认 2",
            },
            maxDailyExtractions: {
              type: "number", default: D.proactive.agenda.maxDailyExtractions, minimum: 1, maximum: 1000000,
              description: "每日 UTC 提取预留上限；默认 50",
            },
            extractionTimeoutMs: {
              type: "number", default: D.proactive.agenda.extractionTimeoutMs, minimum: 1000, maximum: 3600000,
              description: "单次提取模型调用超时毫秒；默认 180000",
            },
            retryBaseDelayMs: {
              type: "number", default: D.proactive.agenda.retryBaseDelayMs, minimum: 1000, maximum: 3600000,
              description: "失败重试指数退避基数毫秒；默认 60000",
            },
            rawBodyRetentionDays: {
              type: "number", default: D.proactive.agenda.rawBodyRetentionDays, minimum: 0, maximum: 3650,
              description: "原始正文 artifact 保留天数；0=不自动删除，默认 7",
            },
            extractionRetentionDays: {
              type: "number", default: D.proactive.agenda.extractionRetentionDays, minimum: 0, maximum: 3650,
              description: "提取结果 artifact 保留天数；0=不自动删除，默认 30",
            },
            keepRawBodyAfterSettle: {
              type: "boolean", default: D.proactive.agenda.keepRawBodyAfterSettle,
              description: "来源终态结算后是否仍保留原始正文；默认 false",
            },
          },
        },
      },
    },
    mobile_access: {
      type: "object",
      additionalProperties: false,
      description: "手机接入方式；只在 ~/.allbot/dot/config.json 里生效，插件配置里写了不生效。默认 loopback（只本机，手机连不上）",
      properties: {
        mode: {
          type: "string",
          enum: ["loopback", "lan", "tunnel", "relay"],
          default: D.mobile_access.mode,
          description: "loopback=只本机；lan=局域网直连；tunnel=内网穿透；relay=自定义中继",
        },
        allowed_cidrs: {
          type: "array",
          items: { type: "string" },
          default: D.mobile_access.allowed_cidrs,
          description: "额外放行的来源 IP/CIDR（留空=按接入模式默认规则）",
        },
      },
    },
    reply: {
      type: "object",
      additionalProperties: false,
      description: "只回答通道（brain_reply）的预算与记忆提炼；默认值即安全值，经 build/dot-core/index.ts 传给 createReplyService",
      properties: {
        deadline_ms: {
          type: "number",
          default: D.reply.deadline_ms,
          description: "单条直答的墙钟总预算毫秒；范围 30000..160000，默认 150000",
        },
        first_call_timeout_ms: {
          type: "number",
          default: D.reply.first_call_timeout_ms,
          description: "首调的单次模型超时毫秒；范围 5000..55000，且必须小于 deadline_ms，默认 55000",
        },
        memory_extract_enabled: {
          type: "boolean",
          default: D.reply.memory_extract_enabled,
          description: "直答结束后是否提炼记忆；默认 true",
        },
        memory_extract_cooldown_sec: {
          type: "number",
          default: D.reply.memory_extract_cooldown_sec,
          description: "直答记忆提炼的冷却秒数；默认 600（10 分钟）",
        },
        model: {
          type: "string",
          default: D.reply.model,
          description: "直答通道用的模型 id；留空沿用默认 deepseek-v4.1-flash",
        },
      },
    },
    voice: {
      type: "object",
      additionalProperties: false,
      description: "语音 ASR/TTS 上游；只在 ~/.allbot/dot/config.json 里生效，插件配置里写了不生效。复用 nanoMuse 的 /v1/audio/* 接口，密钥走环境变量，不写进配置",
      properties: {
        enabled: { type: "boolean", default: D.voice.enabled, description: "语音开关；默认关" },
        base_url: {
          type: "string",
          default: D.voice.base_url,
          description: "上游 base URL，不带 /v1",
        },
        api_key_env: {
          type: "string",
          default: D.voice.api_key_env,
          description: "上游 API key 的环境变量名（默认 CHARLIE_VOICE_API_KEY）",
        },
        voice: { type: "string", default: D.voice.voice, description: "TTS 音色" },
        rate: {
          type: "string",
          default: D.voice.rate,
          description: "本机 edge-tts 语速（如 +10%）；空串=edge-tts 默认语速。只对本机免费引擎生效，上游 TTS 不读它",
        },
        max_asr_seconds: { type: "number", default: D.voice.max_asr_seconds },
        max_tts_chars: { type: "number", default: D.voice.max_tts_chars },
      },
    },
    xiaozhi: {
      type: "object",
      additionalProperties: false,
      description: "ESP32（xiaozhi 固件）OTA 下发：配好局域网代理基地址与 token 文件后，/xz 返回局域网地址；未配置或读不到 token 时回落公网入口。只在 ~/.allbot/dot/config.json 生效",
      properties: {
        lan_base_url: {
          type: "string",
          default: D.xiaozhi.lan_base_url,
          description: "局域网代理基地址（如 http://192.168.1.11:18811）；空串=不启用局域网下发",
        },
        lan_token_file: {
          type: "string",
          default: D.xiaozhi.lan_token_file,
          description: "局域网 token 文件路径（~ 展开为家目录）；空串或读不到时回落公网",
        },
        device_id: {
          type: "string",
          default: D.xiaozhi.device_id,
          description: "只给这个 Device-Id 下发局域网地址；空串=不按设备过滤",
        },
        lan_heartbeat_file: {
          type: "string",
          default: D.xiaozhi.lan_heartbeat_file,
          description: "PC2 局域网代理心跳的运行态文件路径（~ 展开为家目录）；空串=<dotDir>/state/xiaozhi-lan-heartbeat.json",
        },
        lan_heartbeat_max_age_sec: {
          type: "number",
          default: D.xiaozhi.lan_heartbeat_max_age_sec,
          description: "心跳最大允许年龄（秒）；缺失/过期/格式坏时 /xz 回落公网。默认 80，范围 1..3600",
        },
      },
    },
    data_classes: {
      type: "object",
      additionalProperties: false,
      description: "四类敏感数据开关；ask=读/改写前弹审批卡（默认），off=直接拒，allow=不用问。键名与 gate 的 DataClass 写死一致",
      properties: {
        credential: { type: "string", enum: ["ask", "off", "allow"], default: D.data_classes.credential },
        browser_session: { type: "string", enum: ["ask", "off", "allow"], default: D.data_classes.browser_session },
        chat_db: { type: "string", enum: ["ask", "off", "allow"], default: D.data_classes.chat_db },
        trading_account: { type: "string", enum: ["ask", "off", "allow"], default: D.data_classes.trading_account },
      },
    },
  },
} as const;
