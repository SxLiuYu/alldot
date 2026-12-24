/**
 * src/personalize/index.ts —— Agent 个性化（名字/头像/风格自定义）。
 *
 * 2026-11-26：对标 Muse 的 agent personalization。用户可以给 agent 起名字、
 * 设头像、选说话风格，这些配置会注入系统提示词影响回复方式。
 *
 * 设计：
 * - AgentProfile: 名字、头像 emoji、说话风格、语气、语言偏好、额外指令
 * - 存 ~/.allbot/dot/profile.json
 * - buildSystemPrompt() 生成注入用的个性化片段
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";

// ── 类型 ──────────────────────────────────────────────────────────────────────

export type AgentStyle = "friendly" | "professional" | "concise" | "humorous" | "technical";

export interface AgentProfile {
  /** Agent 名字。 */
  name: string;
  /** 头像（emoji 或 URL）。 */
  avatar: string;
  /** 说话风格。 */
  style: AgentStyle;
  /** 语言偏好。 */
  language: "zh-CN" | "en-US" | "auto";
  /** 额外自定义指令（自由文本）。 */
  customInstructions: string;
  /** 语气强度（1=温和，5=直接）。 */
  toneIntensity: number;
  /** 创建时间。 */
  created_at: string;
  /** 更新时间。 */
  updated_at: string;
}

export const DEFAULT_PROFILE: AgentProfile = {
  name: "Charlie",
  avatar: "🤖",
  style: "friendly",
  language: "zh-CN",
  customInstructions: "",
  toneIntensity: 3,
  created_at: "",
  updated_at: "",
};

const STYLE_PROMPTS: Record<AgentStyle, string> = {
  friendly: "用友好亲切的语气回复，像朋友聊天一样自然。",
  professional: "用专业严谨的语气回复，注重准确性和条理性。",
  concise: "用简洁精炼的语言回复，直击要点，不废话。",
  humorous: "适当加入幽默元素，让对话轻松有趣，但不牺牲准确性。",
  technical: "用技术风格回复，可以使用专业术语，注重细节和代码。",
};

const LANGUAGES: ReadonlyArray<AgentProfile["language"]> = ["zh-CN", "en-US", "auto"];

/**
 * 把磁盘上读到的任意 JSON 收成合法 profile（CODE-04）：
 * 非对象 → 全默认；字段类型/取值不对 → 该字段回落默认。这样 personalizeLines 永不因坏配置抛。
 */
export function sanitizeProfile(raw: unknown): AgentProfile {
  const out: AgentProfile = { ...DEFAULT_PROFILE };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  if (typeof obj["name"] === "string" && obj["name"].trim() !== "") out.name = obj["name"].trim();
  if (typeof obj["avatar"] === "string" && obj["avatar"].trim() !== "") out.avatar = obj["avatar"];
  if (typeof obj["style"] === "string" && Object.prototype.hasOwnProperty.call(STYLE_PROMPTS, obj["style"])) {
    out.style = obj["style"] as AgentStyle;
  }
  if (typeof obj["language"] === "string" && (LANGUAGES as readonly string[]).includes(obj["language"])) {
    out.language = obj["language"] as AgentProfile["language"];
  }
  if (typeof obj["customInstructions"] === "string") out.customInstructions = obj["customInstructions"];
  if (typeof obj["toneIntensity"] === "number" && Number.isFinite(obj["toneIntensity"])) {
    out.toneIntensity = Math.min(5, Math.max(1, Math.round(obj["toneIntensity"])));
  }
  if (typeof obj["created_at"] === "string") out.created_at = obj["created_at"];
  if (typeof obj["updated_at"] === "string") out.updated_at = obj["updated_at"];
  return out;
}

// ── 个性化管理 ────────────────────────────────────────────────────────────────

export class PersonalizeStore {
  private readonly filePath: string;
  private profile: AgentProfile;

  constructor(path?: string) {
    this.filePath = path ?? join(homedir(), ".allbot", "dot", "profile.json");
    this.profile = { ...DEFAULT_PROFILE };
    this.load();
  }

