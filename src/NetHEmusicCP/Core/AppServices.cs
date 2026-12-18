using System;
using System.IO;
using System.Security.Cryptography.X509Certificates;
using Microsoft.UI.Dispatching;
using netHEmusic.Core.Api;
using netHEmusic.Core.Cache;
using netHEmusic.Core.Config;
using netHEmusic.Core.Maintenance;
using netHEmusic.Core.Download;
using netHEmusic.Core.Localization;
using netHEmusic.Core.Logging;
using netHEmusic.Core.Playback;
using netHEmusic.Core.Theme;
using netHEmusic.Core.Update;
using netHEmusic.Platform;

namespace netHEmusic.Core;

/// <summary>
/// 全局服务容器：集中初始化并暴露单例服务，提供跨线程事件回 UI 线程的广播。
/// </summary>
public static class AppServices
{
    // 版本号唯一来源：仓库根 config/version.txt → csproj 生成 BuildInfo.Version（编译期常量）
    public const string Version = BuildInfo.Version;
    public static AppConfig Config { get; private set; } = null!;
    public static NetEaseClient Netease { get; private set; } = null!;
    public static DownloadManager Download { get; private set; } = null!;
    public static CacheManager Cache { get; private set; } = null!;
    public static UpdateManager Updater { get; private set; } = null!;
    public static PlayerService Player { get; private set; } = null!;
    /// <summary>6K Labs 直播状态数据源（本地 HTTP 服务，127.0.0.1:9863）。</summary>
    public static NowPlayingServer? NowPlaying { get; private set; }
    public static ThemeManager Theme { get; private set; } = null!;
    public static LangService Lang { get; private set; } = null!;
    public static SelfRepair SelfRepair { get; private set; } = null!;
    public static Plugins.PluginService Plugins { get; private set; } = null!;

    /// <summary>主题应用到主界面+推送前端的回调（由 MainWindow 注册）。</summary>
    public static Action? OnThemeApplied;

    /// <summary>启动初始化失败的异常（非 null 表示服务没建起来，主窗口不应继续加载）。</summary>
    public static Exception? InitError { get; private set; }

    /// <summary>初始化失败发生在哪个阶段（给用户看的诊断信息）。</summary>
    public static string InitStage { get; private set; } = "";

