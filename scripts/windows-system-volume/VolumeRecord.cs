using System.Text.Json;

/// <summary>
/// One app's volumes while DicTray is moving them: its own, and the ramp being
/// played, so a value left behind anywhere along it can be recognised.
/// </summary>
internal sealed record VolumeEntry(float[] Original, float[] From, float[] To, int Steps, DateTime At)
{
    private const float Tolerance = 0.002f;

    /// <summary>Whether these volumes are ones we set, and not a change made since.</summary>
    public bool Set(float[] current)
    {
        if (current.Length != From.Length || current.Length != To.Length || current.Length != Original.Length)
        {
            return false;
        }
        for (var step = 0; step <= Steps; step++)
        {
            var t = Steps == 0 ? 1f : (float)step / Steps;
            if (current.Select((value, i) => Math.Abs(value - (From[i] + (To[i] - From[i]) * t))).All((gap) => gap <= Tolerance))
            {
                return true;
            }
        }
        return false;
    }
}

/// <summary>
/// Remembers on disk what was lowered, so the next start can undo it when this
/// process is killed. Windows keeps these volumes per app, even after the app
/// restarts, and the Volume Mixer does not show them: without this, an app
/// caught by a kill would stay quiet for good.
///
/// Keys are the audio session identifiers, which are the same each time an app
/// runs. An entry is written before the volume moves and dropped once it is
/// back. Without a path, nothing is written.
/// </summary>
internal sealed class VolumeRecord
{
    // An app that has not come back by then is not worth looking for.
    private static readonly TimeSpan MaxAge = TimeSpan.FromDays(60);

    private readonly object _lock = new();
    private readonly string _path;
    private readonly Dictionary<string, VolumeEntry> _active = [];
    private readonly Dictionary<string, VolumeEntry> _leftovers = [];

    public VolumeRecord(string path)
    {
        _path = path;
        if (path.Length == 0 || !File.Exists(path))
        {
            return;
        }
        try
        {
            var saved = JsonSerializer.Deserialize<Dictionary<string, VolumeEntry>>(File.ReadAllText(path)) ?? [];
            foreach (var (key, entry) in saved)
            {
                if (entry is { Original: not null, From: not null, To: not null, Steps: >= 0 and <= 1000 }
                    && DateTime.UtcNow - entry.At < MaxAge)
                {
                    _leftovers[key] = entry;
                }
            }
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Unreadable volume record: {error.Message}");
        }
    }

    /// <summary>Whether apps lowered by a killed process, or closed while lowered, still wait for repair.</summary>
    public bool HasLeftovers
    {
        get
        {
            lock (_lock)
            {
                return _leftovers.Count > 0;
            }
        }
    }

    /// <summary>Call before moving any volume.</summary>
    public void Moving(IEnumerable<(string Key, float[] Original, float[] From, float[] To)> moves, int steps)
    {
        lock (_lock)
        {
            var changed = false;
            foreach (var (key, original, from, to) in moves)
            {
                _active[key] = new VolumeEntry(original, from, to, steps, DateTime.UtcNow);
                _leftovers.Remove(key);
                changed = true;
            }
            if (changed)
            {
                Save();
            }
        }
    }

    /// <summary>Everything is back, except the apps that closed meanwhile.</summary>
    public void Finished(IReadOnlyCollection<string> closed)
    {
        lock (_lock)
        {
            if (_active.Count == 0)
            {
                return;
            }
            foreach (var key in closed)
            {
                if (_active.TryGetValue(key, out var entry))
                {
                    _leftovers[key] = entry;
                }
            }
            _active.Clear();
            Save();
        }
    }

    /// <summary>An app's own volumes, when its current ones are a duck we never undid.</summary>
    public float[]? OriginalOf(string key, float[] current)
    {
        lock (_lock)
        {
            return (_leftovers.TryGetValue(key, out var entry) || _active.TryGetValue(key, out entry)) && entry.Set(current)
                ? entry.Original
                : null;
        }
    }

    /// <summary>
    /// Goes through the apps that have a session now. Returns the volumes to put
    /// back; an app whose volume was changed since is dropped and left alone.
    /// </summary>
    public IReadOnlyList<(T Session, float[] Original)> Repairs<T>(IEnumerable<(string Key, float[] Current, T Session)> sessions)
    {
        lock (_lock)
        {
            return sessions
                .Where((session) => _leftovers.TryGetValue(session.Key, out var entry) && entry.Set(session.Current))
                .Select((session) => (session.Session, _leftovers[session.Key].Original))
                .ToArray();
        }
    }

    /// <summary>Call once the repairs are applied: a kill before that must not lose them.</summary>
    public void Repaired(IEnumerable<string> seen)
    {
        lock (_lock)
        {
            var changed = false;
            foreach (var key in seen)
            {
                changed |= _leftovers.Remove(key);
            }
            if (changed)
            {
                Save();
            }
        }
    }

    private void Save()
    {
        if (_path.Length == 0)
        {
            return;
        }
        try
        {
            var entries = _leftovers.Concat(_active).ToDictionary((entry) => entry.Key, (entry) => entry.Value);
            if (entries.Count == 0)
            {
                File.Delete(_path);
                return;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(_path))!);
            // Never a half-written file, even when killed right here.
            var temporary = $"{_path}.tmp";
            File.WriteAllText(temporary, JsonSerializer.Serialize(entries));
            File.Move(temporary, _path, overwrite: true);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"Could not save the volume record: {error.Message}");
        }
    }
}
