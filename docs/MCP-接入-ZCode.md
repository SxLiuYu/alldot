# MCP 接入 ZCode

桥（8799）提供了标准 streamable-HTTP MCP 端点 `POST /mcp`。ZCode 0.18.3 原生支持 HTTP MCP server 配置，不需要本地转接脚本。本文档把这一点的实测结论、易踩坑位置和可复制配置固定下来。

## 可复制的配置片段

放到 `~/.zcode/cli/config.json` 的顶层 `mcp.servers` 下（**必须是 `mcp.servers`，不是顶层 `mcpServers`**——见下文）：

```json
{
  "mcp": {
    "servers": {
      "charlie": {
        "type": "http",
        "url": "http://127.0.0.1:8799/mcp",
        "headers": {
          "Authorization": "Bearer <把 ~/.allbot/dot/bridge-token 的内容原样粘贴在这里>"
        }
      }
    }
  }
}
```

这个形状 ZCode 0.18.3 能通过校验。两种等价 headers 写法都可：上面用 `{name: value}` 对象（user config schema 是 `mcp.servers.<name>` 的 passthrough，`xio` 不拦），也可以写成 `[{name, value}]` 数组（运行时 `Jhe` union 的 http 分支严格形状）。上面片段在 `build/dot-core/src/agents/zcode/runner.ts` 的 `buildZCodeRunConfig` 里已用同形状 `headers: Record<string,string>` 实测跑通。

## 五个硬事实（本轮复跑确认）

1. **配置必须放 `mcp.servers` 下，不能放顶层 `mcpServers`。** 写顶层会被 ZCode 静默丢弃——本轮实测：顶层写后 ZCode 的 `serverNames` 列表只有原有的 7 个（没有 charlie）；改成 `mcp.servers` 后变成 8 个，charlie 在里面。`zcode.cjs` 里 `McpServers:"mcp.servers"` 就是这条规则的常量名，`normalizeMcpServersShape` 只从 `mcp.servers` 取值，不回退读顶层。

2. **headers 里的 token 就是 `~/.allbot/dot/bridge-token` 的内容，`Authorization: Bearer` 前缀自己加。** 桥同时认 `Authorization` 和 `x-dot-bridge-token` 两个头，任选其一都行。**泄露这个 token 等于交出桥的控制权**——桥没有二次鉴权，持有 token 就能读账本、派任务、查状态。

3. **`type: "http"` 必须写。** 不写时 ZCode 按 stdio 处理（找不到可执行文件，直接 fail）。`url` 必须以 `/mcp` 结尾，桥的路由只挂在这个路径下；根路径返回的是状态页 HTML，不是 MCP 协议。

4. **ZCode 的 `plan` / `build` / `guarded` 模式会把 MCP 调用当成「未声明工具」拦掉；只有 `yolo` / `auto` 模式能拿到真数据。** 本轮实测：plan 和 build 都被 ZCode 自己的权限闸门拒绝；yolo 模式下 `brain_task` / `brain_status` 正常返回账本里的真实任务。如果只是自己接 ZCode 用，先在 ZCode 设置里把权限模式调到 yolo。

5. **桥默认只监听 127.0.0.1。** 要跨机器接入时桥必须 `--host 0.0.0.0` 启动，同时在防火墙加规则只放行 `8799/tcp` 且对端是 ZCode 所在 IP——token 本身能当鉴权，但还是两层都加更稳。

## 排查清单（按顺序跑）

- 桥活着吗：`curl -s http://127.0.0.1:8799/health`，看 `ok:true`。token 没配会回 503。
- MCP 端点通吗：`curl -s http://127.0.0.1:8799/mcp -H "Authorization: Bearer $(cat ~/.allbot/dot/bridge-token)" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'`。预期 `result.serverInfo.name` 是 charlie 桥。
- ZCode 有没有读到配置：进 ZCode 后看 MCP servers 列表，charlie 应该出现在那里、状态 connected。没有出现就回去查第 1 条（是不是写错成顶层 `mcpServers` 了）。
- ZCode 调工具被拒：看 ZCode 的 permission mode，是不是在 plan/build/guarded 上。调到 yolo 或 auto 再试。
- headers 形状被 ZCode 拒：把 `{Authorization: "..."}` 改成 `[{name:"Authorization", value:"..."}]` 数组形状再试。两者本轮都通过，但某些版本对 passthrough 有更严格的 lint 会给 warning（warning 不会拦，但看起来不舒服）。

## 与现有代码的对应

| 位置 | 内容 |
|---|---|
| `build/dot-core/src/agents/zcode/runner.ts:30` | `ZCodeRunConfig.mcp.servers` 的类型 `Record<string, { type:"http"; url; headers: Record<string,string> }>`，与文档片段同形状 |
| `build/dot-core/src/agents/zcode/runner.ts:40` | `buildZCodeRunConfig` 实际生成的配置：`mcp.servers.charlie = { type:"http", url, headers }` |
| `build/dot-core/src/bridge/server.ts` | `POST /mcp` 路由入口，五个工具 handler |
| `build/dot-bridge/index.mjs` | 桥入口，`--host` / `--port` / `--token-file` 参数定义 |
| `build/dot-bridge/README.md` | 桥的两个 token 头（`Authorization` / `x-dot-bridge-token`）与转发链路 |
