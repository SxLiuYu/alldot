#!/usr/bin/env python3
"""Static checks for the PC2 ops PowerShell scripts and README.

Reads the files as text and asserts key commands / parameters / rollback steps
are present. Does not execute PowerShell and does not touch the system.

Run:
    python -I build/tools/pc2_ops/test_pc2_ops.py
"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read(name: str) -> str:
    return (HERE / name).read_text(encoding="utf-8-sig")


class TestFilesExist(unittest.TestCase):
    def test_expected_files(self):
        for name in (
            "chisel-watchdog.ps1",
            "install-chisel-watchdog.ps1",
            "deploy-wifi-watch.ps1",
            "README.md",
        ):
            with self.subTest(name=name):
                path = HERE / name
                self.assertTrue(path.is_file(), f"missing {path}")
                self.assertGreater(path.stat().st_size, 0)

    def test_ps1_has_utf8_bom(self):
        # Windows PowerShell 5.1 按 ANSI 读取无 BOM 的 UTF-8，中文注释会破坏解析
        for name in (
            "chisel-watchdog.ps1",
            "install-chisel-watchdog.ps1",
            "deploy-wifi-watch.ps1",
        ):
            with self.subTest(name=name):
                self.assertTrue((HERE / name).read_bytes().startswith(b"\xef\xbb\xbf"), f"{name} lacks UTF-8 BOM")


class TestChiselWatchdog(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = read("chisel-watchdog.ps1")

    def test_checks_chisel_process_and_relay(self):
        self.assertIn("Get-Process -Name chisel", self.text)
        self.assertIn("relay.sxliuyu.bond", self.text)
        self.assertIn("Get-NetTCPConnection", self.text)

    def test_runs_scheduled_task(self):
        self.assertRegex(self.text, r"schtasks(\.exe)?\s+/Run\s+/TN\s+\$?TaskName")
        self.assertIn("charlie-pc2-chisel", self.text)
        self.assertNotIn("charlie-pc2-chisel-watchdog", self.text)

    def test_once_flag_and_loop(self):
        self.assertIn("[switch]$Once", self.text)
        self.assertIn("while ($true)", self.text)
        self.assertIn("Start-Sleep", self.text)
        self.assertIn("-Once", self.text)

    def test_backoff_and_interval(self):
        self.assertRegex(self.text, r"BackoffSeconds\s*=\s*@\(\s*10\s*,\s*30\s*,\s*60\s*\)")
        self.assertIn("CheckIntervalSeconds = 60", self.text)

    def test_log_path_and_dir_creation(self):
        self.assertIn(r"C:\ProgramData\charlie\pc2-ops", self.text)
        self.assertIn("chisel-watchdog.log", self.text)
        self.assertIn("New-Item -ItemType Directory -Force", self.text)
        self.assertIn("Add-Content", self.text)

    def test_does_not_log_tokens(self):
        # 注释里可以说明「不记录 token」，但不能有 token/secret/password 赋值
        pattern = re.compile(r"(token|secret|password|passwd)\s*[:=]\s*\S+", re.IGNORECASE)
        self.assertIsNone(pattern.search(self.text), "possible secret assignment")


class TestInstallScript(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = read("install-chisel-watchdog.ps1")

    def test_admin_check(self):
        self.assertIn("WindowsBuiltInRole]::Administrator", self.text)
        self.assertIn("IsInRole", self.text)
        self.assertIn("管理员", self.text)
        self.assertIn("exit 1", self.text)

    def test_task_name_and_registration(self):
        self.assertIn("charlie-pc2-chisel-watchdog", self.text)
        self.assertIn("Register-ScheduledTask", self.text)
        self.assertIn("-TaskName $TaskName", self.text)

    def test_triggers_boot_and_five_minutes(self):
        self.assertIn("-AtStartup", self.text)
        self.assertRegex(self.text, r"New-TimeSpan\s+-Minutes\s+5")
        self.assertIn("-RepetitionInterval", self.text)

    def test_principal_system_or_current_user(self):
        self.assertIn("SYSTEM", self.text)
        self.assertIn("RunLevel Highest", self.text)
        self.assertIn("[switch]$CurrentUser", self.text)
        self.assertIn("WindowsIdentity]::GetCurrent", self.text)

    def test_runs_powershell_with_bypass(self):
        self.assertIn("-NoProfile -ExecutionPolicy Bypass -File", self.text)
        self.assertIn("powershell.exe", self.text)
        self.assertIn("chisel-watchdog.ps1", self.text)

    def test_uninstall(self):
        self.assertIn("[switch]$Uninstall", self.text)
        self.assertRegex(self.text, r"schtasks(\.exe)?\s+/Delete\s+/TN\s+\$?TaskName\s+/F")


class TestDeployWifiWatch(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = read("deploy-wifi-watch.ps1")

    def test_dry_run_by_default(self):
        self.assertIn("[switch]$Apply", self.text)
        self.assertIn("dry-run", self.text)
        self.assertIn("if ($Apply)", self.text)
        self.assertIn("if (-not $Apply)", self.text)

    def test_copies_wifi_watch(self):
        self.assertIn("wifi_watch", self.text)
        self.assertIn(r"C:\ProgramData\charlie\wifi_watch", self.text)
        self.assertIn("Copy-Item", self.text)
        self.assertIn("dns_logger.py", self.text)
        self.assertIn("report.py", self.text)

    def test_start_logger_and_log(self):
        self.assertIn("[switch]$Start", self.text)
        self.assertIn("dns_logger.py", self.text)
        self.assertIn("dns-logger.log", self.text)
        self.assertIn("Start-Process", self.text)
        self.assertIn("--port", self.text)
        self.assertIn("--upstream", self.text)
        self.assertIn("192.168.1.1:53", self.text)

    def test_enable_dns_proxy(self):
        self.assertIn("[switch]$EnableDnsProxy", self.text)
        self.assertIn(
            "netsh.exe interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=53 "
            "connectaddress=127.0.0.1 connectport=5353",
            self.text,
        )
        self.assertIn("New-NetFirewallRule", self.text)
        self.assertIn("192.168.1.0/24", self.text)
        self.assertIn("RemoteAddress", self.text)

    def test_dns_backup(self):
        self.assertIn("Get-DnsClientServerAddress", self.text)
        self.assertIn("dns-backup.txt", self.text)
        self.assertIn("Set-Content", self.text)

    def test_restore_steps(self):
        self.assertIn("[switch]$Restore", self.text)
        self.assertIn(
            "netsh.exe interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=53",
            self.text,
        )
        self.assertIn("Remove-NetFirewallRule", self.text)
        self.assertIn("Stop-Process", self.text)
        self.assertIn("dns_logger.py", self.text)
        self.assertIn("改回原值", self.text)
        self.assertIn("dns-backup.txt", self.text)

    def test_does_not_touch_other_services(self):
        for port in ("18802", "18803", "8178", "18811", "8788", "18901"):
            with self.subTest(port=port):
                self.assertNotIn(port, self.text)

    def test_does_not_log_tokens(self):
        self.assertNotIn("token", self.text.lower())


class TestOpenSkyScripts(unittest.TestCase):
    def test_expected_files(self):
        for name in (
            "setup-tasks.ps1",
            "setup-opensky-task.ps1",
            "start-asr.ps1",
            "start-shim.ps1",
            "start-opensky-test.ps1",
            "apply-update.ps1",
            "test-shim.py",
        ):
            with self.subTest(name=name):
                path = HERE / name
                self.assertTrue(path.is_file(), f"missing {path}")
                self.assertGreater(path.stat().st_size, 0)

    def test_shim_uses_pc2_session_and_brain_bridge(self):
        text = read("start-shim.ps1")
        self.assertIn("OPENSKY_ENDPOINT_ID = 'opensky-pc2'", text)
        self.assertIn("opensky_brain_bridge.py", text)
        self.assertIn("relay.sxliuyu.bond/dot", text)

    def test_local_frontend_script(self):
        text = (HERE.parent / "opensky-frontend.ps1").read_text(encoding="utf-8-sig")
        self.assertIn("dot-up.ps1", text)
        self.assertIn("-Only 8178", text)
        self.assertIn("-Only 18802", text)
        self.assertIn("Opensky.exe", text)

    def test_readme_documents_opensky(self):
        text = read("README.md")
        self.assertIn("OpenSky 语音前端（PC2）", text)
        self.assertIn("opensky-frontend.ps1", text)
        self.assertIn("OPENSKY_ENDPOINT_ID=opensky-pc2", text)


class TestReadme(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = read("README.md")

    def test_deploy_order(self):
        idx_watchdog = self.text.find("第 1 步：chisel 看门狗")
        idx_wifi = self.text.find("第 2 步：部署 wifi_watch")
        idx_dns = self.text.find("第 3 步：改 DNS 指向 PC2")
        self.assertGreaterEqual(idx_watchdog, 0)
        self.assertGreater(idx_wifi, idx_watchdog)
        self.assertGreater(idx_dns, idx_wifi)

    def test_rollback_section(self):
        self.assertIn("回滚", self.text)
        self.assertIn("-Restore -Apply", self.text)
        self.assertIn("-Uninstall", self.text)
        self.assertIn("portproxy", self.text)
        self.assertIn("dns-backup.txt", self.text)

    def test_commands_present(self):
        self.assertIn("install-chisel-watchdog.ps1", self.text)
        self.assertIn("deploy-wifi-watch.ps1", self.text)
        self.assertIn("chisel-watchdog.ps1 -Once", self.text)
        self.assertIn("python -I", self.text)
        self.assertIn("report.py", self.text)

    def test_notes(self):
        self.assertIn("管理员", self.text)
        self.assertIn("只观测不解密", self.text)
        self.assertIn("DoH", self.text)
        self.assertIn("portproxy 只转发 TCP", self.text)


class TestNoSecrets(unittest.TestCase):
    def test_no_token_values(self):
        pattern = re.compile(r"(token|secret|password)\s*[:=]\s*\S+", re.IGNORECASE)
        for name in (
            "chisel-watchdog.ps1",
            "install-chisel-watchdog.ps1",
            "deploy-wifi-watch.ps1",
            "README.md",
        ):
            with self.subTest(name=name):
                text = read(name)
                self.assertIsNone(pattern.search(text), f"possible secret in {name}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
