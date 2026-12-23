// Runs the decision and restore logic of VideoPause.cs against fake players,
// and the crash record of VolumeRecord.cs.
// Prints one "ok NAME" or "not ok NAME: why" line per case; see
// tests/video-pause.test.mjs.
const string Tail = " - Google Chrome";
var failures = 0;

void Case(string name, Action body)
{
    try
    {
        body();
        Console.WriteLine($"ok {name}");
    }
    catch (Exception error)
    {
        failures++;
        Console.WriteLine($"not ok {name}: {error.Message}");
    }
}

void Is<T>(T actual, T expected, string what)
{
    if (!EqualityComparer<T>.Default.Equals(actual, expected))
    {
        throw new Exception($"{what}: expected {expected}, got {actual}");
    }
}

bool IsVideo(string appId, string mediaTitle, string windowTitle, bool declared = false, bool playing = true, string process = "chrome") =>
    VideoRules.Identify(
        appId,
        new MediaSnapshot(mediaTitle, declared, playing, !playing, true, TimeSpan.Zero),
        [new AppWindow(7, process, windowTitle)]) != null;

Case("identifies video sites from the window that shows them", () =>
{
    Is(IsVideo("Chrome", "Big Buck Bunny", "Big Buck Bunny - YouTube" + Tail), true, "YouTube");
    Is(IsVideo("Chrome", "Big Buck Bunny", "(3) Big Buck Bunny - YouTube" + Tail), true, "notification count");
    Is(IsVideo("Chrome", "(1) Big  Buck Bunny", "(1) Big Buck Bunny - YouTube" + Tail), true, "own number and spaces");
    Is(IsVideo("Chrome", "The Player", "The Player | Videos & Movies on Vimeo" + Tail), true, "Vimeo");
    Is(IsVideo("MSEdge", "Big Buck Bunny", "Big Buck Bunny - YouTube and 2 more pages - Personal - Microsoft Edge", process: "msedge"), true, "Edge");
});

Case("identifies the installed YouTube app from its id", () =>
{
    var media = new MediaSnapshot("Some video", false, true, false, true, TimeSpan.Zero);
    AppWindow[] windows =
    [
        new AppWindow(3, "chrome", "Inbox - Google Chrome"),
        new AppWindow(4, "notepad", "YouTube"),
        new AppWindow(7, "chrome", "YouTube")
    ];
    uint? Fades(string appId, params AppWindow[] shown) => VideoRules.Identify(appId, media, shown)?.WindowProcessId;

    Is(Fades("Chrome._crx_agimnkijcamfeangaknmldooml", windows), 7u, "as Windows reports it");
    Is(Fades("Chrome._crx_agimnkijcaahngcdmfeangaknmldooml", windows), 7u, "full id");
    Is(Fades("MSEdge._crx_agimnkijcamfeangaknmldooml", new AppWindow(9, "msedge", "YouTube - Some video")), 9u, "Edge");
    Is(Fades("Chrome._crx_agimnkijcamfeangaknmldooml"), 0u, "no window found");
    Is(VideoRules.Identify("Chrome._crx_agimnkijcamfeangaknmldooml", media with { Playing = false, Paused = true }, windows), null, "paused");
    Is(VideoRules.Identify("Chrome._crx_agimnkijcamfeangaknmldooml", media with { CanPause = false }, windows), null, "cannot pause");
    // YouTube Music, full and shortened, then another app (Google News).
    Is(Fades("Chrome._crx_cinhimbnkkaeohfgghhklpknlkffjgod", windows), null, "YouTube Music, full id");
    Is(Fades("Chrome._crx_cinhimbnkkghhklpknlkffjgod", windows), null, "YouTube Music");
    Is(Fades("Chrome._crx_kfgapjallbgmlhlhokknljkgho", windows), null, "another app");
    Is(Fades("Chrome._crx_agimnkijcaooml", windows), null, "too short to tell");
});

