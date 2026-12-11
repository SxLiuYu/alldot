/**
 * src/bridge/push.ts —— 把「要你批」「任务结果」和「长任务进度」推到手机上。
 *
 * 为什么是桥里轮询，而不是在 dispatch 里加钩子：dispatch 每加一个钩子都要动核心语义，
 * 而桥本来就在读账本。10 秒一轮、按 id 去重，够用，也不碰别人的代码。
 *
 * 两个纪律：
 * - 启动那一刻只「登记」不发，否则一上线就把历史待批和旧任务全推一遍。
 * - 发送失败不记已推；同一个 key 按 15s/30s/60s/120s/300s 退避重试，超过
 *   maxAttempts 写一条死信、加入 seen、彻底停掉，避免 10 秒一轮的重试风暴。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { listApprovals } from "./approvals.ts";
import { approvalLinkQuery } from "./approval-link.ts";
import { buildApprovalCard, proposalBodyLines, type FeishuCard } from "./feishu-card.ts";
import { openLedger } from "../ledger/db.ts";
import { queryEvents } from "../ledger/events.ts";
import { listTasks, listSteps, sumSpend, type TaskRow } from "../ledger/index.ts";

/** 推文里每条首行的标记，用户靠它在飞书里一眼认出是 alldot 发的。 */
const TAG = "【alldot】";
/** 一句话摘要的截断长度：手机上三行内看完，原文太长反而没人读。 */
const BRIEF = 60;
/** 结论的截断长度：够看清做成了什么，又不至于把一整篇报告塞进聊天窗口。 */
const CONCLUSION = 260;

function brief(text: string, max = BRIEF): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

/** 结论截断：被截断时收在句子/条目边界（换行或。！？；），别切半句半条
 *  （2026-12-09 用户：截断点要挑有信息的位置）；预算六成内没有边界才硬切。
 *  与 brief 不同：保留换行——清单类交付物在手机上按行读才像清单。 */
function briefConclusion(text: string, max = CONCLUSION): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const minCut = Math.floor(max * 0.6);
  let cut = -1;
  for (let i = head.length - 1; i >= minCut; i--) {
    if ("。！？；\n".includes(head[i] as string)) {
      cut = i + 1;
      break;
    }
  }
  return `${(cut > 0 ? head.slice(0, cut) : head).trimEnd()}…`;
}

/** 结果正文只收两小句（2026-12-11 用户拍板「说人话」）：一句话结论 + 一句话东西在哪。
 *  工具输出原文不当正文：围栏代码块（```…```）整段剔掉，没合上的围栏整段当输出丢掉；
 *  句界按。！？；和换行算（连续句界算一处），超两句收在句界并补「…」，不切半句。
 *  输出前剥 markdown 行内符号（2026-12-11 补）：推送是纯文本，**粗体** 的星号、行内代码的
 *  反引号、行首标题井号只剥符号不剥内容——3*4 这种单星号乘号、不成对的星号都不动。 */
