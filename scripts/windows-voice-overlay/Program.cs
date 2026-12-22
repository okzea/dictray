using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Serialization;

// Renders the DicTray voice overlay on Windows. The tray core writes an overlay
// payload to a JSON state file and this helper mirrors it as a borderless,
// click-through window, matching the macOS overlay helper.
try
{
    var statePath = args.Length > 0 ? args[0] : "";
    if (string.IsNullOrWhiteSpace(statePath))
    {
        Console.Error.WriteLine("Overlay state path argument is required.");
        return 1;
    }

    Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Application.Run(new OverlayForm(statePath));
    return 0;
}
catch (Exception error)
{
    Console.Error.WriteLine(error.Message);
    return 1;
}

internal sealed class OverlayPayload
{
    [JsonPropertyName("visible")] public bool Visible { get; set; }
    [JsonPropertyName("phase")] public string? Phase { get; set; }
    [JsonPropertyName("targetWindow")] public string? TargetWindow { get; set; }
    [JsonPropertyName("note")] public string? Note { get; set; }
    [JsonPropertyName("error")] public string? Error { get; set; }
    [JsonPropertyName("inputLevel")] public double? InputLevel { get; set; }
    [JsonPropertyName("bounds")] public OverlayBounds? Bounds { get; set; }
    [JsonPropertyName("windowBounds")] public WindowRect? WindowBounds { get; set; }
    [JsonPropertyName("size")] public OverlaySize? Size { get; set; }
    [JsonPropertyName("margin")] public int? Margin { get; set; }
    [JsonPropertyName("quit")] public bool? Quit { get; set; }
}

internal sealed class WindowRect
{
    [JsonPropertyName("left")] public int Left { get; set; }
    [JsonPropertyName("top")] public int Top { get; set; }
    [JsonPropertyName("width")] public int Width { get; set; }
    [JsonPropertyName("height")] public int Height { get; set; }
}

internal sealed class OverlaySize
{
    [JsonPropertyName("width")] public int Width { get; set; }
    [JsonPropertyName("height")] public int Height { get; set; }
}

internal sealed class OverlayBounds
{
    [JsonPropertyName("x")] public int X { get; set; }
    [JsonPropertyName("y")] public int Y { get; set; }
    [JsonPropertyName("width")] public int Width { get; set; }
    [JsonPropertyName("height")] public int Height { get; set; }
}

internal sealed class OverlayForm : Form
{
    private const double VisibleOpacity = 0.88;
    private const int PollMs = 120;

