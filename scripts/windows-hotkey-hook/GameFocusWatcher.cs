using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32;

/// <summary>
/// Keeps a cached "the focused window is a game" flag. It polls on its own thread
/// because the keyboard hook callback must return at once and only reads the flag.
/// </summary>
internal static class GameFocusWatcher
{
    private const int PollMs = 150;
    // The same window can go full screen, or be added to the Windows list, later on.
    private const long RecheckMs = 2000;
    private const string GameListKey = @"System\GameConfigStore\Children";
    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint MonitorDefaultToNearest = 2;
    private const int QunsRunningD3dFullScreen = 3;

    private static volatile bool _gameFocused;
    private static Thread? _thread;

    public static bool GameFocused => _gameFocused;

    public static void Start()
    {
        if (_thread is not null)
        {
            return;
        }

        _thread = new Thread(Watch) { IsBackground = true, Name = "dictray-game-focus" };
        _thread.Start();
    }

    private static void Watch()
    {
        var lastWindow = IntPtr.Zero;
        var checkedAt = 0L;
        while (true)
        {
            var window = GetForegroundWindow();
            var now = Environment.TickCount64;
            if (window != lastWindow || now - checkedAt >= RecheckMs)
            {
                lastWindow = window;
                checkedAt = now;
                try
                {
                    _gameFocused = Inspect(window) is { } app && GameRules.IsGame(app);
                }
                catch
                {
                    // When in doubt the shortcut keeps working.
                    _gameFocused = false;
                }
            }

            Thread.Sleep(PollMs);
        }
    }

    public static FocusedApp? Inspect(IntPtr window)
    {
        var exePath = window == IntPtr.Zero ? "" : ExePathOf(window);
        if (exePath.Length == 0)
        {
            return null;
        }

        var fullScreen = CoversMonitor(window);
        return new FocusedApp(
            exePath,
            fullScreen,
            fullScreen && SHQueryUserNotificationState(out var state) == 0 && state == QunsRunningD3dFullScreen,
            ListedByWindows(exePath));
    }

    private static string ExePathOf(IntPtr window)
    {
        GetWindowThreadProcessId(window, out var processId);
        var process = OpenProcess(ProcessQueryLimitedInformation, false, processId);
        if (process == IntPtr.Zero)
        {
            return "";
        }

        try
        {
            var path = new StringBuilder(1024);
            var size = path.Capacity;
            return QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString() : "";
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static bool CoversMonitor(IntPtr window)
    {
        var info = new MonitorInfo { Size = Marshal.SizeOf<MonitorInfo>() };
        return GetWindowRect(window, out var rect)
            && GetMonitorInfo(MonitorFromWindow(window, MonitorDefaultToNearest), ref info)
            && rect.Left <= info.Monitor.Left
            && rect.Top <= info.Monitor.Top
            && rect.Right >= info.Monitor.Right
            && rect.Bottom >= info.Monitor.Bottom;
    }

    /// <summary>The games Windows recognised on this PC, kept for Game Bar and Game Mode.</summary>
    private static bool ListedByWindows(string exePath)
    {
        using var games = Registry.CurrentUser.OpenSubKey(GameListKey);
        foreach (var name in games?.GetSubKeyNames() ?? [])
        {
            using var game = games!.OpenSubKey(name);
            if (string.Equals(game?.GetValue("MatchedExeFullPath") as string, exePath, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public int Size;
        public Rect Monitor;
        public Rect Work;
        public uint Flags;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out Rect rect);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);

    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")]
    private static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

    [DllImport("shell32.dll")]
    private static extern int SHQueryUserNotificationState(out int state);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", EntryPoint = "QueryFullProcessImageNameW", CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int size);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}
