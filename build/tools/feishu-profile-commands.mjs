// 飞书里用自然语言改个性化和记用户信息（2026-12-15）。
//
// 只认明确的短句（≤40 字），判不准一律返回 null，交回原来的分流（宁可把设置话当活干，不把活当设置）。
// 返回两种：
//   { kind: "persona", patch: {...}, notice: "好，…" }  → 调桥 POST /bridge/profile 改 ~/.allbot/dot/profile.json
//   { kind: "memory", content: "...", notice: "好，记住了：…" } → 调桥 POST /bridge/memory 写记忆（profile 类）
//
// 支持的说法：
//   - 称呼用户自己：「以后叫我小明」「你就叫我小明就行」→ 写 profile 记忆
//   - 改 alldot 名字：「你以后叫小刘」「你的名字改成小刘」
//   - 头像：「头像换成🦊」
//   - 风格：「说话简洁点」「用专业一点的语气」「风格换成幽默」「亲切点」「技术风格」
//   - 语气：「语气直接点」「温和点」「语气调到 4」
//   - 语言：「以后用英文回复」「说中文」
//   - 记住用户信息：「记住我叫小明」「记住我喜欢喝咖啡」「记住我的邮箱是…」
//   - 自定义指令：「自定义指令：回复先给结论」

const MAX_CHARS = 40;
const NAME_MAX = 20;
const AVATAR_MAX = 8;

/** 名字里不该出现的词：防止「叫我起床」「你叫什么名字」被当成改名。 */
const NAME_BLACKLIST =
  /(起床|开会|吃饭|过去|回来|一声|一下|提醒|帮忙|做|去|睡|等|看|听|说|别|不要|什么|啥|名字|电话|外卖|醒|我|你|他|她)/;

const NAME_CHARS = /^[\p{L}\p{N}_\-·. ]{1,20}$/u;

const STYLE_WORDS = new Map([
  ["友好", "friendly"],
  ["亲切", "friendly"],
  ["友善", "friendly"],
  ["专业", "professional"],
  ["正式", "professional"],
  ["严谨", "professional"],
  ["简洁", "concise"],
  ["简短", "concise"],
  ["精简", "concise"],
  ["精炼", "concise"],
  ["幽默", "humorous"],
  ["风趣", "humorous"],
  ["搞笑", "humorous"],
  ["技术", "technical"],
  ["技术范", "technical"],
]);

const STYLE_LABEL = {
  friendly: "友好亲切",
  professional: "专业",
  concise: "简洁",
  humorous: "幽默",
  technical: "技术",
};

const TONE_WORDS = new Map([
  ["直接", 4],
  ["直白", 4],
  ["直爽", 4],
  ["温和", 2],
  ["温柔", 2],
  ["委婉", 2],
  ["客气", 2],
]);

/** 记住的话得是人物档案/长期偏好，不能是「记住明天买牛奶」这种待办。 */
const PROFILE_FACT_RE =
  /^(?:我叫|我的名字|我是|我喜欢|我不喜欢|我偏好|我习惯|我平时|我一般|我通常|我在.{1,20}(?:工作|上班|公司|单位)|我住|我的(?:生日|职业|公司|单位|家乡|口味|邮箱|电话|时区|习惯|偏好))/u;

/**
 * 交付偏好（2026-12-15 真机）：用户在结果里说「我看不到截图，你直接用飞书消息发图片给我」
 * 「文件也是，可以直接发文件给我」，原来命中了动作词「发」被当成任务盲建了一单、还回了一句
 * 模板回执。这两句是在说以后怎么交付，不是在派活，记成用户档案，工人和直答都会看到。
 * 判不准照旧返回 null：带具体对象（把桌面的文件…）、带路径、要发给别人的句子绝不吞。
 */
