using System;
using System.Diagnostics;
using System.Security.Principal;
using Microsoft.Win32;
using netHEmusic.Core;
using netHEmusic.Core.Logging;

namespace netHEmusic.Platform;

/// <summary>
/// 启动相关的系统集成：
///   - 开机自动启动：注册表当前用户 Run 键；
///   - 以高优先级启动：任务计划程序「用户登录时」+ 最高权限 + 进程优先级 High；
///   - 以管理员身份运行：启动时若配置开启且当前非管理员 → 以管理员身份重启。
/// 全局快捷键开关强制要求「以管理员身份运行」（配置由前端 + 此处共同保证）。
/// </summary>
public static class StartupManager
{
    public const string RunValueName = "netHEmusic";
    public const string TaskName = "netHEmusic Autostart";
    private const string RunKeyPath = @"SoftwareMicrosoftWindowsCurrentVersionRun";

    private static string ExePath
    {
        get
        {
            try { return Environment.ProcessPath ?? Process.GetCurrentProcess().MainModule?.FileName ?? ""; }
            catch { return ""; }
        }
    }

    public static bool IsElevated()
    {
        try
        {
            using var id = WindowsIdentity.GetCurrent();
            return new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch { return false; }
    }

    private static bool Cfg(string key) => AppServices.Config.Get("App", key, "false").Equals("true", StringComparison.OrdinalIgnoreCase);

    public static bool AutoStartCfg => Cfg("ui_autostart");
    public static bool HighPriorityCfg => Cfg("ui_autostart_high");
    public static bool RunAdminCfg => Cfg("ui_run_admin");
    public static bool GlobalHotkeyCfg => Cfg("ui_global_hotkey");

    /// <summary>
    /// 按当前配置落地开机启动方式：
    ///   开机自动启动开 + (管理员 或 高优先级) → 计划任务（登录时最高权限，无 UAC 弹窗），不用 Run 键；
    ///   开机自动启动开 + 普通 → 注册表 Run 键（登录后普通权限启动）；
    ///   开机自动启动关 → 两者都清掉。
    /// </summary>
    public static void ApplyAutoStart()
    {
        bool auto = AutoStartCfg;
        bool useTask = auto && (RunAdminCfg || HighPriorityCfg);
        if (useTask)
        {
            SetRunKey(false);
            SetLogonTask(true);
        }
        else
        {
            SetLogonTask(false);
            SetRunKey(auto);
        }
        LogManager.Log($"[开机启动] 自动启动={auto} 管理员={RunAdminCfg} 高优先级={HighPriorityCfg} → {(auto ? (useTask ? "计划任务（登录时最高权限）" : "注册表 Run 键") : "关闭")}");
    }

    public static void SetRunKey(bool on)
    {
        try
        {
            using var k = Registry.CurrentUser.CreateSubKey(RunKeyPath, true);
            if (k == null) { LogManager.Log("[开机启动] 无法打开 Run 键"); return; }
            if (on)
            {
                var exe = ExePath;
                if (string.IsNullOrEmpty(exe)) { LogManager.Log("[开机启动] 取不到 exe 路径"); return; }
                k.SetValue(RunValueName, "\"" + exe + "\"", RegistryValueKind.String);
                LogManager.Log("[开机启动] 已写入 Run 键: " + exe);
            }
            else
            {
                try { if (k.GetValue(RunValueName) != null) { k.DeleteValue(RunValueName, false); LogManager.Log("[开机启动] 已移除 Run 键"); } } catch { }
            }
        }
        catch (Exception e) { LogManager.Log("[开机启动] Run 键操作失败: " + e.Message); }
    }

    public static void SetLogonTask(bool on)
    {
        try
        {
            var exe = ExePath;
            var args = on
                ? $"/Create /TN \"{TaskName}\" /TR \"\\\"{exe}\\\"\" /SC ONLOGON /RL HIGHEST /F"
                : $"/Delete /TN \"{TaskName}\" /F";
            var psi = new ProcessStartInfo("schtasks.exe", args)
            {
                CreateNoWindow = true,
                UseShellExecute = false,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using var p = Process.Start(psi);
            if (p == null) { LogManager.Log("[开机启动] schtasks 启动失败"); return; }
            string outp = p.StandardOutput.ReadToEnd();
            p.WaitForExit(8000);
            int code = p.ExitCode;
            LogManager.Log($"[开机启动] schtasks {(on ? "创建" : "删除")} 任务退出码={code} {outp.Trim()}");
            if (on && code != 0 && !IsElevated())
            {
                // 创建最高权限计划任务需要管理员：以管理员身份再跑一次（弹 UAC）
                try
                {
                    var p2 = Process.Start(new ProcessStartInfo("schtasks.exe", args)
                    {
                        UseShellExecute = true,
                        Verb = "runas",
                        WindowStyle = ProcessWindowStyle.Hidden
                    });
                    p2?.WaitForExit(8000);
                    LogManager.Log("[开机启动] runas 创建任务退出码=" + (p2?.ExitCode ?? -1));
                }
                catch (Exception ex) { LogManager.Log("[开机启动] 计划任务需要管理员权限: " + ex.Message); }
            }
        }
        catch (Exception e) { LogManager.Log("[开机启动] 计划任务操作失败: " + e.Message); }
    }

    /// <summary>启动时调用：配置要求管理员身份且当前不是管理员 → 以管理员身份重启自身。</summary>
    public static void ElevateAtStartIfNeeded()
    {
        if (!RunAdminCfg || IsElevated()) return;
        try
        {
            var exe = ExePath;
            if (string.IsNullOrEmpty(exe)) return;
            LogManager.Log("[管理员] 配置要求以管理员身份运行，正在以管理员身份重新启动…");
            Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true, Verb = "runas" });
            Environment.Exit(0);
        }
        catch (Exception e)
        {
            LogManager.Log("[管理员] 提权重启失败（可能取消了 UAC）: " + e.Message);
        }
    }

    /// <summary>前端「重启」：以管理员身份重启（UAC）并退出当前实例。</summary>
    public static void RestartAsAdmin()
    {
        try
        {
            var exe = ExePath;
            if (string.IsNullOrEmpty(exe)) return;
            LogManager.Log("[管理员] 以管理员身份重启");
            Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true, Verb = "runas" });
            App.ExitApp();
        }
        catch (Exception e) { LogManager.Log("[管理员] 重启失败: " + e.Message); }
    }

    /// <summary>普通重启（保持当前权限）。</summary>
    public static void Restart()
    {
        try
        {
            var exe = ExePath;
            if (string.IsNullOrEmpty(exe)) return;
            LogManager.Log("重启软件");
            Process.Start(new ProcessStartInfo(exe) { UseShellExecute = true });
            App.ExitApp();
        }
        catch (Exception e) { LogManager.Log("重启失败: " + e.Message); }
    }
}