function twoSentences(text: string): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^```[\s\S]*$/g, " ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .trim();
  const marks = "。！？；\n";
  let cuts = 0;
  for (let i = 0; i < t.length; i++) {
    if (!marks.includes(t[i] as string)) continue;
    let j = i;
    while (j + 1 < t.length && marks.includes(t[j + 1] as string)) j++;
    cuts += 1;
    if (cuts === 2) {
      const head = t.slice(0, j + 1).trim();
      return t.slice(j + 1).trim() === "" ? head : `${head}…`;
    }
    i = j;
  }
  return t;
}

/** 结论选段（2026-12-09 真机改，task_44f5b0f1）：一个任务可以有多条 worker_conclusion
 *  （每个 run 收工落一条），「字面最后一条」不等于「结论」——那个任务最后一条是 501 字的
 *  「为什么不写文件」自辩，真正的交付物（2529 字邮件清单）在更早的条目里，推送却选了自辩。
 *  口径：
 *  1. 「催写应答段」不作结论：worker_pushback_no_write（交付检查打回）之后紧跟着的收工
 *     消息是在跟守门讲理，不是交付物（真机 3 条全是「请放行」式自辩）；
 *  2. 其余结论取**最新**一条：后一轮的结论是最终交付状态（真机 2529 字那条是补全后的
 *     40 封清单，取代了上一轮 29 封的版本；「取最长」会拿到旧版，所以取最新）；
 *  3. 全是应答段才退回最长的一条（信息最密），一条结论都没有回空串。
 *  routes.ts 的成本汇总复用它，和推送读同一个口径。 */
export function lastConclusion(db: ReturnType<typeof openLedger>, taskId: string): string {
  try {
    const conclusions: Array<{ seq: number; ts: number; text: string }> = [];
    for (const row of queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 })) {
      try {
        const parsed = JSON.parse(row.payload_json) as { text?: unknown };
        if (typeof parsed.text === "string" && parsed.text.trim() !== "") {
          conclusions.push({ seq: row.seq, ts: Date.parse(row.ts), text: parsed.text });
        }
      } catch {
        /* 单条解析不了就跳过，不能让整条推送丢掉 */
      }
    }
    if (conclusions.length === 0) return "";
    const pushbacks = queryEvents(db, { type: "worker_pushback_no_write", taskId, limit: 200 }).map((r) => ({
      seq: r.seq,
      ts: Date.parse(r.ts),
    }));
    // 催写应答段 = 上一条结论（若有）之后、它自己之前出过催写打回，且打回到收工在 10 分钟内
    // （真机实测打回到收工只隔 7–8 秒；10 分钟兜住慢模型，也挡掉更早的失败 run 留下的旧打回）。
    const solid = conclusions.filter((c, i) => {
      const prevSeq = i > 0 ? conclusions[i - 1]!.seq : Number.NEGATIVE_INFINITY;
      return !pushbacks.some(
        (p) =>
          p.seq > prevSeq &&
          p.seq < c.seq &&
          Number.isFinite(p.ts) &&
          Number.isFinite(c.ts) &&
          c.ts - p.ts <= 10 * 60_000,
      );
    });
    if (solid.length > 0) return solid[solid.length - 1]!.text;
    // 全是催写应答段：退回最长的一条（信息最密），一样长取最新。
    let best = conclusions[0]!;
    for (const c of conclusions.slice(1)) {
      if (c.text.length >= best.text.length) best = c;
    }
    return best.text;
  } catch {
    /* 读结论失败就只推摘要，不能让整条推送丢掉 */
  }
  return "";
}

/** 本轮全部 worker_conclusion 文本（seq 正序）。终态结论缩水时的兜底素材（2026-12-10 审查）。 */
function roundConclusions(db: ReturnType<typeof openLedger>, taskId: string): string[] {
  const out: string[] = [];
  for (const row of queryEvents(db, { type: "worker_conclusion", taskId, limit: 200 })) {
    try {
      const parsed = JSON.parse(row.payload_json) as { text?: unknown };
      if (typeof parsed.text === "string" && parsed.text.trim() !== "") out.push(parsed.text);
    } catch {
      /* 单条解析不了就跳过，不能让兜底整段丢掉 */
    }
  }
  return out;
}

/**
 * 任务「开跑」时刻：账本 tasks 表没有 started_at，取最早一条 step 的 started_at；
 * 一步都还没落就退回 created_at。排队 2 小时才开跑的任务，不能一进 running 就报
 * 「已跑 120 分钟」（2026-12-09 复核 N2）。
 */
function startedAtMs(t: TaskRow, steps: Array<{ started_at: string | null }>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const s of steps) {
    const at = Date.parse(s.started_at ?? "");
    if (Number.isFinite(at) && at < best) best = at;
  }
  return Number.isFinite(best) ? best : Date.parse(t.created_at);
}

/** 长任务进度文案：intent 摘要 + 第几步/共几步 + 已花 token + 已跑多久。步数与花费都来自账本。
 *  一步都没落（total=0）时不显示步数字样，只留已花 token 和时长，绝不拼「第 x/0 步」（2026-12-09 复核 N1）。 */
function progressText(db: ReturnType<typeof openLedger>, t: TaskRow, now: Date, startedAt: number): string {
  const steps = listSteps(db, t.id);
  const total = steps.length;
  const running = [...steps].reverse().find((s) => s.status === "started");
  const done = steps.filter((s) =>
    ["succeeded", "failed", "interrupted", "skipped", "rolled_back"].includes(s.status),
  ).length;
  const where = total === 0
    ? ""
    : `正在做第 ${running !== undefined ? Number(running.seq) : Math.min(done + 1, total)}/${total} 步`;
  const spent = sumSpend(db, t.id);
  const minutes = Math.floor((now.getTime() - startedAt) / 60_000);
  return [`${TAG}还在跑：${brief(t.intent)}`, where, `已花 ${spent} token`, `已跑 ${minutes} 分钟`]
    .filter((s) => s !== "")
    .join("｜");
}

/** 推送抑制标记（2026-12-10 审查修复「没变化也推」）：写在任务 intent/declared_json 里的字面约定。
 *  - [push:silent]：巡检静默——空轮（终态结论含「本轮无新增」或连结论都没有）不推，
 *    有新增照推，失败永远推；进度不推；
 *  - [push:changes_only]：进度不推，结果只在有实质内容时推（见 pickPushEvents）。
 *  两个都不带就保持原行为。 */
function pushMute(intent: string, declaredJson: string | null | undefined): "silent" | "changes_only" | null {
  const s = `${intent}\n${declaredJson ?? ""}`;
  if (s.includes("[push:silent]")) return "silent";
  if (s.includes("[push:changes_only]")) return "changes_only";
  return null;
}

/** 无变化结论的约定标记：结论以「【无新增】」或「本轮无新增」开头就是这轮没东西可看。
 *  巡检模板要求没新增时必须用这个开头，推送侧认它、不推结果（2026-12-10 审查修复）。
 *  两个补丁（真机 task_2b4874b8 暴露）：结论可能写成 **【无新增】**——先剥掉开头的
 *  Markdown 装饰再比；带「取不到/失败」的算异常信号，瞎的时段必须让用户看见，照常推。 */
function isNoChangeConclusion(conclusion: string): boolean {
  const t = conclusion.trim().replace(/^[\s*#>\-•·`]+/u, "");
  const noChange = t.startsWith("【无新增】") || t.startsWith("本轮无新增");
  return noChange && !/取不到|失败/.test(t);
}

