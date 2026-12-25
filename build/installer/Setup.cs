// build/installer/Setup.cs —— charlie 安装向导（C# WinForms 单文件）。
//
// 编译：powershell -ExecutionPolicy Bypass -File compile-installer.ps1
// 产出：setup.exe（约 150 KB），双击运行，引导用户完成安装。
//
// 功能：
//   1. 欢迎页 + 许可确认
//   2. 模型配置（API 地址 / Key / 模型名）
//   3. 安装目录选择
//   4. 安装（复制文件 / 创建快捷方式 / 注册自启）
//   5. 完成（可选启动）

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace CharlieInstaller
{
    public class SetupForm : Form
    {
        private Panel _content;
        private Button _btnNext, _btnBack, _btnCancel;
        private int _step = 0;
        private string _installDir;
        private string _modelUrl, _apiKey, _modelName, _workspace;

        // 各页的控件引用
        private TextBox _txtInstallDir, _txtModelUrl, _txtApiKey, _txtModel, _txtWorkspace;
        private CheckBox _chkLaunch;
        private Label _lblStatus;
        private ProgressBar _progress;

        public SetupForm()
        {
            Text = "charlie 安装向导";
            Size = new Size(600, 480);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9F);
            _installDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "charlie");
            _modelUrl = "https://api.deepseek.com/v1";
            _apiKey = "";
            _modelName = "deepseek-chat";
            _workspace = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "charlie-workspace");
            BuildUI();
            ShowStep(0);
        }

        private void BuildUI()
        {
            // 顶部标题
            var lblTitle = new Label
            {
                Text = "charlie 个人 AI 助手",
                Font = new Font("Microsoft YaHei UI", 18F, FontStyle.Bold),
                ForeColor = Color.FromArgb(41, 128, 185),
                Location = new Point(30, 15),
                AutoSize = true,
            };
            Controls.Add(lblTitle);

            var lblSub = new Label
            {
                Text = "安装向导",
                Font = new Font("Microsoft YaHei UI", 10F),
                ForeColor = Color.Gray,
                Location = new Point(32, 50),
                AutoSize = true,
            };
            Controls.Add(lblSub);

            // 内容区
            _content = new Panel
            {
                Location = new Point(30, 80),
                Size = new Size(525, 280),
                BorderStyle = BorderStyle.FixedSingle,
            };
            Controls.Add(_content);

            // 按钮区
            _btnBack = new Button { Text = "上一步", Location = new Point(290, 385), Size = new Size(90, 32), Enabled = false };
            _btnNext = new Button { Text = "下一步", Location = new Point(390, 385), Size = new Size(90, 32) };
            _btnCancel = new Button { Text = "取消", Location = new Point(485, 385), Size = new Size(65, 32) };
            _btnBack.Click += (s, e) => ShowStep(_step - 1);
            _btnNext.Click += (s, e) => NextStep();
            _btnCancel.Click += (s, e) => Close();
            Controls.Add(_btnBack);
            Controls.Add(_btnNext);
            Controls.Add(_btnCancel);
        }

        private void ShowStep(int step)
        {
            _step = Math.Max(0, Math.Min(step, 4));
            _content.Controls.Clear();
            _btnBack.Enabled = _step > 0 && _step < 4;
            _btnNext.Text = _step == 3 ? "安装" : _step == 4 ? "完成" : "下一步";

            switch (_step)
            {
                case 0: BuildWelcome(); break;
                case 1: BuildModelConfig(); break;
                case 2: BuildInstallDir(); break;
                case 3: BuildInstalling(); break;
                case 4: BuildFinish(); break;
            }
        }

        private void NextStep()
        {
            if (_step == 1) { CollectModelConfig(); }
            if (_step == 2) { CollectInstallDir(); }
            if (_step == 3) { DoInstall(); return; }
            if (_step == 4) { Close(); return; }
            ShowStep(_step + 1);
        }

        private void BuildWelcome()
        {
            var lbl = new Label
            {
                Text = "欢迎使用 charlie 安装向导\n\n" +
                       "charlie 是一个个人 AI 助手，可以帮你处理文件、\n" +
                       "浏览器、桌面操作等日常任务。\n\n" +
                       "安装前需要准备：\n" +
                       "  • 一个 LLM API Key（DeepSeek、OpenAI 等）\n" +
                       "  • 大约 200 MB 的磁盘空间\n\n" +
                       "点击「下一步」开始安装。",
                Location = new Point(20, 20),
                Size = new Size(480, 220),
                Font = new Font("Microsoft YaHei UI", 10.5F),
            };
            _content.Controls.Add(lbl);
        }

        private void BuildModelConfig()
        {
            AddLabel("模型配置", 15, 10, 12F, FontStyle.Bold);
            AddLabel("charlie 需要一个 LLM 接口。支持任何 OpenAI 兼容接口。", 15, 40);

            AddLabel("API 地址：", 15, 75);
            _txtModelUrl = AddTextBox(_modelUrl, 15, 100, 490);

            AddLabel("API Key：", 15, 135);
            _txtApiKey = AddTextBox(_apiKey, 15, 160, 490);
            _txtApiKey.UseSystemPasswordChar = true;

            AddLabel("模型名：", 15, 195);
            _txtModel = AddTextBox(_modelName, 15, 220, 240);

            AddLabel("常用：DeepSeek=deepseek-chat，OpenAI=gpt-4o-mini", 270, 222, 8.5F, FontStyle.Regular, Color.Gray);
        }

        private void BuildInstallDir()
        {
            AddLabel("安装位置", 15, 10, 12F, FontStyle.Bold);
            AddLabel("选择 charlie 的安装目录：", 15, 45);

            _txtInstallDir = AddTextBox(_installDir, 15, 75, 420);
            var btnBrowse = new Button { Text = "浏览...", Location = new Point(445, 73), Size = new Size(65, 26) };
            btnBrowse.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    if (dlg.ShowDialog() == DialogResult.OK) _txtInstallDir.Text = dlg.SelectedPath;
                }
            };
            _content.Controls.Add(btnBrowse);

            AddLabel("工作目录（存放任务文件的地方）：", 15, 120);
            _txtWorkspace = AddTextBox(_workspace, 15, 148, 490);

            AddLabel("(estimated 200 MB)", 15, 195, 9F, FontStyle.Regular, Color.Gray);
        }

        private void BuildInstalling()
        {
            AddLabel("正在安装...", 15, 15, 12F, FontStyle.Bold);
            _lblStatus = AddLabel("准备中...", 15, 50);
            _progress = new ProgressBar
            {
                Location = new Point(15, 85),
                Size = new Size(490, 25),
                Style = ProgressBarStyle.Marquee,
            };
            _content.Controls.Add(_progress);
        }

        private void BuildFinish()
        {
            AddLabel("安装完成！", 15, 15, 14F, FontStyle.Bold, Color.Green);
            AddLabel("charlie installed to:\n" + _installDir + "\n\n" +
                     "桌面和开始菜单已创建快捷方式。\n" +
                     "已配置开机自动启动。\n\n", 15, 55);

            _chkLaunch = new CheckBox
            {
                Text = "立即启动 charlie",
                Location = new Point(15, 185),
                Checked = true,
                AutoSize = true,
            };
            _content.Controls.Add(_chkLaunch);
        }

        private async void DoInstall()
        {
            _btnNext.Enabled = false;
            _btnBack.Enabled = false;
            _btnCancel.Enabled = false;

            try
            {
                // 写配置
                UpdateStatus("写入配置文件...");
                WriteConfigs();

                // 复制文件
                UpdateStatus("复制程序文件...");
                await Task.Run(() => CopyAppFiles());

                // 创建快捷方式
                UpdateStatus("创建快捷方式...");
                CreateShortcuts();

                // 注册自启
                UpdateStatus("注册开机自启...");
                RegisterAutoStart();

                UpdateStatus("安装完成！");
                _progress.Style = ProgressBarStyle.Continuous;
                _progress.Value = 100;
                ShowStep(4);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Setup failed: " + ex.Message, "Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ShowStep(3);
            }
            finally
            {
                _btnNext.Enabled = true;
                _btnCancel.Enabled = true;
            }
        }

        private void UpdateStatus(string msg)
        {
            if (_lblStatus.InvokeRequired)
                _lblStatus.Invoke(new Action(() => _lblStatus.Text = msg));
            else
                _lblStatus.Text = msg;
            Application.DoEvents();
        }

        private void CollectModelConfig()
        {
            _modelUrl = _txtModelUrl.Text.Trim();
            _apiKey = _txtApiKey.Text.Trim();
            _modelName = _txtModel.Text.Trim();
            if (string.IsNullOrEmpty(_modelUrl)) _modelUrl = "https://api.deepseek.com/v1";
            if (string.IsNullOrEmpty(_modelName)) _modelName = "deepseek-chat";

            if (string.IsNullOrEmpty(_apiKey))
            {
                MessageBox.Show("请填写 API Key。如果不填，charlie 将无法调用模型。", "提示",
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void CollectInstallDir()
        {
            _installDir = _txtInstallDir.Text.Trim();
            _workspace = _txtWorkspace.Text.Trim();
            if (string.IsNullOrEmpty(_installDir))
                _installDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "charlie");
            if (string.IsNullOrEmpty(_workspace))
                _workspace = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "charlie-workspace");
        }

        private void WriteConfigs()
        {
            var homeDir = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var allbotDir = Path.Combine(homeDir, ".allbot");
            var dotDir = Path.Combine(allbotDir, "dot");
            Directory.CreateDirectory(allbotDir);
            Directory.CreateDirectory(dotDir);
            Directory.CreateDirectory(_workspace);

            // allbot.json — 模型配置
            var allbotJson = "{\n" +
                "  \"models\": {\n" +
                "    \"providers\": {\n" +
                "      \"local\": {\n" +
                "        \"baseUrl\": \"" + _modelUrl + "\",\n" +
                "        \"apiKey\": \"" + _apiKey + "\",\n" +
                "        \"model\": \"" + _modelName + "\"\n" +
                "      }\n" +
                "    }\n" +
                "  }\n" +
                "}";
            MergeAndWriteConfig(Path.Combine(allbotDir, "allbot.json"), allbotJson);

            // config.json — dot-core 配置
            // practice.root 才是最小那只手认的字段（顶层 workspace 是旧写法，
            // 装完会让 practice.root=null、文件手拒绝所有动作）。context 段显式
            // 写 24000，与实测最优阈值一致，免得以后改默认值影响已装用户。
            var dotJson = "{\n" +
                "  \"budget\": { \"tokens\": 2000000 },\n" +
                "  \"approvals\": { \"auto_approve_max_tier\": 1 },\n" +
                "  \"practice\": { \"root\": \"" + _workspace.Replace("\\", "\\\\") + "\" },\n" +
                "  \"context\": { \"context_window\": 131072, \"autocompact_enabled\": true, \"microcompact_enabled\": true, \"microcompact_threshold_tokens\": 24000 }\n" +
                "}";
            MergeAndWriteConfig(Path.Combine(dotDir, "config.json"), dotJson);
        }

        // 配置写入：已有文件先备份成 .bak-<时间戳>-<序号>，再深合并。
        // 规则：对象逐层合并；已有文件的 gateway/channels/其它 provider 原样保留；
        // 唯一例外是模板里 models.providers.local 的非空 baseUrl/apiKey/model，
        // 那是用户刚在向导里填的，必须覆盖同名旧值（浅合并时会被旧文件整体盖掉）。
        private static void MergeAndWriteConfig(string path, string templateJson)
        {
            var serializer = new JavaScriptSerializer();
            // JavaScriptSerializer 的反序列化结果用不区分大小写的字典包装，
            // 这里统一大小写，避免 "Models" 与 "models" 被当成两个键。
            var template = serializer.DeserializeObject(templateJson) as Dictionary<string, object>;
            if (template == null)
            {
                File.WriteAllText(path, templateJson, Encoding.UTF8);
                return;
            }

            var merged = ToCaseless(template);

            if (!File.Exists(path))
            {
                File.WriteAllText(path, templateJson, Encoding.UTF8);
                return;
            }

            // 备份原文件：时间戳带毫秒，再加序号兜底，避免同一毫秒/同一秒重装撞名。
            var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss-fff");
            var bakPath = path + ".bak-" + stamp;
            for (var i = 1; File.Exists(bakPath); i++)
                bakPath = path + ".bak-" + stamp + "-" + i;
            File.Copy(path, bakPath, true);

            // 已有文件覆盖模板同名键（递归），保留未知字段。
            try
            {
                var existing = serializer.DeserializeObject(File.ReadAllText(path, Encoding.UTF8))
                    as Dictionary<string, object>;
                if (existing != null)
                    DeepMergeInto(merged, ToCaseless(existing));
            }
            catch (Exception)
            {
                // 已有文件不是合法 JSON：备份已经留好，按模板写回
                File.WriteAllText(path, serializer.Serialize(merged), Encoding.UTF8);
                return;
            }

            // 最后把向导新填的 local 三字段写回（非空才覆盖），防止被旧文件压回去。
            ApplyWizardLocal(merged, template);

            File.WriteAllText(path, serializer.Serialize(merged), Encoding.UTF8);
        }

        // 把 JavaScriptSerializer 产出的字典（大小写敏感）转成不区分大小写的字典，
        // 数组里的对象也要转，保证后续合并能命中同名键。
        private static Dictionary<string, object> ToCaseless(Dictionary<string, object> src)
        {
            var dst = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
            foreach (var kv in src)
                dst[kv.Key] = ConvertNode(kv.Value);
            return dst;
        }

        private static object ConvertNode(object value)
        {
            var dict = value as Dictionary<string, object>;
            if (dict != null) return ToCaseless(dict);
            var list = value as object[];
            if (list != null)
            {
                var arr = new object[list.Length];
                for (var i = 0; i < list.Length; i++) arr[i] = ConvertNode(list[i]);
                return arr;
            }
            return value;
        }

        // dst 为底，把 src 的键递归写进去：两边都是对象时逐层合并，
        // 否则 src 整体覆盖 dst。数组按标量整体替换（不做按索引拼接）。
        private static void DeepMergeInto(Dictionary<string, object> dst, Dictionary<string, object> src)
        {
            foreach (var kv in src)
            {
                object existing;
                var sub = kv.Value as Dictionary<string, object>;
                if (sub != null && dst.TryGetValue(kv.Key, out existing) && existing is Dictionary<string, object>)
                {
                    DeepMergeInto((Dictionary<string, object>)existing, sub);
                }
                else
                {
                    dst[kv.Key] = kv.Value;
                }
            }
        }

        // 只取模板 models.providers.local 下的 baseUrl/apiKey/model，
        // 非空才覆盖同名旧值；local 下的其它字段和别的 provider 不动。
        private static void ApplyWizardLocal(Dictionary<string, object> merged, Dictionary<string, object> template)
        {
            Dictionary<string, object> models, providers, local;
            if (!TryGetMap(template, "models", out models) ||
                !TryGetMap(models, "providers", out providers) ||
                !TryGetMap(providers, "local", out local))
                return;

            Dictionary<string, object> mergedModels, mergedProviders, mergedLocal;
            object mergedLocalObj;
            if (!TryGetMap(merged, "models", out mergedModels) ||
                !TryGetMap(mergedModels, "providers", out mergedProviders))
                return;
            if (!mergedProviders.TryGetValue("local", out mergedLocalObj) ||
                !(mergedLocalObj is Dictionary<string, object>))
            {
                mergedLocal = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
                mergedProviders["local"] = mergedLocal;
            }
            else
            {
                mergedLocal = (Dictionary<string, object>)mergedLocalObj;
            }

            foreach (var key in new[] { "baseUrl", "apiKey", "model" })
            {
                object val;
                if (local.TryGetValue(key, out val) && val is string && !string.IsNullOrEmpty((string)val))
                    mergedLocal[key] = val;
            }
        }

        private static bool TryGetMap(Dictionary<string, object> obj, string key, out Dictionary<string, object> map)
        {
            object val;
            if (obj != null && obj.TryGetValue(key, out val) && val is Dictionary<string, object>)
            {
                map = (Dictionary<string, object>)val;
                return true;
            }
            map = null;
            return false;
        }

        private void CopyAppFiles()
        {
            // 从安装包的 app/ 复制到安装目录
            var srcApp = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "app");
            var dstApp = Path.Combine(_installDir, "app");

            if (!Directory.Exists(srcApp))
            {
                // 如果 app/ 不在安装包里（开发模式），从项目目录复制
                var devSrc = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "..", "..");
                if (Directory.Exists(Path.Combine(devSrc, "dot-core")))
                    srcApp = devSrc;
                else
                    throw new DirectoryNotFoundException("App folder not found: " + srcApp);
            }

            CopyDirectory(srcApp, dstApp);
        }

        private static void CopyDirectory(string src, string dst)
        {
            Directory.CreateDirectory(dst);
            foreach (var file in Directory.GetFiles(src))
            {
                var name = Path.GetFileName(file);
                if (name.EndsWith(".log") || name.EndsWith(".tmp")) continue;
                File.Copy(file, Path.Combine(dst, name), true);
            }
            foreach (var dir in Directory.GetDirectories(src))
            {
                var name = Path.GetFileName(dir);
                if (name == "node_modules" || name == ".git") continue;
                CopyDirectory(dir, Path.Combine(dst, name));
            }
        }

        private void CreateShortcuts()
        {
            var uiExe = Path.Combine(_installDir, "app", "ui", "charlie-ui.exe");
            if (!File.Exists(uiExe)) return;

            var desktop = Environment.GetFolderPath(Environment.SpecialFolder.Desktop);
            var startMenu = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs", "charlie");
            Directory.CreateDirectory(startMenu);

            CreateShortcut(Path.Combine(desktop, "charlie.lnk"), uiExe, _installDir, "");
            CreateShortcut(Path.Combine(startMenu, "charlie.lnk"), uiExe, _installDir, "");
            CreateShortcut(Path.Combine(startMenu, "卸载 charlie.lnk"), Assembly.GetExecutingAssembly().Location, _installDir, "--uninstall");
        }

        private static void CreateShortcut(string path, string target, string workDir, string args)
        {
            // Use PowerShell to create shortcut (avoid COM dependency)
            var ps = string.Format(@"
$WshShell = New-Object -ComObject WScript.Shell
$shortcut = $WshShell.CreateShortcut('{0}')
$shortcut.TargetPath = '{1}'
$shortcut.WorkingDirectory = '{2}'
$shortcut.Arguments = '{3}'
$shortcut.Save()", path, target, workDir, args);
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell",
                Arguments = "-NoProfile -ExecutionPolicy Bypass -Command \"" + ps.Replace("\"", "\\\"") + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
            }).WaitForExit(10000);
        }

        private void RegisterAutoStart()
        {
            var dotUp = Path.Combine(_installDir, "app", "tools", "dot-up.ps1");
            if (!File.Exists(dotUp)) return;

            var ps = "schtasks /Create /TN \"charlie\" /TR \"powershell.exe -ExecutionPolicy Bypass -WindowStyle Hidden -File `\"" + dotUp + "`\"\" /SC ONLOGON /F";
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell",
                Arguments = "-NoProfile -Command \"" + ps.Replace("\"", "\\\"") + "\"",
                UseShellExecute = false,
                CreateNoWindow = true,
            }).WaitForExit(10000);
        }

        private Label AddLabel(string text, int x, int y, float size = 9.5F,
            FontStyle style = FontStyle.Regular, Color? color = null)
        {
            var lbl = new Label
            {
                Text = text,
                Location = new Point(x, y),
                AutoSize = true,
                Font = new Font("Microsoft YaHei UI", size, style),
                ForeColor = color ?? Color.Black,
            };
            _content.Controls.Add(lbl);
            return lbl;
        }

        private TextBox AddTextBox(string text, int x, int y, int width)
        {
            var txt = new TextBox
            {
                Text = text,
                Location = new Point(x, y),
                Size = new Size(width, 25),
                Font = new Font("Microsoft YaHei UI", 9.5F),
            };
            _content.Controls.Add(txt);
            return txt;
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_step == 3 && _btnNext.Enabled == false)
            {
                if (MessageBox.Show("正在安装，确定要取消吗？", "确认",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.No)
                {
                    e.Cancel = true;
                }
            }
        }
    }

    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            // 卸载模式
            if (args.Length > 0 && args[0] == "--uninstall")
            {
                Uninstall();
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
        }

        static void Uninstall()
        {
            var result = MessageBox.Show(
                "确定要卸载 charlie 吗？\n\n所有程序文件将被删除，但你的任务数据会保留。",
                "卸载 charlie", MessageBoxButtons.YesNo, MessageBoxIcon.Question);

            if (result != DialogResult.Yes) return;

            var installDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "charlie");

            // 停服务
            try
            {
                Process.Start("schtasks", "/End /TN \"charlie\"").WaitForExit(5000);
                Process.Start("schtasks", "/Delete /TN \"charlie\" /F").WaitForExit(5000);
            }
            catch { }

            // 删文件
            try
            {
                if (Directory.Exists(installDir))
                    Directory.Delete(installDir, true);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Delete failed: " + ex.Message, "Info", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }

            // 删快捷方式
            try
            {
                var desktop = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Desktop), "charlie.lnk");
                var startMenu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs", "charlie");
                if (File.Exists(desktop)) File.Delete(desktop);
                if (Directory.Exists(startMenu)) Directory.Delete(startMenu, true);
            }
            catch { }

            MessageBox.Show("charlie 已卸载。任务数据保留在 ~/.allbot/dot/ 目录。", "卸载完成",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }
}
