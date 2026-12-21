# pc2_ops：PC2（192.168.1.11）运维脚本

三件事：给 chisel 反向隧道加看门狗（断线自动拉起）、把 `wifi_watch` 的 DNS 记录器部署到 PC2、按需启用 / 恢复 DNS 转发。

## 文件

- `chisel-watchdog.ps1`：检查 chisel 进程和到 `relay.sxliuyu.bond:443` 的连接；不在或断开就 `schtasks /Run /TN alldot-pc2-chisel`。默认循环（健康每 60s 一次，失败按 10s/30s/60s 退避），`-Once` 只跑一次。日志追加到 `C:\ProgramData\alldot\pc2-ops\chisel-watchdog.log`（时间 / 动作 / 结果，不记录 token）。
- `install-chisel-watchdog.ps1`：注册计划任务 `alldot-pc2-chisel-watchdog`（开机启动 + 每 5 分钟，默认 SYSTEM 最高权限，`-CurrentUser` 改为当前用户最高权限）。`-Uninstall` 删除任务。需要管理员。
- `deploy-wifi-watch.ps1`：复制 `build/tools/wifi_watch/` 到 `C:\ProgramData\alldot\wifi_watch\`；`-Start` 后台启动 dns_logger；`-EnableDnsProxy` 加 portproxy 53->5353 和防火墙规则；`-Restore` 删除并停服务。默认 dry-run，加 `-Apply` 才执行。
- `test_pc2_ops.py`：静态检查，`unittest`，只读文件不碰系统。

## 本机测试

```bash
cd C:\Users\1\Documents\研究\dot
python -I build/tools/pc2_ops/test_pc2_ops.py
```

## 部署顺序（PC2，管理员 PowerShell）

前提：以管理员身份打开 PowerShell；先确认 `ssh pc2` 可用（chisel 已恢复）。脚本放到 PC2 上任意目录，例如 `C:\ProgramData\alldot\pc2_ops\`。

### 第 1 步：chisel 看门狗

```powershell
# 单次检查（dry 验证看门狗逻辑）
powershell -NoProfile -ExecutionPolicy Bypass -File .\chisel-watchdog.ps1 -Once
Get-Content C:\ProgramData\alldot\pc2-ops\chisel-watchdog.log -Tail 10

# 注册计划任务（开机 + 每 5 分钟，SYSTEM 最高权限）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1
# 或改为当前用户最高权限：
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1 -CurrentUser

# 验证
schtasks /Query /TN alldot-pc2-chisel-watchdog /V /FO LIST
```

### 第 2 步：部署 wifi_watch

先 dry-run 看计划，再 `-Apply`：

```powershell
# 只复制文件（dry-run）
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1
# 复制文件并启动 dns_logger（127.0.0.1:5353 -> 192.168.1.1:53）
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1 -Start -Apply
```

确认 dns_logger 在跑：

```powershell
Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*dns_logger.py*' }
Get-Content C:\ProgramData\alldot\pc2-ops\dns-logger.log -Tail 10
```

### 第 3 步：改 DNS 指向 PC2

```powershell
# 备份当前 DNS 并加 portproxy 53->5353 + 防火墙规则（仅 192.168.1.0/24）
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1 -EnableDnsProxy -Apply
```

然后把要观察的设备（或路由器 DHCP 下发的 DNS）改成 `192.168.1.11`。原 DNS 记录在 `C:\ProgramData\alldot\pc2-ops\dns-backup.txt`。

查看报告：

```powershell
python -I C:\ProgramData\alldot\wifi_watch\report.py --db C:\ProgramData\alldot\wifi_watch\wifi_watch.db --hours 24
```

## 回滚

### 恢复 DNS（先做）

```powershell
# 删除 portproxy、删除防火墙规则、停 dns_logger，并打印备份的原 DNS
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1 -Restore -Apply
```

然后按 `C:\ProgramData\alldot\pc2-ops\dns-backup.txt` 里的记录，把设备 / 路由器 DNS 改回原值（常见是 `192.168.1.1`）。最后确认设备能正常解析域名和上网。

### 卸载 chisel 看门狗

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1 -Uninstall
schtasks /Query /TN alldot-pc2-chisel-watchdog
```

原来的 `alldot-pc2-chisel` 任务不受影响。若看门狗循环进程还在跑，可在任务管理器或 `Stop-Process -Name powershell`（仅限确认是看门狗那个进程）结束；更稳妥是用 `Get-CimInstance Win32_Process` 按命令行 `chisel-watchdog.ps1` 找 PID 再结束。

## 注意事项

- **需要管理员**：注册 / 删除计划任务、`netsh portproxy`、防火墙规则都要管理员；脚本开头会检查并提示。
- **只观测不解密**：DNS 记录器只记域名、查询类型和时间，不做 TLS 解密、不做 MITM / ARP 欺骗、不伪造证书。
- **设备 DoH/DoT 会绕过**：设备若用 DNS over HTTPS/TLS（443/853）或硬编码公共 DNS，本地 DNS 记录不到。
- **portproxy 只转发 TCP**：`netsh interface portproxy` 只处理 TCP；设备默认走 UDP 53 的查询不会被转发到 5353。按需在路由器 / 设备侧把 DNS 指到 PC2，或改用 `dns_logger.py` 直接监听 53（需先停掉占用 53 的服务）。
- **不记录 token**：看门狗和部署脚本的日志只写时间、动作、结果，不打印任何凭据或 token。
- **脚本必须保留 UTF-8 BOM**：Windows PowerShell 5.1 按 ANSI 读取无 BOM 的 UTF-8，中文注释会导致语法解析失败。编辑后请确认 BOM 仍在（`test_pc2_ops.py` 会检查）。
- **不重启现有服务**：部署脚本只复制文件、启动 dns_logger；不碰 18802 / 18803 / 8178 / 18811 / 8788 / 18901 等服务。
- 不提交 git、不打印 token。
