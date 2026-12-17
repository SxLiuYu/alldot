/**
 * src/plan/auto-plan.ts —— 从任务描述自动拆里程碑（planTask 的前置）。
 *
 * 2026-11-26 用户要求：「planTask 自动拆里程碑，要从任务描述自动生成」。
 *
 * 思路：任务创建后，如果 declared 里没写 milestones，就用模型从 intent 里
 * 拆出若干个里程碑。模型回 JSON，解析后调 planTask 建里程碑。
 * 两类不问模型、直接建 1 个里程碑（拆分下限，2026-12-09 G1）：
 * 契约里只有一件交付物；一句话只读问答/简单查询。只有多交付物或明确多阶段才拆。
 *
 * 模型调用走注入的 complete（生产由 dispatch/index.ts 注入本机池），
 * 本文件不读环境变量、不读 key、不发请求。
 */

import { getTask, listPlans, type LedgerDb, type TaskRow } from "../ledger/index.ts";
import { planTask, type MilestoneInput } from "./index.ts";
import { parseContract } from "./contract.ts";

/** 模型调用：给提示词，回正文。 */
export type PlanComplete = (prompt: string) => Promise<string>;

export interface AutoPlanResult {
  ok: boolean;
  milestones: MilestoneInput[];
  reason: string;
}

const PLAN_PROMPT = `你是一个任务拆解器。把下面的任务拆成可验收的里程碑。

要求：
1. 每个里程碑有 title（一句话）和 done_when（验收条件，写清楚怎么算做完）。
2. 里程碑按先后顺序排列，前面的做完才能做后面的。
3. 默认只给 1 个里程碑。只有任务明确有多个交付物、或有必须先后完成的多个阶段时才拆；拆也最多 3 个；不确定就不拆。
4. 只输出 JSON 数组，不要其他文字。

格式：
[{"title": "...", "done_when": "..."}, ...]

任务：`;

// ────────────────────────────────────────────────────────────────────────────
// G1（2026-12-09）：一句话只读问答/简单查询的拆分下限判定
//
// 12-08 真账本实测：「读 package.json 的第一行，只回复那一行内容」被拆 4 个里程碑，
// 「只回一行字：一共有几个文件夹」被拆 4 个，一句话只读任务烧了 8 万 token。
// 规则：任务属于只读问答/简单查询（没有交付物、没有多步骤依赖、声明的 done_when 简单）
// 时只允许 1 个里程碑；多交付物或明确多阶段才允许拆。判定用客观信号，不靠模型自觉。
// ────────────────────────────────────────────────────────────────────────────

/**
 * 显式分步/顺序结构 = 「明确多阶段」。真样本里拆得对的只读任务都带
 * 「步骤：」「①②③」这类结构；单指令的只读任务全被多拆了。
 */
const MULTI_STEP_RE =
  /步骤[:：]|[①②③④⑤⑥⑦⑧⑨⑩]|(?:^|[\n\r。；;！？!?，,、])[ \t]*\d{1,2}\s*[)）]|第[一二三四五六七八九十1-9]{1,2}步|分[步阶段]|然后|接着|随后|之后|最后|其次|同时|并且|顺便|而且|先[^。？?！!，,；;]{0,25}再/;

/**
 * 禁止语（「不要改任何文件」「不用写」「别发消息」）先剥掉再找动手动词，
 * 否则保护性否定会把只读任务误判成有交付物。
 */
const NEGATION_RE =
  /不(?:要|许|用|得|能|可以|准)[^，。；\n]{0,12}|别[^，。；\n]{0,12}|无需[^，。；\n]{0,12}|禁止[^，。；\n]{0,12}/g;

/**
 * 动手产出/改盘动词 = 有交付物。「导出/输出/写入」只有带文件类宾语才算：
 * 「数一数导出了几个函数」是只读问法（12-07 真样本），不能被「导出」误伤。
 * 裸「写/改」后面接「的/了/着」是定语/完成态、裸「建」前面是「构」（构建）都算名词位，
 * 不算动手：「README 里写的构建命令」「scripts 字段写的是什么」是只读问法（复核 G1 漏判）。
 */
