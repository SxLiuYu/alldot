#!/usr/bin/env node
/**
 * build/tools/skill-save.mjs —— 把一个已完成任务的结论沉淀成可复用技能（J5）。
 *
 * 从账本只读读取任务（必须 done）与它最后一条 worker_conclusion，
 * 写成 ~/.allbot/dot/skills-user/<slug>/SKILL.md（YAML frontmatter: name/description + 正文），
 * 然后重建技能索引（build/tools/skills-index.mjs），skillbook 工具就能按 user/<slug> 搜到。
 *
 * 用法：node build/tools/skill-save.mjs --task task_xxx [--name slug] [--title 标题]
 *        [--db <账本路径>] [--dir <用户技能目录>] [--force] [--dry-run] [--json]
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB = join(homedir(), ".allbot", "dot", "ledger", "dot.db");
const DEFAULT_USER_SKILLS_DIR = join(homedir(), ".allbot", "dot", "skills-user");

const USAGE =
  "用法：node build/tools/skill-save.mjs --task <任务id> [--name <英文slug>] [--title <标题>] " +
  "[--db <账本路径>] [--dir <用户技能目录>] [--force] [--dry-run] [--json]";

export function parseArgv(argv) {
  const out = {
    task: "",
    db: DEFAULT_DB,
    dir: DEFAULT_USER_SKILLS_DIR,
    name: "",
    title: "",
    force: false,
    dryRun: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--task" || arg === "-t") out.task = String(argv[++i] ?? "").trim();
    else if (arg.startsWith("--task=")) out.task = arg.slice(7).trim();
    else if (arg === "--db") out.db = String(argv[++i] ?? out.db);
    else if (arg.startsWith("--db=")) out.db = arg.slice(5);
    else if (arg === "--dir") out.dir = String(argv[++i] ?? out.dir);
    else if (arg.startsWith("--dir=")) out.dir = arg.slice(6);
    else if (arg === "--name") out.name = String(argv[++i] ?? "").trim();
    else if (arg.startsWith("--name=")) out.name = arg.slice(7).trim();
    else if (arg === "--title") out.title = String(argv[++i] ?? "").trim();
    else if (arg.startsWith("--title=")) out.title = arg.slice(8).trim();
    else if (arg === "--force") out.force = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

export function slugifySkillName(raw, fallback) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s !== "" ? s : fallback;
}

function oneLine(text, max) {
  return String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** 生成技能 Markdown：frontmatter 只放 name/description（skills-index 只认这两个），正文带来源与适用场景。 */
