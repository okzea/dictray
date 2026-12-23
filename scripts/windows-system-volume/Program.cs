using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = true
    };

    [MTAThread]
    private static int Main(string[] args)
    {
        try
        {
            var command = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "health";
            return command switch
            {
                "health" => WriteJson(new
                {
                    ok = true,
                    platform = "windows",
                    backend = "core-audio",
                    supports = new[]
                    {
                        "state",
                        "set",
                        "duck-apps",
                        "sessions"
                    }
                }),
                "state" => HandleState(),
                "set" => HandleSet(ReadRequest<SetVolumeRequest>() ?? new SetVolumeRequest()),
                "sessions" => WriteJson(new { ok = true, sessions = AppDucker.Describe() }),
                "duck-apps" => AppDucker.Run(
                    args.Length > 1 && int.TryParse(args[1], out var rootPid) ? rootPid : 0,
                    args.Length > 2 ? args[2] : ""),
                _ => Fail($"Unknown command \"{command}\".")
            };
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return WriteJson(new
            {
                ok = false,
                error = error.Message
            }, exitCode: 1);
        }
    }

    private static T? ReadRequest<T>()
    {
        if (!Console.IsInputRedirected)
        {
            return default;
        }

        var raw = Console.In.ReadToEnd();
        if (string.IsNullOrWhiteSpace(raw))
        {
            return default;
        }

        return JsonSerializer.Deserialize<T>(raw, JsonOptions);
    }

    private static int HandleState()
    {
        using var controller = AudioEndpointVolumeController.OpenDefaultRenderEndpoint();
        var state = controller.GetState();
        return WriteJson(new
        {
            ok = true,
            level = state.Level,
            muted = state.Muted
        });
    }

    private static int HandleSet(SetVolumeRequest request)
    {
        using var controller = AudioEndpointVolumeController.OpenDefaultRenderEndpoint();
        var state = controller.SetState(request.Level, request.Muted);
        return WriteJson(new
        {
            ok = true,
            level = state.Level,
            muted = state.Muted
        });
    }

    private static int Fail(string message)
    {
        Console.Error.WriteLine(message);
        return WriteJson(new
        {
            ok = false,
            error = message
        }, exitCode: 1);
    }

    private static int WriteJson(object payload, int exitCode = 0)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(payload, JsonOptions));
        return exitCode;
    }
}

internal sealed class SetVolumeRequest
{
    public double? Level { get; init; }
    public bool? Muted { get; init; }
}

internal readonly record struct EndpointVolumeState(float Level, bool Muted);

internal sealed class AudioEndpointVolumeController : IDisposable
{
    private readonly IMMDeviceEnumerator _enumerator;
    private readonly IMMDevice _device;
    private readonly IAudioEndpointVolume _endpointVolume;

    private AudioEndpointVolumeController(IMMDeviceEnumerator enumerator, IMMDevice device, IAudioEndpointVolume endpointVolume)
    {
        _enumerator = enumerator;
        _device = device;
        _endpointVolume = endpointVolume;
    }

    public static AudioEndpointVolumeController OpenDefaultRenderEndpoint()
    {
        var enumeratorType = Type.GetTypeFromCLSID(CoreAudioGuids.MMDeviceEnumeratorClsid, throwOnError: true)
            ?? throw new InvalidOperationException("Windows audio device enumerator is unavailable.");
        var enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumeratorType)!;
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(EDataFlow.eRender, ERole.eMultimedia, out var device));

        var interfaceId = CoreAudioGuids.AudioEndpointVolumeIid;
        Marshal.ThrowExceptionForHR(device.Activate(ref interfaceId, (uint)ClsCtx.All, IntPtr.Zero, out var volumeObject));
        return new AudioEndpointVolumeController(enumerator, device, (IAudioEndpointVolume)volumeObject);
    }

    public EndpointVolumeState GetState()
    {
        Marshal.ThrowExceptionForHR(_endpointVolume.GetMasterVolumeLevelScalar(out var level));
        Marshal.ThrowExceptionForHR(_endpointVolume.GetMute(out var muted));
        return new EndpointVolumeState(ClampLevel(level), muted);
    }

    public EndpointVolumeState SetState(double? level, bool? muted)
    {
        if (level.HasValue)
        {
            var targetLevel = ClampLevel((float)level.Value);
            var context = Guid.Empty;
            Marshal.ThrowExceptionForHR(_endpointVolume.SetMasterVolumeLevelScalar(targetLevel, ref context));
        }

        if (muted.HasValue)
        {
            var context = Guid.Empty;
            Marshal.ThrowExceptionForHR(_endpointVolume.SetMute(muted.Value, ref context));
        }

        return GetState();
    }

    public void Dispose()
    {
        Marshal.FinalReleaseComObject(_endpointVolume);
        Marshal.FinalReleaseComObject(_device);
        Marshal.FinalReleaseComObject(_enumerator);
    }

    private static float ClampLevel(float value)
    {
        if (float.IsNaN(value) || float.IsInfinity(value))
        {
            return 0f;
        }

        if (value < 0f)
        {
            return 0f;
        }

        if (value > 1f)
        {
            return 1f;
        }

        return value;
    }
}

