# pc2_ops：PC2（192.168.1.11）运维脚本

PC2 运维脚本：chisel 隧道看门狗、把 `wifi_watch` 的 DNS 记录器部署到 PC2、按需启用 / 恢复 DNS 转发、OpenSky 语音前端（与 Charlie 大脑桥对接）的计划任务与拉起脚本。

## 文件

- `chisel-watchdog.ps1`：检查 chisel 进程和到 `relay.sxliuyu.bond:443` 的连接；不在或断开就 `schtasks /Run /TN charlie-pc2-chisel`。默认循环（健康每 60s 一次，失败按 10s/30s/60s 退避），`-Once` 只跑一次。日志追加到 `C:\ProgramData\charlie\pc2-ops\chisel-watchdog.log`（时间 / 动作 / 结果，不记录 token）。
- `install-chisel-watchdog.ps1`：注册计划任务 `charlie-pc2-chisel-watchdog`（开机启动 + 每 5 分钟，默认 SYSTEM 最高权限，`-CurrentUser` 改为当前用户最高权限）。`-Uninstall` 删除任务。需要管理员。
- `deploy-wifi-watch.ps1`：复制 `build/tools/wifi_watch/` 到 `C:\ProgramData\charlie\wifi_watch\`；`-Start` 后台启动 dns_logger；`-EnableDnsProxy` 加 portproxy 53->5353 和防火墙规则；`-Restore` 删除并停服务。默认 dry-run，加 `-Apply` 才执行。
- `setup-tasks.ps1` / `setup-opensky-task.ps1`：注册 PC2 上 OpenSky 的三个计划任务（ASR、大脑桥 shim、OpenSky 前端）。
- `start-asr.ps1` / `start-shim.ps1`：循环拉起本地 SenseVoice ASR（8178）和 OpenSky 大脑桥（18802）；`start-shim.ps1` 固定 `OPENSKY_ENDPOINT_ID=opensky-pc2`，避免和本机对话历史串线。
- `start-opensky-test.ps1` / `apply-update.ps1` / `test-shim.py`：OpenSky 语音链路测试、更新包替换和 shim 冒烟测试。
- `test_pc2_ops.py`：静态检查，`unittest`，只读文件不碰系统。

## 本机测试

```bash
cd C:\Users\1\Documents\研究\dot
python -I build/tools/pc2_ops/test_pc2_ops.py
```

## 部署顺序（PC2，管理员 PowerShell）

前提：以管理员身份打开 PowerShell；先确认 `ssh pc2` 可用（chisel 已恢复）。脚本放到 PC2 上任意目录，例如 `C:\ProgramData\charlie\pc2_ops\`。

### 第 1 步：chisel 看门狗

```powershell
# 单次检查（dry 验证看门狗逻辑）
powershell -NoProfile -ExecutionPolicy Bypass -File .\chisel-watchdog.ps1 -Once
Get-Content C:\ProgramData\charlie\pc2-ops\chisel-watchdog.log -Tail 10

# 注册计划任务（开机 + 每 5 分钟，SYSTEM 最高权限）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1
# 或改为当前用户最高权限：
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1 -CurrentUser

# 验证
schtasks /Query /TN charlie-pc2-chisel-watchdog /V /FO LIST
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
Get-Content C:\ProgramData\charlie\pc2-ops\dns-logger.log -Tail 10
```

### 第 3 步：改 DNS 指向 PC2

```powershell
# 备份当前 DNS 并加 portproxy 53->5353 + 防火墙规则（仅 192.168.1.0/24）
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1 -EnableDnsProxy -Apply
```

然后把要观察的设备（或路由器 DHCP 下发的 DNS）改成 `192.168.1.11`。原 DNS 记录在 `C:\ProgramData\charlie\pc2-ops\dns-backup.txt`。

查看报告：

```powershell
python -I C:\ProgramData\charlie\wifi_watch\report.py --db C:\ProgramData\charlie\wifi_watch\wifi_watch.db --hours 24
```

## OpenSky 语音前端（PC2）

OpenSky 是桌面语音入口：本地 ASR（8178）识别语音，`opensky_brain_bridge.py`（18802）转给 Charlie 大脑，回复再走大脑 TTS 播回桌面。PC2 上的文件位于 `C:\ProgramData\opensky-voice\`，脚本本目录有副本。

### 部署到 PC2

把本目录里的 OpenSky 相关脚本，以及仓库最新的 `build/tools/opensky_brain_bridge.py`、`build/tools/bridge_client.py` 复制到 PC2 的 `C:\ProgramData\opensky-voice\`（覆盖同名文件），然后以管理员 PowerShell 注册计划任务：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\opensky-voice\setup-tasks.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\opensky-voice\setup-opensky-task.ps1
Get-ScheduledTask -TaskName 'charlie-pc2-opensky*' | Format-Table TaskName,State
```

