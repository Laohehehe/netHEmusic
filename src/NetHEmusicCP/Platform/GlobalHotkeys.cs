using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using netHEmusic.Core;
using netHEmusic.Core.Logging;

namespace netHEmusic.Platform;

/// <summary>
/// 全局快捷键：用 RegisterHotKey 注册系统热键，靠 comctl32 的 SetWindowSubclass 挂一层 WndProc
/// 收 WM_HOTKEY，再回调到 MainWindow 转发给前端（与窗口内快捷键走同一个 runHotkey）。
/// 注册的键来自配置 [App] 的 hk_g_* （全局列，与软件内 hk_* 分开）。
/// </summary>
internal static class GlobalHotkeys
{
    private const uint WM_HOTKEY = 0x0312;
    private const uint MOD_ALT = 0x0001, MOD_CONTROL = 0x0002, MOD_SHIFT = 0x0004, MOD_NOREPEAT = 0x4000;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    [DllImport("comctl32.dll", SetLastError = true)]
    private static extern bool SetWindowSubclass(IntPtr hWnd, SubclassProc pfnSubclass, UIntPtr uIdSubclass, UIntPtr dwRefData);

    [DllImport("comctl32.dll")]
    private static extern IntPtr DefSubclassProc(IntPtr hWnd, uint uMsg, IntPtr wParam, IntPtr lParam);

    private delegate IntPtr SubclassProc(IntPtr hWnd, uint uMsg, IntPtr wParam, IntPtr lParam, UIntPtr uIdSubclass, UIntPtr dwRefData);

    // 全局列支持的动作（歌词页两个动作不支持全局，前端也不给设）
    private static readonly string[] Actions =
    {
        "hk_g_play", "hk_g_next", "hk_g_prev", "hk_g_volup", "hk_g_voldn", "hk_g_mute"
    };

    // 必须保持引用，否则委托会被 GC 回收
    private static SubclassProc? _proc;
    private static IntPtr _hwnd = IntPtr.Zero;
    private static readonly List<int> _ids = new();
    private static readonly Dictionary<int, string> _idToAction = new();

    /// <summary>热键触发回调：action 是前端 runHotkey 能识别的 hk_* 名（hk_g_play → hk_play）。</summary>
    public static Action<string>? OnHotkey;

    public static void Attach(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return;
        if (hwnd == _hwnd) { Reapply(); return; }
        try
        {
            _proc = WndProc;
            // 与 WindowMenuBlocker 用不同的子类化 id（它用 0，这里用 1）
            if (SetWindowSubclass(hwnd, _proc, (UIntPtr)1, UIntPtr.Zero))
            {
                _hwnd = hwnd;
                LogManager.Log("[全局热键] 窗口子类化已挂载");
                Reapply();
            }
            else LogManager.Log("[全局热键] SetWindowSubclass 失败: " + Marshal.GetLastWin32Error());
        }
        catch (Exception e) { LogManager.Log("[全局热键] 初始化失败: " + e.Message); }
    }

    /// <summary>按配置重新注册所有全局热键（关闭开关 / 改绑键值后调用）。</summary>
    public static void Reapply()
    {
        if (_hwnd == IntPtr.Zero) return;
        try
        {
            foreach (var oldId in _ids) { try { UnregisterHotKey(_hwnd, oldId); } catch { } }
            _ids.Clear(); _idToAction.Clear();

            bool on = AppServices.Config.Get("App", "ui_global_hotkey", "false").Equals("true", StringComparison.OrdinalIgnoreCase);
            if (!on) { LogManager.Log("[全局热键] 开关关闭，已清空注册"); return; }

            int id = 1;
            foreach (var action in Actions)
            {
                var val = AppServices.Config.Get("App", action, "");
                if (string.IsNullOrWhiteSpace(val) || val.Equals("none", StringComparison.OrdinalIgnoreCase)) { id++; continue; }
                if (!TryParse(val, out var mods, out var vk)) { LogManager.Log($"[全局热键] 无法解析 {action}={val}"); id++; continue; }
                if (!RegisterHotKey(_hwnd, id, mods, vk))
                {
                    LogManager.Log($"[全局热键] 注册失败 {action}={val}（可能被其它程序占用）error={Marshal.GetLastWin32Error()}");
                    id++; continue;
                }
                _ids.Add(id);
                _idToAction[id] = "hk_" + action.Substring(5);   // hk_g_play → hk_play
                LogManager.Log($"[全局热键] 已注册 {action}={val} id={id}");
                id++;
            }
        }
        catch (Exception e) { LogManager.Log("[全局热键] 注册异常: " + e.Message); }
    }

