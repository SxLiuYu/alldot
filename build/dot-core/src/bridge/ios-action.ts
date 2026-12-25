/**
 * src/bridge/ios-action.ts —— Stardive × charlie 手机屏幕动作规划（POST /dot/bridge/v2/ios/action）。
 *
 * 手机端（Stardive 动作模型）把当前屏幕元素清单、历史动作、用户指令（可带截图）发来，
 * 这里调 OpenAI 兼容的视觉模型——从 ~/.allbot/allbot.json 的 models.providers 里找
 * `api === "openai-completions"` 且模型 `input` 含 `"image"` 的，优先 qwen3.5-plus
 * （可被 DOT_IOS_ACTION_MODEL 或注入的 iosActionModel 覆盖）——把模型回的纯文本动作行
 * 原样交回。非流式、max_tokens 1024、temperature 0、超时 30s。
 *
 * 提示词与动作行格式改写自 Stardive ActionPrompt.swift（Apache-2.0）。
 * 安全口径：不记 key、不记截图、不记完整提示词；错误只回 ≤200 字脱敏说明，且不回显
 * 上游响应正文（可能回显请求里的截图）。
 */

import { readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

import { redactDiagnostics } from "./diagnostics.ts";

export const IOS_ACTION_MAX_INSTRUCTION_CHARS = 2000;
export const IOS_ACTION_MAX_HISTORY = 20;
export const IOS_ACTION_MAX_ELEMENTS = 200;
export const IOS_ACTION_MAX_SCREENSHOT_BASE64_CHARS = 2_000_000;
export const IOS_ACTION_MAX_TOKENS = 1024;
export const IOS_ACTION_TIMEOUT_MS = 30_000;
export const IOS_ACTION_DEFAULT_MODEL = "qwen3.5-plus";
export const IOS_ACTION_MODEL_ENV = "DOT_IOS_ACTION_MODEL";
export const IOS_ACTION_ERROR_MESSAGE_MAX_CHARS = 200;
export const IOS_ACTION_MAX_MODEL_ATTEMPTS = 4;

export interface IosActionHistoryEntry {
  action: string;
  target: string;
  outcome: string;
}

export interface IosActionElement {
  index: number;
  kind: string;
  label: string;
  identifier?: string;
  x: number;
  y: number;
}

export interface IosActionScreen {
  width: number;
  height: number;
  appBundleId: string;
  keyboardVisible: boolean;
  elements: IosActionElement[];
}

export interface IosActionPlanRequest {
  endpointId: string;
  conversationId: string;
  voiceSessionId: string;
  instruction: string;
  sentenceUnfinished: boolean;
  history: IosActionHistoryEntry[];
  screen: IosActionScreen;
  screenshotBase64?: string;
}

export type IosActionParseResult =
  | { ok: true; request: IosActionPlanRequest }
  | { ok: false; error: "bad_instruction" | "bad_screen"; message: string };

// 与 Stardive Core/ActionModels/ActionPrompt.swift 的 system(coordinates: .points) 保持一致。
export const IOS_ACTION_SYSTEM_PROMPT = `You operate the user's iPhone. Each message gives their instruction, the steps already taken, the screen size, a numbered list of visible elements and usually a screenshot.

You have no tools. Reply in plain text with actions only, one per line, nothing else:
tap <n>                 tap element n of the list
tap_xy <x> <y>          tap a point in screen points (not 0-1000), origin top left
type "<text>"           type into the focused field
enter                   press the keyboard's Return, Search or Send key
swipe <up|down|left|right>
home                    go to the Home Screen
open "<app name>"       open an app directly
wait <seconds>
confirm "<what>"        announce a risky action before it
say "<text>"            a short answer for the user
done "<few words>"      the instruction is complete

Rules:
- Emit every action you can decide from this screen, in order, then stop. Unless you emitted done, you will then be shown the new screen. Stop after an action that leads to a screen you cannot see yet.
- Prefer tap <n> on the most specific control. Match its label, position and icon. For a new post choose "Compose post" over a generic "add"; opening a draft is not permission to press Post. Use tap_xy only for something in the screenshot that no listed element fits. Copy its y from a listed element in the same row and its x from one in the same column; otherwise read it from the screenshot, which is one pixel per point.
- A key listed as "unlabelled key" is on screen but the phone gave no name for it: tell which key it is from the screenshot at that position.
- The dark pill at the top centre of the screenshot is this assistant's own status. Ignore it.
- type needs a focused field: tap the field first unless the keyboard is up.
- Right before an action that sends, posts, pays, buys or deletes, emit confirm "<what it will do>".
- Answer questions with say, from what is on the screen.
- An instruction marked unfinished is cut off mid-sentence: the user is still speaking, and you will be asked again as they say more. Emit only the steps that are already certain whatever they say next, such as opening the app they named, then stop. If nothing is certain yet, reply with just: wait
- When the instruction is complete, or your actions will complete it, end with done.
- Steps already taken were performed on earlier screens. Their numbers refer to those screens, not this one; the name in brackets is what was tapped. For a tap, ok means the touch was sent, not that it worked. Check the current screen before continuing. If the expected result is missing, try a different control or explain the problem. Never repeat a send, post, payment or deletion to check whether it worked.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optionalText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxChars);
}

function parseHistory(raw: unknown): IosActionHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: IosActionHistoryEntry[] = [];
  for (const item of raw) {
    if (out.length >= IOS_ACTION_MAX_HISTORY) break;
    if (!isRecord(item)) continue;
    const action = typeof item["action"] === "string" ? item["action"].trim() : "";
    if (action === "") continue;
    out.push({
      action: action.slice(0, 200),
      target: optionalText(item["target"], 80),
      outcome: optionalText(item["outcome"], 80),
    });
  }
  return out;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function parseScreenSize(
  raw: Record<string, unknown>,
): { ok: true; width: number; height: number } | { ok: false; message: string } {
  const width = raw["width"];
  const height = raw["height"];
  if (!isPositiveNumber(width) || !isPositiveNumber(height)) {
    return { ok: false, message: "screen.width / screen.height 要是正数" };
  }
  return { ok: true, width, height };
}

function parseElementText(
  item: Record<string, unknown>,
): { ok: true; label: string; kind: string; identifier: string } | { ok: false; message: string } {
  const label = item["label"];
  const kind = item["kind"];
  const identifier = item["identifier"];
  if (!isOptionalString(label) || !isOptionalString(kind) || !isOptionalString(identifier)) {
    return { ok: false, message: "screen.elements[].label / kind / identifier 要是字符串" };
  }
  return {
    ok: true,
    label: label ?? "",
    kind: kind ?? "",
    identifier: optionalText(identifier, 128),
  };
}

function parseScreenElement(
  item: unknown,
): { ok: true; element: IosActionElement } | { ok: false; message: string } {
  if (!isRecord(item)) {
    return { ok: false, message: "screen.elements 每一项要是对象" };
  }
  const index = item["index"];
  if (typeof index !== "number" || !Number.isInteger(index) || index < 1) {
    return { ok: false, message: "screen.elements[].index 要是 ≥1 的整数" };
  }
  const x = item["x"];
  const y = item["y"];
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
    return { ok: false, message: "screen.elements[].x / y 要是数值" };
  }
  const text = parseElementText(item);
  if (!text.ok) return text;
  return {
    ok: true,
    element: {
      index,
      x,
      y,
      label: text.label,
      kind: text.kind,
      identifier: text.identifier,
    },
  };
}

/** 与 Stardive ElementList 的可交互 kind 对齐：元素超过上限时先保住能点/能输入的元素。 */
const IOS_ACTION_INTERACTIVE_KINDS = new Set([
  "Button",
  "Key",
  "Cell",
  "Link",
  "Switch",
  "Toggle",
  "CheckBox",
  "RadioButton",
  "TextField",
  "SecureTextField",
  "SearchField",
  "TextView",
  "Slider",
  "Stepper",
  "PickerWheel",
  "Icon",
  "MenuItem",
  "MenuButton",
  "PopUpButton",
  "ToolbarButton",
  "ComboBox",
  "Tab",
  "DisclosureTriangle",
  "IncrementArrow",
  "DecrementArrow",
]);

function isInteractiveElement(element: IosActionElement): boolean {
  return IOS_ACTION_INTERACTIVE_KINDS.has(element.kind);
}

function selectScreenElements(elements: IosActionElement[]): IosActionElement[] {
  if (elements.length <= IOS_ACTION_MAX_ELEMENTS) return elements;
  const picked = new Set<IosActionElement>();
  for (const element of elements) {
    if (picked.size >= IOS_ACTION_MAX_ELEMENTS) break;
    if (isInteractiveElement(element)) picked.add(element);
  }
  for (const element of elements) {
    if (picked.size >= IOS_ACTION_MAX_ELEMENTS) break;
    picked.add(element);
  }
  return elements.filter((element) => picked.has(element));
}

function parseScreenElements(
  raw: unknown,
): { ok: true; elements: IosActionElement[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, elements: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, message: "screen.elements 要是数组" };
  }
  const elements: IosActionElement[] = [];
  for (const item of raw) {
    const parsed = parseScreenElement(item);
    if (!parsed.ok) return parsed;
    elements.push(parsed.element);
  }
  return { ok: true, elements: selectScreenElements(elements) };
}

function parseScreen(
  raw: unknown,
): { ok: true; screen: IosActionScreen } | { ok: false; message: string } {
  if (!isRecord(raw)) {
    return { ok: false, message: "screen 必填，要是含 width/height/elements 的对象" };
  }
  const size = parseScreenSize(raw);
  if (!size.ok) return size;
  const elements = parseScreenElements(raw["elements"]);
  if (!elements.ok) return elements;
  return {
    ok: true,
    screen: {
      width: size.width,
      height: size.height,
      appBundleId: optionalText(raw["app_bundle_id"], 128),
      keyboardVisible: raw["keyboard_visible"] === true,
      elements: elements.elements,
    },
  };
}

/** 截图 base64：可选；去掉 data: 前缀与空白，过长或不是 base64 就当没给（不因此拒整条请求）。 */
function normalizeScreenshot(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let text = raw.trim();
  if (text === "") return undefined;
  const dataUrl = /^data:image\/[a-z0-9.+-]+;base64,(.*)$/is.exec(text);
  if (dataUrl !== null) text = (dataUrl[1] ?? "").trim();
  text = text.replace(/\s+/g, "");
  if (text === "" || text.length > IOS_ACTION_MAX_SCREENSHOT_BASE64_CHARS) return undefined;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return undefined;
  return text;
}

export function parseIosActionRequest(raw: unknown): IosActionParseResult {
  const body = isRecord(raw) ? raw : {};
  const instructionRaw = body["instruction"];
  const instruction = typeof instructionRaw === "string" ? instructionRaw.trim() : "";
  if (instruction === "" || instruction.length > IOS_ACTION_MAX_INSTRUCTION_CHARS) {
    return {
      ok: false,
      error: "bad_instruction",
      message: `instruction 必填，且要是 ≤${IOS_ACTION_MAX_INSTRUCTION_CHARS} 字的非空字符串`,
    };
  }
  const screen = parseScreen(body["screen"]);
  if (!screen.ok) {
    return { ok: false, error: "bad_screen", message: screen.message };
  }
  const screenshotBase64 = normalizeScreenshot(body["screenshot_base64"]);
  return {
    ok: true,
    request: {
      endpointId: optionalText(body["endpoint_id"], 128),
      conversationId: optionalText(body["conversation_id"], 128),
      voiceSessionId: optionalText(body["voice_session_id"], 128),
      instruction,
      sentenceUnfinished: body["sentence_unfinished"] === true,
      history: parseHistory(body["history"]),
      screen: screen.screen,
      ...(screenshotBase64 === undefined ? {} : { screenshotBase64 }),
    },
  };
}

function quotedLabel(label: string): string {
  if (label === "") return "";
  const safe = label.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
  return ` "${safe}"`;
}

/** 与 ActionPrompt.quotedName 对齐：label 为空时回落到 identifier。 */
function elementName(element: IosActionElement): string {
  return quotedLabel(element.label === "" ? (element.identifier ?? "") : element.label);
}

function cornerHint(element: IosActionElement, screen: IosActionScreen): string {
  const x = element.x;
  const y = element.y;
  const edgeX = x < screen.width / 3 || x > (screen.width * 2) / 3;
  const edgeY = y < screen.height / 3 || y > (screen.height * 2) / 3;
  if (!edgeX || !edgeY) return "";
  return ` [${y < screen.height / 2 ? "top" : "bottom"} ${x < screen.width / 2 ? "left" : "right"}]`;
}

function identifierHint(element: IosActionElement): string {
  const id = element.identifier ?? "";
  const lower = id.toLowerCase();
  if (
    id.length > 48 ||
    !lower.endsWith("button") ||
    lower === element.label.toLowerCase() ||
    !/^[A-Za-z._-]+$/.test(id)
  ) {
    return "";
  }
  return ` id:${id}`;
}

/** 与 ActionPrompt.buttonHint 对齐：角落按钮方位 + 以 Button 结尾的短 ASCII identifier。 */
function buttonHint(element: IosActionElement, screen: IosActionScreen): string {
  if (element.kind !== "Button" || element.label === "") return "";
  return cornerHint(element, screen) + identifierHint(element);
}

function elementLine(element: IosActionElement, screen: IosActionScreen): string {
  const hint = buttonHint(element, screen);
  return `${element.index} ${element.kind}${elementName(element)} at ${Math.round(element.x)},${Math.round(element.y)}${hint}`;
}

/** 用户文本：指令（未说完会标 unfinished）+ 已执行步骤 + 屏幕尺寸/App/键盘 + 元素行 `<n> <Kind> "<label>" at x,y`。 */
export function buildIosActionUserText(request: IosActionPlanRequest): string {
  const lines: string[] = [];
  lines.push(
    request.sentenceUnfinished
      ? `Instruction (unfinished, the user is still speaking): ${request.instruction}`
      : `Instruction: ${request.instruction}`,
  );
  if (request.history.length === 0) {
    lines.push("Steps already taken: none");
  } else {
    lines.push("Steps already taken:");
    for (const step of request.history) {
      const target = step.target === "" ? "" : ` (${step.target})`;
      lines.push(`${step.action}${target} -> ${step.outcome === "" ? "ok" : step.outcome}`);
    }
  }
  let screenLine = `Screen: ${Math.round(request.screen.width)}x${Math.round(request.screen.height)} points`;
  if (request.screen.appBundleId !== "") screenLine += `, app ${request.screen.appBundleId}`;
  if (request.screen.keyboardVisible) screenLine += ", keyboard up";
  lines.push(screenLine);
  if (request.screen.elements.length === 0) {
    lines.push("Elements: none");
  } else {
    lines.push("Elements:");
    for (const el of request.screen.elements) {
      lines.push(elementLine(el, request.screen));
    }
  }
  return lines.join("\n");
}

export interface IosVisionModel {
  provider: string;
  id: string;
  baseUrl: string;
  apiKey: string;
}

function modelHasImageInput(item: Record<string, unknown>): boolean {
  const input = item["input"];
  if (!Array.isArray(input)) return false;
  return input.some((x) => typeof x === "string" && x.trim().toLowerCase() === "image");
}

/** 模型条目里的 id；没有就返回空串。 */
function modelIdOf(item: unknown): string {
  if (!isRecord(item)) return "";
  return typeof item["id"] === "string" ? item["id"].trim() : "";
}

/** 视觉模型的 id；不是带 image 输入的模型就返回空串。 */
function visionModelId(item: unknown): string {
  const id = modelIdOf(item);
  if (id === "" || !isRecord(item) || !modelHasImageInput(item)) return "";
  return id;
}

function providerVisionModels(
  providerName: string,
  provRaw: unknown,
  requireImage: boolean,
): IosVisionModel[] {
  if (!isRecord(provRaw)) return [];
  if (provRaw["api"] !== "openai-completions") return [];
  const baseUrl =
    typeof provRaw["baseUrl"] === "string" ? provRaw["baseUrl"].trim().replace(/\/+$/, "") : "";
  if (baseUrl === "") return [];
  const apiKey = typeof provRaw["apiKey"] === "string" ? provRaw["apiKey"] : "";
  const list = Array.isArray(provRaw["models"]) ? (provRaw["models"] as unknown[]) : [];
  const out: IosVisionModel[] = [];
  for (const item of list) {
    const id = modelEntryId(item, requireImage);
    if (id === "") continue;
    out.push({ provider: providerName, id, baseUrl, apiKey });
  }
  return out;
}

function modelEntryId(item: unknown, requireImage: boolean): string {
  return requireImage ? visionModelId(item) : modelIdOf(item);
}

function collectVisionModels(providers: Record<string, unknown>, requireImage: boolean): IosVisionModel[] {
  const out: IosVisionModel[] = [];
  for (const [providerName, provRaw] of Object.entries(providers)) {
    out.push(...providerVisionModels(providerName, provRaw, requireImage));
  }
  return out;
}

function readAllbotProviders(allbotPath: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(allbotPath, "utf8")) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const models = raw["models"];
  if (!isRecord(models)) return null;
  const providers = models["providers"];
  return isRecord(providers) ? providers : null;
}

function pickVisionModel(
  candidates: readonly IosVisionModel[],
  preferredId: string,
): IosVisionModel | null {
  if (candidates.length === 0) return null;
  const preferred = preferredId.trim();
  if (preferred !== "") {
    const hit = candidates.find((c) => c.id === preferred);
    if (hit !== undefined) return hit;
  }
  return candidates.find((c) => c.apiKey !== "" && c.apiKey !== "local") ?? candidates[0]!;
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/**
 * 依次尝试的模型链：首选模型 → 同一模型池的其他模型（本机池可能配了未标 image 但实际多模态的模型）
 * → allbot.json 里标了 image 且有 key 的模型。429/5xx/404/空正文时换下一个，避免单个模型冷却
 * 让整个手机动作规划不可用。去重后最多取前 IOS_ACTION_MAX_MODEL_ATTEMPTS 个。
 */
function pickExplicitModel(models: readonly IosVisionModel[], id: string): IosVisionModel | null {
  const matches = models.filter((c) => c.id === id);
  // 同名模型可能在云 provider 和本机池都配置（如 deepseek-v4.1-flash）；本机池优先。
  return matches.find((c) => isLocalBaseUrl(c.baseUrl)) ?? matches[0] ?? null;
}

function resolveVisionModelChain(providers: Record<string, unknown>, preferredId: string): IosVisionModel[] {
  const allModels = collectVisionModels(providers, false);
  const imageModels = collectVisionModels(providers, true);
  const chain: IosVisionModel[] = [];
  const seen = new Set<string>();
  const add = (model: IosVisionModel | null | undefined): void => {
    if (model === null || model === undefined) return;
    const key = `${model.provider}|${model.id}|${model.baseUrl}`;
    if (seen.has(key)) return;
    seen.add(key);
    chain.push(model);
  };
  const preferred = preferredId.trim();
  let primary: IosVisionModel | null = preferred === "" ? null : pickExplicitModel(allModels, preferred);
  if (primary === null) primary = pickVisionModel(imageModels, preferred);
  add(primary);
  if (primary !== null && isLocalBaseUrl(primary.baseUrl)) {
    for (const model of allModels) {
      if (model.provider === primary.provider) add(model);
    }
  }
  for (const model of imageModels) {
    if (model.apiKey !== "") add(model);
  }
  return chain.slice(0, IOS_ACTION_MAX_MODEL_ATTEMPTS);
}

/**
 * 从 allbot.json 找可用的视觉模型：`api === "openai-completions"` 且模型 `input` 含 `"image"`。
 * 优先 preferredId（DOT_IOS_ACTION_MODEL/注入）；显式指定的 id 可以是不带 image 标记的模型
 * （部分网关模型实际收图但配置没标，如本机池的 agnes-2.5-flash）——显式指定按 id 直选。
 * 找不到就按声明顺序取第一个（优先配了真 key 的）。找不到返回 null。
 * 返回值含 apiKey，调用方绝不外泄/打日志。
 */
export function findIosVisionModels(allbotPath: string, preferredId: string): IosVisionModel[] {
  const providers = readAllbotProviders(allbotPath);
  return providers === null ? [] : resolveVisionModelChain(providers, preferredId);
}

export function findIosVisionModel(allbotPath: string, preferredId: string): IosVisionModel | null {
  return findIosVisionModels(allbotPath, preferredId)[0] ?? null;
}

function readVisionContent(json: unknown): string {
  if (!isRecord(json)) return "";
  const choices = json["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0];
  if (!isRecord(first)) return "";
  const message = first["message"];
  if (!isRecord(message)) return "";
  const content = message["content"];
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    // 某些兼容端点把 content 写成 [{ type: "text", text: "..." }]
    return content
      .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
      .join("")
      .trim();
  }
  return "";
}

/** 脱敏错误（≤200 字）：替换已知密钥、长 base64 串；绝不回显上游正文。 */
function safeErrorMessage(err: unknown, secrets: readonly string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted = redactDiagnostics(raw, secrets)
    .replace(/[A-Za-z0-9+/=]{80,}/g, "<已截断>")
    .replace(/\s+/g, " ")
    .trim();
  return redacted.slice(0, IOS_ACTION_ERROR_MESSAGE_MAX_CHARS);
}

function failed(message: string): IosActionPlanOutcome {
  return {
    status: 502,
    body: { ok: false, error: "model_failed", message: message.slice(0, IOS_ACTION_ERROR_MESSAGE_MAX_CHARS) },
  };
}

export interface IosActionPlanDeps {
  /** 已解析的请求体（未知字段忽略）。 */
  body: unknown;
  /** allbot.json 路径（读 models.providers，只读）。 */
  configPath: string;
  /** 覆盖优先模型 id（不传读环境变量 DOT_IOS_ACTION_MODEL，再默认 qwen3.5-plus）。 */
  modelOverride?: string;
  /** 环境变量表（测试可注入；默认 process.env）。 */
  env?: Record<string, string | undefined>;
  /** 模型调用注入（测试 mock）。不传时走不带系统代理的直连 POST（见 postJsonNoProxy）。 */
  fetchImpl?: typeof fetch;
  /** 单次模型调用超时（毫秒，默认 IOS_ACTION_TIMEOUT_MS）。 */
  timeoutMs?: number;
}

export interface IosActionPlanOutcome {
  status: number;
  body: Record<string, unknown>;
  /** 成功时给账本记一条脱敏事件用（不含 instruction / 截图 / key）。 */
  event?: Record<string, unknown>;
}

const IOS_ACTION_MODEL_UNAVAILABLE_MESSAGE =
  "没有可用的视觉模型：allbot.json 的 models.providers 里要有 api=openai-completions 且模型 input 含 image 的条目（例如 qwen3.5-plus）。";

function preferredVisionModelId(deps: IosActionPlanDeps): string {
  const env = deps.env ?? process.env;
  const explicit = (deps.modelOverride ?? env[IOS_ACTION_MODEL_ENV] ?? "").trim();
  return explicit !== "" ? explicit : IOS_ACTION_DEFAULT_MODEL;
}

function buildIosUserContent(request: IosActionPlanRequest): unknown {
  const userText = buildIosActionUserText(request);
  if (request.screenshotBase64 === undefined) return userText;
  return [
    { type: "text", text: userText },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${request.screenshotBase64}` } },
  ];
}

