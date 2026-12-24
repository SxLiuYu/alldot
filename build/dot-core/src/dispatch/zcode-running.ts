/**
 * dispatch/zcode-running.ts —— 只读 ZCode 本机索引里正在 running 任务的工作区。
 *
 * 用途：Charlie 派写任务时提示「该工作区有 ZCode 任务正在跑」（只读标黄，不拦任务、不抢 ZCode 的锁）。
 * 只读 `~/.zcode/v2/tasks-index.sqlite`（可被 ZCODE_TASKS_INDEX 覆盖）；文件不在、打不开、
 * 结构变了都返回空数组，绝不影响派发。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

function normalizeWorkspace(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/g, "").toLowerCase();
}

/** ZCode 索引里 running 任务的工作区（规范化：小写、正斜杠、去尾斜杠）。 */
export function zcodeRunningWorkspaces(env: NodeJS.ProcessEnv = process.env): string[] {
  const file = env.ZCODE_TASKS_INDEX && env.ZCODE_TASKS_INDEX.trim() !== ""
    ? env.ZCODE_TASKS_INDEX.trim()
    : join(homedir(), ".zcode", "v2", "tasks-index.sqlite");
  if (!existsSync(file)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 2000 });
    const rows = db
      .prepare(
        "SELECT DISTINCT workspace_path FROM tasks WHERE task_status = 'running' AND workspace_path IS NOT NULL AND workspace_path <> ''",
      )
      .all() as Array<{ workspace_path?: unknown }>;
    const out: string[] = [];
    for (const row of rows) {
      if (typeof row.workspace_path === "string" && row.workspace_path.trim() !== "") {
        out.push(normalizeWorkspace(row.workspace_path));
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // 关不上不影响派发
    }
  }
}