    private static IntPtr WndProc(IntPtr hWnd, uint uMsg, IntPtr wParam, IntPtr lParam, UIntPtr uIdSubclass, UIntPtr dwRefData)
    {
        if (uMsg == WM_HOTKEY)
        {
            try
            {
                var id = wParam.ToInt32();
                if (_idToAction.TryGetValue(id, out var action))
                {
                    var cb = OnHotkey;
                    if (cb != null) cb(action);
                }
            }
            catch { }
            return IntPtr.Zero;
        }
        return DefSubclassProc(hWnd, uMsg, wParam, lParam);
    }

    /// <summary>解析前端 evKeyName 的键名（如 "Ctrl+Alt+ArrowRight" / "Space"）为 MOD + VK。</summary>
    private static bool TryParse(string s, out uint mods, out uint vk)
    {
        mods = 0; vk = 0;
        var parts = s.Split('+', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0) return false;
        foreach (var raw in parts)
        {
            var p = raw.Trim();
            if (p.Length == 0) continue;
            if (p.Equals("Ctrl", StringComparison.OrdinalIgnoreCase)) { mods |= MOD_CONTROL; continue; }
            if (p.Equals("Alt", StringComparison.OrdinalIgnoreCase)) { mods |= MOD_ALT; continue; }
            if (p.Equals("Shift", StringComparison.OrdinalIgnoreCase)) { mods |= MOD_SHIFT; continue; }
            if (!KeyToVk(p, out vk)) return false;
        }
        if (vk == 0) return false;
        mods |= MOD_NOREPEAT;
        return true;
    }

    private static bool KeyToVk(string k, out uint vk)
    {
        vk = 0;
        if (k.Length == 1)
        {
            char c = char.ToUpperInvariant(k[0]);
            if (c >= 'A' && c <= 'Z') { vk = (uint)c; return true; }
            if (c >= '0' && c <= '9') { vk = (uint)c; return true; }
        }
        if (k.Length >= 2 && k.Length <= 3 && (k[0] == 'F' || k[0] == 'f') && int.TryParse(k.Substring(1), out var fn) && fn >= 1 && fn <= 24)
        {
            vk = (uint)(0x70 + fn - 1); return true;
        }
        if (k.StartsWith("Numpad", StringComparison.OrdinalIgnoreCase) && int.TryParse(k.Substring(6), out var np) && np >= 0 && np <= 9)
        {
            vk = (uint)(0x60 + np); return true;
        }
        switch (k.ToLowerInvariant())
        {
            case "space": vk = 0x20; return true;
            case "enter": case "numpadenter": vk = 0x0D; return true;
            case "escape": vk = 0x1B; return true;
            case "backspace": vk = 0x08; return true;
            case "tab": vk = 0x09; return true;
            case "delete": vk = 0x2E; return true;
            case "insert": vk = 0x2D; return true;
            case "home": vk = 0x24; return true;
            case "end": vk = 0x23; return true;
            case "pageup": vk = 0x21; return true;
            case "pagedown": vk = 0x22; return true;
            case "arrowleft": vk = 0x25; return true;
            case "arrowup": vk = 0x26; return true;
            case "arrowright": vk = 0x27; return true;
            case "arrowdown": vk = 0x28; return true;
            case "pause": vk = 0x13; return true;
            case "printscreen": vk = 0x2C; return true;
            case "scrolllock": vk = 0x91; return true;
            case "capslock": vk = 0x14; return true;
            case "backquote": vk = 0xC0; return true;
            case "minus": vk = 0xBD; return true;
            case "equal": vk = 0xBB; return true;
            case "bracketleft": vk = 0xDB; return true;
            case "bracketright": vk = 0xDD; return true;
            case "backslash": vk = 0xDC; return true;
            case "semicolon": vk = 0xBA; return true;
            case "quote": vk = 0xDE; return true;
            case "comma": vk = 0xBC; return true;
            case "period": vk = 0xBE; return true;
            case "slash": vk = 0xBF; return true;
            case "numlock": vk = 0x90; return true;
            case "audioplaypause": case "mediaplaypause": vk = 0xB3; return true;
            case "mediatracknext": case "mediatracknexttrack": vk = 0xB0; return true;
            case "mediatrackprev": case "mediatrackprevioustrack": vk = 0xB1; return true;
            case "mediastop": vk = 0xB2; return true;
            case "audiovolumeup": vk = 0xAF; return true;
            case "audiovolumedown": vk = 0xAE; return true;
            case "audiovolumemute": vk = 0xAD; return true;
            default: return false;
        }
    }
}
