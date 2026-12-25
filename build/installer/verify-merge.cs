// build/installer/verify-merge.cs —— MergeAndWriteConfig 的 C# 侧逻辑自检（不用跑 GUI）。
//
// 编译+运行（在 build/installer 目录下）：
//   powershell -NoProfile -ExecutionPolicy Bypass -File verify-merge.ps1
// 或手工：
//   csc /nologo /target:exe /out:verify-merge.exe /reference:System.dll \
//       /reference:System.Web.Extensions.dll /reference:System.Windows.Forms.dll \
//       verify-merge.cs
//   verify-merge.exe
//
// 用反射直接调用 setup.exe 里的私有静态方法 MergeAndWriteConfig，
// 验证的真实代码就是安装器用的那份（不是复制品）。

using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;

static class VerifyMerge
{
    static int failures = 0;

    static Dictionary<string, object> Parse(string json)
    {
        var ser = new JavaScriptSerializer();
        var obj = ser.DeserializeObject(json) as Dictionary<string, object>;
        if (obj == null) throw new Exception("不是 JSON 对象: " + json);
        return obj;
    }

    static Dictionary<string, object> Map(Dictionary<string, object> o, string key)
    {
        foreach (var kv in o)
            if (string.Equals(kv.Key, key, StringComparison.OrdinalIgnoreCase) && kv.Value is Dictionary<string, object>)
                return (Dictionary<string, object>)kv.Value;
        return null;
    }

    static string Str(Dictionary<string, object> o, string key)
    {
        foreach (var kv in o)
            if (string.Equals(kv.Key, key, StringComparison.OrdinalIgnoreCase))
                return kv.Value as string;
        return null;
    }

    static void Check(bool ok, string name)
    {
        Console.WriteLine((ok ? "PASS  " : "FAIL  ") + name);
        if (!ok) failures++;
    }

    static int Main()
    {
        var dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "verify-merge-tmp-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var asmPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "setup.exe");
            // 字节加载，绕开 .NET Framework 对含中文路径 Assembly.LoadFrom 的 CAS 限制。
            var asm = Assembly.Load(File.ReadAllBytes(asmPath));
            var type = asm.GetType("CharlieInstaller.SetupForm", true);
            var method = type.GetMethod("MergeAndWriteConfig", BindingFlags.NonPublic | BindingFlags.Static);
            if (method == null) throw new Exception("找不到 MergeAndWriteConfig");

            var path = Path.Combine(dir, "allbot.json");
            // 旧文件：gateway/channels/其它 provider/token 都在；local 还是旧值。
            var oldJson = "{\"gateway\":{\"auth\":{\"token\":\"old-token\"}},\"channels\":{\"wechat\":{\"enabled\":true}}," +
                          "\"models\":{\"providers\":{\"local\":{\"baseUrl\":\"https://old\",\"apiKey\":\"old-key\",\"model\":\"old-model\",\"extra\":\"keep-me\"}," +
                          "\"openai\":{\"apiKey\":\"openai-key\"}}},\"custom\":{\"keep\":42}}";
            File.WriteAllText(path, oldJson, Encoding.UTF8);
            // 模板：向导新填的 local 三字段。
            var template = "{\"models\":{\"providers\":{\"local\":{\"baseUrl\":\"https://new\",\"apiKey\":\"new-key\",\"model\":\"new-model\"}}}}";
            method.Invoke(null, new object[] { path, template });

            var merged = Parse(File.ReadAllText(path, Encoding.UTF8));
            var gateway = Map(merged, "gateway");
            var channels = Map(merged, "channels");
            var models = Map(merged, "models");
            var providers = Map(models, "providers");
            var local = Map(providers, "local");
            var openai = Map(providers, "openai");
            var custom = Map(merged, "custom");

            Check(gateway != null && Str(Map(gateway, "auth"), "token") == "old-token", "gateway.auth.token 保留");
            Check(channels != null && Map(channels, "wechat") != null, "channels.wechat 保留");
            Check(openai != null && Str(openai, "apiKey") == "openai-key", "其它 provider 保留");
            Check(custom != null && Str(custom, "keep") == null && custom.ContainsKey("keep"), "未知字段 custom.keep 保留");
            Check(local != null && Str(local, "baseUrl") == "https://new", "local.baseUrl 被向导覆盖");
            Check(local != null && Str(local, "apiKey") == "new-key", "local.apiKey 被向导覆盖");
            Check(local != null && Str(local, "model") == "new-model", "local.model 被向导覆盖");
            Check(local != null && Str(local, "extra") == "keep-me", "local 下未填字段 extra 保留");

            // 备份文件名：同名文件重复写 3 次（同一毫秒内），应有 3 份不同的 .bak。
            var path2 = Path.Combine(dir, "config.json");
            File.WriteAllText(path2, "{\"a\":1}", Encoding.UTF8);
            for (var i = 0; i < 3; i++) method.Invoke(null, new object[] { path2, "{\"b\":2}" });
            var baks = Directory.GetFiles(dir, "config.json.bak-*");
            Check(baks.Length == 3, "连续三次写入留下 3 份备份（无撞名覆盖），实际=" + baks.Length);

            // 空 apiKey 不覆盖旧值。
            var path3 = Path.Combine(dir, "empty.json");
            File.WriteAllText(path3, "{\"models\":{\"providers\":{\"local\":{\"apiKey\":\"keep-empty-key\"}}}}", Encoding.UTF8);
            method.Invoke(null, new object[] { path3, "{\"models\":{\"providers\":{\"local\":{\"apiKey\":\"\"}}}}" });
            var m3 = Parse(File.ReadAllText(path3, Encoding.UTF8));
            Check(Str(Map(Map(Map(m3, "models"), "providers"), "local"), "apiKey") == "keep-empty-key", "空的向导 apiKey 不覆盖旧值");

            Console.WriteLine(failures == 0 ? "ALL PASS" : (failures + " FAILURES"));
            return failures == 0 ? 0 : 1;
        }
        finally
        {
            try { Directory.Delete(dir, true); } catch { }
        }
    }
}