/** 一条要推给用户的事。key 是去重键，形如 approval:apv_x / result:task_x / progress:task_x:<桶号>。 */
export interface PushEvent {
  key: string;
  kind: "approval" | "result" | "progress";
  text: string;
  /** 审批专用的飞书 interactive 卡片（同意/拒绝按钮走 card.action.trigger 回调）。
   *  只有应用机器人通道发卡片；webhook 兜底和微信仍发 text，text 里保留一键链接。 */
  card?: FeishuCard;
}

/** 生成一键批准链接所需的原料；不给就只推文字（没有公网入口时不硬凑链接）。 */
export interface ApprovalLinkSource {
  /** 公网入口前缀，如 https://relay.example.com/dot；空串=不给链接。 */
  base: string;
  /** 签名用的密钥（桥 token）；null=不给链接。 */
  secret: string | null;
  /** 链接有效期（毫秒），默认 24 小时。 */
  ttlMs?: number;
}

/** 发送一条；实现自己吞异常，失败返回 ok=false 与原因。
 *  card 只有审批事件才带；不认卡片的通道（webhook/微信）忽略它发 text 就好。 */
export type PushSend = (text: string, card?: FeishuCard) => Promise<{ ok: boolean; detail: string }>;

/** 终态要「稳」多久才推（2026-12-08 真机抓到误报）：
 *  本地工人做完一个里程碑会先 settle 成 done，紧接着里程碑管理器把它 requeue 回 queued
 *  （`task_requeued` 事件，间隔不到 1 秒）。15 秒一轮的轮询正好可能抓到那个瞬间，
 *  结果推给用户「做完了」，其实才做完第 1/4 个里程碑。等 90 秒还没变再推。 */
const SETTLE_GRACE_MS = 90_000;

