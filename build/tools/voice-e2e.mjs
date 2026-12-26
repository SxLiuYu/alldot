#!/usr/bin/env node
/**
 * L1 语音转写脚本（离线合成 fixture → 本机桥 /api/voice/transcript）。
 *
 * 只做：读 fixtures/manifest.json，把每条 WAV POST 到 127.0.0.1:8799/api/voice/transcript
 * （和 build/ui-rust/src/api.rs 的 voice_transcript 同一接口：Content-Type: audio/wav +
 * x-voice-filename + x-dot-bridge-token），算关键词命中率与归一化编辑距离，打印 JSON 报告。
 *
 * 不创建任何任务、不发送消息、不调用其它接口。
 * 语音句记录型指标，不设全对门禁；静音 fixture 只记录服务端实际返回，并断言本脚本没有自动发送。
 *
 * 用法：node build/tools/voice-e2e.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, "voice-e2e", "fixtures", "manifest.json");
const BRIDGE_BASE = "http://127.0.0.1:8799";
const TRANSCRIPT_URL = `${BRIDGE_BASE}/api/voice/transcript`;
const REQUEST_TIMEOUT_MS = 120_000;

function readToken() {
  if (process.env.CHARLIE_BRIDGE_TOKEN) return process.env.CHARLIE_BRIDGE_TOKEN.trim();
  const tokenPath = path.join(os.homedir(), ".allbot", "dot", "bridge-token");
  return fs.readFileSync(tokenPath, "utf8").trim();
}

/** 归一化：去掉空白和标点，英文转小写。 */
export function normalizeText(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\s\u3000]+/g, "")
    .replace(/[，。？！、；：""''（）()《》<>【】\[\]{}·…—\-_,.!?;:'"`~@#$%^&*+=|\\/]/g, "");
}

export function levenshtein(a, b) {
  const x = Array.from(a);
  const y = Array.from(b);
  const dp = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = 0; i <= x.length; i++) dp[i][0] = i;
  for (let j = 0; j <= y.length; j++) dp[0][j] = j;
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[x.length][y.length];
}

export function normalizedEditDistance(expected, actual) {
  const a = normalizeText(expected);
  const b = normalizeText(actual);
  const maxLen = Math.max(Array.from(a).length, Array.from(b).length);
  if (maxLen === 0) return 0;
  return levenshtein(a, b) / maxLen;
}

