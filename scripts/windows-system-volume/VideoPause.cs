using System.Diagnostics;
using System.Text.RegularExpressions;

/// <summary>What a system media session says about itself right now.</summary>
internal sealed record MediaSnapshot(
    string Title,
    bool DeclaredVideo,
    bool Playing,
    bool Paused,
    bool CanPause,
    TimeSpan Position,
    /// <summary>
    /// Where a playing video is by now: Position dates from UpdatedAt, which
    /// can be minutes ago. Null when the player gives no usable timeline.
    /// </summary>
    TimeSpan? LivePosition = null,
    DateTimeOffset UpdatedAt = default,
    double PlaybackRate = 1);

internal sealed record AppWindow(uint ProcessId, string ProcessName, string Title);

/// <summary>A session identified as video. WindowProcessId is 0 for a native app.</summary>
internal sealed record VideoMatch(string AppId, uint WindowProcessId);

internal interface IMediaSession
{
    string AppId { get; }
    event Action? PlaybackChanged;
    /// <summary>Read at once, so changes in quick succession are not mixed up.</summary>
    bool IsPaused { get; }
    Task<MediaSnapshot?> ReadAsync();
    Task<bool> PauseAsync();
    Task<bool> PlayAsync();
}

internal interface IMediaSystem
{
    Task<IReadOnlyList<IMediaSession>> SessionsAsync();
    IReadOnlyList<AppWindow> Windows();
}

/// <summary>The already ducked audio of the videos being paused.</summary>
internal interface IVideoAudio
{
    void FadeOut(IReadOnlyList<VideoMatch> videos, CancellationToken cancel);
    void Lift(IReadOnlyList<VideoMatch> videos, float level);
}

/// <summary>
/// Decides what counts as video. Anything not positively identified is not.
///
/// The playback type is only worth something from native apps: Chromium
/// reports every page as Music, YouTube included. For a browser, the media
/// title has to be the title of a window showing a known video site, which
/// also means the video's tab is the one on screen in that window. YouTube
/// installed as an app is the exception: its session carries the app's own id
/// and its window is only titled "YouTube".
/// </summary>
internal static class VideoRules
{
    private static readonly (string AppIdPrefix, string ProcessName)[] Browsers =
    [
        ("Chrome", "chrome"),
        ("MSEdge", "msedge")
    ];

    private static readonly string[] VideoSiteSuffixes =
    [
        " - YouTube",
        " on Vimeo",
        " | Videos & Movies on Vimeo"
    ];

    // Derived from the app's web address, so it is the same on every machine.
    // YouTube Music has another one.
    private const string YouTubeWebAppId = "agimnkijcaahngcdmfeangaknmldooml";
    private const string WebAppMarker = "._crx_";

    // Never paused, whatever they report.
    private static readonly string[] CallApps =
    [
        "teams", "zoom", "webex", "skype", "slack", "discord", "whatsapp",
        "telegram", "signal", "messenger", "facetime", "gotomeeting", "ringcentral"
    ];

    private static readonly Regex NotificationCount = new(@"^\(\d+\+?\)\s+", RegexOptions.CultureInvariant);