internal static class CoreAudioGuids
{
    public static readonly Guid MMDeviceEnumeratorClsid = new("BCDE0395-E52F-467C-8E3D-C4579291692E");
    public static readonly Guid AudioEndpointVolumeIid = new("5CDF2C82-841E-4546-9722-0CF74078229A");
    public static readonly Guid AudioSessionManager2Iid = new("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
}

internal enum EDataFlow
{
    eRender,
    eCapture,
    eAll
}

internal enum ERole
{
    eConsole,
    eMultimedia,
    eCommunications
}

[Flags]
internal enum ClsCtx : uint
{
    InprocServer = 0x1,
    InprocHandler = 0x2,
    LocalServer = 0x4,
    RemoteServer = 0x10,
    All = InprocServer | InprocHandler | LocalServer | RemoteServer
}

[ComImport]
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator
{
    [PreserveSig]
    int EnumAudioEndpoints(EDataFlow dataFlow, uint dwStateMask, out IntPtr devices);

    [PreserveSig]
    int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice endpoint);

    [PreserveSig]
    int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);

    [PreserveSig]
    int RegisterEndpointNotificationCallback(IntPtr client);

    [PreserveSig]
    int UnregisterEndpointNotificationCallback(IntPtr client);
}

[ComImport]
[Guid("D666063F-1587-4E43-81F1-B948E807363F")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice
{
    [PreserveSig]
    int Activate(ref Guid iid, uint clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);

    [PreserveSig]
    int OpenPropertyStore(uint stgmAccess, out IntPtr properties);

    [PreserveSig]
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [PreserveSig]
    int GetState(out uint state);
}

[ComImport]
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioEndpointVolume
{
    [PreserveSig]
    int RegisterControlChangeNotify(IntPtr notify);

    [PreserveSig]
    int UnregisterControlChangeNotify(IntPtr notify);

    [PreserveSig]
    int GetChannelCount(out uint channelCount);

    [PreserveSig]
    int SetMasterVolumeLevel(float levelDb, ref Guid eventContext);

    [PreserveSig]
    int SetMasterVolumeLevelScalar(float level, ref Guid eventContext);

    [PreserveSig]
    int GetMasterVolumeLevel(out float levelDb);

    [PreserveSig]
    int GetMasterVolumeLevelScalar(out float level);

    [PreserveSig]
    int SetChannelVolumeLevel(uint channelNumber, float levelDb, ref Guid eventContext);

    [PreserveSig]
    int SetChannelVolumeLevelScalar(uint channelNumber, float level, ref Guid eventContext);

    [PreserveSig]
    int GetChannelVolumeLevel(uint channelNumber, out float levelDb);

    [PreserveSig]
    int GetChannelVolumeLevelScalar(uint channelNumber, out float level);

    [PreserveSig]
    int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid eventContext);

    [PreserveSig]
    int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);

    [PreserveSig]
    int GetVolumeStepInfo(out uint step, out uint stepCount);

    [PreserveSig]
    int VolumeStepUp(ref Guid eventContext);

    [PreserveSig]
    int VolumeStepDown(ref Guid eventContext);

    [PreserveSig]
    int QueryHardwareSupport(out uint hardwareSupportMask);

    [PreserveSig]
    int GetVolumeRange(out float volumeMinDb, out float volumeMaxDb, out float volumeIncrementDb);
}