/** 长任务进度：跑超 5 分钟才开始报（从第一条 step 的 started_at 算）；
 *  10 分钟一个桶，桶号进 key，靠 seen 保证同桶只推一次。 */
const PROGRESS_AFTER_MS = 5 * 60_000;
const PROGRESS_BUCKET_MS = 10 * 60_000;

/** 从账本挑出此刻值得推的事件。纯读，不发。 */
export function pickPushEvents(
  ledgerPath: string,
  now: Date,
  windowMs = 15 * 60_000,
  settleGraceMs = SETTLE_GRACE_MS,
  link?: ApprovalLinkSource,
): PushEvent[] {
  const out: PushEvent[] = [];
  const ap = listApprovals(ledgerPath, now);
  for (const it of ap.items) {
    if (it.expired) continue;
    const base = (link?.base ?? "").replace(/\/+$/, "");
    let links = "";
    let agreeUrl: string | undefined;
    let rejectUrl: string | undefined;
    if (base !== "" && link?.secret != null && link.secret !== "") {
      const agree = approvalLinkQuery({ approvalId: it.id, decision: "agree", secret: link.secret, now, ...(link.ttlMs === undefined ? {} : { ttlMs: link.ttlMs }) });
      const reject = approvalLinkQuery({ approvalId: it.id, decision: "reject", secret: link.secret, now, ...(link.ttlMs === undefined ? {} : { ttlMs: link.ttlMs }) });
      if (agree !== null && reject !== null) {
        agreeUrl = `${base}/a/${encodeURIComponent(it.id)}${agree}`;
        rejectUrl = `${base}/a/${encodeURIComponent(it.id)}${reject}`;
        links = `\n点一下就批：\n同意 ${agreeUrl}\n拒绝 ${rejectUrl}`;
      }
    }
    // 标题一行讲要干什么（审批单 title），正文一行讲影响什么（问句剥掉「允许这一步吗：」前缀）
    // （2026-12-11 说人话：请示话术不许原样搬上推送）。
    const what = it.title.trim() !== "" ? it.title : it.summary;
    const why = it.summary.replace(/^允许这一步吗：\s*/, "").trim();
    const whyLine = why !== "" && why !== what.trim() ? `\n${brief(why, 120)}` : "";
    // 自我优化提案（detail_json 带 why/proposedChange）：正文拼「想改什么/为什么/风险」，
    // 不再把标题当正文重复一遍（2026-12-11 用户：收到的卡只有标题两遍）；
    // 普通工具审批（detail 是命令/路径那类）没有 proposal，走上面 whyLine 原路一个字不动。
    const proposalLines = it.proposal != null ? proposalBodyLines(it.proposal) : [];
    const bodyBlock = proposalLines.length > 0 ? `\n${proposalLines.join("\n")}` : whyLine;
    out.push({
      key: `approval:${it.id}`,
      kind: "approval",
      text:
        `${TAG}要你批一下（第 ${it.tier} 档）：${brief(what, 120)}${bodyBlock}\n` +
        (links !== "" ? links : "打开 alldot 界面的「审批」抽屉就能点同意或拒绝。"),
      // 卡片只走应用机器人通道（PushSend 的 card 参数）；webhook/微信发上面的 text。
      // 卡片只留标题、事由、按钮（2026-12-09 减负）：签名链接只在 text 里，不上卡。
      card: buildApprovalCard({
        approvalId: it.id,
        tier: it.tier,
        summary: it.summary,
        what: it.title,
        ...(it.proposal == null ? {} : { proposal: it.proposal }),
      }),
    });
  }
  const since = now.getTime() - windowMs;
  let db: ReturnType<typeof openLedger> | null = null;
  try {
    db = openLedger(ledgerPath, { readOnly: true, createDir: false });
    // 窗口内终态任务全取：按 updated_at 在 SQL 层过滤并排序。
    // 旧写法按 created_at 取前 20 条，昨天建今天完成的老任务/晚完成的父任务会被挤掉，result 永久丢失。
    const tasks = listTasks(db, {
      state: ["done", "failed", "cancelled"],
      orderBy: "updated_at",
      updatedAfter: new Date(since).toISOString(),
      limit: 1000,
    });
    for (const t of tasks) {
      const at = Date.parse(t.updated_at);
      if (!Number.isFinite(at) || at < since) continue;
      // 只推用户关心的事（2026-12-08 定的口径，用户要求「推有用的，别刷屏」）：
      // - 取消不推：绝大多数是自己叫停的，推了只是噪音（曾经一天十几条）。
      // - 子任务不推：delegate 子任务终态一次能出二十几条，父任务完成时已经代表结果了。
      if (t.state === "cancelled") continue;
      if (t.parent_id !== null && t.parent_id !== undefined && t.parent_id !== "") continue;
      // 刚变成终态的先不推：多里程碑任务会在 done 与 queued 之间闪一下。
      if (settleGraceMs > 0 && now.getTime() - at < settleGraceMs) continue;
      const conclusion = lastConclusion(db, t.id);
      // 无变化不推（2026-12-10 审查修复：巡检轮「本轮无新增」也照样推了一条结果）：
      // - 结论带约定标记（【无新增】/本轮无新增）= 这轮没东西可看，不推；
      // - [push:silent] 静默标记（declared_json/意图）同口径：空轮不推，有新增照推；
      // - [push:changes_only] 任务收工连结论都没有 = 同样没东西可看，不推；
      // - 失败永远推——故障不是噪音，不能静音。
      const mute = pushMute(t.intent, t.declared_json);
      const done = t.state === "done";
      // 终态结论缩水兜底（2026-12-10 审查：task_2b4874b8 里程碑 2/3/4 都报了有新增，
      // 终态却写【无新增】，空轮静默把真实新增全漏推）。本轮只要有一条结论喊过「有新增」，
      // 终态就不许按空轮静默——改推最后一条带新增的结论，条目不丢。
      let resultText = conclusion;
      if (done && isNoChangeConclusion(conclusion)) {
        const items = roundConclusions(db, t.id).filter(
          (c) => /(^|[^没无])有新增/.test(c) && !isNoChangeConclusion(c),
        );
        if (items.length > 0) resultText = items[items.length - 1]!;
      }
      const noChange = isNoChangeConclusion(resultText);
      if (done && (noChange || (mute !== null && resultText.trim() === ""))) continue;
      // 正文只收「一句话结论 + 一句话东西在哪」（twoSentences）；工具输出原文不当正文，
      // 剔完围栏什么都不剩时才退回 state_reason 的一句短因。
      const body = twoSentences(resultText);
      // 完成且有正文：正文本身就是结论（2026-12-11 说人话）——「TAG + 正文」当一条消息发，
      // 不再拼「做完了：意图」标题、不加「结论：」前缀；正文为空才退回标题式。
      // 失败照旧「没做成：」标题 +「原因：」正文，那两样有信息量。
      if (done && body !== "") {
        out.push({ key: `result:${t.id}`, kind: "result", text: `${TAG}${briefConclusion(body)}` });
        continue;
      }
      const head = done ? `${TAG}做完了：${brief(t.intent)}` : `${TAG}没做成：${brief(t.intent)}`;
      const tail = body !== ""
        ? `原因：${briefConclusion(body)}`
        : t.state_reason !== null && t.state_reason !== undefined && t.state_reason.trim() !== ""
          ? `原因：${brief(t.state_reason, CONCLUSION)}`
          : "";
      out.push({ key: `result:${t.id}`, kind: "result", text: tail === "" ? head : `${head}\n${tail}` });
    }
    // 长任务进度：顶层 running 任务跑超 5 分钟后每 10 分钟报一条。终态由上面的 result 负责，
    // 这里只挑 running，两者不重叠；桶号进 key，seen 保证同一桶只推一次。
    // 等人批的不推「还在跑」：那不是在跑，是在等你，审批推文已经叫过一次了。
    const awaitingIds = new Set(
      ap.items.filter((it) => !it.expired && it.taskId != null && it.taskId !== "").map((it) => String(it.taskId)),
    );
    const bucket = Math.floor(now.getTime() / PROGRESS_BUCKET_MS);
    const runningTasks = listTasks(db, { state: "running", parent_id: null, limit: 1000 });
    for (const t of runningTasks) {
      if (t.parent_id !== null && t.parent_id !== undefined && t.parent_id !== "") continue;
      if (awaitingIds.has(t.id)) continue;
      // [push:silent]/[push:changes_only] 的任务不推「还在跑」：巡检轮要的是有变化才说话。
      if (pushMute(t.intent, t.declared_json) !== null) continue;
      const started = startedAtMs(t, listSteps(db, t.id));
      if (!Number.isFinite(started)) continue;
      if (now.getTime() - started <= PROGRESS_AFTER_MS) continue;
      out.push({
        key: `progress:${t.id}:${bucket}`,
        kind: "progress",
        text: progressText(db, t, now, started),
      });
    }
  } catch {
    /* 读不到账本就只推审批，不抛 */
  } finally {
    try {
      db?.close();
    } catch {
      /* 关不上不影响结果 */
    }
  }
  return out;
}

