/**
 * build/tools/ui-page.test.mjs —— 桌面 UI page.html 的无头验收（mock chrome.webview）。
 *
 * 不启 WebView2：把 page.html 里的脚本放进 vm，注入假 chrome.webview 通道、最小 DOM 和假时钟，
 * 覆盖急停命令、主动提醒/审批气泡、朗读通道、轮询节奏四块真机前最容易回归的交互。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE_PATH = join(HERE, "..", "ui", "page.html");
const PAGE = readFileSync(PAGE_PATH, "utf8");
const SCRIPT_MATCH = PAGE.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(SCRIPT_MATCH, "page.html 里应有一段 <script>");
const SCRIPT = SCRIPT_MATCH[1];

function makeClassList() {
  const set = new Set();
  return {
    add: (...xs) => xs.forEach((x) => set.add(x)),
    remove: (...xs) => xs.forEach((x) => set.delete(x)),
    toggle: (x) => (set.has(x) ? set.delete(x) : set.add(x)),
    contains: (x) => set.has(x),
  };
}

function makeElement(id) {
  const attrs = new Map();
  return {
    id,
    tagName: "DIV",
    style: {},
    classList: makeClassList(),
    textContent: "",
    innerHTML: "",
    value: id === "profile" ? "balanced" : "",
    disabled: false,
    checked: false,
    title: "",
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    _listeners: {},
    addEventListener(type, fn) {
      (this._listeners[type] ??= []).push(fn);
    },
    removeEventListener() {},
    focus() {},
    blur() {},
    click() {
      if (typeof this.onclick === "function") this.onclick({});
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
    getAttribute(name) {
      return attrs.get(name) ?? null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
  };
}

function baseRouter(call) {
  const p = call.path;
  if (p === "/api/tasks") return { body: { ok: true, tasks: [] } };
  if (p === "/api/approvals") return { body: { ok: true, pending: [] } };
  if (p === "/api/overview") return { body: { ok: true, pendingApprovals: 0 } };
  if (p === "/api/voice/status") return { body: { ok: true, enabled: false, asr: "browser", tts: "browser" } };
  if (p === "/api/memory") return { body: { ok: true, memories: [] } };
  if (p === "/api/autoapprove") return { body: { auto_approve_max_tier: 0 } };
  if (p === "/api/dataclasses") return { body: { ok: true, data_classes: {} } };
  if (p === "/api/autoapprove" || p === "/api/autolog") return { body: { ok: true } };
  return { body: { ok: true } };
}

function loadPage(router = baseRouter) {
  const elements = new Map();
  const apiCalls = [];
  const notifications = [];
  const webviewListeners = [];
  const timers = new Map();
  const audioPlayed = [];
  const spoken = [];
  let speechCancelled = 0;
  let timerSeq = 0;
  let now = 0;
  let currentRouter = router;

  const ids = new Set([...PAGE.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const id of ids) elements.set(id, makeElement(id));

  const doc = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
  };

  const webview = {
    addEventListener(type, fn) {
      if (type === "message") webviewListeners.push(fn);
    },
    postMessage(msg) {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "notify") {
        notifications.push({ title: msg.title, body: msg.body });
        return;
      }
      if (msg.type !== "call") return;
      const call = { path: msg.path, method: msg.method, body: msg.body, at: now };
      apiCalls.push(call);
      Promise.resolve()
        .then(() => currentRouter(call))
        .then((res) => {
          const out = res && res.body !== undefined ? res : { status: 200, body: res ?? { ok: true } };
          const event = { data: { type: "result", id: msg.id, status: out.status ?? 200, body: out.body } };
          for (const fn of webviewListeners) fn(event);
        });
    },
  };

  class FakeAudio {
    constructor(src) {
      this.src = src;
      this.played = false;
      this.paused = false;
    }
    play() {
      this.played = true;
      audioPlayed.push(this.src);
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = "";
    }
  }

  const storage = new Map();
  const localStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const sandbox = {
    console,
    document: doc,
    navigator: {},
    localStorage,
    chrome: { webview },
    Audio: FakeAudio,
    SpeechSynthesisUtterance: FakeUtterance,
    speechSynthesis: {
      speak(u) {
        spoken.push(u);
      },
      cancel() {
        speechCancelled += 1;
      },
    },
    confirm: () => false,
    __CHARLIE_HOME__: "C:/Users/test",
    __CHARLIE_FS__: { exists: () => false },
    setTimeout(fn, ms = 0, ...args) {
      const id = ++timerSeq;
      timers.set(id, { fn, args, at: now + Math.max(0, Number(ms) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    // 页面首屏的 5 秒常驻轮询不参与本测试；轮询用 pollSoon 单独测。
    setInterval() {
      return 0;
    },
    clearInterval() {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SCRIPT, sandbox, { filename: "page.html" });

  async function flush() {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
  }

  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      await flush();
      let nextId = null;
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (next === null || t.at < next.at)) {
          nextId = id;
          next = t;
        }
      }
      if (next === null) break;
      timers.delete(nextId);
      now = next.at;
      next.fn(...next.args);
    }
    now = target;
    await flush();
  }

  return {
    sandbox,
    elements,
    apiCalls,
    notifications,
    audioPlayed,
    spoken,
    get speechCancelled() {
      return speechCancelled;
    },
    timers,
    flush,
    advance,
    setRouter(fn) {
      currentRouter = fn;
    },
    get apiCount() {
      return apiCalls.length;
    },
  };
}

function callsTo(h, path, method) {
  return h.apiCalls.filter((c) => c.path === path && (method === undefined || c.method === method));
}

test("桌面页：急停命令识别，并把正在跑/排队的任务全部撤掉", async () => {
  const h = loadPage((call) => {
    if (call.path === "/api/tasks?limit=100") {
      return {
        body: {
          ok: true,
          tasks: [
            { id: "t1", state: "running" },
            { id: "t2", state: "queued" },
            { id: "t3", state: "done" },
          ],
        },
      };
    }
    if (call.path === "/api/tasks/t1/cancel" || call.path === "/api/tasks/t2/cancel") return { body: { ok: true } };
    return baseRouter(call);
  });
  await h.flush();

  assert.equal(h.sandbox.isStopCommand("急停"), true);
  assert.equal(h.sandbox.isStopCommand("停一下。"), true);
  assert.equal(h.sandbox.isStopCommand("帮我查一下北京天气"), false);

  h.elements.get("say").value = "急停";
  h.sandbox.send();
  await h.flush();

  const cancels = h.apiCalls
    .filter((c) => c.method === "POST" && /\/cancel$/.test(c.path))
    .map((c) => c.path)
    .sort();
  assert.deepEqual(cancels, ["/api/tasks/t1/cancel", "/api/tasks/t2/cancel"], "只撤活跃任务，done 的不碰");
  assert.match(h.elements.get("toast").textContent, /已叫停 2 件任务/);
  assert.equal(h.elements.get("say").value, "", "急停词不发给模型，输入框清空");
  assert.equal(callsTo(h, "/api/tasks", "POST").length, 0, "急停不走建任务接口");
});

test("桌面页：主动提醒、审批气泡和 toast 都走宿主通知", async () => {
  const h = loadPage();
  await h.flush();

  h.setRouter((call) => {
    if (call.path === "/api/tasks") {
      return {
        body: {
          ok: true,
          tasks: [{ id: "p1", intent: "该吃药了", state: "queued", source: "proactive" }],
        },
      };
    }
    if (call.path === "/api/approvals") {
      return { body: { ok: true, pending: [{ id: "a1", title: "改主动触发器需要批准", detail: { question: "确认？" } }] } };
    }
    return baseRouter(call);
  });

  await h.sandbox.loadTasks();
  assert.equal(h.notifications.at(-1)?.title, "Charlie 主动提醒");
  assert.match(h.notifications.at(-1)?.body ?? "", /该吃药了/);
  assert.match(h.elements.get("thread").innerHTML, /该吃药了/, "任务气泡要渲染进对话区");

  await h.sandbox.loadApprovals();
  assert.match(h.elements.get("toast").textContent, /有一件事等你点头：改主动触发器需要批准/);
  assert.equal(h.notifications.at(-1)?.body, "有一件事等你点头：改主动触发器需要批准");
  assert.match(h.elements.get("apPending").innerHTML, /改主动触发器需要批准/);
});

test("桌面页：通知中心记录宿主通知、未读徽标、点开清零、清空并持久化", async () => {
  const h = loadPage();
  await h.flush();
  assert.equal(h.elements.get("noticeBadge").textContent, "");

  h.sandbox.hostNotify("Charlie 主动提醒", "该吃药了");
  h.sandbox.hostNotify("Charlie", "做完了：查天气");
  await h.flush();
  assert.equal(h.elements.get("noticeBadge").textContent, "2");
  const html = h.elements.get("noticeList").innerHTML;
  assert.match(html, /该吃药了/);
  assert.match(html, /做完了：查天气/);
  const saved = JSON.parse(h.sandbox.localStorage.getItem("charlie_notices"));
  assert.equal(saved.length, 2);
  assert.equal(saved[0].title, "Charlie");

  h.elements.get("btnNotices").click();
  assert.equal(h.sandbox.S.unreadNotices, 0);
  assert.equal(h.elements.get("noticeBadge").textContent, "", "点开通知中心清零未读");
  assert.ok(h.elements.get("sheetNotices").classList.contains("on"));

  h.elements.get("clearNotices").click();
  assert.equal(h.sandbox.NOTICES.length, 0);
  assert.match(h.elements.get("noticeList").innerHTML, /还没有通知/);
  assert.equal(h.sandbox.localStorage.getItem("charlie_notices"), "[]");
});

test("桌面页：朗读走本机 TTS 接口，关掉本机 TTS 时回退浏览器语音", async () => {
  const h = loadPage((call) => {
    if (call.path === "/api/voice/speech") return { body: { ok: true, audio_base64: "QUJD" } };
    return baseRouter(call);
  });
  await h.flush();

  h.sandbox.VOICE.enabled = true;
  h.sandbox.VOICE.tts = "local";
  h.sandbox.speakText("你好 Charlie");
  await h.flush();
  const speech = callsTo(h, "/api/voice/speech", "POST");
  assert.equal(speech.length, 1);
  assert.equal(speech[0].body.text, "你好 Charlie");
  assert.equal(h.audioPlayed.length, 1);
  assert.equal(h.audioPlayed[0], "data:audio/mpeg;base64,QUJD");

  h.sandbox.VOICE.enabled = false;
  h.sandbox.S.detail.t9 = { conclusion: "查完了，一切正常" };
  h.sandbox.speakTask("t9");
  await h.flush();
  assert.equal(h.spoken.at(-1)?.text, "查完了，一切正常", "浏览器语音通道回退");
  assert.equal(h.spoken.at(-1)?.lang, "zh-CN");
});

test("桌面页：开启自动朗读后，任务收工自动播报结论（含主动提醒），关掉不播", async () => {
  const h = loadPage();
  await h.flush();
  h.elements.get("autoSpeak").checked = true;

  let tasks = [{ id: "t1", intent: "早晚用药提醒", state: "running", source: "proactive" }];
  const router = (call) => {
    if (call.path === "/api/tasks") return { body: { ok: true, tasks } };
    if (call.path === "/api/tasks/t1") return { body: { ok: true, conclusion: "该吃早药了" } };
    return baseRouter(call);
  };
  h.setRouter(router);
  await h.sandbox.loadTasks();
  await h.flush();
  assert.equal(h.spoken.length, 0, "还在跑不播报");

  tasks = [{ id: "t1", intent: "早晚用药提醒", state: "done", source: "proactive" }];
  await h.sandbox.loadTasks();
  await h.flush();
  assert.equal(h.spoken.at(-1)?.text, "该吃早药了", "收工后自动朗读结论");
  const spokenAfterDone = h.spoken.length;

  await h.sandbox.loadTasks();
  await h.flush();
  assert.equal(h.spoken.length, spokenAfterDone, "状态没变不重复播报");

  h.elements.get("autoSpeak").checked = false;
  tasks = [
    { id: "t1", intent: "早晚用药提醒", state: "done", source: "proactive" },
    { id: "t2", intent: "另一个任务", state: "running" },
  ];
  await h.sandbox.loadTasks();
  tasks = [
    { id: "t1", intent: "早晚用药提醒", state: "done", source: "proactive" },
    { id: "t2", intent: "另一个任务", state: "done" },
  ];
  await h.sandbox.loadTasks();
  await h.flush();
  assert.equal(h.spoken.length, spokenAfterDone, "关掉自动朗读后不播报");

  h.elements.get("autoSpeak").checked = true;
  h.setRouter((call) => {
    if (call.path === "/api/tasks") {
      return {
        body: {
          ok: true,
          tasks: [
            { id: "t1", intent: "早晚用药提醒", state: "done", source: "proactive" },
            { id: "t3", intent: "每周复盘摘要", state: "done", source: "proactive" },
          ],
        },
      };
    }
    if (call.path === "/api/tasks/t3") return { body: { ok: true, conclusion: "本周复盘摘要" } };
    if (call.path === "/api/tasks/t1") return { body: { ok: true, conclusion: "该吃早药了" } };
    return baseRouter(call);
  });
  await h.sandbox.loadTasks();
  await h.flush();
  assert.equal(h.spoken.at(-1)?.text, "本周复盘摘要", "一建就是 done 的主动任务也要自动朗读");
});

test("桌面页：有任务在跑时 2.5 秒轮询一次，全部收工后停止密轮询", async () => {
  const h = loadPage();
  await h.flush();
  h.sandbox.S.tasks = [{ id: "t1", state: "running" }];

  let tasks = [{ id: "t1", state: "running" }];
  h.setRouter((call) => {
    if (call.path === "/api/tasks") return { body: { ok: true, tasks } };
    return baseRouter(call);
  });
  const before = callsTo(h, "/api/tasks", "GET").length;

  h.sandbox.pollSoon();
  await h.advance(2499);
  assert.equal(callsTo(h, "/api/tasks", "GET").length, before, "不到 2.5 秒不轮询");
  await h.advance(1);
  assert.equal(callsTo(h, "/api/tasks", "GET").length, before + 1, "2.5 秒到点拉一次任务列表");

  tasks = [{ id: "t1", state: "done" }];
  await h.advance(2500);
  assert.equal(callsTo(h, "/api/tasks", "GET").length, before + 2, "上轮还 running，再拉一次");
  await h.advance(5000);
  assert.equal(callsTo(h, "/api/tasks", "GET").length, before + 2, "全部终态后不再密轮询");
});

test("桌面页：权限总览只读展示上限档/TTL/四类数据/sentinel，不发任何修改请求", async () => {
  const h = loadPage((call) => {
    if (call.path === "/api/permissions") {
      return {
        body: {
          ok: true,
          auto_approve_max_tier: 3,
          approvals: { ttl_hours: 24 },
          data_classes: {
            credential: "off",
            browser_session: "ask",
            chat_db: "allow",
            trading_account: "ask",
          },
          sentinel: { files: { read: true, write: false, exec: false } },
        },
      };
    }
    return baseRouter(call);
  });
  await h.flush();
  await h.sandbox.loadPermissions();
  await h.flush();
  const html = h.elements.get("permOverview").innerHTML;
  assert.match(html, /3 档及以下/);
  assert.match(html, /24 小时/);
  assert.match(html, /凭据：不许碰/);
  assert.match(html, /浏览器会话：每次问我/);
  assert.match(html, /聊天库：不用问/);
  assert.match(html, /交易账户：每次问我/);
  assert.match(html, /Sentinel/);
  const writes = h.apiCalls.filter(
    (c) => c.method === "POST" && /permissions|dataclass|autoapprove|settings/.test(c.path),
  );
  assert.equal(writes.length, 0, "权限总览只读，不发任何权限修改 POST");
});

test("桌面页：长期目标解析里程碑、新建 POST、列表渲染和简报展示", async () => {
  const goals = [
    {
      id: "g1",
      title: "读完一本书",
      status: "active",
      progress: 50,
      milestones: [
        { id: "m1", title: "前半", done: true },
        { id: "m2", title: "后半", done: false },
      ],
    },
  ];
  const h = loadPage((call) => {
    if (call.path === "/api/goals" && call.method === "POST") {
      return { body: { ok: true, goal: { id: "g2", title: call.body.title } } };
    }
    if (call.path === "/api/goals") return { body: { ok: true, goals } };
    if (call.path.startsWith("/api/goals/report")) {
      return { body: { ok: true, report: "目标简报：完成 50%", contextBrief: "上下文摘要" } };
    }
    return baseRouter(call);
  });
  await h.flush();
  assert.deepEqual(Array.from(h.sandbox.parseMilestonesInput("第一步, 第二步")), ["第一步", "第二步"]);
  assert.deepEqual(Array.from(h.sandbox.parseMilestonesInput("A，B；C\nD")), ["A", "B", "C", "D"]);

  h.elements.get("goalTitle").value = "新目标";
  h.elements.get("goalMilestones").value = "第一步, 第二步";
  await h.sandbox.createGoalFromForm();
  await h.flush();
  const posts = callsTo(h, "/api/goals", "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.title, "新目标");
  assert.deepEqual(Array.from(posts[0].body.milestones), ["第一步", "第二步"]);
  assert.equal(h.elements.get("goalTitle").value, "", "新建成功后清空标题");
  assert.equal(h.elements.get("goalMilestones").value, "", "新建成功后清空里程碑");

  await h.sandbox.loadGoals();
  await h.flush();
  const listHtml = h.elements.get("goalList").innerHTML;
  assert.match(listHtml, /读完一本书/);
  assert.match(listHtml, /50%/);
  assert.match(listHtml, /里程碑 1\/2/);

  await h.sandbox.loadGoalReport("g1");
  await h.flush();
  assert.match(h.elements.get("goalReport").textContent, /目标简报：完成 50%/);
  assert.equal(h.apiCalls.filter((c) => c.path === "/api/goals/report?id=g1").length, 1);
});

test("桌面页：唤醒开关切换触发 POST /api/voice/wake/config", async () => {
  const h = loadPage((call) => {
    if (call.path === "/api/voice/wake/status") {
      return { body: { ok: true, enabled: false, running: false, state: "off", bargeInEnabled: false, seq: 0 } };
    }
    if (call.path === "/api/voice/wake/config") {
      return {
        body: {
          ok: true,
          status: { enabled: true, running: true, state: "listening", bargeInEnabled: false, seq: 0 },
        },
      };
    }
    return baseRouter(call);
  });
  await h.flush();
  h.elements.get("wakeEnabled").checked = true;
  h.elements.get("wakeEnabled").onchange();
  await h.flush();
  const posts = callsTo(h, "/api/voice/wake/config", "POST");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.enabled, true);
  assert.match(h.elements.get("wakeStateText").textContent, /正在听唤醒词/);
});

test("桌面页：bargein 事件打断播报且不建任务；关闭开关后停止轮询", async () => {
  let eventsCalls = 0;
  const h = loadPage((call) => {
    if (call.path === "/api/voice/wake/status") {
      return { body: { ok: true, enabled: false, running: false, state: "off", bargeInEnabled: false, seq: 0 } };
    }
    if (call.path === "/api/voice/wake/config") {
      const want = call.body && call.body.enabled === true;
      return {
        body: {
          ok: true,
          status: { enabled: want, running: want, state: want ? "listening" : "off", bargeInEnabled: false, seq: 0 },
        },
      };
    }
    if (call.path.startsWith("/api/voice/wake/events")) {
      eventsCalls += 1;
      if (eventsCalls === 1) {
        return { body: { ok: true, events: [{ seq: 5, type: "bargein" }], seq: 5, running: true, state: "listening" } };
      }
      return { body: { ok: true, events: [], seq: 5, running: true, state: "listening" } };
    }
    return baseRouter(call);
  });
  await h.flush();
  const beforeTasks = callsTo(h, "/api/tasks", "POST").length;
  assert.equal(beforeTasks, 0);

  h.elements.get("wakeEnabled").checked = true;
  h.elements.get("wakeEnabled").onchange();
  await h.flush();
  assert.equal(callsTo(h, "/api/voice/wake/config", "POST").length, 1);

  await h.advance(1999);
  assert.equal(eventsCalls, 0, "不到 2 秒不拉事件");
  await h.advance(1);
  await h.flush();
  assert.equal(eventsCalls, 1, "2 秒到点拉一次 events");
  const firstEventCall = h.apiCalls.filter((c) => c.path.startsWith("/api/voice/wake/events")).at(-1);
  assert.match(firstEventCall.path, /since=0/);
  assert.ok(h.speechCancelled >= 1, "bargein 要 cancel speechSynthesis");
  assert.match(h.elements.get("wakeStateText").textContent, /已打断播报/);
  assert.equal(callsTo(h, "/api/tasks", "POST").length, 0, "打断不建新任务");

  await h.advance(2000);
  await h.flush();
  assert.equal(eventsCalls, 2);
  const paths = h.apiCalls.filter((c) => c.path.startsWith("/api/voice/wake/events")).map((c) => c.path);
  assert.match(paths.at(-1), /since=5/);

  h.elements.get("wakeEnabled").checked = false;
  h.elements.get("wakeEnabled").onchange();
  await h.flush();
  const configPosts = callsTo(h, "/api/voice/wake/config", "POST");
  assert.equal(configPosts.at(-1).body.enabled, false);
  const afterOff = eventsCalls;
  await h.advance(6000);
  await h.flush();
  assert.equal(eventsCalls, afterOff, "关闭开关后停止轮询，不再拉 events");
  assert.equal(callsTo(h, "/api/tasks", "POST").length, 0, "全程没有建任务请求");
});