Case("leaves music, calls and anything unsure alone", () =>
{
    Is(IsVideo("Chrome", "A Song", "A Song - YouTube Music" + Tail), false, "YouTube Music");
    Is(IsVideo("Chrome", "A Song", "YouTube Music" + Tail), false, "YouTube Music home");
    Is(IsVideo("Chrome", "A Song", "Other Video - YouTube" + Tail), false, "another tab plays");
    Is(IsVideo("Chrome", "Awake", "Awake | Tycho" + Tail), false, "music site");
    Is(IsVideo("Chrome", "Radio", "Radio" + Tail), false, "unknown site");
    Is(IsVideo("Chrome", "Radio", "Radio" + Tail, declared: true), false, "browser playback type");
    Is(IsVideo("Chrome", "Meet", "Meet - abc" + Tail), false, "browser call");
    Is(IsVideo("Chrome", "", " - YouTube" + Tail), false, "no title");
    Is(IsVideo("Chrome", "Clip", "Clip - YouTube", process: "notepad"), false, "not the browser's window");
    Is(IsVideo("SpotifyAB.SpotifyMusic_x!Spotify", "A Song", ""), false, "Spotify");
    Is(IsVideo("MSTeams_8wekyb3d8bbwe!MSTeams", "Call", "", declared: true), false, "Teams");
    Is(IsVideo("5319275A.WhatsAppDesktop_x!App", "Call", "", declared: true), false, "WhatsApp");
});

Case("trusts a native app that declares video, only while it plays", () =>
{
    Is(IsVideo("Microsoft.ZuneMusic_x!Microsoft.ZuneMusic", "Film", "", declared: true), true, "video");
    Is(IsVideo("Microsoft.ZuneMusic_x!Microsoft.ZuneMusic", "Song", ""), false, "music");
    Is(IsVideo("Microsoft.ZuneMusic_x!Microsoft.ZuneMusic", "Film", "", declared: true, playing: false), false, "paused");
});

Case("fades out, pauses, lifts to the ducked level, then resumes", () =>
{
    var world = new World();
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    Is(string.Join(" ", world.Log), "fade pause lift:0.3", "order");
    Is(pauser.ResumeAsync().Result, 1, "resumed");
    Is(world.Video.Playing, true, "playing");
    Is(pauser.ResumeAsync().Result, 0, "second restore");
});

Case("music is never paused or faded", () =>
{
    var world = new World { Site = " - YouTube Music" };
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Log.Count, 0, "actions");
});

Case("a dictation that ends during the fade never pauses", () =>
{
    var world = new World { FadeMs = 2000 };
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Fading.Wait();
    var watch = System.Diagnostics.Stopwatch.StartNew();
    pauser.Cancel();
    Is(watch.ElapsedMilliseconds < 500, true, "stops at once");
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, true, "playing");
    Is(string.Join(" ", world.Log), "fade", "actions");
});

Case("a dictation that ends before the pause lands still resumes", () =>
{
    var world = new World();
    world.Video.PauseDelayMs = 200;
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Video.PauseAsked.Wait();
    pauser.Cancel();
    Is(world.Video.Playing, true, "pause still on its way");
    Is(pauser.ResumeAsync().Result, 1, "resumed");
    Is(world.Video.Playing, true, "playing");
});

Case("a video paused by the user during the fade stays paused", () =>
{
    var world = new World();
    world.OnFade = () => world.Video.Set(playing: false);
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, false, "playing");
    Is(string.Join(" ", world.Log), "fade lift:0.3", "actions");
});

void Touched(string name, Action<FakeSession> touch, bool playingAfter) => Case(name, () =>
{
    var world = new World();
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    touch(world.Video);
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, playingAfter, "playing");
});