function parseDeliveryPreference(t) {
  if (!/(截图|图片|结果图|文件|附件)/.test(t)) return null;
  if (/[A-Za-z]:[\\/]|\.(?:png|jpe?g|gif|webp|bmp|pdf|docx?|xlsx?|pptx?|zip|txt)\b/i.test(t)) return null;
  if (/把[^，,。]{0,12}的/.test(t)) return null;
  if (/群|(?:发给|传给|送给)(?!我)/.test(t)) return null;
  const hasFeishu = /飞书/.test(t);
  const wantsSelf = /(?:发|传|送)[^，,。]{0,12}给?我/.test(t);
  const cue = /(以后|今后|往后|也|都|可以|用飞书|飞书)/.test(t);
  const followUp =
    /^(?:截图|图片|文件|附件)(?:也是|也一样|也|都)?[，,\s]*(?:(?:以后|今后|都|也|可以|能|直接|用飞书|消息|把|截图|图片|文件|附件)\s*)*(?:发|传|送)(?:给)?(?:截图|图片|文件|附件)?(?:给)?我(?:就行|就好|吧)?$/u.test(
      t,
    );
  const feishuSelf = hasFeishu && wantsSelf && /(?:发|传|送)/.test(t);
  if (!cue || (!followUp && !feishuSelf)) return null;
  const imgs = /(截图|图片|结果图)/.test(t);
  const files = /(文件|附件)/.test(t);
  const what = imgs && files ? "截图、图片和文件" : imgs ? "截图和图片" : "文件";
  return {
    kind: "memory",
    content: `用户希望任务里的${what}直接用飞书发给他，不要只给本地路径`,
    notice: `好，以后${what}直接发飞书给你。`,
  };
}

function cleanName(raw) {
  const s = String(raw ?? "").trim();
  if (s === "") return null;
  if ([...s].length > NAME_MAX) return null;
  if (!NAME_CHARS.test(s)) return null;
  if (NAME_BLACKLIST.test(s)) return null;
  return s;
}

function cleanAvatar(raw) {
  const s = String(raw ?? "").trim();
  if (s === "") return null;
  if ([...s].length > AVATAR_MAX) return null;
  return s;
}

/**
 * 「你记得我什么」「忘掉 XX」：让用户能看见并删掉自己的档案/长期偏好。
 * 返回 { kind:"memory_list" } 或 { kind:"memory_forget", query|index }；不是这类话返回 null。
 */
function parseMemoryCommand(raw) {
  const t = raw.replace(/[。！!～~…\s]+$/u, "").trim();
  if (
    /^(?:你记得我什么|你记得什么|你了解我什么|你知道我什么|我的档案|我的记忆|看看你记得什么|你记得我哪些|你记着我什么|你记住了我什么)[吗呢]?$/.test(
      t,
    )
  ) {
    return { kind: "memory_list" };
  }
  let m = /^(?:忘掉|忘记|删除|删掉|清掉)\s*第?\s*(\d+)\s*(?:条|个)?(?:记忆)?$/u.exec(t);
  if (m !== null) return { kind: "memory_forget", index: Number(m[1]) };
  m = /^(?:忘掉|忘记|别记|不要记|删掉记忆|删除记忆|删掉关于|清掉)\s*[：:，,]?\s*(?:关于)?\s*(.+)$/u.exec(t);
  if (m !== null) {
    const q = m[1]
      .trim()
      .replace(/(?:这条|那条|吧|就行|就好|的记忆|记忆|了)+$/u, "")
      .trim();
    if (q !== "" && [...q].length <= 60) return { kind: "memory_forget", query: q };
  }
  return null;
}

/**
 * 解析自然语言设置指令。不是这类话返回 null。
 */