  /** profile.json 的实际路径（GET /profile 回给用户看；只读）。 */
  get path(): string {
    return this.filePath;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      // CODE-04：手工写坏/旧版本留下的 profile 不能让后续 personalizeLines 抛
      // （例如 customInstructions:null 会在 .trim() 处 TypeError）。逐字段校验，坏的回落默认。
      this.profile = sanitizeProfile(parsed);
    } catch { /* 坏文件用默认 */ }
  }

  save(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.profile.updated_at = new Date().toISOString();
    writeFileSync(this.filePath, JSON.stringify(this.profile, null, 2), "utf8");
  }

  /** 获取当前 profile。 */
  get(): AgentProfile {
    return { ...this.profile };
  }

  /** 更新 profile（部分更新）。合并后仍逐字段校验，坏值回落默认（CODE-04）。 */
  update(patch: Partial<AgentProfile>): AgentProfile {
    this.profile = sanitizeProfile({
      ...this.profile,
      ...patch,
      updated_at: new Date().toISOString(),
    });
    this.save();
    return { ...this.profile };
  }

  /** 重置为默认。 */
  reset(): AgentProfile {
    this.profile = { ...DEFAULT_PROFILE, created_at: new Date().toISOString() };
    this.save();
    return { ...this.profile };
  }
}

// ── 生成系统提示词片段 ────────────────────────────────────────────────────────

/**
 * 最后固定的一句：风格要求不能改掉事实。直答/说人话两处注入 persona 时都用它兜底，
 * 工人路径（local-worker 的 buildPersonalizePrompt）也带上这一句（D8 明确的行为变化）。
 */
export const PERSONA_GUARD_LINE = "不要因为风格要求改掉数字、路径、编号和已定的口径";

/** persona 拆段：第一行是身份句，其余各行单独一个元素（r5-2：不能是字符串，否则按字符展开）。 */
export interface PersonaSegments {
  name: string;
  avatar: string;
  identity: string;
  rest: string[];
}

function personalizeLines(profile: AgentProfile): string[] {
  const parts: string[] = [];

  parts.push(`你是 ${profile.name}（${profile.avatar}）。`);
  parts.push(`说话风格：${STYLE_PROMPTS[profile.style]}`);

  if (profile.language === "zh-CN") {
    parts.push("用中文回复。");
  } else if (profile.language === "en-US") {
    parts.push("Reply in English.");
  }

  if (profile.toneIntensity <= 2) {
    parts.push("语气温和，避免过于直接的否定。");
  } else if (profile.toneIntensity >= 4) {
    parts.push("语气直接，有问题直说，不绕弯子。");
  }

  if (profile.customInstructions.trim()) {
    parts.push(`额外要求：${profile.customInstructions.trim()}`);
  }

  parts.push(PERSONA_GUARD_LINE);
  return parts;
}

export function buildPersonalizePrompt(profile: AgentProfile): string {
  const [identity, ...rest] = personalizeLines(profile);
  return [identity ?? "", ...rest].join("\n");
}

/**
 * 把 profile 拆成「身份句 + 其余各行」。reply 的身份行是「你是 dot 的大脑…」、
 * say 的是「你是 dot 的『说人话』改写器…」，两处都要把 profile 的名字合进自己的身份句，
 * 不能照抄 personalize 的「你是 X（Y）。」（否则提示词里会出现两句「你是」）。
 */
export function personaSegments(profile: AgentProfile): PersonaSegments {
  const [identity, ...rest] = personalizeLines(profile);
  return { name: profile.name, avatar: profile.avatar, identity: identity ?? "", rest };
}

// ── 全局单例 ──────────────────────────────────────────────────────────────────

let globalStore: PersonalizeStore | null = null;

export function getPersonalizeStore(path?: string): PersonalizeStore {
  if (globalStore === null) globalStore = new PersonalizeStore(path);
  return globalStore;
}