/// <summary>
/// Ducks every other app's audio session instead of the endpoint volume, the
/// way the Windows communications ducking does: the system volume and the
/// sessions of the process tree rooted at <c>rootPid</c> (DicTray, its earcon
/// players and helpers) stay where they are, so our own chimes are never cut.
///
/// It lowers each session's channel volumes (IChannelAudioVolume), not the
/// session's master volume (ISimpleAudioVolume) that the Volume Mixer slider
/// shows: the mixer never moves, and a user who drags an app's slider while
/// ducked changes a different value than the one we restore.
///
/// Long-running. stdin takes one command per line, each answered by one JSON
/// line on stdout:
///   duck LEVEL      other apps play at LEVEL (0..1) of their own volume;
///                   videos then fade out and pause, after the reply
///   restore         resumes those videos and puts back every session we lowered
/// When stdin closes (DicTray quit or crashed) it restores and exits. When it
/// is killed instead, the next one repairs the volumes from the record file
/// given as the third argument, at start and as the apps concerned show up.
/// </summary>
internal static class AppDucker
{
    private const float ChangeTolerance = 0.01f;
    private const int DuckSteps = 8;
    private const int DuckStepMs = 20;
    private const int RestoreSteps = 12;
    private const int RestoreStepMs = 25;
    private const int VideoFadeSteps = 15;
    private const int VideoLiftSteps = 4;
    // How long a restore waits for a video to play again before the sound
    // comes back, so the video is part of the fade up.
    private const int ResumeHeadStartMs = 150;
    private const int RepairPeriodMs = 5000;

    private sealed class DuckedSession
    {
        public required uint ProcessId { get; init; }
        public required string Key { get; init; }
        public required IChannelAudioVolume Volume { get; init; }
        public required float[] Original { get; init; }
        public float[] Applied { get; set; } = [];
    }

    // Used by the command loop, and by the video fade while it runs: every
    // command stops the fade first, so never by both.
    private static readonly Dictionary<string, DuckedSession> Ducked = new();
    private static readonly VideoPauser Videos = new(new WindowsMediaSystem(), new VideoAudio());

    // Held by each command, and by the repair of leftover volumes between them.
    private static readonly object Gate = new();
    private static VolumeRecord Record = new("");
    private static Timer? _repairTimer;

    // For tests: duck only these process ids.
    private static readonly HashSet<uint>? OnlyPids = Environment.GetEnvironmentVariable("DICTATION_TRAY_DUCK_ONLY_PIDS") is { Length: > 0 } only
        ? only.Split(',').Select(uint.Parse).ToHashSet()
        : null;

    public static int Run(int rootPid, string recordPath)
    {
        Record = new VolumeRecord(recordPath);
        _repairTimer = new Timer((_) => RepairWhenIdle());
        lock (Gate)
        {
            RepairLeftovers();
        }

        var excluded = rootPid > 0 ? ProcessTree.Collect(rootPid) : new HashSet<uint>();
        excluded.Add((uint)Environment.ProcessId);

        string? line;
        while ((line = Console.In.ReadLine()) != null)
        {
            var parts = line.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0)
            {
                continue;
            }

            Monitor.Enter(Gate);
            try
            {
                switch (parts[0].ToLowerInvariant())
                {
                    case "duck":
                        var level = parts.Length > 1 && float.TryParse(parts[1], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var parsed)
                            ? Math.Clamp(parsed, 0f, 1f)
                            : 0.3f;
                        // Children started since the last duck (a new earcon
                        // player) belong to us too.
                        if (rootPid > 0)
                        {
                            excluded.UnionWith(ProcessTree.Collect(rootPid));
                        }
                        Videos.Cancel();
                        Reply(new { ok = true, ducked = Duck(level, excluded) });
                        Videos.Begin(level);
                        break;
                    case "restore":
                        var (restored, resumed) = RestoreAll();
                        Reply(new { ok = true, restored, resumed });
                        break;
                    default:
                        Reply(new { ok = false, error = $"Unknown duck-apps command \"{parts[0]}\"." });
                        break;
                }
            }
            catch (Exception error)
            {
                Reply(new { ok = false, error = error.Message });
            }
            finally
            {
                Monitor.Exit(Gate);
            }
        }