    public static VideoMatch? Identify(string appId, MediaSnapshot media, IReadOnlyList<AppWindow> windows)
    {
        if (!media.Playing || !media.CanPause || string.IsNullOrWhiteSpace(appId))
        {
            return null;
        }

        foreach (var (prefix, processName) in Browsers)
        {
            if (!appId.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            var own = windows.Where((candidate) =>
                candidate.ProcessName.Equals(processName, StringComparison.OrdinalIgnoreCase)).ToArray();
            if (IsYouTubeWebApp(appId))
            {
                // The window only tells which browser process to fade. Without
                // one the video still pauses, from the ducked level.
                var app = own.FirstOrDefault((candidate) => Normalize(candidate.Title) == "YouTube")
                    ?? own.FirstOrDefault((candidate) => IsYouTubeTitle(Normalize(candidate.Title)));
                return new VideoMatch(appId, app?.ProcessId ?? 0);
            }
            var window = own.FirstOrDefault((candidate) => ShowsVideo(candidate.Title, media.Title));
            return window == null ? null : new VideoMatch(appId, window.ProcessId);
        }

        if (!media.DeclaredVideo
            || CallApps.Any((name) => appId.Contains(name, StringComparison.OrdinalIgnoreCase)))
        {
            return null;
        }
        return new VideoMatch(appId, 0);
    }

    /// <summary>Whether what we paused is still exactly as we left it.</summary>
    public static bool ShouldResume(string pausedTitle, TimeSpan? pausedAt, MediaSnapshot? now)
    {
        return now is { Paused: true }
            && now.Title == pausedTitle
            && (pausedAt == null || (now.Position - pausedAt.Value).Duration() < TimeSpan.FromMilliseconds(500));
    }

    /// <summary>
    /// Whether the user moved within the video since it was playing at
    /// "before". Small moves go unnoticed: a player's own position is not exact.
    /// </summary>
    public static bool Moved(MediaSnapshot before, MediaSnapshot paused, TimeSpan pauseTook)
    {
        // Same update time: the player has not reported where it stopped yet.
        if (before.LivePosition is not { } expected || paused.UpdatedAt == before.UpdatedAt)
        {
            return false;
        }
        // The video played on until the pause landed.
        var tolerance = TimeSpan.FromSeconds(2);
        return paused.Position < expected - tolerance
            || paused.Position > expected + pauseTook * Math.Max(before.PlaybackRate, 0) + tolerance;
    }

    /// <summary>
    /// Windows gets a shortened id, with characters cut from the middle
    /// (agimnkijcamfeangaknmldooml), so both ends have to fit the full one.
    /// </summary>
    private static bool IsYouTubeWebApp(string appId)
    {
        var marker = appId.IndexOf(WebAppMarker, StringComparison.OrdinalIgnoreCase);
        if (marker < 0)
        {
            return false;
        }
        var id = appId[(marker + WebAppMarker.Length)..].TrimStart('_').Split('.')[0];
        if (id.Length < 20 || id.Length > YouTubeWebAppId.Length)
        {
            return false;
        }
        var start = 0;
        while (start < id.Length && id[start] == YouTubeWebAppId[start])
        {
            start++;
        }
        return YouTubeWebAppId.EndsWith(id[start..], StringComparison.Ordinal);
    }

    private static bool IsYouTubeTitle(string title) =>
        title.StartsWith("YouTube - ", StringComparison.Ordinal)
        || title.EndsWith(" - YouTube", StringComparison.Ordinal);

    private static bool ShowsVideo(string windowTitle, string mediaTitle)
    {
        var media = Normalize(mediaTitle);
        if (media.Length == 0)
        {
            return false;
        }

        var window = Normalize(windowTitle);
        if (!window.StartsWith(media, StringComparison.Ordinal))
        {
            window = NotificationCount.Replace(window, "");
        }
        if (!window.StartsWith(media, StringComparison.Ordinal))
        {
            return false;
        }

        var site = window[media.Length..];
        foreach (var suffix in VideoSiteSuffixes)
        {
            if (!site.StartsWith(suffix, StringComparison.Ordinal))
            {
                continue;
            }
            // What follows is the browser's own part (" - Google Chrome").
            var rest = site[suffix.Length..];
            return rest.Length == 0
                || (rest[0] == ' ' && !rest.StartsWith(" Music", StringComparison.OrdinalIgnoreCase));
        }
        return false;
    }

    private static string Normalize(string value) => Regex.Replace(value ?? "", @"\s+", " ").Trim();
}

/// <summary>
/// Pauses videos in the background once everything is ducked, and resumes only
/// what it paused. Begin, Cancel and ResumeAsync are called from one thread.
/// </summary>
internal sealed class VideoPauser(IMediaSystem system, IVideoAudio audio, int pollMs = 20, int settleMs = 250, int confirmMs = 1500)
{
    private sealed class HeldVideo
    {
        public required IMediaSession Session { get; init; }
        public required string Title { get; init; }
        public required MediaSnapshot Before { get; init; }
        public required TimeSpan ConfirmWithin { get; init; }
        public TimeSpan? PausedAt { get; set; }
        private readonly object _lock = new();
        private readonly Stopwatch _sinceHeld = Stopwatch.StartNew();
        private TimeSpan? _deadline;
        private TimeSpan _pauseTook;
        private bool _paused;
        private bool _touched;

        public bool HasPaused
        {
            get { lock (_lock) { return _paused; } }
        }

        public bool Touched
        {
            get { lock (_lock) { return _touched; } }
        }

        /// <summary>The player answered our request: the pause has to show soon.</summary>
        public void Requested()
        {
            lock (_lock) { _deadline = _sinceHeld.Elapsed + ConfirmWithin; }
        }

        public bool Moved(MediaSnapshot paused)
        {
            lock (_lock) { return VideoRules.Moved(Before, paused, _pauseTook); }
        }

        public void Touch()
        {
            lock (_lock) { _touched = true; }
        }

        /// <summary>
        /// The first pause after our request is ours, unless it comes too late:
        /// then the player ignored us and the user paused it. Anything but
        /// paused after that is the user's doing, even if they pause again.
        /// </summary>
        public void Observe()
        {
            lock (_lock)
            {
                try
                {
                    var paused = Session.IsPaused;
                    if (_paused)
                    {
                        _touched |= !paused;
                    }
                    else if (_sinceHeld.Elapsed > _deadline)
                    {
                        _touched = true;
                    }
                    else if (paused)
                    {
                        _paused = true;
                        _pauseTook = _sinceHeld.Elapsed;
                    }
                }
                catch
                {
                    _touched = true; // The app closed.
                }
            }
        }
    }