const WRITE_VERB_RE =
  /写(?![的了着])|(?<!构)建|新建|生成|创建|保存|整理|归档|补充|更新|修复|修改|删除|删掉|重命名|复制|移动|搬迁|安装|部署|上传|下载|提交|发送|发消息|发邮件|发文件|买|订|下单|启动|停止|重启|清空|格式化|备份|恢复|迁移|重构|升级|打包|配置|接入|实现|开发|编写|填|粘贴|压缩|解压|发布|推送|改(?![的了着])|(?:导出|输出|写入)(?:到|成|为|至)?[^，。；\n？?]{0,15}(?:文件|文档|报告|清单|表格|日志|报表|页面|脚本|手册|笔记|目录|文件夹|压缩包)/;

/** 正面信号：这是在问/查/看，不是在动手做事。 */
const QUERY_SIGNAL_RE =
  /查|看|读|说说|讲[讲清]|介绍|解释|总结|对比|比较|分析|算|数[一数]?|列[出下一下]?|报出|回报|回复|只回|一句话(?:回答|回复|说|讲)|告诉|是多少|是什么|有哪些|有多少|怎么样|为什么|怎么|怎么回事|哪些|谁|何时|几点|几个|[？?]\s*$|\bread\b|\blist\b|\bshow\b|\bfind\b/i;

/** 只读/单件事收口的正面信号（真样本高频：「只回一行字」「只做一件事」「不要改任何文件」）。 */
const READONLY_SCOPE_RE =
  /只读|只做一件事|只跑这一条|只回|只回复|只用文字|只看|只查|不用写|不要写|不要改|不要修改|不要动|不改任何|只需(?:要)?(?:读|查|看|跑)/;

/** 声明的 done_when 简单：短、没有并列/顺序结构。 */
function declaredDoneWhenIsSimple(doneWhen: string): boolean {
  return (
    doneWhen.length <= 60 &&
    !MULTI_STEP_RE.test(doneWhen) &&
    !/(而且|以及|并且|同时|分别)/.test(doneWhen)
  );
}

/** 从 declared_json 里读顶层 done_when；没有或不是字符串返回 null。 */
function declaredDoneWhenOf(task: TaskRow): string | null {
  const raw = task.declared_json;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const dw = (parsed as Record<string, unknown>)["done_when"];
      if (typeof dw === "string" && dw.trim() !== "") return dw.trim();
    }
  } catch {
    // 不是 JSON 就当没声明
  }
  return null;
}

export interface SimpleQuerySignals {
  /** 契约里的交付物个数（没契约按 0）。有交付物就不算「只读问答」。 */
  deliverables: number;
  /** 任务声明的 done_when（没有传 null）。复杂就不算「简单查询」。 */
  doneWhen?: string | null;
}

/**
 * 任务意图是不是「只读问答/简单查询」——G1 拆分下限的判定：
 * 没有交付物 ∧ 没有多步骤依赖 ∧ 声明的 done_when 简单，且有只读/查询的正面信号。
 * 正面信号是必要的：不然「做个东西」这类无交付物措辞的动手任务会被误压成 1 个里程碑。
 */
export function isSimpleReadonlyQuery(
  intent: string,
  signals: SimpleQuerySignals = { deliverables: 0 },
): boolean {
  const s = typeof intent === "string" ? intent.trim() : "";
  if (s === "") return false;
  if (signals.deliverables > 0) return false;
  if (MULTI_STEP_RE.test(s)) return false;
  if (WRITE_VERB_RE.test(s.replace(NEGATION_RE, ""))) return false;
  const dw = typeof signals.doneWhen === "string" ? signals.doneWhen.trim() : "";
  if (dw !== "" && !declaredDoneWhenIsSimple(dw)) return false;
  return QUERY_SIGNAL_RE.test(s) || READONLY_SCOPE_RE.test(s);
}

