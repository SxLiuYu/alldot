/**
 * src/reply/weather.ts —— 直答通道的天气只读工具 query_weather。
 *
 * 数据源：wttr.in 的 JSON 接口（https://wttr.in/<城市>?format=j1&lang=zh），免 key、国内可达、
 * 一次请求同时给当前天气和 1–3 天预报；中文城市名/区县名可直接解析（如 北京、朝阳区）。
 * 只读契约：
 *   - 只发 GET；不登录、不带 cookie、不提交表单；
 *   - 总超时（默认 10s，实测直连 1.2–7s）、输出字符上限 300 字（适合语音念）；
 *   - run 永不抛：失败一律折成 `天气查询失败：…`（匹配 isToolFailureText），查不到如实说。
 */

import type { ReplyToolRunner } from "./index.ts";

export const WEATHER_QUERY_TOOL_NAME = "query_weather";
export const WEATHER_READONLY_ACTIONS = ["current"] as const;
export const WEATHER_MAX_CITY_CHARS = 40;
export const WEATHER_MAX_OUTPUT_CHARS = 300;
export const WEATHER_DEFAULT_TIMEOUT_MS = 10_000;
export const WEATHER_MAX_DAYS = 3;

const WEATHER_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: WEATHER_QUERY_TOOL_NAME,
    description:
      "只读天气查询：查中文城市的当前天气（温度、体感、天气现象、湿度、风）和 1–3 天预报；" +
      "city 传中文城市名（如北京、上海），days 可选 1–3 天预报；查不到如实说。",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string" },
        days: { type: "number" },
      },
      required: ["city"],
    },
  },
};

