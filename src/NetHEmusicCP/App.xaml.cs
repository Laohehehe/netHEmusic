using Microsoft.UI.Xaml;
using netHEmusic.Core;
using netHEmusic.Shell;
using netHEmusic.Core.Logging;
using netHEmusic.Core.Playback;
using netHEmusic.Windows;
using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Runtime.InteropServices;

namespace netHEmusic;

/// <summary>
/// 应用程序入口。负责初始化服务、全局异常捕获（自修复日志）、并判断启动参数。
/// </summary>
public partial class App : Application
{
    private Window? _window;
    private static Mutex? _singleMutex;
    private static EventWaitHandle? _activateEvent;
    private static IntPtr _mainHwnd;
    private static TrayIconH? _tray;
    private static MainWindow? _main;
    private static int _exitStarted;
    private static string? _pendingLogWarning;   // 日志目录不可写的提示，等主窗口起来再弹

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    /// <summary>单实例：若已运行则把已运行实例调到前台并退出本实例。</summary>
    private static bool AcquireSingleInstance()
    {
        bool createdNew;
        _singleMutex = new Mutex(true, "netHEmusic_SingleInstance_Lock", out createdNew);
        if (!createdNew)
        {
            try { _activateEvent = EventWaitHandle.OpenExisting("netHEmusic_Activate_Event"); _activateEvent.Set(); } catch { }
            return false;
        }
        _activateEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "netHEmusic_Activate_Event");
        return true;
    }

    private static void RegisterMainWindow(Window w)
    {
        _mainHwnd = Platform.WindowHelper.Hwnd(w);
        _main = w as MainWindow;
        // 监听“新实例已启动”信号 → 把本实例调到前台
        _ = Task.Run(() => { try { while (_activateEvent != null) { _activateEvent.WaitOne(); TrayIconH.ShowMainWindow(_mainHwnd); } } catch { } });
        // 关闭按钮按设置隐藏到托盘，或进入统一的退出流程。
        try
        {
            w.AppWindow.Closing += (s, e) =>
            {
                if (Volatile.Read(ref _exitStarted) != 0) return;
                var toTray = AppServices.Config.Get("App", "close_to_tray", "false").Equals("true", StringComparison.OrdinalIgnoreCase);
                LogManager.Log("关闭请求: close_to_tray=" + toTray);
                if (toTray)
                {
                    try { EnsureTray(); } catch (Exception te) { LogManager.Error("创建托盘图标失败: " + te.Message); }
                    if (_tray is not null)
                    {
                        e.Cancel = true;
                        try { ShowWindow(_mainHwnd, 0); } catch { }
                        LogManager.Log("已最小化到托盘（窗口句柄 " + _mainHwnd + "）");
                        return;
                    }
                }

                // 退出会再次关闭窗口，等本次 Closing 返回后再执行。
                e.Cancel = w.DispatcherQueue.TryEnqueue(ExitApp);
                if (!e.Cancel) DisposeTray();
            };
        }
        catch (Exception ex) { LogManager.Debug("关闭到托盘: " + ex.Message); }
    }

    private static void EnsureTray()
    {
        // TaskbarIcon 必须挂在窗口可视树上，所以这里要拿到 MainWindow 本身（不是只有 HWND）
        if (_tray is null && _main is not null && _mainHwnd != IntPtr.Zero)
        {
            _tray = new TrayIconH(_main,
                onOpen: () => TrayIconH.ShowMainWindow(_mainHwnd),
                onExit: () => ExitApp(),
                actions: _main.TrayActions());
        }
    }

    public App()
    {
        // 显式 AppUserModelID：任务栏 / Windows 媒体卡片不再显示“未知应用”。
        // 光设进程 AUMID 不够，显示名/图标还要注册（见 OnLaunched 里的 EnsureRegistered）。
        Platform.AppIdentity.SetProcessAppUserModelId();
        InitializeComponent();
        // 全局未处理异常：写日志并提示，避免静默崩溃（自修复）
        UnhandledException += OnUnhandledException;
        AppDomain.CurrentDomain.UnhandledException += OnDomainException;
    }

    protected override async void OnLaunched(LaunchActivatedEventArgs args)
    {
        try
        {
        // 0) 单实例：若已运行则调到前台并退出
        if (!AcquireSingleInstance()) { LogManager.Log("已有实例在运行，唤醒后退出"); Environment.Exit(0); return; }

        // 1) 初始化全局服务（日志、配置、语言、主题、网络、下载、更新、播放）
        //    失败时不再静默：弹原生提示（窗口都还没建，只能靠 MessageBox）然后退出
        AppServices.Initialize();
        if (AppServices.InitError != null)
        {
            ReportStartupFailure("初始化全局服务失败", AppServices.InitStage, AppServices.InitError, AppServices.DataDirHint);
            ExitApp();
            return;
        }
        // 日志目录写不进去（权限/低完整性进程/盘满）：非致命，但必须让用户知道日志被改写到哪了。
        // 注意：这时主窗口还没建，MessageBox 由 WinUI 线程弹出会被吞掉，所以只记下来，等窗口起来再弹。
        if (!string.IsNullOrEmpty(LogManager.InitError))
        {
            _pendingLogWarning = LogManager.InitError;
            LogManager.Log("[兜底] 日志目录不可写，稍后弹可见提示：" + LogManager.LogFilePath);
        }

        // 1.1) Shell 身份：注册显示名/图标 + 保证存在带 AUMID 的开始菜单快捷方式，
        //      否则系统媒体卡片与任务栏会显示“未知应用”。
        Platform.AppIdentity.EnsureRegistered();

        // 1.1b) 管理员身份：按配置在启动时生效（管理员开关开着且当前非管理员 → 以管理员身份重启）
        try { Platform.StartupManager.ElevateAtStartIfNeeded(); } catch (Exception ex) { LogManager.Debug("管理员身份检查失败: " + ex.Message); }

        var cmd = Environment.GetCommandLineArgs();
        bool debuggerMode = cmd.Any(a => a.Equals("-debugger", StringComparison.OrdinalIgnoreCase));

        // 2) -debugger 模式：分配控制台窗口并实时显示日志
        if (debuggerMode)
        {
            ConsoleTools.AllocConsole();
            LogManager.Log("已启用 -debugger 调试模式（控制台日志窗口）");
        }
        else
        {
            LogManager.Log("netHEmusic 启动（无控制台模式）");
        }

        LogManager.Log($"版本 {AppServices.Version} | PID {Environment.ProcessId} | OS {Environment.OSVersion.Version}");
        // 运行环境快照：排"某台机器图标是方框""歌词位置不对"这类问题时先看这几行
        foreach (var line in Platform.SystemInfo.Lines()) LogManager.Log(line);

        // 3) 启动证书检测：计算机未安装启动证书则显示“安装证书”提示，安装成功后才继续，否则退出
        if (!AppServices.CertificatePresent())
        {
            LogManager.Warn("未检测到启动证书，弹出安装提示");
            var certWin = new CertificateWindow();
            certWin.Activate();
            var ok = await certWin.WaitAsync();
            if (!ok || !AppServices.CertificatePresent()) { LogManager.Log("证书未安装，退出"); ExitApp(); return; }
        }

        // 4) 用户协议：首次运行必须输入协议里的启用密码才算通过；不通过就退出，不加载主窗口
        if (AppServices.Config.FirstRun)
        {
            LogManager.Log("首次运行：弹出用户协议");
            var licenseWin = new netHEmusic.Windows.UserLicenseWindow();
            licenseWin.Activate();
            bool agreed = await licenseWin.WaitAsync();
            if (!agreed || AppServices.Config.FirstRun)
            {
                LogManager.Warn("用户协议未通过，退出（不加载主窗口）");
                ExitApp();
                return;
            }
            LogManager.Log("用户协议已通过，继续启动");
        }

        // 5) 启动 主窗口（更新检测 → 进入主界面）
        _window = new MainWindow();
        _window.Activate();

        LogManager.Log("MainWindow 已激活");
        RegisterMainWindow(_window);
        // 托盘图标常驻：右键菜单是「最小化后遥控播放」的入口，不该等到关过一次窗口才出现
        try { EnsureTray(); } catch (Exception te) { LogManager.Error("创建托盘图标失败: " + te.Message); }

        // 日志目录不可用的可见提示：窗口已存在，原生弹窗这时才弹得出来
        if (!string.IsNullOrEmpty(_pendingLogWarning))
        {
            LogManager.Log("[兜底] 正在弹出「日志目录不可用」提示");
            Platform.NativeDialog.Warn("netHEmusic：日志目录不可用",
                _pendingLogWarning +
                "\n\n数据目录：" + AppServices.DataDirHint +
                "\n当前日志：" + LogManager.LogFilePath);
        }
        }
        catch (Exception ex)
        {
            try
            {
                var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "netHEmusic");
                Directory.CreateDirectory(dir);
                File.WriteAllText(Path.Combine(dir, "startup_error.txt"), "ONLAUNCH:" + Environment.NewLine + ex);
            }
            catch { }
            ReportStartupFailure("启动过程中出错", "OnLaunched", ex, AppServices.DataDirHint);
            throw;
        }
    }

    /// <summary>
    /// 启动期致命错误的可见提示：把阶段、数据目录、日志位置和异常一起摆出来。
    /// 以前这些只落在日志/startup_error.txt 里，用户看到的是"窗口一片空白"，无从判断。
    /// </summary>
    private static void ReportStartupFailure(string title, string stage, Exception? ex, string dataDir)
    {
        try
        {
            var sb = new System.Text.StringBuilder();
            if (!string.IsNullOrEmpty(stage)) sb.Append("阶段：").Append(stage).AppendLine();
            sb.Append("数据目录：").Append(dataDir).AppendLine();
            sb.Append("日志：").Append(string.IsNullOrEmpty(LogManager.LogDirectory) ? "（未初始化）" : LogManager.LogFilePath).AppendLine();
            if (LogManager.InitError != null) sb.AppendLine().Append(LogManager.InitError).AppendLine();
            if (ex != null) sb.AppendLine().Append("错误：").Append(ex.GetType().Name).Append("：").Append(ex.Message);
            Platform.NativeDialog.Error("netHEmusic：" + title, sb.ToString());
        }
        catch { }
    }

    private void OnUnhandledException(object sender, Microsoft.UI.Xaml.UnhandledExceptionEventArgs e)
    {
        LogManager.Log("未处理异常(UI): " + e.Exception);
        LogManager.Log("未处理异常(UI)堆栈: " + e.Exception.ToString());
        AppServices.SelfRepair.Report(e.Exception);
        e.Handled = false; // 交由默认处理，避免吞掉崩溃；已记录到日志
    }

    private void OnDomainException(object sender, System.UnhandledExceptionEventArgs e)
    {
        LogManager.Log("未处理异常(域): " + (e.ExceptionObject as Exception)?.ToString());
    }

    private static void DisposeTray()
    {
        var tray = _tray;
        _tray = null;
        try { tray?.Dispose(); } catch (Exception ex) { LogManager.Debug("退出时清理托盘异常: " + ex.Message); }
    }

    /// <summary>退出应用并清理托盘和播放状态。</summary>
    public static void ExitApp()
    {
        // 允许 ExitApp 发起的窗口关闭通过，也避免重复进入清理流程。
        if (Interlocked.Exchange(ref _exitStarted, 1) != 0) return;
        LogManager.Log("应用退出");
        // 逐步记日志：托盘退出时出现过「基于堆栈的缓冲区溢出」系统错误弹窗（/GS 校验失败），
        // 崩在哪一步靠日志定位（谁最后一条没打出来，就是它）。每一步也单独兜异常，避免直接带走进程。
        DisposeTray();
        LogManager.Log("退出步骤1/4 托盘已清理");
        // 退出前把系统媒体控件里的会话标记为 Closed，避免浮出控件里留一条"正在播放"的僵尸条目
        try { AppServices.Player.CloseSmtc(); } catch (Exception ex) { LogManager.Debug("退出时关闭 SMTC 会话异常: " + ex.Message); }
        try { AppServices.Updater.CloseInstallIfRunning(); } catch (Exception ex) { LogManager.Debug("退出步骤2(安装器)异常: " + ex.Message); }
        LogManager.Log("退出步骤2/4 媒体会话与安装器处理完成");
        try
        {
            AppServices.Config.SaveQueue(AppServices.Player.Queue);
            AppServices.Config.PlaylistIndex = Math.Max(0, AppServices.Player.Index);
        }
        catch (Exception ex) { LogManager.Debug("退出前保存状态失败: " + ex.Message); }
        try { (Application.Current as App)?._window?.Close(); } catch (Exception ex) { LogManager.Debug("退出步骤3(主窗口)异常: " + ex.Message); }
        LogManager.Log("退出步骤3/4 播放状态与窗口处理完成");
        LogManager.Log("退出步骤4/4 直接结束进程");
        // 继续使用原有退出方式，规避 MediaPlayer/SMTC 在进程拆除阶段出现过的原生崩溃。
        try { System.Diagnostics.Process.GetCurrentProcess().Kill(); } catch { }
    }
}