        lock (Gate)
        {
            try
            {
                RestoreAll();
            }
            catch
            {
                // Exiting anyway.
            }
        }
        return 0;
    }

    private static void RepairWhenIdle()
    {
        if (!Monitor.TryEnter(Gate))
        {
            _repairTimer?.Change(RepairPeriodMs, Timeout.Infinite);
            return;
        }
        try
        {
            RepairLeftovers();
        }
        finally
        {
            Monitor.Exit(Gate);
        }
    }

    /// <summary>
    /// Puts back the volumes a killed helper left behind, for the apps that have
    /// a session now, and looks again later for the others.
    /// </summary>
    private static void RepairLeftovers()
    {
        if (!Record.HasLeftovers)
        {
            return;
        }

        try
        {
            var sessions = new List<(string Key, float[] Current, IChannelAudioVolume Volume)>();
            foreach (var (_, control) in AudioSessions.EnumerateActive())
            {
                if (control is IChannelAudioVolume volume
                    && control.GetSessionIdentifier(out var key) == 0
                    && ReadVolumes(volume) is { Length: > 0 } current)
                {
                    sessions.Add((key, current, volume));
                }
                else
                {
                    Marshal.ReleaseComObject(control);
                }
            }

            foreach (var (volume, original) in Record.Repairs(sessions))
            {
                SetStep(volume, original, original, 1f);
            }
            Record.Repaired(sessions.Select((session) => session.Key));
            foreach (var (_, _, volume) in sessions)
            {
                Marshal.ReleaseComObject(volume);
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Repairing volumes failed: {error.Message}");
        }

        if (Record.HasLeftovers)
        {
            _repairTimer?.Change(RepairPeriodMs, Timeout.Infinite);
        }
    }

    /// <summary>Every live session with its process id and channel volumes, for diagnostics.</summary>
    public static object[] Describe()
    {
        var list = new List<object>();
        foreach (var (instanceId, control) in AudioSessions.EnumerateActive())
        {
            control.GetProcessId(out var pid);
            var volumes = control is IChannelAudioVolume volume ? ReadVolumes(volume) : [];
            list.Add(new { pid, volumes });
            Marshal.ReleaseComObject(control);
        }
        return list.ToArray();
    }

    private static void Reply(object payload)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(payload));
        Console.Out.Flush();
    }

    private static (int Restored, int Resumed) RestoreAll()
    {
        Videos.Cancel();
        var resume = Videos.ResumeAsync();
        Task.WaitAny(resume, Task.Delay(ResumeHeadStartMs));
        var restored = Restore();
        return (restored, resume.GetAwaiter().GetResult());
    }

    /// <summary>Moves the ducked sessions of paused videos, a browser's audio process included.</summary>
    private sealed class VideoAudio : IVideoAudio
    {
        public void FadeOut(IReadOnlyList<VideoMatch> videos, CancellationToken cancel) =>
            Move(videos, 0f, VideoFadeSteps, cancel);

        public void Lift(IReadOnlyList<VideoMatch> videos, float level) =>
            Move(videos, level, VideoLiftSteps, CancellationToken.None);

        private static void Move(IReadOnlyList<VideoMatch> videos, float level, int steps, CancellationToken cancel)
        {
            var trees = videos.Where((video) => video.WindowProcessId > 0)
                .SelectMany((video) => ProcessTree.Collect((int)video.WindowProcessId))
                .ToHashSet();
            var apps = videos.Where((video) => video.WindowProcessId == 0).Select((video) => video.AppId).ToArray();
            var sessions = new List<(DuckedSession Session, float[] From, float[] To)>();
            foreach (var session in Ducked.Values)
            {
                if (!trees.Contains(session.ProcessId)
                    && !apps.Any((appId) => WindowsMediaSystem.ProcessIsApp(session.ProcessId, appId)))
                {
                    continue;
                }
                try
                {
                    var current = ReadVolumes(session.Volume);
                    if (SameVolumes(current, session.Applied))
                    {
                        sessions.Add((session, current, session.Original.Select((value) => value * level).ToArray()));
                    }
                }
                catch
                {
                    // The app closed while ducked.
                }
            }

            Record.Moving(sessions.Select((move) => (move.Session.Key, move.Session.Original, move.From, move.To)), steps);
            for (var step = 1; step <= steps && !cancel.IsCancellationRequested; step++)
            {
                foreach (var (session, from, to) in sessions)
                {
                    session.Applied = SetStep(session.Volume, from, to, (float)step / steps);
                }
                if (step < steps && sessions.Count > 0)
                {
                    Thread.Sleep(DuckStepMs);
                }
            }
        }
    }

    private static int Duck(float level, HashSet<uint> excluded)
    {
        var moves = new List<(DuckedSession Session, float[] From, float[] To)>();
        var seen = new HashSet<string>();

        foreach (var (instanceId, control) in AudioSessions.EnumerateActive())
        {
            if (!seen.Add(instanceId))
            {
                Marshal.ReleaseComObject(control);
                continue;
            }

            if ((control.GetProcessId(out var pid) == 0 && excluded.Contains(pid)) || OnlyPids?.Contains(pid) == false)
            {
                Marshal.ReleaseComObject(control);
                continue;
            }

            if (control is not IChannelAudioVolume volume)
            {
                Marshal.ReleaseComObject(control);
                continue;
            }

            var current = ReadVolumes(volume);
            Ducked.TryGetValue(instanceId, out var known);
            if (current.Length == 0 || known != null)
            {
                // Already held through known.Volume, or nothing to duck.
                Marshal.ReleaseComObject(volume);
            }
            if (current.Length == 0)
            {
                continue;
            }

            if (known != null)
            {
                if (!SameVolumes(current, known.Applied))
                {
                    // Moved by someone else while ducked: no longer ours.
                    Ducked.Remove(instanceId);
                    continue;
                }
            }
            else
            {
                control.GetSessionIdentifier(out var key);
                key ??= instanceId;
                known = new DuckedSession
                {
                    ProcessId = pid,
                    Key = key,
                    Volume = volume,
                    // An app can come back at a level we left it at.
                    Original = Record.OriginalOf(key, current) ?? current
                };
                Ducked[instanceId] = known;
            }

            var target = known.Original.Select(value => value * level).ToArray();
            known.Applied = target;
            moves.Add((known, current, target));
        }

        Record.Moving(moves.Select((move) => (move.Session.Key, move.Session.Original, move.From, move.To)), DuckSteps);
        Ramp(moves, DuckSteps, DuckStepMs);
        return moves.Count;
    }

    private static int Restore()
    {
        var moves = new List<(DuckedSession Session, float[] From, float[] To)>();
        // Windows would bring these apps back at the ducked level.
        var closed = new List<string>();
        foreach (var session in Ducked.Values)
        {
            float[] current;
            try
            {
                current = ReadVolumes(session.Volume);
                if (AudioSessions.IsExpired((IAudioSessionControl2)session.Volume))
                {
                    closed.Add(session.Key);
                }
            }
            catch
            {
                closed.Add(session.Key);
                continue;
            }

            if (current.Length > 0 && SameVolumes(current, session.Applied))
            {
                moves.Add((session, current, session.Original));
            }
        }

        Record.Moving(moves.Select((move) => (move.Session.Key, move.Session.Original, move.From, move.To)), RestoreSteps);
        Ramp(moves, RestoreSteps, RestoreStepMs);
        Record.Finished(closed);
        if (Record.HasLeftovers)
        {
            _repairTimer?.Change(RepairPeriodMs, Timeout.Infinite);
        }
        foreach (var session in Ducked.Values)
        {
            Marshal.ReleaseComObject(session.Volume);
        }
        Ducked.Clear();
        return moves.Count;
    }

    private static void Ramp(List<(DuckedSession Session, float[] From, float[] To)> moves, int steps, int stepMs)
    {
        if (moves.Count == 0)
        {
            return;
        }

        for (var step = 1; step <= steps; step++)
        {
            foreach (var (session, from, to) in moves)
            {
                SetStep(session.Volume, from, to, (float)step / steps);
            }

            if (step < steps)
            {
                Thread.Sleep(stepMs);
            }
        }
    }

    private static float[] SetStep(IChannelAudioVolume volume, float[] from, float[] to, float t)
    {
        var context = Guid.Empty;
        var values = new float[to.Length];
        for (var channel = 0; channel < to.Length; channel++)
        {
            var start = channel < from.Length ? from[channel] : to[channel];
            values[channel] = Math.Clamp(start + (to[channel] - start) * t, 0f, 1f);
        }
        try
        {
            volume.SetAllVolumes((uint)values.Length, values, ref context);
        }
        catch
        {
            // The app closed mid-ramp.
        }
        return values;
    }

    private static float[] ReadVolumes(IChannelAudioVolume volume)
    {
        Marshal.ThrowExceptionForHR(volume.GetChannelCount(out var count));
        var values = new float[count];
        if (count > 0)
        {
            Marshal.ThrowExceptionForHR(volume.GetAllVolumes(count, values));
        }
        return values;
    }

    private static bool SameVolumes(float[] a, float[] b)
    {
        if (a.Length != b.Length)
        {
            return false;
        }
        for (var i = 0; i < a.Length; i++)
        {
            if (Math.Abs(a[i] - b[i]) > ChangeTolerance)
            {
                return false;
            }
        }
        return true;
    }
}

