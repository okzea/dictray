using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Windows.Media;
using Windows.Media.Control;

/// <summary>The media sessions behind the Windows volume flyout, and the windows on screen.</summary>
internal sealed class WindowsMediaSystem : IMediaSystem
{
    private GlobalSystemMediaTransportControlsSessionManager? _manager;

    public async Task<IReadOnlyList<IMediaSession>> SessionsAsync()
    {
        _manager ??= await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
        return _manager.GetSessions().Select((session) => (IMediaSession)new Session(session)).ToArray();
    }

    public IReadOnlyList<AppWindow> Windows()
    {
        var windows = new List<AppWindow>();
        var names = new Dictionary<uint, string>();
        EnumWindows((handle, _) =>
        {
            var title = new StringBuilder(1024);
            if (!IsWindowVisible(handle) || GetWindowText(handle, title, title.Capacity) == 0)
            {
                return true;
            }
            GetWindowThreadProcessId(handle, out var pid);
            if (!names.TryGetValue(pid, out var name))
            {
                names[pid] = name = ProcessNameOf(pid);
            }
            windows.Add(new AppWindow(pid, name, title.ToString()));
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    /// <summary>Whether a process belongs to the app that owns a media session.</summary>
    public static bool ProcessIsApp(uint pid, string appId)
    {
        // Unpackaged apps without an id of their own report their file name.
        if (appId.Equals($"{ProcessNameOf(pid)}.exe", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        var handle = OpenProcess(ProcessQueryLimitedInformation, false, pid);
        if (handle == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            var length = 512u;
            var id = new StringBuilder((int)length);
            return GetApplicationUserModelId(handle, ref length, id) == 0
                && appId.Equals(id.ToString(), StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    private static string ProcessNameOf(uint pid)
    {
        try
        {
            using var process = Process.GetProcessById((int)pid);
            return process.ProcessName;
        }
        catch
        {
            return "";
        }
    }

    private sealed class Session(GlobalSystemMediaTransportControlsSession session) : IMediaSession
    {
        private Action? _playbackChanged;

        public string AppId { get; } = session.SourceAppUserModelId ?? "";

        public event Action? PlaybackChanged
        {
            add
            {
                if (_playbackChanged == null)
                {
                    session.PlaybackInfoChanged += OnPlaybackInfoChanged;
                }
                _playbackChanged += value;
            }
            remove
            {
                _playbackChanged -= value;
                if (_playbackChanged == null)
                {
                    session.PlaybackInfoChanged -= OnPlaybackInfoChanged;
                }
            }
        }

        public bool IsPaused =>
            session.GetPlaybackInfo().PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused;

        public async Task<MediaSnapshot?> ReadAsync()
        {
            try
            {
                var info = session.GetPlaybackInfo();
                var media = await session.TryGetMediaPropertiesAsync();
                if (info == null || media == null)
                {
                    return null;
                }
                var timeline = session.GetTimelineProperties();
                return new MediaSnapshot(
                    media.Title ?? "",
                    info.PlaybackType == MediaPlaybackType.Video,
                    info.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing,
                    info.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Paused,
                    info.Controls?.IsPauseEnabled == true,
                    timeline?.Position ?? TimeSpan.Zero,
                    LivePosition(info, timeline),
                    timeline?.LastUpdatedTime ?? default,
                    info.PlaybackRate ?? 1);
            }
            catch
            {
                return null; // The app closed.
            }
        }

        private static TimeSpan? LivePosition(
            GlobalSystemMediaTransportControlsSessionPlaybackInfo info,
            GlobalSystemMediaTransportControlsSessionTimelineProperties? timeline)
        {
            // Players without a timeline leave the update time at its default, in 1601.
            if (timeline == null || timeline.LastUpdatedTime.Year < 2000)
            {
                return null;
            }
            var age = DateTimeOffset.UtcNow - timeline.LastUpdatedTime;
            var live = timeline.Position + age * (info.PlaybackRate ?? 1);
            return timeline.EndTime > TimeSpan.Zero && live > timeline.EndTime ? timeline.EndTime : live;
        }

        public async Task<bool> PauseAsync() => await session.TryPauseAsync();

        public async Task<bool> PlayAsync() => await session.TryPlayAsync();

        private void OnPlaybackInfoChanged(GlobalSystemMediaTransportControlsSession sender, PlaybackInfoChangedEventArgs args)
        {
            _playbackChanged?.Invoke();
        }
    }

    private const uint ProcessQueryLimitedInformation = 0x1000;

    private delegate bool EnumWindowsCallback(IntPtr handle, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr handle);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr handle, StringBuilder text, int maxCount);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder id);
}