/**
 * 里程碑条数上限的模块默认值（D3，2026-12-12）。生产由
 * `config.dispatch.max_auto_milestones` 经 `autoPlan` 的可选 `maxMilestones` 传进来。
 */
export const DEFAULT_MAX_AUTO_MILESTONES = 3;

/** autoPlan 的可选项：D3 的拆分上限通道（B3）。 */
export interface AutoPlanOptions {
  /** 模型拆出的条目超过这个数就截断；缺省用 `DEFAULT_MAX_AUTO_MILESTONES`。 */
  maxMilestones?: number;
}

/**
 * 从任务描述自动拆里程碑。
 * 已有计划的任务直接跳过（planTask 只做首拆）。
 */
export async function autoPlan(
  db: LedgerDb,
  taskId: string,
  complete: PlanComplete,
  opts?: AutoPlanOptions,
): Promise<AutoPlanResult> {
  const task = getTask(db, taskId);
  if (task === null) return { ok: false, milestones: [], reason: "任务不存在" };

  // 已有计划就跳过
  const existing = listPlans(db, taskId);
  if (existing.length > 0) return { ok: false, milestones: [], reason: "已有计划，跳过" };

  const intent = task.intent;
  if (typeof intent !== "string" || intent.trim() === "") {
    return { ok: false, milestones: [], reason: "任务没有描述，拆不了" };
  }

  // 2026-11-30 加：契约里只有一件交付物时**不拆**，直接按契约建一个里程碑。
  // 真机账本：写一份文档的任务被拆成 4 个里程碑，每完成一个就重排一次（run_epoch+1），
  // 每次重排都重建上下文、模型把整套文件重读一遍（同一文件读过 48 次）。
  // 对上下文连续性弱的模型（deepseek-v4.1-flash）这是致命开销。判断依据用契约
  // 而不是猜任务复杂度：契约已经写明「交什么、怎么算完成」，不需要模型再拆。
  // 2026-12-09 G1：单交付物不分类型（file/text/step/check）都只建 1 个——只有一件事。
  const contract = parseContract(task);
  if (contract !== null && contract.deliverables.length === 1) {
    const only = contract.deliverables[0]!;
    const single = [
      {
        title: `${only.type === "file" ? "写出" : "交付"} ${only.path ?? only.description}`.slice(0, 80),
        done_when: only.done_when !== "" ? only.done_when : `交付物 ${only.path ?? "完成"}`,
      },
    ];
    try {
      planTask(db, {
        taskId,
        goal: intent.slice(0, 200),
        why: "单交付物任务：按契约建一个里程碑，不拆（减少重排与上下文重建）",
        milestones: single,
      });
      return { ok: true, milestones: single, reason: "契约只有一件交付物：不拆，按契约建 1 个里程碑" };
    } catch (err) {
      return { ok: false, milestones: single, reason: `planTask 失败：${(err as Error).message}` };
    }
  }

  // 2026-12-09 G1（里程碑拆分下限）：一句话只读问答/简单查询只建 1 个里程碑，不问模型。
  // 12-08 实测这类任务被拆 3-4 个里程碑、每完成一个就重排一次，烧了 8 万 token。
  // 判定看客观信号（没有交付物、没有多步骤依赖、声明的 done_when 简单）；
  // 拆分只在多交付物或明确多阶段时才允许，那两类走下面的模型拆解。
  const doneWhen = declaredDoneWhenOf(task);
  if (isSimpleReadonlyQuery(intent, { deliverables: contract?.deliverables.length ?? 0, doneWhen })) {
    const single = [
      {
        title: `回答：${intent}`.slice(0, 80),
        done_when: doneWhen ?? "问题已答复：用户要的信息在回复里说清了",
      },
    ];
    try {
      planTask(db, {
        taskId,
        goal: intent.slice(0, 200),
        why: "只读问答/简单查询：拆分下限，只建 1 个里程碑（G1 2026-12-09）",
        milestones: single,
      });
      return { ok: true, milestones: single, reason: "只读问答/简单查询：只建 1 个里程碑，不拆" };
    } catch (err) {
      return { ok: false, milestones: single, reason: `planTask 失败：${(err as Error).message}` };
    }
  }

  // 调模型拆里程碑
  let raw: string;
  try {
    raw = await complete(PLAN_PROMPT + intent);
  } catch (err) {
    return { ok: false, milestones: [], reason: `模型调用失败：${(err as Error).message}` };
  }

  // 解析 JSON（容忍模型包 ``` 围栏）
  let jsonText = raw.trim();
  const fenced = /```[A-Za-z]*\n([\s\S]*?)\n```/.exec(jsonText);
  if (fenced !== null) jsonText = fenced[1]?.trim() ?? "";
  // 找第一个 [ 到最后一个 ]
  const start = jsonText.indexOf("[");
  const end = jsonText.lastIndexOf("]");
  if (start >= 0 && end > start) jsonText = jsonText.slice(start, end + 1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, milestones: [], reason: `模型回的不是合法 JSON：${raw.slice(0, 200)}` };
  }

  // 0 个仍失败：模型回空数组、或全部缺 title/done_when，都算没拆出来（不能建 0 里程碑任务）。
  // 1 个是合法输入（D3：默认只给 1 个里程碑）。
  if (!Array.isArray(parsed) || parsed.length < 1) {
    return { ok: false, milestones: [], reason: `模型回的里程碑数量不对（${Array.isArray(parsed) ? parsed.length : "不是数组"}）` };
  }

  const milestones: MilestoneInput[] = [];
  for (const item of parsed) {
    if (item === null || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj["title"] === "string" ? obj["title"].trim() : "";
    const doneWhen = typeof obj["done_when"] === "string" ? obj["done_when"].trim() : "";
    if (title !== "" && doneWhen !== "") {
      milestones.push({ title, done_when: doneWhen });
    }
  }

  // 0 个仍失败（同上一处：解析后一条都没剩下）。
  if (milestones.length < 1) {
    return { ok: false, milestones, reason: `解析出来的里程碑太少（${milestones.length}）` };
  }

  // D3 截断：超过上限只留前 N 个。被丢弃项不能只搬标题——验收条件（done_when）才是
  // 「怎么算做完」的依据，丢了就等于把复杂任务的尾部阶段错误合并。L4：把每条被砍掉阶段的
  // title + done_when 作为「后续验收清单」并入最后一项的 done_when，执行者能逐项验收。
  const rawMax = opts?.maxMilestones ?? DEFAULT_MAX_AUTO_MILESTONES;
  const maxMilestones = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : DEFAULT_MAX_AUTO_MILESTONES;
  let kept = milestones;
  let truncationNote = "";
  if (milestones.length > maxMilestones) {
    const dropped = milestones.slice(maxMilestones);
    kept = milestones.slice(0, maxMilestones);
    const last = kept[kept.length - 1]!;
    const checklist = dropped.map((m) => `${m.title}（验收：${m.done_when}）`).join("；");
    kept[kept.length - 1] = {
      title: last.title,
      done_when: `${last.done_when}；未单列的阶段（后续验收清单，需逐项验收）：${checklist}`,
    };
    truncationNote = `（模型回了 ${milestones.length} 个，按上限 ${maxMilestones} 截断，被丢弃的 ${dropped.length} 个已连同验收条件并入最后一项 done_when）`;
  }

  // 调 planTask 建里程碑
  try {
    planTask(db, {
      taskId,
      goal: intent.slice(0, 200),
      why: "自动拆解（auto-plan）",
      milestones: kept,
    });
    return { ok: true, milestones: kept, reason: `自动拆了 ${kept.length} 个里程碑${truncationNote}` };
  } catch (err) {
    // 失败分支也回截断后的 kept，和 reason 里的「按上限 N 截断」一致。
    return { ok: false, milestones: kept, reason: `planTask 失败：${(err as Error).message}` };
  }
}