Touched("a video the user restarted is left playing", (video) => video.Set(playing: true), true);
Touched("a video the user restarted and paused again stays paused", (video) =>
{
    video.Set(playing: true);
    video.Set(playing: false);
}, false);
Touched("a video the user moved within stays paused", (video) => video.Position += TimeSpan.FromSeconds(30), false);
Touched("another video in the same player is not started", (video) => video.Title = "Next", false);
Touched("a player that closed is skipped", (video) => video.Closed = true, false);

Case("a second duck does not pause a restarted video again", () =>
{
    var world = new World();
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    world.Video.Set(playing: true);
    pauser.Begin(0.2f);
    pauser.Work.Wait();
    Is(world.Video.Playing, true, "playing");
    pauser.ResumeAsync().Wait();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    Is(world.Video.Playing, false, "paused by the next dictation");
});

Case("a second duck keeps the video paused and still resumes it", () =>
{
    var world = new World();
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    pauser.Begin(0.2f);
    pauser.Work.Wait();
    Is(world.Video.Playing, false, "paused");
    pauser.Cancel();
    Is(pauser.ResumeAsync().Result, 1, "resumed");
});

void TouchedWhileSettling(string name, bool playingAfter, params bool[] changes) => Case(name, () =>
{
    var world = new World { SettleMs = 300 };
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Video.PauseAsked.Wait();
    Thread.Sleep(60);
    Is(pauser.Work.IsCompleted, false, "still settling");
    foreach (var playing in changes)
    {
        world.Video.Set(playing);
    }
    pauser.Work.Wait();
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, playingAfter, "playing");
});

TouchedWhileSettling("restarted and paused again right after our pause stays paused", false, true, false);
TouchedWhileSettling("restarted right after our pause is left playing", true, true);

Case("restarted and paused again, then dictation ends before settling, stays paused", () =>
{
    var world = new World { SettleMs = 300 };
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Video.PauseAsked.Wait();
    Thread.Sleep(60);
    world.Video.Set(playing: true);
    world.Video.Set(playing: false);
    pauser.Cancel();
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, false, "playing");
});

Case("a player that ignores our pause is not started after the user pauses it", () =>
{
    var world = new World { ConfirmMs = 60 };
    world.Video.IgnoresPause = true;
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    pauser.Work.Wait();
    Is(world.Video.Playing, true, "still playing");
    world.Video.Set(playing: false);
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(world.Video.Playing, false, "playing");
});

Case("a player that ignores our pause does not hold up the restore", () =>
{
    var world = new World { ConfirmMs = 60 };
    world.Video.IgnoresPause = true;
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Video.PauseAsked.Wait();
    pauser.Cancel();
    var watch = System.Diagnostics.Stopwatch.StartNew();
    Is(pauser.ResumeAsync().Result, 0, "resumed");
    Is(watch.ElapsedMilliseconds < 500, true, "gives up");
    Is(world.Video.Playing, true, "playing");
});

void SkippedWhileSettling(string name, double seconds, bool cancel, bool resumes) => Case(name, () =>
{
    var world = new World { SettleMs = 300 };
    var pauser = world.Pauser();
    pauser.Begin(0.3f);
    world.Video.PauseAsked.Wait();
    Thread.Sleep(60);
    Is(pauser.Work.IsCompleted, false, "still settling");
    world.Video.Position += TimeSpan.FromSeconds(seconds);
    if (cancel)
    {
        pauser.Cancel();
    }
    else
    {
        pauser.Work.Wait();
    }
    Is(pauser.ResumeAsync().Result, resumes ? 1 : 0, "resumed");
    Is(world.Video.Playing, resumes, "playing");
});

SkippedWhileSettling("skipped ahead right after our pause stays paused", 5, false, false);
SkippedWhileSettling("skipped back right after our pause stays paused", -5, false, false);
SkippedWhileSettling("skipped, then dictation ends before settling, stays paused", 5, true, false);
SkippedWhileSettling("a player that corrects its position still resumes", 0.3, false, true);
SkippedWhileSettling("a corrected position before settling still resumes", 0.3, true, true);