internal static class AudioSessions
{
    private const uint DeviceStateActive = 0x1;
    private const int AudioSessionStateExpired = 2;

    public static bool IsExpired(IAudioSessionControl2 control) =>
        control.GetState(out var state) != 0 || state == AudioSessionStateExpired;

    /// <summary>Live sessions on every active output device, keyed by instance id.</summary>
    public static IEnumerable<(string InstanceId, IAudioSessionControl2 Control)> EnumerateActive()
    {
        var enumeratorType = Type.GetTypeFromCLSID(CoreAudioGuids.MMDeviceEnumeratorClsid, throwOnError: true)!;
        var enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(enumeratorType)!;
        var results = new List<(string, IAudioSessionControl2)>();
        try
        {
            Marshal.ThrowExceptionForHR(enumerator.EnumAudioEndpoints(EDataFlow.eRender, DeviceStateActive, out var collectionPtr));
            var collection = (IMMDeviceCollection)Marshal.GetObjectForIUnknown(collectionPtr);
            Marshal.Release(collectionPtr);
            Marshal.ThrowExceptionForHR(collection.GetCount(out var deviceCount));

            for (uint deviceIndex = 0; deviceIndex < deviceCount; deviceIndex++)
            {
                if (collection.Item(deviceIndex, out var device) != 0)
                {
                    continue;
                }

                var managerId = CoreAudioGuids.AudioSessionManager2Iid;
                if (device.Activate(ref managerId, (uint)ClsCtx.All, IntPtr.Zero, out var managerObject) != 0)
                {
                    Marshal.ReleaseComObject(device);
                    continue;
                }

                var manager = (IAudioSessionManager2)managerObject;
                if (manager.GetSessionEnumerator(out var sessions) == 0)
                {
                    sessions.GetCount(out var sessionCount);
                    for (var sessionIndex = 0; sessionIndex < sessionCount; sessionIndex++)
                    {
                        if (sessions.GetSession(sessionIndex, out var session) != 0)
                        {
                            continue;
                        }

                        var control = (IAudioSessionControl2)session;
                        if (control.GetState(out var state) != 0
                            || state == AudioSessionStateExpired
                            || control.GetSessionInstanceIdentifier(out var instanceId) != 0
                            || string.IsNullOrEmpty(instanceId))
                        {
                            Marshal.ReleaseComObject(control);
                            continue;
                        }

                        results.Add((instanceId, control));
                    }
                    Marshal.ReleaseComObject(sessions);
                }

                Marshal.ReleaseComObject(manager);
                Marshal.ReleaseComObject(device);
            }

            Marshal.ReleaseComObject(collection);
        }
        finally
        {
            Marshal.ReleaseComObject(enumerator);
        }
        return results;
    }
}