/** 飞书应用机器人（charlie）发送：用官方 SDK 走 im.v1.message，消息从头像和名字都对。
 *  审批带 card 时发 msg_type=interactive（真卡片，按钮走 card.action.trigger 回调），
 *  其余仍发 text。凭据复用 ~/.allbot/allbot.json 的 channels.feishu，目标会话是
 *  config 的 notify.feishu_app_chat_id。SDK 只在这个函数里动态 import，别的测试不装它也能跑。 */
export interface FeishuAppBotCreds {
  appId: string;
  appSecret: string;
  /** 会话 id（oc_ 开头）：和机器人单聊后从 feishu-ws 日志里拿。 */
  chatId: string;
  /** lark 国际版填 "lark"，默认飞书。 */
  domain?: "feishu" | "lark";
}

export function createFeishuAppBotSender(creds: FeishuAppBotCreds): PushSend {
  let clientPromise: Promise<{ send: (text: string, card?: FeishuCard) => Promise<{ ok: boolean; detail: string }> }> | null = null;
  const getClient = (): typeof clientPromise => {
    if (clientPromise === null) {
      clientPromise = (async () => {
        const mod = await import("@larksuiteoapi/node-sdk");
        const lark = ((mod as unknown as { default?: unknown }).default ?? mod) as {
          Client: new (o: Record<string, unknown>) => {
            im: { v1: { message: { create: (o: Record<string, unknown>) => Promise<{ code?: number; msg?: string; data?: { message_id?: string } }> } } };
          };
          Domain: { Feishu: string; Lark: string };
        };
        const client = new lark.Client({
          appId: creds.appId,
          appSecret: creds.appSecret,
          domain: creds.domain === "lark" ? lark.Domain.Lark : lark.Domain.Feishu,
        });
        return {
          send: async (text, card) => {
            const payload =
              card !== undefined
                ? { msg_type: "interactive", content: JSON.stringify(card) }
                : { msg_type: "text", content: JSON.stringify({ text }) };
            const res = await client.im.v1.message.create({
              params: { receive_id_type: "chat_id" },
              data: { receive_id: creds.chatId, ...payload },
            });
            const ok = res?.code === 0 || (res?.code === undefined && res?.data?.message_id !== undefined);
            return { ok, detail: ok ? "已发" : `飞书 code=${String(res?.code ?? "?")}：${String(res?.msg ?? "").slice(0, 120)}` };
          },
        };
      })();
    }
    return clientPromise;
  };
  return async (text, card) => {
    try {
      const c = await getClient();
      if (c === null) return { ok: false, detail: "SDK 没装（@larksuiteoapi/node-sdk）" };
      return await c.send(text, card);
    } catch (err) {
      // 连接级失败别把 SDK 缓存成坏的，下次重试重新建。
      clientPromise = null;
      return { ok: false, detail: `发不出去：${(err as Error).message}` };
    }
  };
}

