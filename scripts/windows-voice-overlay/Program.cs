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
    [JsonPropertyName("cancelled")] public bool? Cancelled { get; set; }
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
    // While listening the poll also drives the waveform, so it runs at its frame rate.
    private const int ListeningPollMs = 33;
    // Row layout: horizontal inner padding and the gap before the waveform.
    private const int PadX = 24;
    private const int TextWaveGap = 16;
    private const int TitleX = PadX + 20;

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

    private Color _accent = AccentTeal;
    private Color _accentTarget = AccentTeal;
    private readonly System.Windows.Forms.Timer _accentTimer;

    private OverlayPayload _payload = new() { Visible = false, Phase = "idle" };
    private string _lastRaw = "";
    private Size _regionSize = Size.Empty;

    // Show/hide: fade in while rising 8 px into place, fade out while drifting down.
    // The animation runs on its own 60 fps timer that stops when it settles.
    // Presence is one value (0 hidden, 1 shown); each transition eases from
    // wherever presence is now, so a show arriving mid-hide reverses smoothly.
    private const int ShowMs = 170;
    private const int HideMs = 140;
    private const int RiseOffset = 8;
    private readonly System.Windows.Forms.Timer _presenceTimer;
    private Rectangle _restBounds;
    private double _presence;
    private double _presenceFrom;
    private bool _presenceShowing;
    private long _presenceStartedAt;

    // Cancel: a short decaying horizontal shake, then the fade-out. The overlay
    // stays dismissed for the rest of that idle notice. About three slow, wide
    // swings: at 14 Hz and ±6 px it read as a flicker, not a shake.
    private const int ShakeMs = 380;
    private const double ShakeAmplitude = 8d;
    private const double ShakeHz = 8d;
    private long _shakeStartedAt = -1;
    private bool _presenceAnimating;

    // Width animation when the status text changes, centred on the anchor.
    private const int ResizeMs = 150;
    private const int MinWidth = 160;
    private const int AppNameMax = 28;
    private double _width = 316;
    private double _widthFrom = 316;
    private int _widthTarget = 316;
    private long _widthStartedAt;
    private bool _widthAnimating;
    private string? _measuredText;
    private int _measuredTextWidth;
    private bool _cancelDismissed;

    // Waveform: a scrolling history of mic levels drawn as one flat, mirrored
    // white contour. Its right end is live: it follows the mic on every poll, and
    // every WaveSampleMs its value is committed to the history that scrolls left.
    // Silence repaints nothing. One sample per mic level (the capture reports
    // every 50 ms) at a fine pitch, so speech enters as small steps rather than
    // wide bumps; 60 x 2.5 px keeps the waveform 150 px wide and scrolls it at
    // 50 px/s. The live tip is only 2 px: a wider flat tip moved as one block.
    private const int WaveSamples = 60;
    private const float WavePitch = 2.5f;
    private const int WaveSampleMs = 50;
    // The live tip reaches 85% of a new level on the first poll (two polls at 0.65).
    private const float WaveLiveEase = 0.85f;
    private const float WaveTip = 2f;
    private const double WaveSilence = 0.08;
    private static readonly Color WaveColor = Color.FromArgb(236, 236, 236);
    private static readonly Color WaveRestColor = Color.FromArgb(72, 72, 72);
    private readonly float[] _wave = new float[WaveSamples];
    private int _waveHead;
    private readonly System.Diagnostics.Stopwatch _waveClock = System.Diagnostics.Stopwatch.StartNew();
    private long _waveSampleAt;
    private float _waveLive;
    private readonly SolidBrush _waveBrush = new(WaveColor);
    private readonly GraphicsPath _wavePath = new();
    private readonly PointF[] _curveTop = new PointF[WaveSamples + 4];
    private readonly PointF[] _curveBottom = new PointF[WaveSamples + 4];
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
        Size = new Size(316, 52);

        _titleFont = new Font("Segoe UI", 15f, FontStyle.Bold, GraphicsUnit.Pixel);

        _accentTimer = new System.Windows.Forms.Timer { Interval = 16 };
        _accentTimer.Tick += (_, _) => StepAccent();

        _presenceTimer = new System.Windows.Forms.Timer { Interval = 16 };
        _presenceTimer.Tick += (_, _) => StepPresence();

        _pollTimer = new System.Windows.Forms.Timer { Interval = PollMs };
        _pollTimer.Tick += (_, _) =>
        {
            ReloadState();
            var interval = IsListening() ? ListeningPollMs : PollMs;
            if (_pollTimer.Interval != interval)
            {
                _pollTimer.Interval = interval;
            }
            StepWave();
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

        if (!next.Visible && (_payload.Visible || _presence > 0d))
        {
            // Keep drawing the last visible state while it fades out, instead of
            // flashing to the idle text for the last few frames.
            _payload.Visible = false;
        }
        else
        {
            _payload = next;
        }
        ApplyPayload();
    }

    private void ApplyPayload()
    {
        _restBounds = ResolveBounds();
        SetWidthTarget(MeasureWidth());
        if (!_presenceTimer.Enabled)
        {
            PlaceAtPresence();
        }

        if (!IsListening())
        {
            ResetWave();
        }

        // Application.Run(form) forces the form visible, so the overlay cannot rely
        // on Visible alone: it would sit on screen from launch until the first
        // dictation. Keep the window alive and drive presence through opacity.
        var phase = (_payload.Phase ?? "idle").Trim();
        if (!_payload.Visible || phase != "idle")
        {
            _cancelDismissed = false;
            // Only a new turn stops a cancellation still shaking out, or the end of
            // that shake would hide the overlay the new turn is showing. The hide
            // that follows a cancel must not stop it: the fade waits for the shake.
            if (_payload.Visible && phase != "idle")
            {
                _shakeStartedAt = -1;
            }
        }
        else if (_payload.Cancelled == true && !_cancelDismissed)
        {
            _cancelDismissed = true;
            if (_presence > 0d)
            {
                // Shake in place; StepPresence starts the fade once it settles.
                _shakeStartedAt = _waveClock.ElapsedMilliseconds;
                _presenceTimer.Start();
            }
        }
        SetPresenceTarget(_payload.Visible && !(_cancelDismissed && _shakeStartedAt < 0));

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

    private void SetPresenceTarget(bool show)
    {
        if (show == _presenceShowing && (_presenceAnimating || _presence == (show ? 1d : 0d)))
        {
            return;
        }

        if (show && _presence <= 0d && IsHandleCreated)
        {
            // Re-assert on every appearance: another topmost window activated
            // since the last dictation can have been raised above the overlay.
            SetWindowPos(Handle, HwndTopmost, 0, 0, 0, 0, SwpNoMove | SwpNoSize | SwpNoActivate);
        }

        _presenceShowing = show;
        _presenceFrom = _presence;
        _presenceStartedAt = _waveClock.ElapsedMilliseconds;
        _presenceAnimating = true;
        _presenceTimer.Start();
        StepPresence();
    }

    /// <summary>
    /// Width follows the status text: padding, dot, the measured text, and the
    /// waveform with its gap while listening. The text is never truncated.
    /// </summary>
    private int MeasureWidth()
    {
        var text = StatusText();
        if (text != _measuredText)
        {
            using var g = CreateGraphics();
            using var format = new StringFormat { FormatFlags = StringFormatFlags.NoWrap };
            _measuredText = text;
            _measuredTextWidth = (int)Math.Ceiling(g.MeasureString(text, _titleFont, int.MaxValue, format).Width);
        }
        var width = TitleX + _measuredTextWidth + PadX;
        if (IsListening())
        {
            width += TextWaveGap + (int)(WaveSamples * WavePitch);
        }
        return Math.Max(MinWidth, width);
    }

    private void SetWidthTarget(int width)
    {
        if (width == _widthTarget)
        {
            return;
        }
        if (width < _width && _payload.Cancelled == true)
        {
            // A cancel keeps its width through the shake and the fade: the
            // shorter notice still fits, and a shrink under the shake hides it.
            return;
        }
        _widthTarget = width;
        if (width >= _width || (_presence <= 0d && !_presenceAnimating))
        {
            // Growing snaps, so the new text never overflows the card for the
            // length of a resize; only a shrink animates. A hidden overlay has
            // nothing to animate from either.
            _width = width;
            _widthAnimating = false;
            if (_presence > 0d)
            {
                PlaceAtPresence();
            }
            return;
        }
        _widthFrom = _width;
        _widthStartedAt = _waveClock.ElapsedMilliseconds;
        _widthAnimating = true;
        _presenceTimer.Start();
    }

    /// <summary>One 60 fps tick for every window animation: shake, presence, width.</summary>
    private void StepPresence()
    {
        var now = _waveClock.ElapsedMilliseconds;
        if (_shakeStartedAt >= 0 && now - _shakeStartedAt >= ShakeMs)
        {
            _shakeStartedAt = -1;
            SetPresenceTarget(_payload.Visible && !_cancelDismissed);
            return;
        }

        // While shaking, presence holds; the fade starts when the shake ends.
        if (_presenceAnimating && _shakeStartedAt < 0)
        {
            var target = _presenceShowing ? 1d : 0d;
            // A partial transition takes the matching share of the full duration.
            var duration = (_presenceShowing ? ShowMs : HideMs) * Math.Abs(target - _presenceFrom);
            var t = duration <= 0 ? 1d : Math.Clamp((now - _presenceStartedAt) / duration, 0d, 1d);
            _presence = _presenceFrom + ((target - _presenceFrom) * EaseOut(t));
            if (t >= 1d)
            {
                _presence = target;
                _presenceAnimating = false;
            }
        }

        if (_widthAnimating)
        {
            var t = Math.Clamp((now - _widthStartedAt) / (double)ResizeMs, 0d, 1d);
            _width = _widthFrom + ((_widthTarget - _widthFrom) * EaseOut(t));
            if (t >= 1d)
            {
                _width = _widthTarget;
                _widthAnimating = false;
            }
        }

        if (!_presenceAnimating && !_widthAnimating && _shakeStartedAt < 0)
        {
            _presenceTimer.Stop();
        }
        PlaceAtPresence();
    }

    private static double EaseOut(double t) => 1d - Math.Pow(1d - t, 3d);

    private int ShakeOffset()
    {
        if (_shakeStartedAt < 0)
        {
            return 0;
        }
        var t = (_waveClock.ElapsedMilliseconds - _shakeStartedAt) / 1000d;
        var decay = 1d - Math.Min(1d, t * 1000d / ShakeMs);
        return (int)Math.Round(ShakeAmplitude * decay * Math.Sin(2d * Math.PI * ShakeHz * t));
    }

    private void PlaceAtPresence()
    {
        // Rises into place while showing and drifts back down while hiding; one
        // offset for both directions keeps a reversal free of jumps.
        var offset = (int)Math.Round((1d - _presence) * RiseOffset);
        // Centred on the anchor at whatever width the resize has reached.
        var width = (int)Math.Round(_width);
        var x = _restBounds.X + ((_restBounds.Width - width) / 2) + ShakeOffset();
        var bounds = new Rectangle(x, _restBounds.Y + offset, width, _restBounds.Height);
        if (Bounds != bounds)
        {
            Bounds = bounds;
        }
        if (Size != _regionSize)
        {
            _regionSize = Size;
            UpdateRegion();
            Invalidate();
        }
        var opacity = VisibleOpacity * _presence;
        if (Math.Abs(Opacity - opacity) > 0.001)
        {
            Opacity = opacity;
        }
    }

    /// <summary>
    /// Places the overlay at the bottom-centre of the screen holding the focused
    /// window. The tray core cannot do this itself: its host-runtime screen shim
    /// reports a single fixed 1920x1080 display.
    /// </summary>
    private Rectangle ResolveBounds()
    {
        // Anchor only: the helper sizes the width from its own text.
        var width = _payload.Size?.Width > 0 ? _payload.Size!.Width : 316;
        var height = _payload.Size?.Height > 0 ? _payload.Size!.Height : 52;
        var margin = _payload.Margin ?? 28;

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
        using var path = RoundedRect(new Rectangle(0, 0, Width, Height), 14);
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

    /// <summary>
    /// The overlay is a single row, so the status line carries everything: an
    /// error or notice when there is one, the target app while inserting.
    /// </summary>
    private string StatusText()
    {
        var error = (_payload.Error ?? "").Trim();
        if (error.Length > 0)
        {
            return Compact(error);
        }

        var target = (_payload.TargetWindow ?? "").Trim();
        switch ((_payload.Phase ?? "idle").Trim())
        {
            case "listening":
            case "processing":
                return "Listening";
            case "transcribing":
                return "Transcribing";
            case "rewriting":
                return "Improving Text";
            case "inserting":
                return target.Length > 0 ? "Inserting to " + Compact(target, AppNameMax) : "Inserting";
        }

        var note = (_payload.Note ?? "").Trim();
        if ((_payload.Phase ?? "").Trim() == "pending_insert")
        {
            // The note says which window to return to; without it the user has no
            // way to know what the overlay is waiting for.
            return note.Length > 0 ? Compact(note, 64) : "Waiting To Insert";
        }
        return note.Length > 0 ? Compact(note) : "Ready";
    }

    /// <summary>
    /// Widget text is a label, not a sentence: no full stop at the end, even when
    /// the tray's notice has one ("Dictation was cancelled."). An ellipsis stays.
    /// </summary>
    private static string Compact(string value, int limit = 48)
    {
        var text = value.Trim();
        if (text.EndsWith('.') && !text.EndsWith(".."))
        {
            text = text[..^1].TrimEnd();
        }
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
        using (var path = RoundedRect(rect, 14))
        using (var border = new Pen(BorderColor, 1f))
        {
            g.DrawPath(border, path);
        }

        var accent = _accent;
        using (var dotBrush = new SolidBrush(accent))
        {
            g.FillEllipse(dotBrush, PadX, (Height - 12) / 2f, 12, 12);
        }

        var listening = IsListening();
        var titleWidth = Math.Max(_measuredTextWidth, (listening ? WaveRect().Left - TextWaveGap : Width - PadX) - TitleX);
        using (var titleBrush = new SolidBrush(TitleColor))
        using (var format = new StringFormat
        {
            FormatFlags = StringFormatFlags.NoWrap,
            LineAlignment = StringAlignment.Center
        })
        {
            // Dot, text and the waveform's hairline share the row's centre line.
            g.DrawString(StatusText(), _titleFont, titleBrush, new RectangleF(TitleX, 0, titleWidth, Height), format);
        }

        if (listening)
        {
            DrawWave(g);
        }
    }

    private bool IsListening() =>
        _payload.Visible && string.IsNullOrWhiteSpace(_payload.Error)
        && (_payload.Phase ?? "").Trim() is "listening" or "processing";

    /// <summary>The waveform sits right of "Listening", centred on the row.</summary>
    private Rectangle WaveRect()
    {
        var width = (int)(WaveSamples * WavePitch);
        return new Rectangle(Width - PadX - width, (Height - 28) / 2, width, 28);
    }

    private void ResetWave()
    {
        Array.Clear(_wave);
        _waveHead = 0;
        _waveLive = 0f;
    }

    private bool WaveSilent()
    {
        if (_waveLive > WaveSilence)
        {
            return false;
        }
        foreach (var value in _wave)
        {
            if (value > WaveSilence)
            {
                return false;
            }
        }
        return true;
    }

    private void StepWave()
    {
        if (!IsListening())
        {
            return;
        }

        var level = Math.Clamp(_payload.InputLevel ?? 0, 0, 1);
        // Perceptual lift: quiet speech should still move the contour.
        var target = (float)Math.Pow(level, 0.7);
        if (target <= WaveSilence && WaveSilent())
        {
            // A flat line scrolling into a flat line changes no pixel.
            return;
        }

        _waveLive += (target - _waveLive) * WaveLiveEase;
        var now = _waveClock.ElapsedMilliseconds;
        var elapsed = now - _waveSampleAt;
        if (elapsed >= WaveSampleMs)
        {
            _wave[_waveHead] = _waveLive;
            _waveHead = (_waveHead + 1) % WaveSamples;
            // Carry the overshoot so the scroll speed stays even; after a pause,
            // start afresh.
            _waveSampleAt = elapsed < WaveSampleMs * 2 ? _waveSampleAt + WaveSampleMs : now;
        }
        Invalidate(WaveRect());
    }

    private float WaveProgress() =>
        Math.Clamp((_waveClock.ElapsedMilliseconds - _waveSampleAt) / (float)WaveSampleMs, 0f, 1f);

    private const float WaveFadeLeft = 22f;

    /// <summary>
    /// Amplitude falloff on the left: the contour narrows into the hairline over
    /// the last 22 px as old samples leave, instead of being cut by the clip. The
    /// right end is the live level, so nothing may flatten it.
    /// </summary>
    private static float EdgeTaper(float x, Rectangle rect)
    {
        var t = Math.Clamp((x - rect.Left) / WaveFadeLeft, 0f, 1f);
        return t * t * (3f - (2f * t));
    }

    private float WaveAt(int age) => _wave[(_waveHead - 1 - age + (WaveSamples * 2)) % WaveSamples];

    /// <summary>
    /// One filled, mirrored contour through the level history: a smooth curve
    /// along the top, its mirror along the bottom, both pinned to the hairline
    /// at the ends. A single FillPath per frame.
    /// </summary>
    private void DrawWave(Graphics g)
    {
        var rect = WaveRect();
        var mid = rect.Top + (rect.Height / 2f);
        // Silence reads as a flat hairline; the contour rises from it only with sound.
        g.DrawLine(_waveRestPen, rect.Left, mid, rect.Right, mid);
        if (WaveSilent())
        {
            return;
        }

        // The live level runs flat from WaveTip px before the right edge to the
        // edge itself, where the box cuts it: no rounding off on the right.
        // Committed samples slide left from it, one pitch per sample.
        var liveX = rect.Right - WaveTip;
        var progress = WaveProgress();
        var maxHalf = (rect.Height / 2f) - 2f;
        const int n = WaveSamples + 4;
        for (var i = 0; i < n; i++)
        {
            // Points run left to right; only i = 0 is pinned to the hairline.
            var age = n - 4 - i;
            var value = i == 0 ? 0f : i >= n - 3 ? _waveLive : WaveAt(age);
            if (value <= WaveSilence)
            {
                value = 0f;
            }
            var x = i == n - 1 ? rect.Right : i == n - 2 ? liveX + (WaveTip * 0.65f) : i == n - 3 ? liveX : liveX - ((age + progress) * WavePitch);
            var half = value * maxHalf * EdgeTaper(x, rect);
            _curveTop[i] = new PointF(x, mid - half);
            _curveBottom[n - 1 - i] = new PointF(x, mid + half);
        }

        var state = g.Save();
        g.SetClip(rect);
        _wavePath.Reset();
        _wavePath.AddCurve(_curveTop, 0.5f);
        _wavePath.AddCurve(_curveBottom, 0.5f);
        _wavePath.CloseFigure();
        g.FillPath(_waveBrush, _wavePath);
        g.Restore(state);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _pollTimer.Dispose();
            _presenceTimer.Dispose();
            _waveBrush.Dispose();
            _wavePath.Dispose();
            _waveRestPen.Dispose();
            _accentTimer.Dispose();
            _titleFont.Dispose();
        }

        base.Dispose(disposing);
    }
}