internal static class ProcessTree
{
    private const uint Th32csSnapProcess = 0x2;

    /// <summary>rootPid and every process descended from it.</summary>
    public static HashSet<uint> Collect(int rootPid)
    {
        var children = new Dictionary<uint, List<uint>>();
        var snapshot = CreateToolhelp32Snapshot(Th32csSnapProcess, 0);
        if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1))
        {
            return new HashSet<uint> { (uint)rootPid };
        }

        try
        {
            var entry = new ProcessEntry32 { dwSize = (uint)Marshal.SizeOf<ProcessEntry32>() };
            if (Process32FirstW(snapshot, ref entry))
            {
                do
                {
                    if (!children.TryGetValue(entry.th32ParentProcessID, out var list))
                    {
                        children[entry.th32ParentProcessID] = list = new List<uint>();
                    }
                    list.Add(entry.th32ProcessID);
                } while (Process32NextW(snapshot, ref entry));
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }

        var tree = new HashSet<uint> { (uint)rootPid };
        var pending = new Queue<uint>(tree);
        while (pending.Count > 0)
        {
            if (!children.TryGetValue(pending.Dequeue(), out var list))
            {
                continue;
            }
            foreach (var child in list)
            {
                if (tree.Add(child))
                {
                    pending.Enqueue(child);
                }
            }
        }
        return tree;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry32 entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry32 entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}