export function buildSkillMarkdown(input) {
  const slug = input.slug;
  const intent = oneLine(input.intent, 120);
  const conclusion = String(input.conclusion ?? "").trim();
  const resultBrief = oneLine(conclusion, 160);
  const description = oneLine(resultBrief === "" ? intent : `${intent}：${resultBrief}`, 200).replace(/"/g, "'");
  const bodyConclusion = conclusion === "" ? "（任务没有留下文字结论，只沉淀了意图。）" : conclusion.slice(0, 6000);
  const title = oneLine(input.title ?? intent, 80) || slug;
  const created = String(input.createdAt ?? "").slice(0, 10) || "未知日期";
  const saved = String(input.savedAt ?? "").slice(0, 10) || "";
  return [
    "---",
    `name: ${slug}`,
    `description: "${description}"`,
    "---",
    "",
    `# ${title}`,
    "",
    `来源：已完成任务 ${input.taskId}（${created}）${saved === "" ? "" : `；沉淀于 ${saved}`}。`,
    `适用：${intent}`,
    "",
    "## 做法与结论",
    "",
    bodyConclusion,
    "",
  ].join("\n");
}

/** 从账本读任务 + 最后一条 worker_conclusion；任务不存在/没完成/没结论都直接抛。 */
export function readTaskForSkill(dbPath, taskId) {
  if (!existsSync(dbPath)) throw new Error(`账本不存在：${dbPath}`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const task = db
      .prepare("SELECT id, intent, state, state_reason, created_at FROM tasks WHERE id = ?")
      .get(taskId);
    if (task === undefined) throw new Error(`账本里没有任务 ${taskId}`);
    if (String(task.state ?? "") !== "done") {
      const reason = task.state_reason ? `（${String(task.state_reason).slice(0, 80)}）` : "";
      throw new Error(`任务 ${taskId} 状态是 ${String(task.state ?? "?")}${reason}，只沉淀已完成（done）的任务`);
    }
    const ev = db
      .prepare("SELECT payload_json, ts FROM events WHERE task_id = ? AND type = 'worker_conclusion' ORDER BY seq DESC LIMIT 1")
      .get(taskId);
    let conclusion = "";
    let concludedAt = String(task.created_at ?? "");
    if (ev !== undefined) {
      try {
        const payload = JSON.parse(String(ev.payload_json ?? "{}"));
        if (typeof payload.text === "string") conclusion = payload.text;
      } catch {
        /* 坏 payload 当没结论 */
      }
      if (typeof ev.ts === "string" && ev.ts !== "") concludedAt = ev.ts;
    }
    return {
      taskId: String(task.id),
      intent: String(task.intent ?? ""),
      conclusion,
      createdAt: String(task.created_at ?? ""),
      concludedAt,
    };
  } finally {
    try {
      db.close();
    } catch {
      /* 关不上不影响结果 */
    }
  }
}

/** 落盘一条技能（不重建索引）。返回 { slug, path, markdown }；重名默认拒绝，force=true 覆盖。 */
export function saveSkillFromTask(input) {
  const record = readTaskForSkill(input.dbPath, input.taskId);
  const fallback = `task-${input.taskId.replace(/^task_/, "").slice(0, 8).toLowerCase() || "saved"}`;
  const slug = slugifySkillName(input.name, fallback);
  const dir = join(input.userSkillsDir, slug);
  const path = join(dir, "SKILL.md");
  if (existsSync(path) && input.force !== true) {
    throw new Error(`技能 ${slug} 已存在（${path}）；换 --name 或加 --force`);
  }
  const markdown = buildSkillMarkdown({
    taskId: record.taskId,
    intent: record.intent,
    conclusion: record.conclusion,
    createdAt: record.createdAt,
    slug,
    title: input.title ?? "",
    savedAt: (input.now ?? new Date()).toISOString(),
  });
  if (input.dryRun !== true) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, markdown, "utf8");
  }
  return { slug, path, markdown };
}

function rebuildSkillsIndex(userSkillsDir) {
  const r = spawnSync(process.execPath, [join(SCRIPT_DIR, "skills-index.mjs")], {
    encoding: "utf8",
    env: { ...process.env, DOT_USER_SKILLS_DIR: userSkillsDir },
  });
  if (r.status !== 0) {
    throw new Error(`索引重建失败：${String(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
  }
  return String(r.stdout ?? "").trim();
}

export function main(argv = process.argv.slice(2), io = console) {
  let opts;
  try {
    opts = parseArgv(argv);
  } catch (err) {
    io.error(`参数错误：${err.message}`);
    io.error(USAGE);
    return 2;
  }
  if (opts.help) {
    io.log(USAGE);
    return 0;
  }
  if (opts.task === "") {
    io.error("缺少 --task（要沉淀的已完成任务 id）");
    io.error(USAGE);
    return 2;
  }
  let res;
  try {
    res = saveSkillFromTask({
      dbPath: opts.db,
      taskId: opts.task,
      name: opts.name,
      title: opts.title,
      userSkillsDir: opts.dir,
      force: opts.force,
      dryRun: opts.dryRun,
    });
    if (opts.dryRun !== true) res.indexOutput = rebuildSkillsIndex(opts.dir);
  } catch (err) {
    io.error(`沉淀技能失败：${err.message}`);
    return 1;
  }
  if (opts.json) {
    io.log(JSON.stringify({ ok: true, dry_run: opts.dryRun, ...res }, null, 2));
  } else {
    io.log(
      `${opts.dryRun ? "预览（未写入）" : "已沉淀技能"} ${res.slug} → ${res.path}` +
        (opts.dryRun ? "" : "（索引已重建，skillbook search 可搜到）"),
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