    /// <summary>诊断用数据目录：连 AppConfig 都没建起来时也能拿到（恒为 %APPDATA%\netHEmusic）。</summary>
    public static string DataDirHint { get; private set; } =
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "netHEmusic");

    private static DispatcherQueue? _ui;
    /// <summary>主线程 Dispatcher，MainWindow 启动时注入。</summary>
    public static DispatcherQueue Ui { get => _ui!; set => _ui = value; }

    /// <summary>把后台事件安全地调度到 UI 线程。</summary>
    public static void RunOnUi(Action a)
    {
        if (_ui is not null && _ui.HasThreadAccess) a();
        else _ui?.TryEnqueue(() => { try { a(); } catch { } });
    }

    /// <summary>
    /// API 服务换过供应商：老版本 config.ini 里存着旧地址，会盖过代码里的新默认值，
    /// 所以这里做一次性强制迁移（标记 [Network] api_migrated，避免每次都覆盖用户自定义的地址）。
    /// </summary>
    private static void MigrateApiServer()
    {
        try
        {
            const string tag = "3";
            if (Config.Get("Network", "api_migrated", "") == tag) return;
            // API 地址 / token 现在只来自编译期 AES 密文（build.local.props → ApiSecrets），
            // 不再把服务器地址明文写进 config.ini：清掉旧值，空值就回退到内置加密地址。
            var old = Config.Get("Network", "api_base", "");
            if (!string.IsNullOrEmpty(old))
            {
                Config.Set("Network", "api_base", "");
                LogManager.Log("[API] 已清除配置里的旧服务器地址（改用内置加密地址）");
            }
            // 旧版本可能还把旧 API 服务器设成了本地代理（proxy=http://<server>:3000/）：一并清掉
            var px = Config.Get("Network", "proxy", "");
            if (!string.IsNullOrEmpty(px) && px.IndexOf(":3000", StringComparison.Ordinal) >= 0)
            {
                Config.Set("Network", "proxy", "");
                LogManager.Log("[API] 已清除指向旧服务器的代理设置");
            }
            if (string.IsNullOrEmpty(ApiSecrets.Base)) LogManager.Warn("[API] 编译期未注入服务器地址（本地构建缺 build.local.props）");
            Config.Set("Network", "api_migrated", tag);
        }
        catch (Exception e) { LogManager.Debug("API 迁移失败: " + e.Message); }
    }

    public static void Initialize()
    {
        InitError = null;
        InitStage = "配置与日志初始化";
        try
        {
        Config = new AppConfig();
        DataDirHint = Config.DataDir;

        // 日志：默认存放 %APPDATA%\netHEmusic\logs\log.txt（5 份轮换）
        // 目录不可写时 LogManager 会退回 %TEMP% 并把原因写进 LogManager.InitError（启动时会提示用户）
        LogManager.Init(Path.Combine(Config.DataDir, "logs"));

        InitStage = "服务初始化";
        MigrateApiServer();   // 换过 API 供应商：把老配置里存的旧地址强制换掉（只做一次）

        Lang = new LangService(Config, ResolveLangRoot());
        Netease = new NetEaseClient(Config.ApiBase);   // API 服务地址见 config.ini [Network] api_base
        Netease.SetCookie(Config.LoadCookie()); // 恢复登录态
        Cache = new CacheManager(Config);
        Cache.EnsureDir();
        Download = new DownloadManager(Netease, Config, new DownloadStore(Config));
        Updater = new UpdateManager(Config);
        SelfRepair = new SelfRepair(Config);
        Theme = new ThemeManager(Config);
        Player = new PlayerService(Config, Cache);
        // 6K Labs 直播状态数据源：本地 HTTP 服务（端口被占用会自动放弃，不影响主流程）
        NowPlaying = new NowPlayingServer(Player);
        // 设置里「6K Labs → 启用本机状态服务」默认开；关掉则完全不监听端口
        if (!Config.Get("App", "ui_6klabs", "true").Equals("false", StringComparison.OrdinalIgnoreCase)) NowPlaying.Start();
        Plugins = new Plugins.PluginService(Config);

        // 恢复上次的播放列表（只装载不播放：重启后 dock 与播放列表仍是上次的内容）
        try
        {
            var list = Config.LoadQueue();
            if (list is { Count: > 0 })
            {
                Player.RestoreQueue(list, Config.PlaylistIndex);
                LogManager.Log("已恢复播放列表: " + list.Count + " 首，当前第 " + (Config.PlaylistIndex + 1) + " 首");
                // 历史版本攒下的重复项会被 RestoreQueue 清掉，这里立刻回写，免得文件里一直留着脏数据
                if (Player.Queue.Count != list.Count) { Config.SaveQueue(Player.Queue); Config.PlaylistIndex = Math.Max(0, Player.Index); LogManager.Log("去重后的播放列表已回写 player.json"); }
                Player.OnModeChanged(Config.PlayMode);   // 上次是随机播放：确保队列处于打乱后的状态（已打乱则不动）
            }
        }
        catch (Exception e) { LogManager.Debug("恢复播放列表失败: " + e.Message); }

        LogManager.Log("服务已初始化: 语言=" + Lang.CurrentLanguage + " theme=" + Config.Theme);
        LogManager.Log(Config.FirstRun ? "首次运行" : "非首次运行");
        InitStage = "";
        }
        catch (Exception ex)
        {
            // 不再让初始化失败静默溜走：记录下来，App.OnLaunched 会弹可见提示并退出
            InitError = ex;
            try { LogManager.Error("启动初始化失败（" + InitStage + "）: " + ex.Message, ex); } catch { }
        }
    }

    /// <summary>启动签名证书是否已信任（当前用户 Root / TrustedPublisher 中存在 LaoheTeam.top 或 Laohehehe）。</summary>
    public static bool CertificatePresent()
    {
        try
        {
            foreach (var n in new[] { StoreName.Root, StoreName.TrustedPublisher })
            {
                using var s = new X509Store(n, StoreLocation.CurrentUser);
                try { s.Open(OpenFlags.ReadOnly); } catch { continue; }
                foreach (var c in s.Certificates)
                    if (c.Subject.Contains("CN=LaoheTeam.top", StringComparison.OrdinalIgnoreCase) ||
                        c.Subject.Contains("CN=Laohehehe", StringComparison.OrdinalIgnoreCase))
                        return true;
            }
        }
        catch (Exception e) { LogManager.Error("证书检测异常: " + e.Message); }
        return false;
    }

    /// <summary>从内置资源安装并信任启动证书到当前用户 Root + TrustedPublisher。</summary>
    public static bool InstallCertificate()
    {
        try
        {
            var cerPath = Path.Combine(AppContext.BaseDirectory, "Assets", "LaoheTeam.cer");
            if (!File.Exists(cerPath)) { LogManager.Warn("未找到内置证书: " + cerPath); return false; }
            var cert = new X509Certificate2(cerPath);
            foreach (var n in new[] { StoreName.Root, StoreName.TrustedPublisher })
            {
                using var s = new X509Store(n, StoreLocation.CurrentUser);
                s.Open(OpenFlags.ReadWrite);
                s.Add(cert);
                s.Close();
            }
            LogManager.Log("启动证书已安装并信任");
            return true;
        }
        catch (Exception e) { LogManager.Error("安装证书失败: " + e.Message); return false; }
    }

    private static string ResolveLangRoot()
    {
        // 优先输出目录下的 lang，其次回退到源码仓库 lang 文件夹
        var outLang = Path.Combine(AppContext.BaseDirectory, "lang");
        if (Directory.Exists(outLang)) return outLang;
        // 项目根：从 bin 输出向上找 5 层
        var root = AppContext.BaseDirectory;
        for (int i = 0; i < 6 && !string.IsNullOrEmpty(root); i++)
        {
            var candidate = Path.Combine(Path.GetFullPath(root), "lang");
            if (Directory.Exists(candidate)) return candidate;
            root = Path.GetDirectoryName(root);
        }
        return outLang;
    }
}
