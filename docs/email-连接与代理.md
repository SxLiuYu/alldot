# 邮箱连接、代理与卡住诊断

适用对象：`build/tools/email.py` 的 list/read。发送链路与审批链不在本文范围内。

## 代理

直连在登录之前超时或被拒时，程序会改走一次 HTTP CONNECT 代理；一次 helper 调用最多多一次构造，成功登录仍然只有一次。

- 默认值：`http://127.0.0.1:7890`，写在程序里，不写用户配置也能生效。
- 关闭：把代理配成 `false`。账号段的 `imap.proxy` 出现就用它，包括 `false`；否则用顶层 `imap_proxy`；都没有才用默认值。旧式顶层单账号配置的 `imap.proxy` 同样在账号层级。
- 只支持 `http://host[:port]` 的 HTTP CONNECT 隧道。不支持 `https://`、`socks5://`、代理认证、userinfo、query、fragment。端口缺省 80，显式端口必须在 1–65535。任何写错的形态都在触网前返回 `bad_config`，错误信息不回显 URL。
- 代理程序连不上、返回非 2xx、隧道里 TLS/欢迎行失败：不再重试，保留直连的错误码、步骤和原因，并在失败 JSON 里写 `proxy_attempted: true` 与 `last_connection_route: "proxy"`，message 追加「代理未能建立可用连接」。代理响应原文与 URL 不进输出。
- 走过代理时在 stderr 写一行 `{"info": "imap_connection_route", "route": "proxy"}`；成功 JSON 不加代理字段。
- `ssl: false` 的账号默认也走本机代理，明文 IMAP 凭据会经过代理进程。要避免这一点，给该账号显式配 `"proxy": false`。

## 预算口径

传了 `--budget-ms` 时才有总 Deadline。

- DNS（`getaddrinfo`）在预算之外。承诺从它返回后开始；解析器本身卡住时外层仍可能先杀进程。不要把它写成「全程不超过预算」。
- 每个地址的等待上限取 `min(配置 timeout, 路由剩余, 全局可用预算)`，每次尝试前重算；算出来不再大于零就不开始下一个地址。
- 代理开启时，直连路由只用 DNS 返回时可用预算的约 2/3（`PROXY_DIRECT_SHARE`），给代理留一次机会。直连恰好在 2/3 之后、全预算之前才能成功时会被主动放弃并转试代理；代理也不通就按直连的错误上报。这是有意取舍，不是回归缺陷。代理关闭时直连独占全部预算。
- 构造器内部（TLS 握手、欢迎行、CAPABILITY）在每次 I/O 前按当前剩余重设套接字超时，避免两段完整超时叠加。
- 慢速滴水不在保证内：服务器在超时前持续给少量字节时，单次 `readline`/`read` 仍可能拉长。本批只保证完全沉默等可超时场景。
- Windows 上连接被拒约 2 秒才在 `select` 的异常集合浮现。短预算下该地址会被按连接超时放弃；仍满足预算约束并触发代理，原因是「连接超时」而不是「连接中断」。
- 不传 `--budget-ms` 时直连仍按 `socket.create_connection` 的逐地址、每地址一个配置超时执行；但 qualifying 直连失败后同样会做一次代理尝试，整条代理路由共享一个配置超时，失败路径最多比原来多一个配置超时。

## 卡住诊断

失败 JSON 里可能出现的字段：

| 字段 | 出现条件 |
| --- | --- |
| `proxy_attempted` / `last_connection_route` | 仅 `_connect_imap` 的构造/登录失败；guard 争用、登录间隔保护、进连接前的预算预检、选文件夹/搜索/取信失败都不带 |
| `fetch_mode` | 本次已开始某次 FETCH 跟踪，取 `"batch"` 或 `"single"`；未走到取信或跟踪尚未开始时不带 |
| `fetch_issued` | 与 `fetch_mode` 同时出现；`false` 表示跟踪已开始但请求尚未交给 imaplib |
| `last_response_type` | 当前卡住的那次 FETCH 请求内，最后一个「响应起始行」的类型词；固定 allowlist 词、`OTHER` 或 `NONE`。literal 里的字节不参与识别 |
| `fetch_responses_seen` | 同一请求内已收到的未标记 FETCH 响应条数 |
| `retry_fallback_armed` | 只有尝试过武装逐封标记时才出现 `true`/`false`；未尝试不带 |
| `retried_with` / `previous_fetch_mode` | 任何阶段，只要本次 helper 消费了逐封标记 |
| `fetch_retry` | 消费标记后的成功输出，值固定为 `"single_after_batch"` |

诊断只含固定词、布尔值和整数。邮件主题、正文、头、附件名、用户名、密码、代理 URL、服务器响应原文都不进诊断，也不进 message。

## 整批卡住后的逐封重试

- 只有 list 的**多序号** FETCH、且 FETCH 已经发出、且失败是会话级故障时，才在临时目录写一次性标记。预算在发出前耗尽、单封请求、登录/选文件夹/搜索阶段失败都不写。
- 标记目录取环境变量 `CHARLIE_EMAIL_RETRY_STATE_DIR`，未设时用系统临时目录。文件名是规范化指纹的 SHA-256 前 32 位，内容只有版本、创建时间、过期时间、首次错误码、首次响应类型、首次模式；不含密码、账号原文或邮件内容。TTL 120 秒。
- 下一次 helper 在同一 host 的文件锁内、连接之前消费标记并删除，把本次取信改成逐封。无论第二次成功还是失败，标记都不留给第三次。
- 标记目录不可写时保留原始 IMAP 错误，并写 `retry_fallback_armed: false`，不谎称已安排重试。
- 最坏登录次数不变：每次 helper 调用仍最多成功登录一次；外层已有的重试层不加层。
- 163/126 的登录之后 IMAP ID 命令、只读取信的 `BODY.PEEK`、普通 read 的标已读语义、发送审批链均不受影响。