/** 飞书自定义机器人（webhook）发送。不需要 token、不需要权限，最省事。 */
export function createFeishuWebhookSender(webhook: string, fetchImpl: typeof fetch = fetch): PushSend {
  return async (text) => {
    try {
      const res = await fetchImpl(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ msg_type: "text", content: { text } }),
      });
      const body = await res.text().catch(() => "");
      // 飞书成功返回 {"code":0,...} 或老版 {"StatusCode":0,...}
      const ok = res.ok && /"(?:code|StatusCode)"\s*:\s*0\b/.test(body);
      return { ok, detail: ok ? "已发" : `HTTP ${res.status}：${body.slice(0, 160)}` };
    } catch (err) {
      return { ok: false, detail: `发不出去：${(err as Error).message}` };
    }
  };
}

/**
 * 微信发送：起一个 helper 进程，把文字交给它。
 *
 * 为什么不用 wx_send：那条路要切虚拟桌面、抢焦点，10 秒一轮会把屏幕闪瞎。
 * helper 走 UIA 写输入框 + PostMessage 回车，不需要窗口可见（实测微信在别的
 * 虚拟桌面也能发）。helper 自己会校验当前会话，对不上就拒发，避免发错人。
 */
export function createWechatSender(pythonExe: string, scriptPath: string, marker = "alldot"): PushSend {
  return (text) =>
    new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(pythonExe, ["-I", scriptPath], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        resolve({ ok: false, detail: `起不来：${(err as Error).message}` });
        return;
      }
      let out = "";
      let err = "";
      let settled = false;
      const done = (r: { ok: boolean; detail: string }): void => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      child.stdout?.on("data", (d) => {
        out += String(d);
      });
      child.stderr?.on("data", (d) => {
        err += String(d);
      });
      child.on("error", (e) => done({ ok: false, detail: `起不来：${e.message}` }));
      child.on("close", (code) => {
        const line = out
          .trim()
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith("{"));
        if (line !== undefined) {
          try {
            const j = JSON.parse(line) as { ok?: unknown; detail?: unknown };
            done({ ok: j.ok === true, detail: String(j.detail ?? "") });
            return;
          } catch {
            /* 落到下面按退出码报 */
          }
        }
        done({ ok: false, detail: `helper 退出 ${code}：${(out + err).slice(-200)}` });
      });
      child.stdin?.end(JSON.stringify({ text, marker }));
    });
}