[ComImport]
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceCollection
{
    [PreserveSig]
    int GetCount(out uint count);

    [PreserveSig]
    int Item(uint index, out IMMDevice device);
}

[ComImport]
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionManager2
{
    [PreserveSig]
    int GetAudioSessionControl(IntPtr sessionGuid, uint flags, out IntPtr sessionControl);

    [PreserveSig]
    int GetSimpleAudioVolume(IntPtr sessionGuid, uint flags, out IntPtr audioVolume);

    [PreserveSig]
    int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);

    [PreserveSig]
    int RegisterSessionNotification(IntPtr notification);

    [PreserveSig]
    int UnregisterSessionNotification(IntPtr notification);

    [PreserveSig]
    int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionId, IntPtr notification);

    [PreserveSig]
    int UnregisterDuckNotification(IntPtr notification);
}

[ComImport]
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionEnumerator
{
    [PreserveSig]
    int GetCount(out int count);

    [PreserveSig]
    int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
}

[ComImport]
[Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionControl2
{
    // IAudioSessionControl
    [PreserveSig]
    int GetState(out int state);

    [PreserveSig]
    int GetDisplayName(IntPtr name);

    [PreserveSig]
    int SetDisplayName(IntPtr name, IntPtr eventContext);

    [PreserveSig]
    int GetIconPath(IntPtr path);

    [PreserveSig]
    int SetIconPath(IntPtr path, IntPtr eventContext);

    [PreserveSig]
    int GetGroupingParam(out Guid groupingParam);

    [PreserveSig]
    int SetGroupingParam(IntPtr groupingParam, IntPtr eventContext);

    [PreserveSig]
    int RegisterAudioSessionNotification(IntPtr client);

    [PreserveSig]
    int UnregisterAudioSessionNotification(IntPtr client);

    // IAudioSessionControl2
    [PreserveSig]
    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [PreserveSig]
    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);

    [PreserveSig]
    int GetProcessId(out uint pid);

    [PreserveSig]
    int IsSystemSoundsSession();

    [PreserveSig]
    int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
}

[ComImport]
[Guid("1C158861-B533-4B30-B1CF-E853E51C59B8")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IChannelAudioVolume
{
    [PreserveSig]
    int GetChannelCount(out uint count);

    [PreserveSig]
    int SetChannelVolume(uint index, float level, ref Guid eventContext);

    [PreserveSig]
    int GetChannelVolume(uint index, out float level);

    [PreserveSig]
    int SetAllVolumes(uint count, [In, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] float[] volumes, ref Guid eventContext);

    [PreserveSig]
    int GetAllVolumes(uint count, [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] float[] volumes);
}