function buildIosVisionPayload(request: IosActionPlanRequest, modelId: string): Record<string, unknown> {
  return {
    model: modelId,
    messages: [
      { role: "system", content: IOS_ACTION_SYSTEM_PROMPT },
      { role: "user", content: buildIosUserContent(request) },
    ],
    max_tokens: IOS_ACTION_MAX_TOKENS,
    temperature: 0,
    stream: false,
  };
}

function visionRequestHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` }),
  };
}

type VisionCallResult = { ok: true; json: unknown } | { ok: false; message: string };

interface VisionHttpResult {
  status: number;
  text: string;
}

const IOS_ACTION_MAX_RESPONSE_CHARS = 2_000_000;

/**
 * 直连 POST（不经环境代理）。网关的 undici 全局 dispatcher 会读 HTTP(S)_PROXY；
 * 本机 127.0.0.1:1081 代理会把视觉模型请求回成 401，所以这条外呼必须绕开它。
 * 不用全局 fetch：它的代理是进程级设置，无法按请求关闭。
 */
function postJsonNoProxy(
  urlText: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<VisionHttpResult> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(urlText);
    } catch {
      reject(new Error("视觉模型地址不是合法 URL"));
      return;
    }
    const payload = Buffer.from(body, "utf8");
    const options = {
      method: "POST",
      headers: { ...headers, "content-length": String(payload.length) },
      timeout: timeoutMs,
    };
    const onResponse = (res: IncomingMessage): void => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (text.length < IOS_ACTION_MAX_RESPONSE_CHARS) text += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      res.on("error", reject);
    };
    const req = target.protocol === "http:" ? httpRequest(target, options, onResponse) : httpsRequest(target, options, onResponse);
    req.on("timeout", () => {
      const timeout = new Error("视觉模型请求超时");
      timeout.name = "TimeoutError";
      req.destroy(timeout);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

async function visionHttpViaFetch(input: {
  fetchImpl: typeof fetch;
  url: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<VisionHttpResult> {
  const resp = await input.fetchImpl(input.url, {
    method: "POST",
    headers: input.headers,
    body: input.body,
    signal: AbortSignal.timeout(input.timeoutMs),
  });
  return { status: resp.status, text: await resp.text() };
}

function visionCallError(err: unknown, apiKey: string, timeoutMs: number): { ok: false; message: string } {
  const name = err instanceof Error ? err.name : "";
  if (name === "TimeoutError" || name === "AbortError") {
    return { ok: false, message: `视觉模型 ${Math.round(timeoutMs / 1000)} 秒没回（超时）` };
  }
  return { ok: false, message: `连视觉模型失败：${safeErrorMessage(err, [apiKey])}` };
}

async function callVisionModel(input: {
  fetchImpl?: typeof fetch;
  model: IosVisionModel;
  payload: Record<string, unknown>;
  timeoutMs: number;
}): Promise<VisionCallResult> {
  const url = `${input.model.baseUrl}/chat/completions`;
  const headers = visionRequestHeaders(input.model.apiKey);
  const body = JSON.stringify(input.payload);
  let res: VisionHttpResult;
  try {
    res =
      input.fetchImpl === undefined
        ? await postJsonNoProxy(url, headers, body, input.timeoutMs)
        : await visionHttpViaFetch({ fetchImpl: input.fetchImpl, url, headers, body, timeoutMs: input.timeoutMs });
  } catch (err) {
    return visionCallError(err, input.model.apiKey, input.timeoutMs);
  }
  if (res.status < 200 || res.status >= 300) {
    // 不回显上游正文：它可能把请求里的截图/密钥原样带回来。
    return { ok: false, message: `视觉模型回了 HTTP ${res.status}，没给出动作` };
  }
  try {
    return { ok: true, json: JSON.parse(res.text) as unknown };
  } catch {
    return { ok: false, message: "视觉模型的响应不是合法 JSON" };
  }
}

function iosActionEventPayload(
  request: IosActionPlanRequest,
  modelId: string,
  chars: number,
): Record<string, unknown> {
  return {
    model: modelId,
    chars,
    element_count: request.screen.elements.length,
    history_count: request.history.length,
    has_screenshot: request.screenshotBase64 !== undefined,
    via: "bridge",
    ...(request.endpointId === "" ? {} : { endpoint_id: request.endpointId }),
    ...(request.conversationId === "" ? {} : { conversation_id: request.conversationId }),
  };
}

async function planWithVisionModels(
  request: IosActionPlanRequest,
  models: readonly IosVisionModel[],
  deps: IosActionPlanDeps,
): Promise<IosActionPlanOutcome> {
  const totalTimeoutMs = deps.timeoutMs ?? IOS_ACTION_TIMEOUT_MS;
  const startedAt = Date.now();
  let lastMessage = "";
  for (const model of models) {
    const remainingMs = totalTimeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 500) {
      lastMessage = `视觉模型 ${Math.round(totalTimeoutMs / 1000)} 秒没回（超时）`;
      break;
    }
    const call = await callVisionModel({
      ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
      model,
      payload: buildIosVisionPayload(request, model.id),
      timeoutMs: remainingMs,
    });
    if (!call.ok) {
      lastMessage = call.message;
      continue;
    }
    const text = readVisionContent(call.json);
    if (text === "") {
      lastMessage = "视觉模型没回动作文本";
      continue;
    }
    return {
      status: 200,
      body: { ok: true, text, model: model.id },
      event: iosActionEventPayload(request, model.id, text.length),
    };
  }
  return failed(lastMessage === "" ? "视觉模型没回动作文本" : lastMessage);
}

/**
 * 处理一次 ios/action：校验 → 找视觉模型 → 调 chat/completions → 回动作行纯文本。
 * 永不抛；所有失败折成 { status, body }。
 */
export async function planIosAction(deps: IosActionPlanDeps): Promise<IosActionPlanOutcome> {
  const parsed = parseIosActionRequest(deps.body);
  if (!parsed.ok) {
    return { status: 400, body: { ok: false, error: parsed.error, message: parsed.message } };
  }
  const models = findIosVisionModels(deps.configPath, preferredVisionModelId(deps));
  if (models.length === 0) {
    return {
      status: 503,
      body: { ok: false, error: "model_unavailable", message: IOS_ACTION_MODEL_UNAVAILABLE_MESSAGE },
    };
  }
  return planWithVisionModels(parsed.request, models, deps);
}
