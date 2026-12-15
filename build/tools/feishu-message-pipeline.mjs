// 从 feishu-ws.mjs 拆出的消息处理主体：分流逻辑逐字保留，只把「发回飞书」统一收口。
//
// 每条回复都走 state.send（runner 绑定的发送函数，立即/3 秒/10 秒三次，三次失败后释放占位）；
// 没有 state.send 时才退回注入的 reply(msg, text)。测试用假 onStatus/onDirect/onTask
// 和假发送，不用 import 会读凭据、挂长连接的 feishu-ws.mjs。

import { dispatchFeishuText, CORRECTION_NOTICE_TEXT, STATEMENT_NOTICE_TEXT } from "./feishu-reply-triage.mjs";
import { buildFallbackNoticeText } from "./feishu-ws-reply.mjs";

export function createMessageProcessor({ reply, log = () => {}, onStatus, onDirect, onTask, onCorrection, onStatement, onCancel, onCancelAmbiguous, onTaskStatus, onApprovals, onProfile, onCommand, opts = {} } = {}) {
  return async function processFeishuMessage(msg, send, state) {
    const say = typeof send === "function" ? send : (text) => reply(msg, text);
    const msgType = msg.message_type ?? "";
    // 文本消息才处理；其他类型（图/文件）先如实回一句。
    let text = "";
    try {
      const content = JSON.parse(msg.content ?? "{}");
      text = String(content.text ?? "").trim();
    } catch {
      text = "";
    }
    log("收到消息", `chat=${msg.chat_id} chat_type=${msg.chat_type ?? ""} type=${msgType} text=${text.slice(0, 60)}`);
    if (text === "") {
      await say("这条消息我还没学会读（目前只认文字），先原样收下了。");
      return;
    }
    const notReady = () => say("这个入口还没接命令");
    try {
      // 分流：状态问句秒回账本 / 短查询直答 / 其余建任务（动手词优先于查询词，见 triage 文件）。
      // D2 纠正语短路：U2 2026-12-15 拍板后默认开（opts.enableCorrectionShortCircuit
      // 未传时 triage 侧不再拦；要关传 false）。D12 失败说明：桥的失败响应里带
      // failed_sources/todo_sources，按来源点名说清哪些没查成。
      await dispatchFeishuText(
        text,
        {
          status: () => onStatus(msg, state),
          direct: (t) => onDirect(msg, t, state),
        fallbackNotice: (payload) => {
          // 桥已经生成了回答，只是发不回去：答案三次都发失败后会记日志并释放占位，别再发一条「没查成」造成一真一假。
          if (state?.failedTexts?.length > 0) return;
          return say(buildFallbackNoticeText(payload?.failedSources, payload?.attemptedSources, payload?.todoSources));
        },
          task: (t) => onTask(msg, t, state),
          cancel: (t, cmd) => (typeof onCancel === "function" ? onCancel(msg, t, state, cmd) : notReady()),
          cancel_ambiguous: (t, cmd) => (typeof onCancelAmbiguous === "function" ? onCancelAmbiguous(msg, t, state, cmd) : notReady()),
          task_status: (t, cmd) => (typeof onTaskStatus === "function" ? onTaskStatus(msg, t, state, cmd) : notReady()),
          approvals: (t, cmd) => (typeof onApprovals === "function" ? onApprovals(msg, t, state, cmd) : notReady()),
          profile: (t, cmd) => (typeof onProfile === "function" ? onProfile(msg, t, state, cmd) : notReady()),
          command: (kind, t, cmd) =>
            typeof onCommand === "function" ? onCommand(msg, t, state, kind, cmd) : notReady(),
          commandNotReady: notReady,
          log,
          correction: () => (typeof onCorrection === "function" ? onCorrection(msg, state) : say(CORRECTION_NOTICE_TEXT)),
          statement: () => (typeof onStatement === "function" ? onStatement(msg, state) : say(STATEMENT_NOTICE_TEXT)),
        },
        opts,
      );
    } catch (err) {
      if (state?.failedTexts?.length > 0) {
        log("消息处理异常，已有回复发送失败，不追加说明", String(err).slice(0, 200));
        return;
      }
      await say(`出错了：${String((err ?? "").toString()).slice(0, 140)}`);
    }
  };
}