    private readonly List<HeldVideo> _held = [];
    // Everything already handled during this duck: a video the user starts
    // again while dictating is not paused a second time.
    private readonly HashSet<(string AppId, string Title)> _handled = [];
    private CancellationTokenSource? _cancel;
    private Task _work = Task.CompletedTask;

    public void Begin(float level)
    {
        Cancel();
        var source = new CancellationTokenSource();
        _cancel = source;
        _work = Task.Run(async () =>
        {
            try
            {
                await PauseVideosAsync(level, source.Token);
            }
            catch (OperationCanceledException)
            {
                // Dictation ended during the fade.
            }
            catch (Exception error)
            {
                Console.Error.WriteLine($"Video pausing failed: {error.Message}");
            }
        });
    }

    /// <summary>Stops a fade in progress and waits for it to let go of the volumes.</summary>
    public void Cancel()
    {
        _cancel?.Cancel();
        _work.GetAwaiter().GetResult();
        _cancel?.Dispose();
        _cancel = null;
        _work = Task.CompletedTask;
    }

    /// <summary>For tests: the background work of the last Begin.</summary>
    public Task Work => _work;

    public async Task<int> ResumeAsync()
    {
        var held = _held.ToArray();
        _held.Clear();
        _handled.Clear();
        var resumed = await Task.WhenAll(held.Select(ResumeOneAsync));
        return resumed.Count((value) => value);
    }

    private async Task PauseVideosAsync(float level, CancellationToken cancel)
    {
        var sessions = await system.SessionsAsync();
        var windows = sessions.Count > 0 ? system.Windows() : [];
        var videos = new List<(IMediaSession Session, string Title, VideoMatch Match)>();
        foreach (var session in sessions)
        {
            var media = await session.ReadAsync();
            if (media != null
                && !_handled.Contains((session.AppId, media.Title))
                && VideoRules.Identify(session.AppId, media, windows) is { } match)
            {
                videos.Add((session, media.Title, match));
            }
        }
        if (videos.Count == 0)
        {
            return;
        }

        cancel.ThrowIfCancellationRequested();
        var matches = videos.Select((video) => video.Match).ToArray();
        try
        {
            audio.FadeOut(matches, cancel);
            var paused = new List<HeldVideo>();
            foreach (var (session, title, _) in videos)
            {
                cancel.ThrowIfCancellationRequested();
                // Paused or changed by the user during the fade: not ours.
                var now = await session.ReadAsync();
                if (now is not { Playing: true } || now.Title != title)
                {
                    continue;
                }
                cancel.ThrowIfCancellationRequested();
                _handled.Add((session.AppId, title));
                var video = new HeldVideo
                {
                    Session = session,
                    Title = title,
                    Before = now,
                    ConfirmWithin = TimeSpan.FromMilliseconds(confirmMs)
                };
                // Held before the request goes out: even if it reports a
                // failure, a pause that lands anyway is undone.
                _held.Add(video);
                session.PlaybackChanged += video.Observe;
                try
                {
                    await session.PauseAsync();
                }
                finally
                {
                    video.Requested();
                }
                paused.Add(video);
            }

            foreach (var video in paused)
            {
                await WaitUntilPausedAsync(video, cancel);
            }
            // Players report the final position, and drain their audio
            // buffer, a moment after they report the pause.
            await Task.Delay(settleMs, cancel);
            foreach (var video in paused)
            {
                if (await video.Session.ReadAsync() is { Paused: true } settled)
                {
                    if (video.Moved(settled))
                    {
                        video.Touch();
                    }
                    video.PausedAt = settled.Position;
                }
            }
        }
        finally
        {
            // From silent back to the ducked level, so other sound from the
            // same app, or a video the user starts again, is ducked and not
            // mute. When cancelled, the next duck or restore sets the volume.
            if (!cancel.IsCancellationRequested)
            {
                audio.Lift(matches, level);
            }
        }
    }

    private async Task<bool> ResumeOneAsync(HeldVideo video)
    {
        try
        {
            // When dictation ended right after the request, let the pause land
            // first, or the video would stop after we let go of it.
            await WaitUntilPausedAsync(video, CancellationToken.None);
            video.Session.PlaybackChanged -= video.Observe;
            var now = await video.Session.ReadAsync();
            return !video.Touched
                && VideoRules.ShouldResume(video.Title, video.PausedAt, now)
                // Dictation ended before the position settled.
                && (video.PausedAt != null || !video.Moved(now!))
                && await video.Session.PlayAsync();
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Resuming a video failed: {error.Message}");
            return false;
        }
    }

    private async Task WaitUntilPausedAsync(HeldVideo video, CancellationToken cancel)
    {
        // Ends by itself: past its deadline a video counts as touched.
        while (true)
        {
            video.Observe();
            if (video.HasPaused || video.Touched)
            {
                return;
            }
            await Task.Delay(pollMs, cancel);
        }
    }
}
