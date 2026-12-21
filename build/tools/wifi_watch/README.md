# wifi_watch：WiFi 层观测（DNS + TCP 元数据）

用途：观察局域网设备（如天猫精灵 192.168.1.2、小鱼在家 192.168.1.12）访问了哪些域名、连了哪些 TLS 主机。
只记录 DNS 查询域名和 TCP 连接元数据（SNI、上游、字节数、时长），**不做 TLS 解密、不做 MITM/ARP 欺骗、不伪造证书**。语音/视频内容走 TLS，内容本身看不到；只能拿到元数据。

## 文件

- `dns_logger.py`：监听 UDP DNS，解析 QNAME，写 SQLite，再转发上游；支持 `--redirect domain=ip`
- `tcp_meta.py`：监听 TCP，只读解析首包 TLS ClientHello 的 SNI，透明转发到上游，连接关闭时写 SQLite 表 `tcp_conns`
- `report.py`：读 SQLite，按客户端 IP 汇总最近 N 小时域名 top（默认）或 TCP 连接（`--conns`）
- `test_wifi_watch.py`：`unittest`，只走回环 + 临时 db，不访问外网

## 本机快速验证

```bash
cd C:\Users\1\Documents\研究\dot
python -I build/tools/wifi_watch/test_wifi_watch.py
python -I -m py_compile build/tools/wifi_watch/dns_logger.py build/tools/wifi_watch/tcp_meta.py build/tools/wifi_watch/report.py
```

## 运行 DNS 记录器

```bash
# 默认监听 127.0.0.1:5353，上游 192.168.1.1:53，db=wifi_watch.db
python -I build/tools/wifi_watch/dns_logger.py

# 运行 30 秒后退出 / 处理一个包后退出（测试）
python -I build/tools/wifi_watch/dns_logger.py --duration 30
python -I build/tools/wifi_watch/dns_logger.py --once --upstream ""   # 不转发，只处理一个包
```

环境变量：`WIFI_DNS_HOST`、`WIFI_DNS_PORT`、`WIFI_DNS_UPSTREAM`（`host:port`，设为空字符串表示不转发）、`WIFI_DNS_DB`。
命令行参数优先于环境变量。

重定向表（仅实验用途，把指定域名指到本地测试服务，不做证书伪造）：

```bash
python -I build/tools/wifi_watch/dns_logger.py --redirect tv.example.com=192.168.1.11
python -I build/tools/wifi_watch/dns_logger.py --redirect-file redirects.json   # {"domain": "ip"}，支持 *.suffix
```

## 运行 TCP 元数据记录器

```bash
# 默认监听 127.0.0.1:8088，转发到 --upstream（必填）
python -I build/tools/wifi_watch/tcp_meta.py --upstream 192.168.1.2:443

# 跑 30 秒 / 处理一条连接后退出（测试）
python -I build/tools/wifi_watch/tcp_meta.py --upstream 192.168.1.2:443 --duration 30
python -I build/tools/wifi_watch/tcp_meta.py --upstream 127.0.0.1:9000 --once
```

环境变量：`WIFI_TCP_HOST`、`WIFI_TCP_PORT`、`WIFI_TCP_DB`；命令行参数优先。`--upstream host:port` 必填，`--db` 默认 `wifi_watch.db`。

只读解析首包 TLS ClientHello 的 SNI（不完成 TLS 握手、不解密），随后原样转发；连接关闭后写入表 `tcp_conns(ts, client_ip, sni, upstream, bytes_up, bytes_down, duration_ms)`。非 TLS 连接或解析不出 SNI 时 `sni` 为 NULL，转发照常进行。上游连不上或连接异常只计数，不退出进程；默认不打印内容，`--verbose` 才在 stderr 打印每条连接元数据。

查看 TCP 报告（最多 60 行）：

```bash
python -I build/tools/wifi_watch/report.py --db wifi_watch.db --conns --hours 24
python -I build/tools/wifi_watch/report.py --db wifi_watch.db --conns --device 192.168.1.2 --hours 6
```

### 设备流量引导方式（按侵入性从低到高）

- **设备代理设置**：设备支持 HTTP 代理时，把代理指向 PC2 的 `8088`。仅适用于支持代理的应用，范围最小。
- **路由器重定向**：在路由器上把目标设备的 443（或指定端口）DNAT 到 PC2 的 `8088`，并给 `tcp_meta.py` 配 `--upstream` 为真实目标 IP:443。需要路由器管理权限，且上游按单目标配置（每目标起一个实例，或改上游端口）。
- **PC2 portproxy**（Windows，管理员）：`netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=443 connectaddress=127.0.0.1 connectport=8088`，配合防火墙放行入站 443；上游填设备原本要连的 IP:443。

