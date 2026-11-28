/** 离线验收用的内存执行器；不启动浏览器、不访问桌面或网络。 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathInsideWorkspace, type AdapterRequest, type AdapterResult, type ExecutionAdapter } from "./execution.ts";

export class FakeExecutionAdapter implements ExecutionAdapter {
  readonly name: string;
  readonly calls: AdapterRequest[] = [];
  private readonly handler: (request: AdapterRequest) => Promise<AdapterResult> | AdapterResult;

  constructor(
    name: string,
    handler: (request: AdapterRequest) => Promise<AdapterResult> | AdapterResult = (request) => ({
      ok: true,
      text: `${this.name}:${request.action} 已执行`,
      data: { action: request.action, args: request.args },
    }),
  ) {
    this.name = name;
    this.handler = handler;
  }

  async execute(request: AdapterRequest): Promise<AdapterResult> {
    this.calls.push(structuredClone(request));
    return this.handler(request);
  }

  get callCount(): number {
    return this.calls.length;
  }
}

export function createFakeHands(): {
  desktop: FakeExecutionAdapter;
  browser: FakeExecutionAdapter;
  calls: AdapterRequest[];
} {
  const calls: AdapterRequest[] = [];
  const desktop = new FakeExecutionAdapter("desktop", (request) => {
    calls.push(structuredClone(request));
    return { ok: true, text: `fake desktop ${request.action}`, data: { ...request.args } };
  });
  const browser = new FakeExecutionAdapter("logged_browser", (request) => {
    calls.push(structuredClone(request));
    return { ok: true, text: `fake browser ${request.action}`, data: { ...request.args } };
  });
  return { desktop, browser, calls };
}

/** 本地降级路径的文件执行器；仍然只在闸门放行后由 executor 调用。 */
export class LocalFileAdapter implements ExecutionAdapter {
  readonly name = "files";

  async execute(request: AdapterRequest): Promise<AdapterResult> {
    const raw = String(request.args.path ?? request.args.file_path ?? request.target ?? "");
    if (!raw) return { ok: false, text: "files 缺少 path", error: "missing_path" };
    const target = isAbsolute(raw) ? resolve(raw) : resolve(request.workspace ?? process.cwd(), raw);
    if (!pathInsideWorkspace(request.workspace, target)) {
      return { ok: false, text: "路径越出工作区", error: "outside_workspace" };
    }
    if (request.action === "read") {
      if (!existsSync(target)) return { ok: false, text: `文件不存在：${raw}`, error: "not_found" };
      const content = readFileSync(target, "utf8");
      return { ok: true, text: content, data: { path: target, content } };
    }
    if (request.action === "mkdir") {
      mkdirSync(target, { recursive: true });
      return { ok: true, text: `已建目录 ${target}`, data: { path: target } };
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, String(request.args.content ?? ""), "utf8");
    return { ok: true, text: `已写入 ${target}`, data: { path: target } };
  }
}