验证大脑桥和 ASR：

```powershell
curl.exe --noproxy '*' http://127.0.0.1:18802/health
Get-NetTCPConnection -LocalPort 8178,18802 -State Listen | Format-Table LocalPort,OwningProcess
```

`start-shim.ps1` 已固定 `OPENSKY_ENDPOINT_ID=opensky-pc2`；未设置时 `opensky_brain_bridge.py` 默认用 `opensky-<本机名>`，所以本机和 PC2 的对话历史不会混在一起。

### 本机启动

本机 OpenSky 通过 `dot-up.ps1` 的 8178 / 18802 两项拉起后台服务，再用 `opensky-frontend.ps1` 启动桌面前端：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1 -Check
powershell -NoProfile -ExecutionPolicy Bypass -File build/tools/opensky-frontend.ps1 -Stop
```

## 回滚

### 恢复 DNS（先做）

```powershell
# 删除 portproxy、删除防火墙规则、停 dns_logger，并打印备份的原 DNS
powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy-wifi-watch.ps1 -Restore -Apply
```

然后按 `C:\ProgramData\charlie\pc2-ops\dns-backup.txt` 里的记录，把设备 / 路由器 DNS 改回原值（常见是 `192.168.1.1`）。最后确认设备能正常解析域名和上网。

### 卸载 chisel 看门狗

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-chisel-watchdog.ps1 -Uninstall
schtasks /Query /TN charlie-pc2-chisel-watchdog
```

原来的 `charlie-pc2-chisel` 任务不受影响。若看门狗循环进程还在跑，可在任务管理器或 `Stop-Process -Name powershell`（仅限确认是看门狗那个进程）结束；更稳妥是用 `Get-CimInstance Win32_Process` 按命令行 `chisel-watchdog.ps1` 找 PID 再结束。

## 注意事项

- **需要管理员**：注册 / 删除计划任务、`netsh portproxy`、防火墙规则都要管理员；脚本开头会检查并提示。
- **只观测不解密**：DNS 记录器只记域名、查询类型和时间，不做 TLS 解密、不做 MITM / ARP 欺骗、不伪造证书。
- **设备 DoH/DoT 会绕过**：设备若用 DNS over HTTPS/TLS（443/853）或硬编码公共 DNS，本地 DNS 记录不到。
- **portproxy 只转发 TCP**：`netsh interface portproxy` 只处理 TCP；设备默认走 UDP 53 的查询不会被转发到 5353。按需在路由器 / 设备侧把 DNS 指到 PC2，或改用 `dns_logger.py` 直接监听 53（需先停掉占用 53 的服务）。
- **不记录 token**：看门狗和部署脚本的日志只写时间、动作、结果，不打印任何凭据或 token。
- **脚本必须保留 UTF-8 BOM**：Windows PowerShell 5.1 按 ANSI 读取无 BOM 的 UTF-8，中文注释会导致语法解析失败。编辑后请确认 BOM 仍在（`test_pc2_ops.py` 会检查）。
- **不重启现有服务**：部署脚本只复制文件、启动 dns_logger；不碰 18802 / 18803 / 8178 / 18811 / 8788 / 18901 等服务。
- 不提交 git、不打印 token。