Case("only a position reported since the pause tells a move", () =>
{
    var at = DateTimeOffset.UnixEpoch.AddYears(50);
    var before = new MediaSnapshot("Clip", false, true, false, true, TimeSpan.FromSeconds(20), TimeSpan.FromSeconds(300), at);
    var paused = before with { Playing = false, Paused = true, LivePosition = null };
    Is(VideoRules.Moved(before, paused, TimeSpan.Zero), false, "old position");
    Is(VideoRules.Moved(before, paused with { UpdatedAt = at.AddSeconds(280) }, TimeSpan.Zero), true, "new position");
    Is(VideoRules.Moved(before with { LivePosition = null }, paused with { UpdatedAt = at.AddSeconds(280) }, TimeSpan.Zero), false, "no timeline");
    var late = paused with { UpdatedAt = at.AddSeconds(281), Position = TimeSpan.FromSeconds(303) };
    Is(VideoRules.Moved(before, late, TimeSpan.FromSeconds(1)), false, "played on until a slow pause");
    var fast = before with { PlaybackRate = 4 };
    var fastLate = late with { Position = TimeSpan.FromSeconds(304.8) };
    Is(VideoRules.Moved(fast, fastLate, TimeSpan.FromSeconds(1.2)), false, "played on at 4x until a slow pause");
    Is(VideoRules.Moved(fast, fastLate with { Position = TimeSpan.FromSeconds(310) }, TimeSpan.FromSeconds(1.2)), true, "skipped at 4x");
});

void Recorded(string name, Action<string> body) => Case(name, () =>
{
    var path = Path.Combine(Path.GetTempPath(), $"dictray-record-{Guid.NewGuid():N}", "app-duck.json");
    try
    {
        body(path);
    }
    finally
    {
        if (Directory.Exists(Path.GetDirectoryName(path)))
        {
            Directory.Delete(Path.GetDirectoryName(path)!, recursive: true);
        }
    }
});

float[] Both(float level) => [level, level];
// What the next start would put back for an app found at this level, or -1.
float Repair(string path, float current) =>
    new VolumeRecord(path).Repairs([("app", Both(current), 0)]) is [var repair] ? repair.Original[0] : -1f;

Recorded("a kill leaves a record that puts back only what we set", (path) =>
{
    new VolumeRecord(path).Moving([("app", Both(0.8f), Both(0.8f), Both(0.24f))], 8);
    Is(Repair(path, 0.24f), 0.8f, "ducked");
    Is(Repair(path, 0.52f), 0.8f, "halfway down");
    Is(Repair(path, 0.5f), -1f, "changed since");
    Is(Repair(path, 1f), -1f, "raised since");
    Is(new VolumeRecord(path).Repairs([("other", Both(0.24f), 0)]).Count, 0, "another app");
});

Recorded("a kill during the video fade is repaired from any step", (path) =>
{
    var record = new VolumeRecord(path);
    record.Moving([("app", Both(1f), Both(1f), Both(0.3f))], 8);
    record.Moving([("app", Both(1f), Both(0.3f), Both(0f))], 15);
    for (var step = 0; step <= 15; step++)
    {
        Is(Repair(path, 0.3f - 0.3f * step / 15), 1f, $"step {step}");
    }
});

Recorded("a finished restore leaves nothing behind", (path) =>
{
    var record = new VolumeRecord(path);
    record.Moving([("app", Both(1f), Both(1f), Both(0.3f))], 8);
    record.Finished([]);
    Is(File.Exists(path), false, "file");
});

Recorded("an app that closed while ducked waits for its return", (path) =>
{
    var record = new VolumeRecord(path);
    record.Moving([("app", Both(1f), Both(1f), Both(0.3f)), ("open", Both(1f), Both(1f), Both(0.3f))], 8);
    record.Finished(["app"]);
    Is(record.HasLeftovers, true, "waiting");
    Is(record.OriginalOf("app", Both(0.3f))?[0] ?? -1f, 1f, "a duck does not take the low level for its own");
    Is(Repair(path, 0.3f), 1f, "repaired by the next start too");
    record.Repaired(["app"]);
    Is(File.Exists(path), false, "file");
});