function readSeen(path: string): string[] {  try {
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "")
      .map((l) => {
        try {
          return String((JSON.parse(l) as { key?: unknown }).key ?? "");
        } catch {
          return "";
        }
      })
      .filter((k) => k !== "");
  } catch {
    return [];
  }
}

function appendSeen(path: string, key: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify({ key, at: new Date().toISOString() }) + "\n", "utf8");
  } catch {
    /* 记不下最多重推一次，不值得让巡环挂掉 */
  }
}

/** 失败次数 -> 下次重试要等多久；第 5 次失败后不再重试。 */
const RETRY_DELAYS_SEC = [15, 30, 60, 120, 300] as const;
/** 一个 key 的失败次数与下次允许重试的时间（epoch ms）。 */
interface RetryState {
  attempts: number;
  nextAt: number;
}

/** 每个 key 独立退避，互不影响。 */
export interface PushLoopOptions {
  ledgerPath: string;
  sender: PushSend;
  /** 已推记录，按行存 {key, at}。 */
  seenPath: string;
  pollSec: number;
  log?: (line: string) => void;
  now?: () => Date;
  /** 最多尝试几次，默认 5；用完写死信并停推。 */
  maxAttempts?: number;
  /** 死信记录，默认与 seenPath 同目录的 push-dead-letter.jsonl。 */
  deadLetterPath?: string;
  /** 退避序列（秒），默认 [15, 30, 60, 120, 300]。 */
  retryDelaysSec?: readonly number[];
  /** 覆盖事件挑选（测试用）；默认 pickPushEvents。 */
  pickEvents?: (ledgerPath: string, now: Date) => PushEvent[];
  /** 一键批准链接的原料；不给就只推文字。 */
  link?: ApprovalLinkSource;
  /** 覆盖轮询周期（毫秒，测试用）；默认 pollSec * 1000。 */
  tickMs?: number;
}

