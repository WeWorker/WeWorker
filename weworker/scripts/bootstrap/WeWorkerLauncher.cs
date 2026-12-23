using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class WeWorkerLauncher
{
    private const string TokenArgument = "--weworker-update-token=";
    private static readonly string Root = Path.GetDirectoryName(Application.ExecutablePath);
    private static readonly string Current = Path.Combine(Root, "current.json");
    private static readonly string Versions = Path.Combine(Root, "versions");
    private static readonly string Updater = Path.Combine(Root, "updater");
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { RecursionLimit = 4, MaxJsonLength = 4096 };

    private sealed class Pointer
    {
        public string Version, Previous, Pending;
    }

    private static SplashForm splashForm;
    private static string readyMarker;

    private sealed class SplashForm : Form
    {
        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();
        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        private readonly System.Windows.Forms.Timer timer;
        private readonly ManualResetEvent closedSignal = new ManualResetEvent(false);
        private readonly Font titleFont = new Font("Microsoft YaHei UI", 22F, FontStyle.Bold);
        private readonly Font subtitleFont = new Font("Microsoft YaHei UI", 10F, FontStyle.Regular);
        private readonly Font labelFont = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
        private readonly Font percentFont = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
        private readonly Font badgeFont = new Font("Microsoft YaHei UI", 18F, FontStyle.Bold);
        private Icon appIcon;
        private Image splashImage;
        private double progress = 5;
        private bool completing = false;

        public SplashForm()
        {
            Text = "WeWorker";
            Width = 460;
            Height = 232;
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            TopMost = true;
            ShowInTaskbar = true;
            BackColor = Color.FromArgb(247, 249, 255);
            DoubleBuffered = true;
            ResizeRedraw = true;
            splashImage = LoadSplashImage();
            try
            {
                appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (appIcon != null) Icon = appIcon;
            }
            catch { appIcon = null; }
            try
            {
                using (var path = RoundedRect(new RectangleF(0, 0, Width, Height), 18))
                    Region = new Region(path);
            }
            catch { }
            timer = new System.Windows.Forms.Timer();
            timer.Interval = 50;
            timer.Tick += OnTick;
            Shown += delegate { timer.Start(); };
            FormClosed += delegate
            {
                timer.Stop();
                timer.Dispose();
                titleFont.Dispose();
                subtitleFont.Dispose();
                labelFont.Dispose();
                percentFont.Dispose();
                badgeFont.Dispose();
                if (appIcon != null) appIcon.Dispose();
                if (splashImage != null) splashImage.Dispose();
                closedSignal.Set();
            };
            MouseDown += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    try
                    {
                        ReleaseCapture();
                        SendMessage(Handle, 0xA1, (IntPtr)0x2, IntPtr.Zero);
                    }
                    catch { }
                }
            };
        }

        private static Image LoadSplashImage()
        {
            try
            {
                using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("WeWorkerSplash.png"))
                {
                    if (stream == null) return null;
                    using (var image = Image.FromStream(stream))
                        return new Bitmap(image);
                }
            }
            catch { return null; }
        }

        private static GraphicsPath RoundedRect(RectangleF rect, float radius)
        {
            var path = new GraphicsPath();
            if (radius <= 0 || rect.Width <= 0 || rect.Height <= 0)
            {
                path.AddRectangle(rect);
                return path;
            }
            float diameter = Math.Min(radius * 2f, Math.Min(rect.Width, rect.Height));
            path.AddArc(rect.X, rect.Y, diameter, diameter, 180, 90);
            path.AddArc(rect.Right - diameter, rect.Y, diameter, diameter, 270, 90);
            path.AddArc(rect.Right - diameter, rect.Bottom - diameter, diameter, diameter, 0, 90);
            path.AddArc(rect.X, rect.Bottom - diameter, diameter, diameter, 90, 90);
            path.CloseFigure();
            return path;
        }

        private void OnTick(object sender, EventArgs e)
        {
            if (completing) return;
            progress += (90.0 - progress) * 0.010;
            if (progress > 90) progress = 90;
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var background = new LinearGradientBrush(new RectangleF(0, 0, Width, Height),
                Color.FromArgb(255, 255, 255), Color.FromArgb(245, 248, 255), LinearGradientMode.Vertical))
                g.FillRectangle(background, new RectangleF(0, 0, Width, Height));
            using (var border = new Pen(Color.FromArgb(226, 232, 240), 1f))
            using (var borderPath = RoundedRect(new RectangleF(0.5f, 0.5f, Width - 1f, Height - 1f), 17.5f))
                g.DrawPath(border, borderPath);
            var iconRect = new Rectangle(34, 36, 46, 46);
            bool drewIcon = false;
            if (splashImage != null)
            {
                var previousInterpolation = g.InterpolationMode;
                var previousPixelOffset = g.PixelOffsetMode;
                var previousCompositing = g.CompositingQuality;
                try
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    g.DrawImage(splashImage, iconRect);
                    drewIcon = true;
                }
                catch { drewIcon = false; }
                finally
                {
                    g.InterpolationMode = previousInterpolation;
                    g.PixelOffsetMode = previousPixelOffset;
                    g.CompositingQuality = previousCompositing;
                }
            }
            if (!drewIcon && appIcon != null)
            {
                try { g.DrawIcon(appIcon, iconRect); drewIcon = true; }
                catch { drewIcon = false; }
            }
            if (!drewIcon)
            {
                using (var badgePath = RoundedRect(iconRect, 12))
                using (var badgeBrush = new SolidBrush(Color.FromArgb(37, 99, 235)))
                    g.FillPath(badgeBrush, badgePath);
                TextRenderer.DrawText(g, "W", badgeFont, iconRect, Color.White,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            }
            var titlePoint = new Point(92, 30);
            const string brandWe = "We";
            const string brandWorker = "Worker";
            int brandWeWidth = TextRenderer.MeasureText(g, brandWe, titleFont, new Size(1000, 100), TextFormatFlags.NoPadding).Width;
            TextRenderer.DrawText(g, brandWe, titleFont, titlePoint, Color.FromArgb(229, 72, 77), TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, brandWorker, titleFont, new Point(titlePoint.X + brandWeWidth, titlePoint.Y),
                Color.FromArgb(37, 99, 235), TextFormatFlags.NoPadding);
            TextRenderer.DrawText(g, "正在启动，请稍候…", subtitleFont, new Point(94, 74), Color.FromArgb(100, 116, 139));
            var track = new RectangleF(34, 140, Width - 68, 10);
            using (var trackPath = RoundedRect(track, 5))
            using (var trackBrush = new SolidBrush(Color.FromArgb(232, 238, 249)))
                g.FillPath(trackBrush, trackPath);
            double fraction = Math.Max(0, Math.Min(1, progress / 100.0));
            if (fraction > 0)
            {
                float fillWidth = (float)(track.Width * fraction);
                if (fillWidth < 2) fillWidth = 2;
                var fill = new RectangleF(track.X, track.Y, fillWidth, track.Height);
                using (var fillPath = RoundedRect(fill, 5))
                using (var fillBrush = new LinearGradientBrush(new RectangleF(track.X, track.Y, track.Width, track.Height),
                    Color.FromArgb(59, 130, 246), Color.FromArgb(37, 99, 235), LinearGradientMode.Horizontal))
                    g.FillPath(fillBrush, fillPath);
            }
            string percentText = ((int)Math.Round(progress)) + "%";
            TextRenderer.DrawText(g, percentText, percentFont, new Rectangle((int)track.Right - 72, 160, 72, 20),
                Color.FromArgb(37, 99, 235), TextFormatFlags.Right);
            TextRenderer.DrawText(g, completing ? "启动完成" : "正在加载应用…", labelFont, new Point(34, 160),
                Color.FromArgb(100, 116, 139));
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                // The updater can start this launcher with STARTF_USESHOWWINDOW=SW_HIDE.
                // Force the splash above that startup hint so the switch never looks stuck.
                ShowWindow(Handle, 1);
                SetForegroundWindow(Handle);
            }
            catch { }
        }

        public void Complete(bool success)
        {
            timer.Stop();
            completing = true;
            if (success) progress = 100;
            Invalidate();
            Update();
            if (success) Thread.Sleep(200);
            Close();
        }

        public bool WaitClosed(int timeoutMs)
        {
            return closedSignal.WaitOne(timeoutMs);
        }
    }

    private static bool HiddenLaunch(string[] args)
    {
        return Array.Exists(args, arg => arg == "--hidden");
    }

    private static void ShowSplash()
    {
        if (splashForm != null) return;
        var started = new ManualResetEvent(false);
        var thread = new Thread(() =>
        {
            try
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                var form = new SplashForm();
                splashForm = form;
                started.Set();
                Application.Run(form);
            }
            catch { started.Set(); }
        });
        thread.IsBackground = true;
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        started.WaitOne(2000);
    }

    private static void CloseSplash(bool success)
    {
        var form = splashForm;
        if (form == null) return;
        splashForm = null;
        try
        {
            if (!form.IsDisposed && form.IsHandleCreated)
            {
                form.BeginInvoke((Action)(() => form.Complete(success)));
                form.WaitClosed(900);
            }
        }
        catch { }
    }

    private static bool ReadyMarkerPresent()
    {
        var marker = readyMarker;
        try { return marker != null && File.Exists(marker); }
        catch { return false; }
    }

    private static void WaitForUiReady(Process child, int timeoutMs)
    {
        var watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < timeoutMs && !child.HasExited)
        {
            if (ReadyMarkerPresent())
            {
                CloseSplash(true);
                try { File.Delete(readyMarker); } catch { }
                return;
            }
            Thread.Sleep(100);
        }
        CloseSplash(false);
    }

    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException("Invalid WeWorker installation or update state.");
    }

    private static bool Same(string a, string b)
    {
        return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
    }

    private static void CheckVersion(string version)
    {
        Require(version != null && version.Length <= 80 && Regex.IsMatch(version,
            @"\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?\z"));
    }

    private static void CheckToken(string token)
    {
        Require(token != null && Regex.IsMatch(token, @"\A[0-9a-f]{32}\z"));
    }

    private static string CheckPath(string path, bool directory)
    {
        var attributes = File.GetAttributes(path);
        Require((attributes & FileAttributes.ReparsePoint) == 0 &&
                ((attributes & FileAttributes.Directory) != 0) == directory);
        return path;
    }

    private static void CheckRoot()
    {
        for (var dir = new DirectoryInfo(Root); dir != null; dir = dir.Parent)
            CheckPath(dir.FullName, true);
    }

    private static byte[] ReadBytes(string path, int limit)
    {
        CheckPath(path, false);
        using (var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            Require(stream.Length <= limit);
            using (var reader = new BinaryReader(stream)) return reader.ReadBytes((int)stream.Length);
        }
    }

    // Only flat objects are part of the protocol. Reject duplicate keys and the
    // non-JSON syntax otherwise accepted by the Framework serializer.
    private static Dictionary<string, object> ReadObject(string path, int limit)
    {
        var text = Utf8.GetString(ReadBytes(path, limit)).TrimStart('\uFEFF');
        const string field = @"""(?<key>[A-Za-z]+)""\s*:\s*(?:1|null|""[A-Za-z0-9./:-]*"")";
        var match = Regex.Match(text, @"\A\s*\{\s*" + field + @"(?:\s*,\s*" + field + @")*\s*\}\s*\z");
        Require(match.Success);
        var obj = Json.Deserialize<Dictionary<string, object>>(text);
        Require(obj.Count == match.Groups["key"].Captures.Count);
        return obj;
    }

    private static Pointer ReadPointer()
    {
        var obj = ReadObject(Current, 4096);
        var version = (string)obj["version"];
        CheckVersion(version);
        Require(Object.Equals(obj["schemaVersion"], 1) && (string)obj["directory"] == "versions/" + version);
        var previous = (string)obj["previousVersion"];
        if (previous != null) { CheckVersion(previous); Require(!Same(version, previous)); }
        object token;
        if (obj.TryGetValue("pendingToken", out token)) { CheckToken((string)token); Require(previous != null); }
        return new Pointer { Version = version, Previous = previous, Pending = (string)token };
    }

    private static void CheckCurrent(Pointer expected)
    {
        var actual = ReadPointer();
        Require(expected.Version == actual.Version && expected.Previous == actual.Previous && expected.Pending == actual.Pending);
    }

    private static void WriteNew(string path, byte[] bytes)
    {
        using (var file = File.Open(path, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        {
            file.Write(bytes, 0, bytes.Length);
            file.Flush(true);
        }
    }

    private static void ReplacePointer(Pointer expected, Pointer next)
    {
        var obj = new Dictionary<string, object> {
            { "schemaVersion", 1 }, { "version", next.Version }, { "directory", "versions/" + next.Version },
            { "previousVersion", next.Previous }
        };
        if (next.Pending != null) obj.Add("pendingToken", next.Pending);
        var temp = Current + "." + Guid.NewGuid().ToString("N") + ".tmp";
        WriteNew(temp, Utf8.GetBytes(Json.Serialize(obj) + "\n"));
        // Never truncate/delete current.json or fall back to a non-atomic copy.
        CheckRoot();
        CheckCurrent(expected);
        File.Replace(temp, Current, null);
    }

    private static string Runtime(string version, bool verifyPackage)
    {
        CheckVersion(version);
        CheckPath(Versions, true);
        var dir = CheckPath(Path.Combine(Versions, version), true);
        var exe = CheckPath(Path.Combine(dir, "WeWorker.exe"), false);
        if (verifyPackage)
        {
            var resources = CheckPath(Path.Combine(dir, "resources"), true);
            CheckPath(Path.Combine(resources, "app.asar"), false);
            var updates = CheckPath(Path.Combine(resources, "windows-update"), true);
            Require(Object.Equals(ReadObject(Path.Combine(updates, "protocol.json"), 512)["version"], 1));
        }
        return exe;
    }

    // Windows argv rules: double backslashes only before a quote or the closing delimiter.
    private static string Quote(string[] args)
    {
        var line = new StringBuilder();
        foreach (var arg in args)
        {
            if (line.Length != 0) line.Append(' ');
            line.Append('"');
            int slashes = 0;
            foreach (var ch in arg)
            {
                if (ch == '\\') { slashes++; continue; }
                line.Append('\\', ch == '"' ? 2 * slashes + 1 : slashes).Append(ch);
                slashes = 0;
            }
            line.Append('\\', 2 * slashes).Append('"');
        }
        return line.ToString();
    }

    private static Process Launch(string version, string[] args)
    {
        var exe = Runtime(version, false);
        var info = new ProcessStartInfo(exe, Quote(args)) {
            WorkingDirectory = Path.GetDirectoryName(exe), UseShellExecute = false, CreateNoWindow = true
        };
        info.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        info.EnvironmentVariables["WEWORKER_INSTALL_ROOT"] = Root;
        info.EnvironmentVariables["WEWORKER_VERSION_DIR"] = info.WorkingDirectory;
        if (HiddenLaunch(args))
        {
            info.EnvironmentVariables.Remove("WEWORKER_UI_READY_FILE");
            readyMarker = null;
        }
        else
        {
            readyMarker = Path.Combine(Path.GetTempPath(), "weworker-startup-" + Guid.NewGuid().ToString("N") + ".ready");
            try { File.Delete(readyMarker); } catch { }
            info.EnvironmentVariables["WEWORKER_UI_READY_FILE"] = readyMarker;
        }
        var child = Process.Start(info);
        Require(child != null);
        return child;
    }

    private static string Transaction(string token)
    {
        CheckToken(token);
        CheckPath(Updater, true);
        return CheckPath(Path.Combine(Updater, "activate-" + token), true);
    }

    private static void Signal(string token, string name)
    {
        WriteNew(Path.Combine(Transaction(token), name), Encoding.ASCII.GetBytes(token));
    }

    private static bool Exists(string token, string name)
    {
        var path = Path.Combine(Transaction(token), name);
        try { CheckPath(path, false); return true; }
        catch (FileNotFoundException) { return false; }
    }

    private static bool Matches(string token, string name)
    {
        try { return Encoding.ASCII.GetString(ReadBytes(Path.Combine(Transaction(token), name), 32)) == token; }
        catch (IOException) { return false; } // May be absent or still being written.
    }

    private static bool Committed(string token)
    {
        return Matches(token, "helper-ready") && Matches(token, "commit") && !Exists(token, "cancel");
    }

    // Never enumerate a link. Validate the whole tree before the first removal,
    // then recheck each entry during the bottom-up pass. Do not sweep versions/.
    private static void Walk(string path, bool remove)
    {
        CheckPath(path, true);
        foreach (var entry in new DirectoryInfo(path).EnumerateFileSystemInfos())
        {
            Require((entry.Attributes & FileAttributes.ReparsePoint) == 0);
            if ((entry.Attributes & FileAttributes.Directory) != 0) Walk(entry.FullName, remove);
            else if (remove) File.Delete(CheckPath(entry.FullName, false));
        }
        if (remove) Directory.Delete(CheckPath(path, true), false);
    }

    private static void Finish(Pointer pending)
    {
        Runtime(pending.Version, true);
        Require(Committed(pending.Pending) && Matches(pending.Pending, "healthy"));
        var stable = new Pointer { Version = pending.Version, Previous = pending.Previous };
        ReplacePointer(pending, stable);
        try
        {
            var old = Path.GetDirectoryName(Runtime(stable.Previous, true));
            Walk(old, false);
            CheckCurrent(stable);
            Runtime(stable.Version, true);
            Walk(old, true);
        }
        catch (Exception) { /* Cleanup is optional. Never roll back a confirmed version. */ }
    }

    private static bool Healthy(Process child, string token)
    {
        var watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < 90000 && !child.HasExited)
        {
            if (ReadyMarkerPresent())
            {
                CloseSplash(true);
                try { File.Delete(readyMarker); } catch { }
            }
            if (Matches(token, "healthy"))
            {
                CloseSplash(true);
                return Committed(token) && !child.HasExited;
            }
            child.WaitForExit(150);
        }
        CloseSplash(false);
        return false;
    }

    private static bool AskRollback(Pointer pending, bool interrupted)
    {
        var reason = interrupted ? "上次更新未完成。" : "新版本未能正常启动。";
        var detail = interrupted ? "选择“否”将重试当前版本。" : "选择“否”将保留两个版本，下次启动时可恢复。";
        return MessageBox.Show(reason + "是否回滚到 " + pending.Previous + "？\n" + detail,
            "WeWorker", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
    }

    private static void Warn()
    {
        MessageBox.Show("无法完成版本切换。已保留两个版本，请关闭 WeWorker 后重新启动。",
            "WeWorker", MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    // Give every retry/rollback its own health challenge. A late healthy marker
    // from the failed launch must never authorize deletion of either version.
    private static int Recover(Pointer failed, bool rollback, string[] args)
    {
        var next = new Pointer {
            Version = rollback ? failed.Previous : failed.Version,
            Previous = rollback ? failed.Version : failed.Previous,
            Pending = Guid.NewGuid().ToString("N")
        };
        Walk(Path.GetDirectoryName(Runtime(next.Version, true)), false);
        CheckPath(Updater, true);
        Directory.CreateDirectory(Path.Combine(Updater, "activate-" + next.Pending));
        if (rollback || Matches(failed.Pending, "rollback")) Signal(next.Pending, "rollback");
        Signal(next.Pending, "helper-ready");
        Signal(next.Pending, "commit");
        ReplacePointer(failed, next);
        return TryPending(next, args);
    }

    private static int TryPending(Pointer pending, string[] args)
    {
        var token = pending.Pending;
        var launchArgs = new List<string>(args);
        launchArgs.Add(TokenArgument + token);
        Process child = null;
        try
        {
            bool healthy = false;
            try
            {
                Require(Committed(token) && !Exists(token, "healthy"));
                if (!HiddenLaunch(args)) ShowSplash();
                child = Launch(pending.Version, launchArgs.ToArray());
                healthy = Healthy(child, token);
            }
            catch (Exception) { CloseSplash(false); /* Launch failure follows the same consent path as timeout. */ }
            if (healthy) { Finish(pending); return 0; }
            // Distinguish a recorded failure from interruption after a successful
            // health check. Do not consume a late response after the user declines.
            try { Signal(token, "failed"); } catch (IOException) { }
            if (Matches(token, "rollback")) { Warn(); return 2; }
            if (!AskRollback(pending, false)) return 2;
            // Only close the exact process we started; never search for other instances.
            if (child != null && !child.HasExited)
            {
                child.CloseMainWindow();
                if (!child.WaitForExit(5000)) { Warn(); return 2; }
            }
            return Recover(pending, true, args);
        }
        finally { if (child != null) child.Dispose(); }
    }

    private static int Activate(Pointer current, string[] args)
    {
        int pid;
        Require(args.Length == 5 && current.Pending == null && current.Version == args[3] && !Same(args[3], args[4]));
        var token = args[1];
        CheckToken(token);
        Require(Int32.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out pid) && pid > 0);
        var original = Runtime(current.Version, true);
        using (var parent = Process.GetProcessById(pid))
        {
            // Pin the process handle before checking its executable and acknowledging JS.
            Require(parent.Handle != IntPtr.Zero && !parent.HasExited && Same(parent.MainModule.FileName, original));
            Walk(Path.GetDirectoryName(Runtime(args[4], true)), false);
            foreach (string name in new[] { "helper-ready", "commit", "healthy", "cancel", "rollback", "failed", "result" })
                Require(!Exists(token, name));
            Signal(token, "helper-ready");
            var timer = Stopwatch.StartNew();
            while (!parent.WaitForExit(100))
                if (Matches(token, "cancel") || timer.ElapsedMilliseconds >= 60000) return 2;
            if (!Committed(token)) return 2;
        }
        var next = new Pointer { Version = args[4], Previous = current.Version, Pending = token };
        try
        {
            Walk(Path.GetDirectoryName(Runtime(next.Version, true)), false);
            Require(Committed(token) && !Exists(token, "healthy"));
            ReplacePointer(current, next);
        }
        catch (Exception)
        {
            // The parent is gone. Restart only if the pointer still names that exact install.
            CheckCurrent(current);
            using (Launch(current.Version, new string[0])) { }
            return 2;
        }
        return TryPending(next, new string[0]);
    }

    private static string LockName()
    {
        using (var hash = SHA256.Create())
            return @"Global\WeWorkerLauncher-" + BitConverter.ToString(hash.ComputeHash(Utf8.GetBytes(Root.ToUpperInvariant())));
    }

    [STAThread]
    private static int Main(string[] args)
    {
        var activate = args.Length != 0 && args[0] == "--activate-version";
        var legacy = Array.Exists(args, arg => arg.StartsWith(TokenArgument, StringComparison.Ordinal));
        try
        {
            Process child;
            bool showSplash = false;
            using (var gate = new Mutex(false, LockName()))
            {
                try { if (!gate.WaitOne(activate ? 0 : 5000)) return 2; }
                catch (AbandonedMutexException) { /* Inspect the durable pending state below. */ }
                try
                {
                    CheckRoot();
                    var current = ReadPointer();
                    if (activate) return Activate(current, args);
                    if (current.Pending != null)
                    {
                        Require(!legacy);
                        if (Committed(current.Pending) && Matches(current.Pending, "healthy") && !Exists(current.Pending, "failed"))
                        {
                            // The previous helper may have exited between proof of
                            // health and pointer replacement. Resume that commit.
                            Finish(current);
                        }
                        else
                        {
                            bool rollback = !Matches(current.Pending, "rollback") && AskRollback(current, true);
                            return Recover(current, rollback, args);
                        }
                    }
                    showSplash = !HiddenLaunch(args);
                    if (showSplash) ShowSplash();
                    child = Launch(current.Version, args);
                }
                finally { gate.ReleaseMutex(); }
            }
            using (child)
            {
                if (showSplash) WaitForUiReady(child, 60000);
                if (!legacy) return 0;
                // The old updater monitors this process, not the nested runtime.
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception) { CloseSplash(false); return 1; } // Fail closed; never log paths, tokens or command-line arguments.
    }
}