Recorded("an app not seen yet keeps its record", (path) =>
{
    new VolumeRecord(path).Moving([("app", Both(1f), Both(1f), Both(0.3f))], 8);
    var next = new VolumeRecord(path);
    next.Repaired(["other"]);
    next.Moving([("other", Both(1f), Both(1f), Both(0.3f))], 8);
    next.Finished([]);
    Is(Repair(path, 0.3f), 1f, "repaired");
});

Recorded("a damaged record is ignored", (path) =>
{
    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
    File.WriteAllText(path, "{ half");
    Is(new VolumeRecord(path).HasLeftovers, false, "leftovers");
});

return failures == 0 ? 0 : 1;

internal sealed class World : IMediaSystem, IVideoAudio
{
    public FakeSession Video { get; } = new();
    public List<string> Log { get; } = [];
    public string Site { get; init; } = " - YouTube";
    public int FadeMs { get; init; }
    public int SettleMs { get; init; } = 20;
    public int ConfirmMs { get; init; } = 1000;
    public Action? OnFade { get; set; }
    public ManualResetEventSlim Fading { get; } = new();

    public World() => Video.Log = Log;

    public VideoPauser Pauser() => new(this, this, pollMs: 5, settleMs: SettleMs, confirmMs: ConfirmMs);

    public Task<IReadOnlyList<IMediaSession>> SessionsAsync() => Task.FromResult<IReadOnlyList<IMediaSession>>([Video]);

    public IReadOnlyList<AppWindow> Windows() => [new AppWindow(7, "chrome", $"Clip{Site} - Google Chrome")];

    public void FadeOut(IReadOnlyList<VideoMatch> videos, CancellationToken cancel)
    {
        Log.Add("fade");
        Fading.Set();
        OnFade?.Invoke();
        cancel.WaitHandle.WaitOne(FadeMs);
    }

    public void Lift(IReadOnlyList<VideoMatch> videos, float level) =>
        Log.Add(FormattableString.Invariant($"lift:{level}"));
}

internal sealed class FakeSession : IMediaSession
{
    public string AppId => "Chrome";
    public string Title { get; set; } = "Clip";
    public bool Playing { get; private set; } = true;
    public bool Closed { get; set; }
    public bool IgnoresPause { get; set; }
    public TimeSpan Position
    {
        get;
        set
        {
            field = value;
            _updatedAt = DateTimeOffset.UtcNow;
        }
    } = TimeSpan.FromSeconds(5);
    private DateTimeOffset _updatedAt = DateTimeOffset.UnixEpoch;
    public int PauseDelayMs { get; set; }
    public ManualResetEventSlim PauseAsked { get; } = new();
    public List<string> Log { get; set; } = [];
    public event Action? PlaybackChanged;
    public bool IsPaused => Closed ? throw new InvalidOperationException("closed") : !Playing;

    public void Set(bool playing)
    {
        Playing = playing;
        PlaybackChanged?.Invoke();
    }

    public Task<MediaSnapshot?> ReadAsync() => Task.FromResult(
        Closed ? null : new MediaSnapshot(Title, false, Playing, !Playing, true, Position, Position, _updatedAt));

    public Task<bool> PauseAsync()
    {
        Log.Add("pause");
        if (IgnoresPause)
        {
            // Reports nothing and plays on.
        }
        else if (PauseDelayMs == 0)
        {
            Set(false);
        }
        else
        {
            _ = Task.Delay(PauseDelayMs).ContinueWith((_) => Set(false));
        }
        PauseAsked.Set();
        return Task.FromResult(true);
    }

    public Task<bool> PlayAsync()
    {
        Set(true);
        return Task.FromResult(true);
    }
}