function appendDeadLetter(path: string, e: PushEvent, attempts: number, now: Date): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(
      path,
      JSON.stringify({ key: e.key, kind: e.kind, text: e.text, attempts, at: now.toISOString() }) + "\n",
      "utf8",
    );
  } catch {
    /* 死信写不下也不能让巡环挂掉，seen 仍会落盘，保证不重推 */
  }
}

/** 起一轮轮询；返回 stop()。启动时只登记不发。 */
export function startPushLoop(o: PushLoopOptions): () => void {
  const now = o.now ?? (() => new Date());
  const maxAttempts = Math.max(1, Math.floor(o.maxAttempts ?? 5));
  const delays = o.retryDelaysSec ?? RETRY_DELAYS_SEC;
  const deadLetterPath = o.deadLetterPath ?? join(dirname(o.seenPath), "push-dead-letter.jsonl");
  const seen = new Set<string>(readSeen(o.seenPath));
  // 审批卡单独记「本次运行已发」：没批完的卡在每次桥重启后要重新推一次
  // （2026-12-09 实测：凌晨生成的卡被启动登记吞掉，用户一整天没收到，单子干等）。
  // 运行中发过就不再重复，靠 approvalSent + seen 双保险。
  const approvalSent = new Set<string>();
  const retries = new Map<string, RetryState>();
  let stopped = false;
  // sender 比 pollSec 慢时，多个 tick 会并发挑到同一事件。一次只跑一个 tick，
  // 正在跑的直接跳过；用 finally 清标志，sender/ensure 抛错也不会把巡环卡死。
  let inFlight = false;

  const giveUp = (key: string, kind?: string): void => {
    retries.delete(key);
    seen.add(key);
    if (kind === "approval") approvalSent.add(key);
    appendSeen(o.seenPath, key);
  };

  const tick = async (announce: boolean): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      await tickInner(announce);
    } finally {
      inFlight = false;
    }
  };

  const tickInner = async (announce: boolean): Promise<void> => {
    let events: PushEvent[] = [];
    try {
      events = o.pickEvents
        ? o.pickEvents(o.ledgerPath, now())
        : pickPushEvents(o.ledgerPath, now(), undefined, undefined, o.link);
    } catch (err) {
      o.log?.(`挑选失败：${(err as Error).message}`);
      return;
    }
    for (const e of events) {
      if (stopped) return;
      const isApproval = e.kind === "approval";
      if (isApproval ? approvalSent.has(e.key) : seen.has(e.key)) continue;
      if (!announce) {
        // 登记阶段：审批卡不登记（留给第一轮 announce 重发），其余登记不发。
        if (!isApproval) seen.add(e.key);
        continue;
      }
      const state = retries.get(e.key);
      if (state !== undefined && now().getTime() < state.nextAt) continue;
      const attempt = (state?.attempts ?? 0) + 1;
      const r = await o.sender(e.text, e.card);
      if (r.ok) {
        retries.delete(e.key);
        seen.add(e.key);
        if (isApproval) approvalSent.add(e.key);
        appendSeen(o.seenPath, e.key);
        o.log?.(`推送成功 ${e.key}`);
      } else if (attempt >= maxAttempts) {
        o.log?.(`推送失败 ${e.key}：${r.detail}`);
        appendDeadLetter(deadLetterPath, e, attempt, now());
        giveUp(e.key, e.kind);
        o.log?.(`放弃推送 ${e.key}：已试 ${attempt} 次，写入死信`);
      } else {
        const delaySec = delays[Math.min(attempt - 1, delays.length - 1)] ?? 300;
        retries.set(e.key, { attempts: attempt, nextAt: now().getTime() + delaySec * 1000 });
        o.log?.(`推送失败 ${e.key}：${r.detail}，${delaySec}s 后重试`);
      }
    }
  };

  void tick(false);
  const timer = setInterval(() => {
    if (!stopped) void tick(true);
  }, o.tickMs ?? Math.max(5, Math.floor(o.pollSec)) * 1000);
  if (typeof timer.unref === "function") timer.unref();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