export function parseProfileCommand(text) {
  const raw = String(text ?? "").trim();
  if (raw === "") return null;
  const memoryCmd = parseMemoryCommand(raw);
  if (memoryCmd !== null) return memoryCmd;
  if ([...raw].length > MAX_CHARS) return null;
  const t = raw.replace(/[。！!～~…\s]+$/u, "");

  // 交付偏好：「我看不到截图，你直接用飞书消息发图片给我」「文件也是，可以直接发文件给我」
  const delivery = parseDeliveryPreference(t);
  if (delivery !== null) return delivery;

  // 头像
  let m = /^(?:把你的?|你的?)?头像(?:换成|改成|改为|设为|换为)\s*([^\s，,。！!？?]{1,8})$/u.exec(t);
  if (m !== null) {
    const avatar = cleanAvatar(m[1]);
    if (avatar !== null) {
      return { kind: "persona", patch: { avatar }, notice: `好，头像换成 ${avatar} 了。` };
    }
  }

  // 称呼用户自己：「以后叫我小明」→ 写 profile 记忆，不改 alldot 的名字
  m = /^(?:(?:以后|今后|往后|从今天起|你|就)\s*)*(?:叫|喊)我\s*([^\s，,。！!？?]{1,20})$/u.exec(t);
  if (m !== null) {
    const name = cleanName(m[1]);
    if (name !== null) {
      return {
        kind: "memory",
        content: `用户希望被称为「${name}」`,
        notice: `好，以后叫你${name}。`,
      };
    }
  }

  // 记住用户信息
  m = /^记住[，,：:\s]*(.+)$/u.exec(t);
  if (m !== null) {
    const content = m[1].trim();
    const len = [...content].length;
    if (len >= 2 && len <= 200 && PROFILE_FACT_RE.test(content)) {
      return {
        kind: "memory",
        content,
        notice: `好，记住了：${content}${/[。！!？?]$/.test(content) ? "" : "。"}`,
      };
    }
    return null;
  }

  // 自定义指令（显式前缀才收，避免把普通句子当设置）
  m = /^自定义指令[：:]\s*(.{2,200})$/u.exec(raw);
  if (m !== null) {
    return {
      kind: "persona",
      patch: { customInstructions: m[1].trim() },
      notice: "好，记进自定义指令了。",
    };
  }

  // 改 alldot 自己的名字
  m =
    /^(?:以后|今后|往后)?(?:你|你的)?(?:以后|今后|往后)?(?:就)?(?:叫|名字(?:改成|改为|设为|叫))\s*([^\s，,。！!？?]{1,20})$/u.exec(
      t,
    );
  if (m !== null) {
    const name = cleanName(m[1]);
    if (name !== null) {
      return { kind: "persona", patch: { name }, notice: `好，我以后叫${name}。` };
    }
  }

  // 语言
  m = /^(?:以后|今后)?(?:请|都)?(?:用|说|讲)?\s*(英文|英语|中文|汉语)(?:回复|回答|交流|说话)?$/u.exec(t);
  if (m !== null) {
    const en = m[1] === "英文" || m[1] === "英语";
    return {
      kind: "persona",
      patch: { language: en ? "en-US" : "zh-CN" },
      notice: en ? "好，以后用英文回复。" : "好，以后用中文回复。",
    };
  }

  // 语气强度数字
  m = /^(?:把)?语气(?:强度)?(?:调到|改成|改为|设为|到)?\s*([1-5])$/u.exec(t);
  if (m !== null) {
    const level = Number(m[1]);
    return {
      kind: "persona",
      patch: { toneIntensity: level },
      notice: `好，语气强度调到 ${level} 了。`,
    };
  }

  // 风格 / 语气词
  m =
    /^(?:以后|今后)?(?:说话|回复|回答|语气)?(?:的)?(?:风格)?(?:换成|改成|改为|设为|用|采用)?\s*(友好|亲切|友善|专业|正式|严谨|简洁|简短|精简|精炼|幽默|风趣|搞笑|技术范?|直接|直白|直爽|温和|温柔|委婉|客气)(?:一点|点|一些|些)?(?:的)?(?:风格|语气)?$/u.exec(
      t,
    );
  if (m !== null) {
    const word = m[1];
    const tone = TONE_WORDS.get(word);
    if (tone !== undefined) {
      return {
        kind: "persona",
        patch: { toneIntensity: tone },
        notice: tone >= 4 ? "好，以后说话直接点。" : "好，以后说话温和点。",
      };
    }
    const style = STYLE_WORDS.get(word);
    if (style !== undefined) {
      return {
        kind: "persona",
        patch: { style },
        notice: `好，以后说话${STYLE_LABEL[style]}点。`,
      };
    }
  }

  return null;
}