### 边界与恢复

- **只观测元数据，不解密、不 MITM、不伪造证书**；SNI 是明文，但 TLS 应用数据看不到。
- 现代客户端用 **ECH（加密 SNI）** 时 SNI 不可见，记为 NULL；QUIC/HTTP3 走 UDP 443，不在 `tcp_meta.py` 观测范围。
- 恢复：删掉路由器/设备上的重定向或代理设置；删除 portproxy：`netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=443`；删除防火墙规则；停止 `tcp_meta.py`；确认设备恢复直连。

## 查看报告

```bash
python -I build/tools/wifi_watch/report.py --db wifi_watch.db --hours 24 --top 10
python -I build/tools/wifi_watch/report.py --db wifi_watch.db --device 192.168.1.2 --hours 6
```

输出是文本表格（每客户端一段，最多 60 行），列为查询次数和域名。SQLite 表 `dns_queries(ts, client_ip, qname, qtype, qtype_name, action)`，`action` 为 `upstream` / `redirect` / `no_upstream` / `upstream_error`。

## PC2 部署（192.168.1.11，Windows）

前提：有管理员权限的 PowerShell；确认当前 DNS 再改。

1. 复制 `build/tools/wifi_watch/` 到 PC2，进入该目录。
2. 查看当前 DNS 并记下来（恢复要用）：
   ```powershell
   Get-DnsClientServerAddress -InterfaceAlias "WLAN" -AddressFamily IPv4
   ```
3. 启动记录器，监听 5353（避免直接占 53 需要管理员）：
   ```powershell
   python -I build\tools\wifi_watch\dns_logger.py --host 127.0.0.1 --port 5353 --upstream 192.168.1.1:53
   ```
4. 二选一把设备 DNS 指到 PC2：
   - **方式 A（推荐，逐台设备）**：在设备的 WiFi 设置里手动把 DNS 改成 `192.168.1.11`（或 PC2 的局域网 IP）。设备 DNS 端口是 53，所以需要下面第 5 步的端口转发。
   - **方式 B（路由器 DHCP 下发）**：在路由器管理页把 DHCP 的 DNS 服务器设为 `192.168.1.11`，设备重连后生效。需要路由器管理权限。
5. 把 PC2 的 53 转到 5353（可选，需要管理员）：
   ```powershell
   netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=53 connectaddress=127.0.0.1 connectport=5353
   netsh interface portproxy show v4tov4
   ```
   并确保 Windows 防火墙放行 UDP 53 入站（仅限局域网）：
   ```powershell
   New-NetFirewallRule -DisplayName "wifi_watch DNS 53" -Direction Inbound -Protocol UDP -LocalPort 53 -Action Allow -RemoteAddress 192.168.1.0/24
   ```
   如果 PC2 上已有 DNS 服务占用 53，先停掉或改用方式 A 的设备手动 DNS + 端口转发到其他端口。
6. 观察一段时间后查看报告：
   ```powershell
   python -I build\tools\wifi_watch\report.py --db wifi_watch.db --hours 24
   python -I build\tools\wifi_watch\report.py --db wifi_watch.db --device 192.168.1.2 --hours 6
   ```

## 恢复原 DNS

1. 设备/路由器：把第 4 步改过的设备 DNS 或路由器 DHCP DNS 改回原值（通常是路由器 IP 或 `192.168.1.1` / 运营商 DNS）。
2. PC2 删除端口转发（管理员）：
   ```powershell
   netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=53
   netsh interface portproxy show v4tov4
   ```
3. 删除防火墙规则：
   ```powershell
   Remove-NetFirewallRule -DisplayName "wifi_watch DNS 53"
   ```
4. 停止 `dns_logger.py`（Ctrl+C 或结束进程）。
5. 确认设备能正常上网、能解析域名。

## 注意事项

- 只观测域名和查询元数据，**不解密 TLS，不抓内容**；语音/视频内容仍然加密。
- 设备可能使用 **DoH/DoT**（DNS over HTTPS/TLS，端口 443/853）或硬编码公共 DNS，绕过本地 DNS，导致记录不到；看到域名缺失时先考虑这一点。
- 设备也可能缓存 DNS（TTL），短时间观察到的域名数会偏少；建议观察至少几小时。
- 重定向只返回 A 记录，不伪造证书；指向本地服务时 HTTPS 仍会因证书不匹配而失败，这是预期行为。
- `dns_logger.py` 的 `--redirect` 命中后直接本地应答，不访问上游；未命中才转发。
- 日志只写 SQLite，不打印查询内容到 stdout；`--verbose` 才在 stderr 打印每条查询。
- 不提交 git、不重启现有服务、不在日志/输出里打印 token。