    private const int WsExTransparent = 0x20;
    private const int WsExNoActivate = 0x8000000;
    private const int WsExToolWindow = 0x80;
    private const int WsExTopmost = 0x8;
    private static readonly IntPtr HwndTopmost = new(-1);
    private const uint SwpNoSize = 0x0001;
    private const uint SwpNoMove = 0x0002;
    private const uint SwpNoActivate = 0x0010;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);

    private static readonly Color BackgroundColor = Color.FromArgb(15, 15, 15);
    private static readonly Color BorderColor = Color.FromArgb(31, 255, 255, 255);
    private static readonly Color TitleColor = Color.White;
    private static readonly Color DetailColor = Color.FromArgb(189, 255, 255, 255);

    private static readonly Color AccentRed = Color.FromArgb(255, 59, 48);
    private static readonly Color AccentGreen = Color.FromArgb(52, 199, 89);
    private static readonly Color AccentBlue = Color.FromArgb(0, 122, 255);
    private static readonly Color AccentTeal = Color.FromArgb(90, 200, 250);
    private static readonly Color AccentGray = Color.FromArgb(142, 142, 147);
    private static readonly Color AccentOrange = Color.FromArgb(255, 149, 0);
    private static readonly Color AccentPurple = Color.FromArgb(175, 82, 222);

    private readonly string _statePath;
    private readonly System.Windows.Forms.Timer _pollTimer;
    private readonly Font _titleFont;
    private readonly Font _detailFont;

    private Color _accent = AccentTeal;
    private Color _accentTarget = AccentTeal;
    private readonly System.Windows.Forms.Timer _accentTimer;

    private OverlayPayload _payload = new() { Visible = false, Phase = "idle" };
    private string _lastRaw = "";
    private Size _regionSize = Size.Empty;

    // Waveform: a scrolling history of mic levels drawn as flat, mirrored,
    // round-capped bars. One sample per poll tick; the frame timer only runs
    // while the newest bar slides in, and silence pushes no sample, so a quiet
    // or idle overlay costs nothing beyond the state poll.
    private const int WaveBars = 30;
    private const float WaveBarWidth = 3f;
    private const float WavePitch = 5f;
    private const int WaveFrameMs = 40;
    private const double WaveSilence = 0.08;
    private static readonly Color WaveColor = Color.FromArgb(236, 236, 236);
    private static readonly Color WaveRestColor = Color.FromArgb(72, 72, 72);
    private readonly float[] _wave = new float[WaveBars];
    private int _waveHead;
    private readonly System.Diagnostics.Stopwatch _waveClock = System.Diagnostics.Stopwatch.StartNew();
    private long _waveSampleAt;
    private readonly System.Windows.Forms.Timer _waveTimer;
    private readonly Pen _wavePen = new(WaveColor, WaveBarWidth) { StartCap = LineCap.Round, EndCap = LineCap.Round };
    private readonly Pen _waveRestPen = new(WaveRestColor, 1f);

    public OverlayForm(string statePath)
    {
        _statePath = statePath;

        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        BackColor = BackgroundColor;
        Opacity = 0d;
        DoubleBuffered = true;
        Size = new Size(292, 78);

        _titleFont = new Font("Segoe UI", 15f, FontStyle.Bold, GraphicsUnit.Pixel);
        _detailFont = new Font("Segoe UI", 12f, FontStyle.Regular, GraphicsUnit.Pixel);

        _accentTimer = new System.Windows.Forms.Timer { Interval = 16 };
        _accentTimer.Tick += (_, _) => StepAccent();

        _waveTimer = new System.Windows.Forms.Timer { Interval = WaveFrameMs };
        _waveTimer.Tick += (_, _) => StepWave();

        _pollTimer = new System.Windows.Forms.Timer { Interval = PollMs };
        _pollTimer.Tick += (_, _) =>
        {
            ReloadState();
            PushWaveSample();
        };
        _pollTimer.Start();

        WatchParentProcess();

        ReloadState();
    }

    protected override bool ShowWithoutActivation => true;


    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            // TopMost alone is not enough: with ShowWithoutActivation set, WinForms
            // shows the window without ever applying it, so the overlay opened as a
            // normal window and a maximized app on the same screen covered it.
            cp.ExStyle |= WsExTransparent | WsExNoActivate | WsExToolWindow | WsExTopmost;
            return cp;
        }
    }

    /// <summary>
    /// A killed tray never writes the quit payload, and Windows does not reap a
    /// child with its parent, so an orphan would keep polling forever behind an
    /// always-on-top window. Standard input closing is the parent-death signal.
    /// </summary>
    private void WatchParentProcess()
    {
        var stdin = Console.OpenStandardInput();
        var thread = new Thread(() =>
        {
            try
            {
                var buffer = new byte[1];
                while (stdin.Read(buffer, 0, 1) > 0)
                {
                    // The tray does not send anything; only EOF matters.
                }
            }
            catch
            {
                // treat a broken pipe as parent death
            }

            BeginInvoke(() =>
            {
                _pollTimer.Stop();
                Close();
            });
        })
        {
            IsBackground = true,
            Name = "parent-watch"
        };
        thread.Start();
    }

    private void ReloadState()
    {
        string raw;
        try
        {
            // File.ReadAllText opens with FileShare.Read, which denies writers: the
            // tray rewrites this file about ten times a second during a turn and its
            // writes were failing with EBUSY, leaving the overlay on a stale payload.
            using var stream = new FileStream(
                _statePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(stream);
            raw = reader.ReadToEnd();
        }
        catch
        {
            return;
        }

        if (string.IsNullOrWhiteSpace(raw) || raw == _lastRaw)
        {
            return;
        }

        _lastRaw = raw;

        OverlayPayload? next;
        try
        {
            next = JsonSerializer.Deserialize<OverlayPayload>(raw);
        }
        catch
        {
            return;
        }

        if (next is null)
        {
            return;
        }

        if (next.Quit == true)
        {
            _pollTimer.Stop();
            Close();
            return;
        }

        _payload = next;
        ApplyPayload();
    }

    private void ApplyPayload()
    {
        var target = ResolveBounds();
        if (Bounds != target)
        {
            Bounds = target;
        }

        if (Size != _regionSize)
        {
            _regionSize = Size;
            UpdateRegion();
        }

        if (!IsListening())
        {
            ResetWave();
        }

        // Application.Run(form) forces the form visible, so the overlay cannot rely
        // on Visible alone: it would sit on screen from launch until the first
        // dictation. Keep the window alive and drive presence through opacity.
        var opacity = _payload.Visible ? VisibleOpacity : 0d;
        if (Math.Abs(Opacity - opacity) > 0.001)
        {
            if (opacity > 0 && IsHandleCreated)
            {
                // Re-assert on every appearance: another topmost window activated
                // since the last dictation can have been raised above the overlay.
                SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
            }
            Opacity = opacity;
        }

        var nextAccent = AccentColor();
        if (nextAccent != _accentTarget)
        {
            _accentTarget = nextAccent;
            // A hidden overlay has nothing to animate from, so snap instead of
            // fading in from whatever the previous turn ended on.
            if (_payload.Visible && Opacity > 0)
            {
                _accentTimer.Start();
            }
            else
            {
                _accent = nextAccent;
            }
        }

        if (_payload.Visible)
        {
            Invalidate();
        }
    }

    /// <summary>
    /// Places the overlay at the bottom-centre of the screen holding the focused
    /// window. The tray core cannot do this itself: its host-runtime screen shim
    /// reports a single fixed 1920x1080 display.
    /// </summary>
    private Rectangle ResolveBounds()
    {
        var width = _payload.Size?.Width > 0 ? _payload.Size!.Width : 292;
        var height = _payload.Size?.Height > 0 ? _payload.Size!.Height : 78;
        var margin = _payload.Margin ?? 18;

        Screen screen;
        var win = _payload.WindowBounds;
        if (win is not null && win.Width > 0 && win.Height > 0)
        {
            screen = Screen.FromRectangle(new Rectangle(win.Left, win.Top, win.Width, win.Height));
        }
        else
        {
            screen = Screen.FromPoint(Cursor.Position) ?? Screen.PrimaryScreen!;
        }

        var area = screen.WorkingArea;
        var x = area.X + ((area.Width - width) / 2);
        var y = area.Y + area.Height - height - margin;
        return new Rectangle(x, y, width, height);
    }

    private void StepAccent()
    {
        _accent = LerpColor(_accent, _accentTarget, 0.22);
        if (IsNear(_accent, _accentTarget))
        {
            _accent = _accentTarget;
            _accentTimer.Stop();
        }

        Invalidate();
    }

    private static Color LerpColor(Color from, Color to, double amount)
    {
        return Color.FromArgb(
            (int)Math.Round(from.R + ((to.R - from.R) * amount)),
            (int)Math.Round(from.G + ((to.G - from.G) * amount)),
            (int)Math.Round(from.B + ((to.B - from.B) * amount)));
    }

    private static bool IsNear(Color a, Color b)
    {
        return Math.Abs(a.R - b.R) <= 2 && Math.Abs(a.G - b.G) <= 2 && Math.Abs(a.B - b.B) <= 2;
    }

    private void UpdateRegion()
    {
        using var path = RoundedRect(new Rectangle(0, 0, Width, Height), 16);
        Region?.Dispose();
        Region = new Region(path);
    }

    private static GraphicsPath RoundedRect(Rectangle rect, int radius)
    {
        var diameter = radius * 2;
        var path = new GraphicsPath();
        if (rect.Width <= diameter || rect.Height <= diameter)
        {
            path.AddRectangle(rect);
            return path;
        }

        path.AddArc(rect.X, rect.Y, diameter, diameter, 180, 90);
        path.AddArc(rect.Right - diameter, rect.Y, diameter, diameter, 270, 90);
        path.AddArc(rect.Right - diameter, rect.Bottom - diameter, diameter, diameter, 0, 90);
        path.AddArc(rect.X, rect.Bottom - diameter, diameter, diameter, 90, 90);
        path.CloseFigure();
        return path;
    }

    private string PhaseTitle() => (_payload.Phase ?? "idle").Trim() switch
    {
        "processing" => "Listening",
        "listening" => "Listening",
        "transcribing" => "Transcribing",
        "rewriting" => "Improving Text",
        "inserting" => "Inserting",
        "pending_insert" => "Waiting To Insert",
        _ => !string.IsNullOrWhiteSpace(_payload.Error) || !string.IsNullOrWhiteSpace(_payload.Note)
            ? "DicTray"
            : "Ready"
    };

    private string DetailText()
    {
        var error = (_payload.Error ?? "").Trim();
        if (error.Length > 0)
        {
            return Compact(error);
        }

        var note = (_payload.Note ?? "").Trim();
        if (note.Length > 0)
        {
            return Compact(note);
        }

        var target = (_payload.TargetWindow ?? "").Trim();
        if (target.Length > 0)
        {
            return Compact(target);
        }

        return "Hold the shortcut and speak.";
    }

    private static string Compact(string value)
    {
        const int limit = 34;
        var text = value.Trim();
        return text.Length <= limit ? text : text[..(limit - 1)].Trim() + "…";
    }

    private Color AccentColor()
    {
        if (!string.IsNullOrWhiteSpace(_payload.Error))
        {
            return AccentRed;
        }

        var phase = (_payload.Phase ?? "idle").Trim();
        if (phase is "listening" or "processing")
        {
            return AccentGreen;
        }

        if (phase == "transcribing")
        {
            return AccentBlue;
        }

        if (phase == "rewriting")
        {
            return AccentOrange;
        }

        if (phase == "inserting")
        {
            return AccentPurple;
        }

        // A finished turn that left a note rather than an error is a cancellation
        // or similar notice, not the idle "ready" state, so it gets its own colour.
        if (phase is "idle" or "" && !string.IsNullOrWhiteSpace(_payload.Note))
        {
            return AccentGray;
        }

        return AccentTeal;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        var rect = new Rectangle(0, 0, Width - 1, Height - 1);
        using (var path = RoundedRect(rect, 16))
        using (var border = new Pen(BorderColor, 1f))
        {
            g.DrawPath(border, path);
        }

        var accent = _accent;
        using (var dotBrush = new SolidBrush(accent))
        {
            g.FillEllipse(dotBrush, 18, 21, 12, 12);
        }

        var listening = IsListening();
        var titleWidth = listening ? WaveRect().Left - 46 : Width - 56;
        using (var titleBrush = new SolidBrush(TitleColor))
        using (var format = new StringFormat { Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
        {
            g.DrawString(PhaseTitle(), _titleFont, titleBrush, new RectangleF(38, 16, titleWidth, 20), format);
        }

        if (listening)
        {
            DrawWave(g);
        }

        using (var detailBrush = new SolidBrush(DetailColor))
        using (var format = new StringFormat { Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap })
        {
            g.DrawString(DetailText(), _detailFont, detailBrush, new RectangleF(18, 42, Width - 36, 26), format);
        }
    }

    private bool IsListening() =>
        _payload.Visible && string.IsNullOrWhiteSpace(_payload.Error)
        && (_payload.Phase ?? "").Trim() is "listening" or "processing";

    /// <summary>The waveform sits on the title row, right of "Listening".</summary>
    private Rectangle WaveRect()
    {
        var width = (int)(WaveBars * WavePitch);
        return new Rectangle(Width - 18 - width, 13, width, 28);
    }

    private void ResetWave()
    {
        _waveTimer.Stop();
        Array.Clear(_wave);
        _waveHead = 0;
    }

    private bool WaveSilent()
    {
        foreach (var value in _wave)
        {
            if (value > WaveSilence)
            {
                return false;
            }
        }
        return true;
    }

    private void PushWaveSample()
    {
        if (!IsListening())
        {
            return;
        }

        var level = Math.Clamp(_payload.InputLevel ?? 0, 0, 1);
        // Perceptual lift: quiet speech should still move the bars.
        var sample = (float)Math.Pow(level, 0.7);
        if (sample <= WaveSilence && WaveSilent())
        {
            // A flat line scrolling into a flat line changes no pixel.
            return;
        }

        _wave[_waveHead] = sample;
        _waveHead = (_waveHead + 1) % WaveBars;
        _waveSerial++;
        _waveSampleAt = _waveClock.ElapsedMilliseconds;
        if (!_waveTimer.Enabled)
        {
            _waveTimer.Start();
        }
        Invalidate(WaveRect());
    }

    private float WaveProgress() =>
        Math.Clamp((_waveClock.ElapsedMilliseconds - _waveSampleAt) / (float)PollMs, 0f, 1f);

    private void StepWave()
    {
        Invalidate(WaveRect());
        // Stop once the newest bar has finished sliding in: nothing moves until
        // the next sample, which restarts the timer.
        if (WaveProgress() >= 1f)
        {
            _waveTimer.Stop();
        }
    }

    // Brand palette (okzea lime and sky) plus one warm tone for peaks.
    private static readonly Color WaveLime = Color.FromArgb(179, 249, 91);
    private static readonly Color WaveSky = Color.FromArgb(54, 184, 255);
    private static readonly Color WaveWarm = Color.FromArgb(255, 181, 71);

    // Exploration switch while a direction is chosen: bars | curve | heat | line.
    private static readonly string WaveStyle =
        (Environment.GetEnvironmentVariable("DICTRAY_WAVE_STYLE") ?? "curve").Trim().ToLowerInvariant();

    private readonly SolidBrush _limeBrush = new(WaveLime);
    private readonly Pen _skyPen = new(WaveSky, 4f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
    private readonly Pen _limePen = new(WaveLime, 4f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
    private readonly Pen _warmPen = new(WaveWarm, 4f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
    private readonly Pen _linePen = new(WaveSky, 2f) { LineJoin = LineJoin.Round };
    private long _waveSerial;
    private readonly PointF[] _curveTop = new PointF[WaveBars + 2];
    private readonly PointF[] _curveBottom = new PointF[WaveBars + 2];

    private float WaveAt(int age) => _wave[(_waveHead - 1 - age + (WaveBars * 2)) % WaveBars];

    private void DrawWave(Graphics g)
    {
        var rect = WaveRect();
        var mid = rect.Top + (rect.Height / 2f);
        // Newest sample enters at the right edge and slides one pitch left over a
        // poll interval, so the history scrolls continuously between samples.
        var slide = (1f - WaveProgress()) * WavePitch;
        // Silence reads as a flat hairline; the shape rises from it only with sound.
        g.DrawLine(_waveRestPen, rect.Left, mid, rect.Right, mid);
        var state = g.Save();
        g.SetClip(rect);
        switch (WaveStyle)
        {
            case "bars": DrawWaveBars(g, rect, mid, slide); break;
            case "heat": DrawWaveHeat(g, rect, mid, slide); break;
            case "line": DrawWaveLine(g, rect, mid, slide); break;
            default: DrawWaveCurve(g, rect, mid, slide); break;
        }
        g.Restore(state);
    }

    private void DrawWaveBars(Graphics g, Rectangle rect, float mid, float slide)
    {
        var maxHalf = (rect.Height - WaveBarWidth) / 2f;
        for (var i = 0; i < WaveBars; i++)
        {
            var value = WaveAt(i);
            var x = rect.Right - (WaveBarWidth / 2f) - (i * WavePitch) + slide;
            if (value <= WaveSilence)
            {
                continue;
            }
            var half = value * maxHalf;
            g.DrawLine(_wavePen, x, mid - half, x, mid + half + 0.01f);
        }
    }

    /// <summary>A single filled, mirrored lime contour through the level history.</summary>
    private void DrawWaveCurve(Graphics g, Rectangle rect, float mid, float slide)
    {
        if (WaveSilent())
        {
            return;
        }
        var maxHalf = (rect.Height / 2f) - 4f;
        var n = WaveBars + 2;
        for (var i = 0; i < n; i++)
        {
            // Points run left to right; the two ends are pinned to the hairline.
            var age = n - 2 - i;
            var value = i == 0 || i == n - 1 ? 0f : WaveAt(age);
            if (value <= WaveSilence)
            {
                value = 0f;
            }
            var x = rect.Right - (age * WavePitch) + slide;
            var half = value * maxHalf;
            _curveTop[i] = new PointF(x, mid - half);
            _curveBottom[n - 1 - i] = new PointF(x, mid + half);
        }
        using var path = new GraphicsPath();
        path.AddCurve(_curveTop, 0.5f);
        path.AddCurve(_curveBottom, 0.5f);
        path.CloseFigure();
        g.FillPath(_limeBrush, path);
    }

    /// <summary>Wider pill bars coloured by loudness: sky, lime, warm at peaks.</summary>
    private void DrawWaveHeat(Graphics g, Rectangle rect, float mid, float slide)
    {
        const float pitch = 6f;
        var maxHalf = (rect.Height - 4f) / 2f;
        var count = (int)(rect.Width / pitch) + 2;
        for (var i = 0; i < count && i < WaveBars; i++)
        {
            var value = WaveAt(i);
            if (value <= WaveSilence)
            {
                continue;
            }
            var x = rect.Right - 2f - (i * pitch) + (slide * pitch / WavePitch);
            var half = value * maxHalf;
            var pen = value < 0.45f ? _skyPen : value < 0.78f ? _limePen : _warmPen;
            g.DrawLine(pen, x, mid - half, x, mid + half + 0.01f);
        }
    }

    /// <summary>
    /// A single smooth stroked line that swings above and below the hairline,
    /// alternating sign per sample, like an oscilloscope trace of the voice.
    /// </summary>
    private void DrawWaveLine(Graphics g, Rectangle rect, float mid, float slide)
    {
        var maxHalf = (rect.Height / 2f) - 2f;
        var n = WaveBars + 2;
        for (var i = 0; i < n; i++)
        {
            var age = n - 2 - i;
            var value = i == 0 ? 0f : WaveAt(Math.Max(0, age));
            if (value <= WaveSilence)
            {
                value = 0f;
            }
            // Sign follows the sample's absolute index so it does not flip as the
            // history scrolls.
            var sign = ((_waveSerial - age) & 1) == 0 ? -1f : 1f;
            var x = rect.Right - (age * WavePitch) + slide;
            _curveTop[i] = new PointF(x, mid + (sign * value * maxHalf));
        }
        g.DrawCurve(_linePen, _curveTop, 0.5f);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _pollTimer.Dispose();
            _waveTimer.Dispose();
            _wavePen.Dispose();
            _waveRestPen.Dispose();
            _limeBrush.Dispose();
            _skyPen.Dispose();
            _limePen.Dispose();
            _warmPen.Dispose();
            _linePen.Dispose();
            _accentTimer.Dispose();
            _titleFont.Dispose();
            _detailFont.Dispose();
        }

        base.Dispose(disposing);
    }
}
