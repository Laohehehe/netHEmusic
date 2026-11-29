using System;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using netHEmusic.Core;
using netHEmusic.Core.Logging;
using netHEmusic.Core.Playback;

namespace netHEmusic.Platform;

/// <summary>
/// 6K Labs 直播状态数据源（对齐 BetterNCM-6K-Labs 的本地 HTTP 协议）：
/// 监听 http://127.0.0.1:9863 ，GET /query 返回当前播放状态 JSON，6K Labs 页面直接读取。
/// 端口被占用（比如同时跑了 BetterNCM-6K-Labs）时只记 WARN 并放弃，绝不影响主程序。
/// </summary>
public sealed class NowPlayingServer : IDisposable
{
    public const int Port = 9863;

    private readonly PlayerService _player;
    private HttpListener? _listener;
    private CancellationTokenSource? _cts;

    public NowPlayingServer(PlayerService player) => _player = player;

    /// <summary>服务是否正在监听（供设置页/日志展示）。</summary>
    public bool Running => _listener != null;

    /// <summary>前端上报的当前歌词行（设置「用当前歌词替换歌手名」开启时写进 track.author）。</summary>
    public string LyricLine { get; private set; } = "";

    public void SetLyric(string text) => LyricLine = text ?? "";

    public void Start()
    {
        if (_listener != null) return;
        try
        {
            var l = new HttpListener();
            l.Prefixes.Add($"http://127.0.0.1:{Port}/");
            l.Start();
            _listener = l;
            _cts = new CancellationTokenSource();
            _ = Task.Run(() => LoopAsync(l, _cts.Token));
            LogManager.Log($"6K Labs 状态服务已启动：http://127.0.0.1:{Port}/query");
        }
        catch (Exception e)
        {
            LogManager.Warn("6K Labs 状态服务启动失败（端口 " + Port + " 可能被占用）: " + e.Message);
            try { _listener?.Close(); } catch { }
            _listener = null;
        }
    }

    private async Task LoopAsync(HttpListener listener, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            HttpListenerContext ctx;
            try { ctx = await listener.GetContextAsync().ConfigureAwait(false); }
            catch (Exception e)
            {
                if (!token.IsCancellationRequested) LogManager.Debug("6K Labs 服务接收请求失败: " + e.Message);
                break;
            }
            _ = Task.Run(() => HandleAsync(ctx));
        }
    }

    private async Task HandleAsync(HttpListenerContext ctx)
    {
        try
        {
            var req = ctx.Request;
            var res = ctx.Response;
            res.Headers["Access-Control-Allow-Origin"] = "*";
            res.Headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
            res.Headers["Access-Control-Allow-Headers"] = "Content-Type";
            res.Headers["Access-Control-Max-Age"] = "3600";

            if (string.Equals(req.HttpMethod, "OPTIONS", StringComparison.OrdinalIgnoreCase))
            {
                res.StatusCode = 204;
                res.Close();
                return;
            }
            if (!string.Equals(req.HttpMethod, "GET", StringComparison.OrdinalIgnoreCase))
            {
                await WriteTextAsync(res, 405, "method not allowed").ConfigureAwait(false);
                return;
            }
            var path = (req.Url?.AbsolutePath ?? "/").TrimEnd('/');
            if (path != "/query")
            {
                await WriteTextAsync(res, 404, "not found").ConfigureAwait(false);
                return;
            }
            var json = BuildJson();
            var bytes = Encoding.UTF8.GetBytes(json);
            res.StatusCode = 200;
            res.ContentType = "application/json; charset=utf-8";
            res.ContentLength64 = bytes.Length;
            await res.OutputStream.WriteAsync(bytes).ConfigureAwait(false);
            res.Close();
        }
        catch { try { ctx.Response.Abort(); } catch { } }
    }

    /// <summary>按 BetterNCM-6K-Labs 的 Query 结构组 JSON（字段名逐一对应）。</summary>
    private string BuildJson()
    {
        var s = _player.Current;
        var has = s != null;
        var playing = _player.Playing;
        var posMs = _player.PositionMs;
        var durMs = _player.DurationMs;
        var vol = _player.GetVolume();
        var statePercent = durMs > 0 ? Math.Clamp((double)posMs / durMs, 0.0, 1.0) : 0.0;
        var id = has ? s!.Id : 0;

        var payload = new
        {
            player = new
            {
                hasSong = has,
                isPaused = !playing,
                volumePercent = (double)Math.Clamp(vol, 0, 100),
                seekbarCurrentPosition = Math.Round(posMs / 1000.0, 2),
                seekbarCurrentPositionHuman = Human(posMs),
                statePercent = Math.Round(statePercent, 4),
                likeStatus = "INDIFFERENT",
                repeatType = RepeatType(_player.Mode),
            },
            track = new
            {
                author = LyricAuthor(has ? s!.ArtistsName : ""),
                title = has ? s!.Title : "",
                album = has ? s!.AlbumName : "",
                cover = has ? s!.PicUrl : "",
                duration = Math.Round(durMs / 1000.0, 2),
                durationHuman = Human(durMs),
                url = has ? "https://music.163.com/song?id=" + id : "",
                id = has ? id.ToString() : "",
                isVideo = false,
                isAdvertisement = false,
                inLibrary = false,
            },
        };
        return JsonSerializer.Serialize(payload);
    }

    /// <summary>设置「用当前歌词替换歌手名」时，把 artist 位置换成当前歌词行；无歌词回退歌手名。</summary>
    private string LyricAuthor(string artist)
    {
        bool on;
        try { on = !AppServices.Config.Get("App", "ui_6klabs_lyric", "false").Equals("false", StringComparison.OrdinalIgnoreCase); }
        catch { return artist; }
        if (!on) return artist;
        var line = LyricLine;
        return string.IsNullOrWhiteSpace(line) ? artist : line;
    }

    /// <summary>6K 的 repeatType 只有 NONE / ALL / ONE 三档；本项目 order/random/single 映射过去。</summary>
    private static string RepeatType(string mode) => mode switch
    {
        "single" => "ONE",
        "order" => "NONE",
        _ => "ALL",
    };

    private static string Human(long ms)
    {
        var t = TimeSpan.FromMilliseconds(Math.Max(0, ms));
        return $"{(int)t.TotalMinutes}:{t.Seconds:D2}";
    }

    private static async Task WriteTextAsync(HttpListenerResponse res, int code, string text)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        res.StatusCode = code;
        res.ContentType = "text/plain; charset=utf-8";
        res.ContentLength64 = bytes.Length;
        await res.OutputStream.WriteAsync(bytes).ConfigureAwait(false);
        res.Close();
    }

    public void Dispose()
    {
        try { _cts?.Cancel(); } catch { }
        try { _listener?.Stop(); } catch { }
        try { _listener?.Close(); } catch { }
        _listener = null;
        _cts?.Dispose();
        _cts = null;
    }
}