export interface WeatherQueryOptions {
  /** 注入 fetch（测试用；生产用全局 fetch）。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxOutputChars?: number;
}

function failure(detail: string): string {
  const clean = detail.replace(/\s+/g, " ").trim().slice(0, 120);
  return clean === "" ? "天气查询失败：查不到。" : `天气查询失败：${clean}${clean.endsWith("。") ? "" : "。"}`;
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** wttr.in 用 WWO 天气代码；lang=zh 经常仍返回英文，这里按代码翻成中文。 */
const WWO_ZH: Readonly<Record<string, string>> = {
  "113": "晴",
  "116": "多云",
  "119": "阴",
  "122": "阴",
  "143": "薄雾",
  "149": "烟霾",
  "176": "局部有雨",
  "179": "局部有雪",
  "182": "局部雨夹雪",
  "185": "局部冻毛毛雨",
  "200": "雷暴",
  "227": "吹雪",
  "230": "暴风雪",
  "248": "雾",
  "260": "冻雾",
  "263": "零星毛毛雨",
  "266": "毛毛雨",
  "281": "冻毛毛雨",
  "284": "强冻毛毛雨",
  "293": "零星小雨",
  "296": "小雨",
  "299": "间歇中雨",
  "302": "中雨",
  "305": "间歇大雨",
  "308": "大雨",
  "311": "冻毛毛雨",
  "314": "冻雨",
  "317": "雨夹雪",
  "320": "雨夹雪",
  "323": "零星小雪",
  "326": "小雪",
  "329": "间歇中雪",
  "332": "中雪",
  "335": "间歇大雪",
  "338": "大雪",
  "350": "冰粒",
  "353": "小阵雨",
  "356": "中阵雨",
  "359": "大阵雨",
  "362": "小阵雨夹雪",
  "365": "中阵雨夹雪",
  "368": "小阵雪",
  "371": "中阵雪",
  "374": "小冰粒",
  "377": "中冰粒",
  "386": "局部雷雨",
  "389": "雷阵雨",
  "392": "局部雷雪",
  "395": "雷雪",
};

const WIND_DIR_ZH: Readonly<Record<string, string>> = {
  N: "北风",
  NNE: "北偏东风",
  NE: "东北风",
  ENE: "东偏北风",
  E: "东风",
  ESE: "东偏南风",
  SE: "东南风",
  SSE: "南偏东风",
  S: "南风",
  SSW: "南偏西风",
  SW: "西南风",
  WSW: "西偏南风",
  W: "西风",
  WNW: "西偏北风",
  NW: "西北风",
  NNW: "北偏西风",
};

const CJK_RE = /[\u4e00-\u9fa5]/;

interface WttrCondition {
  temp_C?: string;
  FeelsLikeC?: string;
  humidity?: string;
  winddir16Point?: string;
  windspeedKmph?: string;
  weatherCode?: string;
  observation_time?: string;
  lang_zh?: Array<{ value?: string }>;
  weatherDesc?: Array<{ value?: string }>;
}

interface WttrDay {
  date?: string;
  maxtempC?: string;
  mintempC?: string;
  hourly?: Array<{ time?: string; weatherCode?: string; lang_zh?: Array<{ value?: string }>; weatherDesc?: Array<{ value?: string }> }>;
}

interface WttrPayload {
  current_condition?: WttrCondition[];
  weather?: WttrDay[];
}

function pickText(parts: Array<{ value?: string } | undefined>, code: string | undefined): string {
  const raw = (parts[0]?.value ?? "").trim();
  if (raw !== "" && CJK_RE.test(raw)) return raw;
  if (code !== undefined && WWO_ZH[code] !== undefined) return WWO_ZH[code]!;
  return raw === "" ? "天气未知" : raw;
}

function tempText(v: string | undefined): string {
  const n = Number(v);
  if (v === undefined || v.trim() === "" || !Number.isFinite(n)) return "未知";
  return `${Math.round(n)}度`;
}

/** "08:13 AM" → "08:13"；认不出就原样返回。 */
function clockText(raw: string | undefined): string {
  if (raw === undefined) return "";
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(raw.trim());
  if (m === null) return raw.trim();
  let h = Number(m[1]);
  const mer = (m[3] ?? "").toUpperCase();
  if (mer === "PM" && h < 12) h += 12;
  if (mer === "AM" && h === 12) h = 0;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

function dayLabel(offset: number): string {
  if (offset === 0) return "今天";
  if (offset === 1) return "明天";
  if (offset === 2) return "后天";
  return `${offset + 1}天后`;
}

function summarize(city: string, payload: WttrPayload, days: number, maxChars: number): string {
  const cur = payload.current_condition?.[0];
  if (cur === undefined) return failure("返回里没有当前天气");
  const code = typeof cur.weatherCode === "string" ? cur.weatherCode : undefined;
  const desc = pickText(cur.lang_zh ?? cur.weatherDesc ?? [], code);
  const dir = WIND_DIR_ZH[(cur.winddir16Point ?? "").trim().toUpperCase()] ?? "风";
  const speed = cur.windspeedKmph === undefined || cur.windspeedKmph === "" ? "" : `${cur.windspeedKmph}公里/时`;
  const parts: string[] = [`${city}现在${desc}，${tempText(cur.temp_C)}，体感${tempText(cur.FeelsLikeC)}`];
  if (cur.humidity !== undefined && cur.humidity !== "") parts.push(`湿度${cur.humidity}%`);
  parts.push(`${dir}${speed}`);
  const clock = clockText(cur.observation_time);
  let text = `${parts.join("，")}${clock === "" ? "" : `（观测 ${clock}）`}。`;

  const forecast = (payload.weather ?? []).slice(0, Math.min(WEATHER_MAX_DAYS, Math.max(0, days)));
  if (forecast.length > 0) {
    const lines = forecast.map((d, i) => {
      const hourly = d.hourly ?? [];
      const noon = hourly.find((h) => h.time === "1200") ?? hourly[Math.floor(hourly.length / 2)];
      const dcode = noon?.weatherCode;
      const ddesc = pickText(noon?.lang_zh ?? noon?.weatherDesc ?? [], dcode);
      return `${dayLabel(i)}${ddesc}，${tempText(d.mintempC)}到${tempText(d.maxtempC)}`;
    });
    text += `${lines.join("；")}。`;
  }
  return cap(text, maxChars);
}

/** 城市名清洗：去空白，只放行中文/字母/数字/间隔号/连字符；去尾部「市」。 */
function normalizeCity(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let city = raw.replace(/\s+/g, "").trim().slice(0, WEATHER_MAX_CITY_CHARS);
  if (city === "") return "";
  if (!/^[\u4e00-\u9fa5A-Za-z0-9·\-]+$/.test(city)) return "";
  if (city.length > 2 && city.endsWith("市")) city = city.slice(0, -1);
  return city;
}

/** 区县名解析失败时，去掉尾部「区/县/新区」再试一次（如「朝阳区」→「朝阳」）。 */
function strippedCity(city: string): string {
  for (const suffix of ["新区", "区", "县"]) {
    if (city.endsWith(suffix) && city.length - suffix.length >= 2) return city.slice(0, -suffix.length);
  }
  return "";
}

export function createWeatherQueryToolRunner(opts: WeatherQueryOptions = {}): ReplyToolRunner {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? WEATHER_DEFAULT_TIMEOUT_MS;
  const maxOutputChars = Math.min(WEATHER_MAX_OUTPUT_CHARS, Math.max(40, opts.maxOutputChars ?? WEATHER_MAX_OUTPUT_CHARS));

  const request = async (city: string): Promise<Response> =>
    fetchImpl(`https://wttr.in/${encodeURIComponent(city)}?format=j1&lang=zh`, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) alldot-readonly",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.5",
        accept: "application/json;q=0.9,*/*;q=0.5",
      },
    });

  const query = async (city: string, days: number): Promise<string> => {
    const attempts = [city];
    const stripped = strippedCity(city);
    if (stripped !== "") attempts.push(stripped);
    let lastReason = "没查到这个城市";
    for (const name of attempts) {
      const resp = await request(name);
      if (resp.status === 404 || resp.status === 500) {
        lastReason = `没查到这个城市：${city}`;
        continue;
      }
      if (!resp.ok) return failure(`天气接口返回 HTTP ${resp.status}`);
      const body = await resp.text();
      let payload: WttrPayload;
      try {
        payload = JSON.parse(body) as WttrPayload;
      } catch {
        return failure("天气接口返回的不是 JSON");
      }
      if (payload.current_condition === undefined || payload.current_condition.length === 0) {
        lastReason = `没查到这个城市：${city}`;
        continue;
      }
      return summarize(name, payload, days, maxOutputChars);
    }
    return failure(lastReason);
  };

  return {
    tools: [WEATHER_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== WEATHER_QUERY_TOOL_NAME) return failure(`没有这个工具：${name}`);
      try {
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          return failure("参数不是合法 JSON");
        }
        const city = normalizeCity(args["city"]);
        if (city === "") return failure("缺少或不合法的城市名 city（要中文城市名，如北京）");
        const daysRaw = args["days"];
        const days =
          typeof daysRaw === "number" && Number.isFinite(daysRaw)
            ? Math.min(WEATHER_MAX_DAYS, Math.max(0, Math.floor(daysRaw)))
            : 0;
        return await query(city, days);
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
