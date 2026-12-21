# wifi_watch 家里操作单（2026-12-21）

前提：天猫精灵（192.168.1.2）、小鱼在家（192.168.1.12）、小米电视与 PC2（192.168.1.11）**同一网段**。
工具在 `build/tools/wifi_watch/`，已入库。只观测 DNS 域名与 TCP SNI 元数据：不解密、不 MITM、不 ARP 欺骗。

## 0. 先在本机确认工具可用（1 分钟，不动网络）

```bash
cd C:\Users\1\Documents\研究\dot
python -I build\tools\wifi_watch\test_wifi_watch.py
```

## 1. 记下现状（恢复要用）

在 PC2 上：

```powershell
Get-DnsClientServerAddress -InterfaceAlias "WLAN" -AddressFamily IPv4
ipconfig | findstr /i "IPv4"
```

把「当前 DNS」抄下来。设备 IP 用路由器管理页或 `arp -a` 确认。

## 2. 起记录器（PC2，两个窗口或后台）

```powershell
cd C:\Users\1\Documents\研究\dot
python -I build\tools\wifi_watch\dns_logger.py --host 127.0.0.1 --port 5353 --upstream 192.168.1.1:53
```

TCP 侧按单目标起（每台设备要观察的 443 各一个实例，端口不能重复）：

```powershell
python -I build\tools\wifi_watch\tcp_meta.py --port 8088 --upstream 192.168.1.2:443 --db wifi_watch.db
```

## 3. 把设备的 DNS 指到 PC2

**方式 A（推荐，逐台设备，不动路由器）**：设备 WiFi 设置里手动把 DNS 改成 `192.168.1.11`。
设备用的是 53 端口，所以要下面这步端口转发。

**方式 B（路由器 DHCP 下发）**：路由器管理页把 DHCP 的 DNS 改成 `192.168.1.11`，设备重连生效。
需要你确认路由器能不能改；我们不做自动登录路由器。

## 4. PC2 把 53 转到 5353（管理员 PowerShell）

```powershell
netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=53 connectaddress=127.0.0.1 connectport=5353
netsh interface portproxy show v4tov4
New-NetFirewallRule -DisplayName "wifi_watch DNS 53" -Direction Inbound -Protocol UDP -LocalPort 53 -Action Allow -RemoteAddress 192.168.1.0/24
```

同网段所以只放行 `192.168.1.0/24` 就够，不要开成 0.0.0.0/0。

## 5. 观察与看报告

至少跑几小时（设备有 DNS 缓存，时间短了域名数偏少）。

```powershell
python -I build\tools\wifi_watch\report.py --db wifi_watch.db --hours 24 --top 10
python -I build\tools\wifi_watch\report.py --db wifi_watch.db --device 192.168.1.2 --hours 6
python -I build\tools\wifi_watch\report.py --db wifi_watch.db --conns --hours 24
```

## 6. 恢复（按顺序）

```powershell
# 1) 设备或路由器：DNS 改回第 1 步抄下的值
netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=53
Remove-NetFirewallRule -DisplayName "wifi_watch DNS 53"
# 2) Ctrl+C 停掉 dns_logger.py / tcp_meta.py
# 3) 确认设备能正常上网
```

## 会看不到什么（别当故障）

- **DoH/DoT**：设备自己用 HTTPS/853 查 DNS，绕过本地 DNS → 记录为空
- **ECH**：加密 SNI，`sni` 记为 NULL
- **QUIC/HTTP3**：走 UDP 443，`tcp_meta.py` 不覆盖
- **DNS 缓存**：短时间内域名偏少

## 这不是「接管」

观测只能告诉你设备连了谁。要让天猫精灵 / 小米电视听你的话，卡在麦克风通道：
天猫方糖R 蓝牙只有 A2DP、小米电视麦克风只对小爱开放，两者都没有第三方取麦口。
唯一能真接管的是 ESP32（已能用 Charlie 唤醒）与小鱼在家（需先接 USB 麦，再 sideload 自写带唤醒的 App）。