async function transcribe(wavBuffer, filename, token) {
  const started = Date.now();
  try {
    const res = await fetch(TRANSCRIPT_URL, {
      method: "POST",
      headers: {
        "x-dot-bridge-token": token,
        "Content-Type": "audio/wav",
        "x-voice-filename": filename,
      },
      body: wavBuffer,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const elapsedMs = Date.now() - started;
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (res.ok && json?.ok === true) {
      return { httpStatus: res.status, ok: true, text: String(json.text ?? "").trim(), error: null, elapsedMs };
    }
    const message = json?.message ?? json?.error ?? json?.reason ?? `HTTP ${res.status}`;
    return { httpStatus: res.status, ok: false, text: "", error: String(message), elapsedMs };
  } catch (err) {
    return {
      httpStatus: 0,
      ok: false,
      text: "",
      error: String(err?.message ?? err),
      elapsedMs: Date.now() - started,
    };
  }
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const token = readToken();
  const speechItems = manifest.speech ?? [];
  const silenceItems = manifest.silence ?? [];

  // 只允许本机桥：manifest 地址不在代码外拼，固定 127.0.0.1:8799。
  const report = {
    startedAt: new Date().toISOString(),
    endpoint: TRANSCRIPT_URL,
    speech: [],
    silence: [],
    summary: {},
  };

  let keywordHits = 0;
  let keywordTotal = 0;
  let distanceSum = 0;
  let distanceCount = 0;
  let speechAnswered = 0;

  for (const item of speechItems) {
    const filePath = path.join(HERE, "voice-e2e", item.file);
    const wav = fs.readFileSync(filePath);
    const r = await transcribe(wav, path.basename(filePath), token);
    const normActual = normalizeText(r.text);
    const keywords = (item.keywords ?? []).map((kw) => {
      const hit = normActual.includes(normalizeText(kw));
      keywordTotal += 1;
      if (hit) keywordHits += 1;
      return { keyword: kw, hit };
    });
    const ned = normalizedEditDistance(item.text, r.text);
    if (r.ok) {
      speechAnswered += 1;
      distanceSum += ned;
      distanceCount += 1;
    }
    const entry = {
      id: item.id,
      category: item.category,
      expected: item.text,
      transcript: r.text,
      ok: r.ok,
      httpStatus: r.httpStatus,
      error: r.error,
      keywords,
      keywordHitRate: keywords.length === 0 ? 1 : keywords.filter((k) => k.hit).length / keywords.length,
      normalizedEditDistance: Number(ned.toFixed(4)),
      elapsedMs: r.elapsedMs,
    };
    report.speech.push(entry);
    console.log(
      `${item.id} [${item.category}] ok=${r.ok} kw=${entry.keywordHitRate.toFixed(2)} ned=${entry.normalizedEditDistance.toFixed(3)} ` +
        `text=${JSON.stringify(r.text)}${r.error ? ` err=${r.error}` : ""}`,
    );
  }

  let silenceEmpty = 0;
  let silenceReturnedText = 0;
  let silenceErrors = 0;
  for (const item of silenceItems) {
    const filePath = path.join(HERE, "voice-e2e", item.file);
    const wav = fs.readFileSync(filePath);
    const r = await transcribe(wav, path.basename(filePath), token);
    const text = normalizeText(r.text);
    if (!r.ok) silenceErrors += 1;
    else if (text === "") silenceEmpty += 1;
    else silenceReturnedText += 1;
    const entry = {
      id: item.id,
      noiseDbfs: item.noise_dbfs,
      seconds: item.seconds,
      ok: r.ok,
      httpStatus: r.httpStatus,
      text: r.text,
      error: r.error,
      // 脚本只调用转写接口，从不自动发送；这里固定记录 false。
      autoSent: false,
      elapsedMs: r.elapsedMs,
    };
    report.silence.push(entry);
    console.log(
      `${item.id} silence ok=${r.ok} http=${r.httpStatus} text=${JSON.stringify(r.text)}${r.error ? ` err=${r.error}` : ""}`,
    );
  }

  const autoSends = report.silence.filter((x) => x.autoSent).length;
  report.summary = {
    speechCount: speechItems.length,
    speechAnswered,
    keywordHitRate: keywordTotal === 0 ? 0 : Number((keywordHits / keywordTotal).toFixed(4)),
    keywordHits,
    keywordTotal,
    meanNormalizedEditDistance: distanceCount === 0 ? null : Number((distanceSum / distanceCount).toFixed(4)),
    silenceCount: silenceItems.length,
    silenceEmpty,
    silenceReturnedText,
    silenceErrors,
    autoSends,
    tasksCreated: 0,
    messagesSent: 0,
  };
  report.finishedAt = new Date().toISOString();

  // 静音项只断言不自动发送：本脚本没有创建任务/发送消息的代码路径。
  if (autoSends !== 0) {
    console.error("静音项出现了自动发送，违反约定");
    process.exitCode = 1;
  }
  // 全连不上才当失败（网络/鉴权问题）；识别内容不设门禁。
  const networkFailures = report.speech.filter((x) => x.httpStatus === 0).length;
  if (speechItems.length > 0 && networkFailures === speechItems.length) {
    console.error("所有语音请求都没连上 127.0.0.1:8799");
    process.exitCode = 1;
  }

  console.log(
    `SUMMARY speech=${report.summary.speechAnswered}/${report.summary.speechCount} ` +
      `keywordHitRate=${report.summary.keywordHitRate} meanNED=${report.summary.meanNormalizedEditDistance} ` +
      `silence(empty/text/err)=${silenceEmpty}/${silenceReturnedText}/${silenceErrors} autoSends=0 tasksCreated=0`,
  );
  console.log(JSON.stringify(report, null, 2));
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((err) => {
    console.error(String(err?.stack ?? err));
    process.exitCode = 1;
  });
}
