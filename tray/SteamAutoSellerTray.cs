using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace SteamAutoSellerTray
{
    static class Program
    {
        private const string MutexName = "Local\\SteamAutoSeller_SingleInstance_v1";
        private const int DefaultPort = 3456;
        private static readonly Regex ValidJobIdRegex = new Regex("\\A[A-Za-z0-9_-]{3,40}\\z", RegexOptions.Compiled);
        private static readonly Regex CsrfJsonRegex = new Regex("\"csrfToken\"\\s*:\\s*\"([A-Za-z0-9_-]+)\"", RegexOptions.Compiled);
        private static readonly Regex ActiveRunNullRegex = new Regex("\"activeRun\"\\s*:\\s*null", RegexOptions.Compiled);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string url = "http://127.0.0.1:" + DefaultPort;

            bool hasRunJobFlag;
            string runJobId;
            if (!TryParseRunJobArg(args, out hasRunJobFlag, out runJobId))
            {
                AppendBootstrapLog(appDir, "[TRAY] Invalid --run-job argument supplied; refusing to start.");
                return 1;
            }

            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                try
                {
                    if (!createdNew)
                    {
                        return HandleExistingInstance(appDir, DefaultPort, url, runJobId);
                    }

                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (TrayAppContext ctx = new TrayAppContext(appDir, DefaultPort, runJobId))
                    {
                        Application.Run(ctx);
                    }
                    return Environment.ExitCode;
                }
                finally
                {
                    if (createdNew)
                    {
                        try { mutex.ReleaseMutex(); } catch { }
                    }
                }
            }
        }

        private static int HandleExistingInstance(string appDir, int port, string url, string runJobId)
        {
            if (!string.IsNullOrEmpty(runJobId))
            {
                CookieContainer cookies;
                string csrfToken;
                string stateJson;
                if (ProbeSteamAutoSeller(port, 2000, out cookies, out csrfToken, out stateJson))
                {
                    if (!string.IsNullOrEmpty(stateJson) && !ActiveRunNullRegex.IsMatch(stateJson))
                    {
                        AppendBootstrapLog(appDir, "[TRAY] Timed job \"" + runJobId + "\" skipped: another timed job is already active on the running instance.");
                        return 0;
                    }

                    // The already-running server runs its own in-process timed-sell ticker every 20s
                    // (handling both unlocked vaults and locked vaults with scoped runner tokens).
                    // Avoid unauthenticated HTTP trigger bypasses when the server is already up.
                    AppendBootstrapLog(
                        appDir,
                        "[TRAY] Steam Auto-Seller server is already running on port " + port +
                        "; its built-in scheduler handles timed job \"" + runJobId + "\" automatically."
                    );
                    return 0;
                }

                AppendBootstrapLog(
                    appDir,
                    "[TRAY] Timed job \"" + runJobId + "\" could not reach a running Steam Auto-Seller server on port " + port +
                    " (existing tray instance may be stopped or port is in use by another app)."
                );
                return 2;
            }

            // Interactive relaunch: wait briefly in case the primary instance is still starting up
            for (int attempt = 0; attempt < 10; attempt++)
            {
                if (IsSteamAutoSellerRunning(port, 500))
                {
                    OpenBrowser(url);
                    return 0;
                }
                Thread.Sleep(250);
            }

            if (IsPortListening(port))
            {
                MessageBox.Show(
                    "Port " + port + " is currently in use by another application (not Steam Auto-Seller).\n\nPlease close the conflicting application and restart Steam Auto-Seller from the system tray.",
                    "Steam Auto-Seller",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning
                );
                return 1;
            }

            MessageBox.Show(
                "Steam Auto-Seller is already running in the system tray, but its local server is not responding.\n\nRight-click the tray icon and choose 'Restart Server' or 'Open Logs Folder'.",
                "Steam Auto-Seller",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information
            );
            return 0;
        }

        private static bool TryParseRunJobArg(string[] args, out bool hasFlag, out string jobId)
        {
            hasFlag = false;
            jobId = null;
            if (args == null || args.Length == 0) return true;

            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i] ?? "";
                if (string.Equals(arg, "--run-job", StringComparison.OrdinalIgnoreCase))
                {
                    hasFlag = true;
                    if (i + 1 >= args.Length) return false;
                    string candidate = (args[i + 1] ?? "").Trim();
                    if (!ValidJobIdRegex.IsMatch(candidate)) return false;
                    jobId = candidate;
                    i++;
                }
                else if (arg.StartsWith("--run-job=", StringComparison.OrdinalIgnoreCase))
                {
                    hasFlag = true;
                    string candidate = arg.Substring("--run-job=".Length).Trim();
                    if (!ValidJobIdRegex.IsMatch(candidate)) return false;
                    jobId = candidate;
                }
            }

            return true;
        }

        private static void AppendBootstrapLog(string appDir, string message)
        {
            try
            {
                string logsDir = Path.Combine(appDir, "logs");
                if (!Directory.Exists(logsDir)) Directory.CreateDirectory(logsDir);
                string logPath = Path.Combine(logsDir, "server.log");
                File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + message + Environment.NewLine);
            }
            catch { }
        }

        public static bool IsPortListening(int port)
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult res = client.BeginConnect("127.0.0.1", port, null, null);
                    using (WaitHandle wh = res.AsyncWaitHandle)
                    {
                        bool ok = wh.WaitOne(250);
                        if (ok && client.Connected)
                        {
                            client.EndConnect(res);
                            return true;
                        }
                    }
                }
            }
            catch { }
            return false;
        }

        public static bool ProbeSteamAutoSeller(
            int port,
            int timeoutMs,
            out CookieContainer cookies,
            out string csrfToken,
            out string stateJson)
        {
            cookies = new CookieContainer();
            csrfToken = null;
            stateJson = null;

            string baseUrl = "http://127.0.0.1:" + port;
            try
            {
                // 1. Fetch "/" first so any SameSite/double-submit CSRF or session cookies are captured
                try
                {
                    HttpWebRequest rootReq = (HttpWebRequest)WebRequest.Create(baseUrl + "/");
                    rootReq.Method = "GET";
                    rootReq.Proxy = null;
                    rootReq.Timeout = timeoutMs;
                    rootReq.ReadWriteTimeout = timeoutMs;
                    rootReq.CookieContainer = cookies;
                    rootReq.AllowAutoRedirect = false;
                    using (HttpWebResponse rootResp = (HttpWebResponse)rootReq.GetResponse())
                    {
                        // Drain headers/cookies only
                        if (rootResp.StatusCode == HttpStatusCode.OK)
                        {
                            CookieCollection col = cookies.GetCookies(new Uri(baseUrl + "/"));
                            Cookie c = col["sas_csrf"];
                            if (c != null && !string.IsNullOrEmpty(c.Value))
                            {
                                csrfToken = c.Value;
                            }
                        }
                    }
                }
                catch { }

                // 2. Fetch "/api/state" to verify this server is genuinely Steam Auto-Seller
                HttpWebRequest stateReq = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/state");
                stateReq.Method = "GET";
                stateReq.Proxy = null;
                stateReq.Timeout = timeoutMs;
                stateReq.ReadWriteTimeout = timeoutMs;
                stateReq.CookieContainer = cookies;
                stateReq.AllowAutoRedirect = false;
                stateReq.Accept = "application/json";

                using (HttpWebResponse stateResp = (HttpWebResponse)stateReq.GetResponse())
                {
                    if (stateResp.StatusCode != HttpStatusCode.OK) return false;
                    using (Stream stream = stateResp.GetResponseStream())
                    {
                        if (stream == null) return false;
                        using (StreamReader reader = new StreamReader(stream, Encoding.UTF8))
                        {
                            stateJson = reader.ReadToEnd();
                        }
                    }
                }

                if (string.IsNullOrEmpty(stateJson)) return false;

                // Fingerprint Steam Auto-Seller state payload
                bool looksLikeSas =
                    stateJson.IndexOf("\"timedSells\"", StringComparison.Ordinal) >= 0 &&
                    (stateJson.IndexOf("\"steam\"", StringComparison.Ordinal) >= 0 ||
                     stateJson.IndexOf("\"seller\"", StringComparison.Ordinal) >= 0 ||
                     stateJson.IndexOf("\"config\"", StringComparison.Ordinal) >= 0);

                if (!looksLikeSas) return false;

                if (string.IsNullOrEmpty(csrfToken))
                {
                    CookieCollection col = cookies.GetCookies(new Uri(baseUrl + "/"));
                    Cookie c = col["sas_csrf"];
                    if (c != null && !string.IsNullOrEmpty(c.Value))
                    {
                        csrfToken = c.Value;
                    }
                }

                if (string.IsNullOrEmpty(csrfToken))
                {
                    Match m = CsrfJsonRegex.Match(stateJson);
                    if (m.Success)
                    {
                        csrfToken = m.Groups[1].Value;
                    }
                }

                if (!string.IsNullOrEmpty(csrfToken))
                {
                    try
                    {
                        CookieCollection col = cookies.GetCookies(new Uri(baseUrl + "/"));
                        if (col["sas_csrf"] == null)
                        {
                            cookies.Add(new Uri(baseUrl + "/"), new Cookie("sas_csrf", csrfToken, "/", "127.0.0.1"));
                        }
                    }
                    catch { }
                }

                return true;
            }
            catch
            {
                return false;
            }
        }

        public static bool IsSteamAutoSellerRunning(int port, int timeoutMs)
        {
            CookieContainer cookies;
            string csrfToken;
            string stateJson;
            return ProbeSteamAutoSeller(port, timeoutMs, out cookies, out csrfToken, out stateJson);
        }

        public static bool TrySendLocalApiPost(int port, string apiPath, string jsonBody, int timeoutMs)
        {
            CookieContainer cookies;
            string csrfToken;
            string stateJson;
            int probeTimeout = Math.Min(timeoutMs, 1200);
            if (!ProbeSteamAutoSeller(port, probeTimeout, out cookies, out csrfToken, out stateJson))
            {
                return false;
            }

            string baseUrl = "http://127.0.0.1:" + port;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + apiPath);
                req.Method = "POST";
                req.Proxy = null;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.CookieContainer = cookies;
                req.AllowAutoRedirect = false;
                req.ContentType = "application/json";
                req.Headers["Origin"] = baseUrl;
                if (!string.IsNullOrEmpty(csrfToken))
                {
                    req.Headers["X-CSRF-Token"] = csrfToken;
                }

                byte[] payload = Encoding.UTF8.GetBytes(string.IsNullOrEmpty(jsonBody) ? "{}" : jsonBody);
                req.ContentLength = payload.Length;
                using (Stream reqStream = req.GetRequestStream())
                {
                    reqStream.Write(payload, 0, payload.Length);
                }

                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    int code = (int)resp.StatusCode;
                    return code >= 200 && code < 300;
                }
            }
            catch
            {
                return false;
            }
        }

        public static void OpenBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch
            {
                // Ignore shell open failure
            }
        }
    }

    class DarkMenuColorTable : ProfessionalColorTable
    {
        private static readonly Color Bg = Color.FromArgb(22, 27, 34);          // #161b22
        private static readonly Color Border = Color.FromArgb(42, 52, 68);      // #2a3444
        private static readonly Color Hover = Color.FromArgb(33, 46, 64);       // #212e40
        private static readonly Color HoverBorder = Color.FromArgb(64, 120, 168);

        public override Color ToolStripDropDownBackground { get { return Bg; } }
        public override Color ImageMarginGradientBegin { get { return Bg; } }
        public override Color ImageMarginGradientMiddle { get { return Bg; } }
        public override Color ImageMarginGradientEnd { get { return Bg; } }
        public override Color MenuBorder { get { return Border; } }
        public override Color MenuItemBorder { get { return HoverBorder; } }
        public override Color MenuItemSelected { get { return Hover; } }
        public override Color MenuItemSelectedGradientBegin { get { return Hover; } }
        public override Color MenuItemSelectedGradientEnd { get { return Hover; } }
        public override Color MenuStripGradientBegin { get { return Bg; } }
        public override Color MenuStripGradientEnd { get { return Bg; } }
        public override Color SeparatorDark { get { return Border; } }
        public override Color SeparatorLight { get { return Bg; } }
    }

    class DarkMenuRenderer : ToolStripProfessionalRenderer
    {
        private static readonly Color Bg = Color.FromArgb(22, 27, 34);             // #161b22
        private static readonly Color Border = Color.FromArgb(48, 59, 76);         // #303b4c
        private static readonly Color HoverBg = Color.FromArgb(36, 50, 68);        // #243244
        private static readonly Color HoverDangerBg = Color.FromArgb(74, 30, 34);  // dark red hover for Quit
        private static readonly Color TextPrimary = Color.FromArgb(230, 237, 243); // #e6edf3
        private static readonly Color TextAccent = Color.FromArgb(102, 192, 244);  // #66c0f4
        private static readonly Color TextDanger = Color.FromArgb(255, 148, 142);  // soft red for Quit

        public DarkMenuRenderer() : base(new DarkMenuColorTable())
        {
            this.RoundedEdges = false;
        }

        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e)
        {
            using (SolidBrush brush = new SolidBrush(Bg))
            {
                e.Graphics.FillRectangle(brush, e.AffectedBounds);
            }
        }

        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e)
        {
            Rectangle rect = new Rectangle(0, 0, e.AffectedBounds.Width - 1, e.AffectedBounds.Height - 1);
            using (Pen pen = new Pen(Border))
            {
                e.Graphics.DrawRectangle(pen, rect);
            }
        }

        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e)
        {
            Rectangle rect = new Rectangle(3, 1, e.Item.Width - 6, e.Item.Height - 2);
            bool isDanger = string.Equals(Convert.ToString(e.Item.Tag), "danger", StringComparison.OrdinalIgnoreCase);
            Color fill = Bg;
            if (e.Item.Selected && e.Item.Enabled)
            {
                fill = isDanger ? HoverDangerBg : HoverBg;
            }
            using (SolidBrush brush = new SolidBrush(fill))
            {
                e.Graphics.FillRectangle(brush, rect);
            }
        }

        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e)
        {
            int y = e.Item.Height / 2;
            using (Pen pen = new Pen(Border))
            {
                e.Graphics.DrawLine(pen, 8, y, e.Item.Width - 8, y);
            }
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            if (e.Item != null && !e.Item.Enabled)
            {
                e.TextColor = TextAccent;
            }
            else if (e.Item != null && string.Equals(Convert.ToString(e.Item.Tag), "danger", StringComparison.OrdinalIgnoreCase))
            {
                e.TextColor = TextDanger;
            }
            else
            {
                e.TextColor = TextPrimary;
            }
            base.OnRenderItemText(e);
        }
    }

    class TrayAppContext : ApplicationContext
    {
        private const long MaxLogBytes = 5L * 1024L * 1024L;
        private const int MaxExit42RestartsPerWindow = 3;
        private static readonly TimeSpan Exit42Window = TimeSpan.FromSeconds(60);

        private readonly string appDir;
        private readonly int port;
        private readonly string dashboardUrl;
        private readonly string logsDir;
        private readonly string logFile;
        private readonly string startupJobId;
        private readonly object logLock = new object();
        private readonly object processLock = new object();
        private readonly Queue<DateTime> exit42Timestamps = new Queue<DateTime>();

        private Control syncControl;
        private System.Windows.Forms.Timer startupTimer;
        private NotifyIcon trayIcon;
        private Icon ownedTrayIcon;
        private ContextMenuStrip menu;
        private Font menuFont;
        private Font boldMenuFont;
        private ToolStripMenuItem statusItem;
        private Process nodeProcess;
        private int shuttingDownFlag = 0;
        private int restartingFlag = 0;
        private int cleanedUpFlag = 0;
        private bool sessionSwitchSubscribed = false;

        public TrayAppContext(string appDir, int port, string startupJobId)
        {
            this.appDir = appDir;
            this.port = port;
            this.startupJobId = startupJobId;
            this.dashboardUrl = "http://127.0.0.1:" + port;
            this.logsDir = Path.Combine(appDir, "logs");
            this.logFile = Path.Combine(this.logsDir, "server.log");

            RotateLogIfNeeded();

            // Force creation of a dedicated hidden WinForms HWND on the STA UI thread BEFORE
            // registering events or starting background threads so InvokeRequired/BeginInvoke
            // always marshals reliably (even if the user never right-clicks the tray menu).
            syncControl = new Control();
            syncControl.CreateControl();
            IntPtr forcedHandle = syncControl.Handle;
            if (forcedHandle == IntPtr.Zero)
            {
                AppendLog("[TRAY] Warning: syncControl handle was not created.");
            }

            BuildTrayUi();

            try
            {
                SystemEvents.SessionSwitch += OnSessionSwitch;
                sessionSwitchSubscribed = true;
            }
            catch { }

            Application.ApplicationExit += OnApplicationExit;

            // Defer StartServer() until Application.Run() enters the WinForms message loop
            // so QuitApp() during startup failures cleanly terminates Application.Run().
            startupTimer = new System.Windows.Forms.Timer();
            startupTimer.Interval = 50;
            startupTimer.Tick += OnStartupTimerTick;
            startupTimer.Start();
        }

        private bool IsShuttingDown()
        {
            return Thread.VolatileRead(ref shuttingDownFlag) != 0;
        }

        private void OnStartupTimerTick(object sender, EventArgs e)
        {
            if (startupTimer != null)
            {
                startupTimer.Stop();
                startupTimer.Tick -= OnStartupTimerTick;
                startupTimer.Dispose();
                startupTimer = null;
            }

            if (IsShuttingDown()) return;

            bool isTimedAutoStart = !string.IsNullOrEmpty(this.startupJobId);
            StartServer(!isTimedAutoStart, this.startupJobId);
        }

        private void BuildTrayUi()
        {
            menuFont = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            boldMenuFont = new Font("Segoe UI", 9.5f, FontStyle.Bold);

            menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.BackColor = Color.FromArgb(22, 27, 34);
            menu.ForeColor = Color.FromArgb(230, 237, 243);
            menu.Font = menuFont;
            menu.Renderer = new DarkMenuRenderer();
            menu.Padding = new Padding(4, 6, 4, 6);

            statusItem = new ToolStripMenuItem("Steam Auto-Seller - Starting...");
            statusItem.Enabled = false;
            statusItem.Padding = new Padding(6, 4, 12, 4);

            ToolStripMenuItem openItem = new ToolStripMenuItem("Open Dashboard");
            openItem.Font = boldMenuFont;
            openItem.Padding = new Padding(6, 5, 12, 5);
            openItem.Click += delegate { Program.OpenBrowser(dashboardUrl); };

            ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart Server");
            restartItem.Padding = new Padding(6, 4, 12, 4);
            restartItem.Click += delegate { RestartServer(); };

            ToolStripMenuItem logsItem = new ToolStripMenuItem("Open Logs Folder");
            logsItem.Padding = new Padding(6, 4, 12, 4);
            logsItem.Click += delegate
            {
                try
                {
                    if (!Directory.Exists(logsDir)) Directory.CreateDirectory(logsDir);
                    Process.Start(new ProcessStartInfo(logsDir) { UseShellExecute = true });
                }
                catch { }
            };

            ToolStripMenuItem quitItem = new ToolStripMenuItem("Quit Steam Auto-Seller");
            quitItem.Tag = "danger";
            quitItem.Padding = new Padding(6, 5, 12, 5);
            quitItem.Click += delegate { QuitApp(); };

            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openItem);
            menu.Items.Add(restartItem);
            menu.Items.Add(logsItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(quitItem);

            trayIcon = new NotifyIcon();
            trayIcon.Text = "Steam Auto-Seller (Starting...)";
            trayIcon.ContextMenuStrip = menu;

            string icoPath = Path.Combine(appDir, "assets", "icon.ico");
            try
            {
                if (File.Exists(icoPath))
                {
                    ownedTrayIcon = new Icon(icoPath);
                    trayIcon.Icon = ownedTrayIcon;
                }
                else
                {
                    ownedTrayIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                    trayIcon.Icon = ownedTrayIcon ?? SystemIcons.Application;
                }
            }
            catch
            {
                trayIcon.Icon = SystemIcons.Application;
            }

            // Left-click opens the dashboard right away
            trayIcon.MouseUp += delegate(object sender, MouseEventArgs e)
            {
                if (e.Button == MouseButtons.Left)
                {
                    Program.OpenBrowser(dashboardUrl);
                }
            };

            trayIcon.Visible = true;
        }

        private void RunOnUiThread(MethodInvoker action)
        {
            if (action == null) return;
            Control ctrl = syncControl;
            if (ctrl == null || ctrl.IsDisposed || !ctrl.IsHandleCreated) return;
            try
            {
                if (ctrl.InvokeRequired)
                {
                    ctrl.BeginInvoke(action);
                }
                else
                {
                    action();
                }
            }
            catch (ObjectDisposedException) { }
            catch (InvalidOperationException) { }
        }

        private void SetUiStatus(string menuText, string tooltipText)
        {
            RunOnUiThread(delegate
            {
                try
                {
                    if (statusItem != null && !statusItem.IsDisposed)
                    {
                        statusItem.Text = menuText;
                    }
                    if (trayIcon != null)
                    {
                        trayIcon.Text = tooltipText.Length > 63 ? tooltipText.Substring(0, 63) : tooltipText;
                    }
                }
                catch { }
            });
        }

        private void ShowBalloonTipSafe(int timeoutMs, string title, string text, ToolTipIcon icon)
        {
            RunOnUiThread(delegate
            {
                try
                {
                    if (trayIcon != null && trayIcon.Visible)
                    {
                        trayIcon.ShowBalloonTip(timeoutMs, title, text, icon);
                    }
                }
                catch { }
            });
        }

        private void ShowMessageBoxOnUi(string text, string caption, MessageBoxIcon icon)
        {
            Control ctrl = syncControl;
            if (ctrl != null && !ctrl.IsDisposed && ctrl.IsHandleCreated && ctrl.InvokeRequired)
            {
                try
                {
                    ctrl.Invoke((MethodInvoker)delegate
                    {
                        MessageBox.Show(text, caption, MessageBoxButtons.OK, icon);
                    });
                    return;
                }
                catch { }
            }
            try
            {
                MessageBox.Show(text, caption, MessageBoxButtons.OK, icon);
            }
            catch { }
        }

        private void RotateLogIfNeeded()
        {
            lock (logLock)
            {
                try
                {
                    if (!Directory.Exists(logsDir))
                    {
                        Directory.CreateDirectory(logsDir);
                    }
                    if (File.Exists(logFile))
                    {
                        FileInfo fi = new FileInfo(logFile);
                        if (fi.Length > MaxLogBytes)
                        {
                            string rotated = Path.Combine(logsDir, "server.log.1");
                            if (File.Exists(rotated))
                            {
                                File.Delete(rotated);
                            }
                            File.Move(logFile, rotated);
                        }
                    }
                }
                catch { }
            }
        }

        private void AppendLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            lock (logLock)
            {
                try
                {
                    if (!Directory.Exists(logsDir)) Directory.CreateDirectory(logsDir);
                    File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine);
                }
                catch { }
            }
        }

        private void OnSessionSwitch(object sender, SessionSwitchEventArgs e)
        {
            if (e == null || e.Reason != SessionSwitchReason.SessionLock) return;
            if (IsShuttingDown()) return;

            AppendLog("[TRAY] Windows screen locked - requesting encrypted Vault lock...");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    if (IsShuttingDown()) return;
                    bool locked = Program.TrySendLocalApiPost(port, "/api/vault/lock", "{}", 2500);
                    AppendLog(locked
                        ? "[TRAY] Vault locked automatically on Windows screen lock."
                        : "[TRAY] Vault auto-lock skipped (server not running or vault already locked).");
                }
                catch { }
            });
        }

        private string FindNodeExecutable()
        {
            string[] common = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe")
            };

            string combinedPath =
                (Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.Machine) ?? "") + ";" +
                (Environment.GetEnvironmentVariable("Path", EnvironmentVariableTarget.User) ?? "") + ";" +
                (Environment.GetEnvironmentVariable("Path") ?? "");

            string[] dirs = combinedPath.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim().Trim('"');
                if (string.IsNullOrEmpty(d)) continue;
                try
                {
                    string candidate = Path.Combine(d, "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            for (int i = 0; i < common.Length; i++)
            {
                if (File.Exists(common[i])) return common[i];
            }

            return null;
        }

        private void StartServer(bool openBrowserWhenReady, string runJobId)
        {
            if (IsShuttingDown()) return;

            bool isJobMode = !string.IsNullOrEmpty(runJobId);

            if (Program.IsPortListening(port))
            {
                CookieContainer cookies;
                string csrfToken;
                string stateJson;
                if (Program.ProbeSteamAutoSeller(port, 1500, out cookies, out csrfToken, out stateJson))
                {
                    if (isJobMode)
                    {
                        AppendLog(
                            "[TRAY] Steam Auto-Seller server is already running on port " + port +
                            "; its built-in scheduler handles timed job \"" + runJobId + "\" automatically."
                        );
                        QuitApp();
                        return;
                    }

                    SetUiStatus("Steam Auto-Seller - Running", "Steam Auto-Seller (Running)");
                    if (openBrowserWhenReady) Program.OpenBrowser(dashboardUrl);
                    return;
                }

                AppendLog("[TRAY] Port " + port + " is occupied by a non-Steam-Auto-Seller process.");
                if (!isJobMode)
                {
                    ShowMessageBoxOnUi(
                        "Port " + port + " is already in use by another application (not Steam Auto-Seller).\n\nPlease close that application and try again.",
                        "Steam Auto-Seller",
                        MessageBoxIcon.Error
                    );
                }
                Environment.ExitCode = 1;
                QuitApp();
                return;
            }

            string nodeExe = FindNodeExecutable();
            if (string.IsNullOrEmpty(nodeExe))
            {
                AppendLog("[TRAY] Node.js was not found.");
                if (!isJobMode)
                {
                    ShowMessageBoxOnUi(
                        "Node.js was not found on this PC.\n\nPlease install Node.js LTS (https://nodejs.org/) or re-run the installer.",
                        "Steam Auto-Seller",
                        MessageBoxIcon.Error
                    );
                }
                Environment.ExitCode = 1;
                QuitApp();
                return;
            }

            string serverScript = Path.Combine(appDir, "src", "server.js");
            if (!File.Exists(serverScript))
            {
                AppendLog("[TRAY] Missing src\\server.js in " + appDir);
                if (!isJobMode)
                {
                    ShowMessageBoxOnUi(
                        "Could not find src\\server.js in:\n" + appDir,
                        "Steam Auto-Seller",
                        MessageBoxIcon.Error
                    );
                }
                Environment.ExitCode = 1;
                QuitApp();
                return;
            }

            string nodeArgs = isJobMode ? "\"src\\server.js\" --run-job " + runJobId : "\"src\\server.js\"";
            SetUiStatus(
                isJobMode ? "Steam Auto-Seller - Timed Job..." : "Steam Auto-Seller - Starting...",
                isJobMode ? "Steam Auto-Seller (Timed Job)" : "Steam Auto-Seller (Starting...)"
            );
            AppendLog("[TRAY] Launching " + nodeExe + " " + nodeArgs);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = nodeExe;
            psi.Arguments = nodeArgs;
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;

            Process proc = new Process();
            proc.StartInfo = psi;
            proc.EnableRaisingEvents = true;
            proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendLog("[OUT] " + e.Data);
            };
            proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
            {
                if (!string.IsNullOrEmpty(e.Data)) AppendLog("[ERR] " + e.Data);
            };
            proc.Exited += OnNodeExited;

            try
            {
                lock (processLock)
                {
                    if (IsShuttingDown())
                    {
                        proc.Exited -= OnNodeExited;
                        proc.Dispose();
                        return;
                    }
                    if (nodeProcess != null)
                    {
                        bool existingAlive = false;
                        try { existingAlive = !nodeProcess.HasExited; }
                        catch { existingAlive = false; }
                        if (existingAlive)
                        {
                            proc.Exited -= OnNodeExited;
                            proc.Dispose();
                            return;
                        }
                        try { nodeProcess.Dispose(); } catch { }
                        nodeProcess = null;
                    }

                    proc.Start();
                    nodeProcess = proc;
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                }
            }
            catch (Exception ex)
            {
                lock (processLock)
                {
                    if (nodeProcess == proc) nodeProcess = null;
                }
                try { proc.Exited -= OnNodeExited; } catch { }
                try { proc.Dispose(); } catch { }

                AppendLog("[TRAY] Failed to start node: " + ex.Message);
                if (!isJobMode)
                {
                    ShowMessageBoxOnUi(
                        "Failed to start Steam Auto-Seller:\n" + ex.Message,
                        "Steam Auto-Seller",
                        MessageBoxIcon.Error
                    );
                }
                Environment.ExitCode = 1;
                QuitApp();
                return;
            }

            // Wait in background for localhost server to accept verified Steam Auto-Seller connections
            ThreadPool.QueueUserWorkItem(delegate
            {
                int waited = 0;
                while (waited < 20000 && !IsShuttingDown())
                {
                    bool stillCurrent = false;
                    bool hasExited = true;
                    lock (processLock)
                    {
                        stillCurrent = (proc == nodeProcess);
                        if (stillCurrent)
                        {
                            try { hasExited = proc.HasExited; }
                            catch (ObjectDisposedException) { hasExited = true; }
                            catch (InvalidOperationException) { hasExited = true; }
                        }
                    }

                    if (!stillCurrent || hasExited) return;

                    if (Program.IsPortListening(port) && Program.IsSteamAutoSellerRunning(port, 500))
                    {
                        SetUiStatus("Steam Auto-Seller - Running", "Steam Auto-Seller (Running)");
                        if (openBrowserWhenReady)
                        {
                            Program.OpenBrowser(dashboardUrl);
                        }
                        return;
                    }

                    Thread.Sleep(250);
                    waited += 250;
                }

                if (!IsShuttingDown())
                {
                    bool stillAlive = false;
                    lock (processLock)
                    {
                        if (proc == nodeProcess)
                        {
                            try { stillAlive = !proc.HasExited; }
                            catch (ObjectDisposedException) { stillAlive = false; }
                            catch (InvalidOperationException) { stillAlive = false; }
                        }
                    }

                    if (stillAlive)
                    {
                        SetUiStatus("Steam Auto-Seller - Slow Start", "Steam Auto-Seller (Check logs)");
                    }
                }
            });
        }

        private void OnNodeExited(object sender, EventArgs e)
        {
            Process exited = sender as Process;
            if (exited == null) return;

            int code = -1;
            bool isCurrentProcess = false;

            lock (processLock)
            {
                if (IsShuttingDown() || Thread.VolatileRead(ref restartingFlag) != 0)
                {
                    return;
                }
                if (exited != nodeProcess)
                {
                    return;
                }
                isCurrentProcess = true;
                try { code = exited.ExitCode; } catch { }
                nodeProcess = null;
            }

            if (!isCurrentProcess) return;

            try { exited.Exited -= OnNodeExited; } catch { }
            try { exited.EnableRaisingEvents = false; } catch { }
            try { exited.Dispose(); } catch { }

            AppendLog("[TRAY] Server process exited with code " + code);

            // Exit code 42 = in-app "Update & Restart" (rate-limited to max 3 restarts per 60s)
            if (code == 42)
            {
                bool allowRestart = false;
                lock (processLock)
                {
                    DateTime now = DateTime.UtcNow;
                    DateTime cutoff = now - Exit42Window;
                    while (exit42Timestamps.Count > 0 && exit42Timestamps.Peek() < cutoff)
                    {
                        exit42Timestamps.Dequeue();
                    }
                    if (exit42Timestamps.Count < MaxExit42RestartsPerWindow)
                    {
                        exit42Timestamps.Enqueue(now);
                        allowRestart = true;
                    }
                }

                if (!allowRestart)
                {
                    AppendLog("[TRAY] Restart loop detected (exceeded " + MaxExit42RestartsPerWindow + " exit-42 restarts in 60s). Auto-restart stopped.");
                    SetUiStatus("Steam Auto-Seller - Stopped (Restart Limit)", "Steam Auto-Seller (Restart Limit)");
                    ShowBalloonTipSafe(
                        6000,
                        "Steam Auto-Seller Restart Stopped",
                        "The server requested too many restarts within 60 seconds. Right-click tray icon -> Open Logs Folder to inspect.",
                        ToolTipIcon.Error
                    );
                    return;
                }

                Thread.Sleep(600);
                if (!IsShuttingDown())
                {
                    StartServer(false, null);
                }
                return;
            }

            // Exit code 0 = user clicked "Quit" inside the Web Dashboard or timed job auto-shutdown
            if (code == 0)
            {
                QuitApp();
                return;
            }

            // Unexpected crash
            SetUiStatus("Steam Auto-Seller - Stopped (Error)", "Steam Auto-Seller (Error)");
            ShowBalloonTipSafe(
                5000,
                "Steam Auto-Seller Stopped",
                "The local server exited unexpectedly (code " + code + "). Right-click tray icon -> Open Logs Folder to inspect.",
                ToolTipIcon.Error
            );
        }

        private void StopNodeProcess()
        {
            Process proc = null;
            lock (processLock)
            {
                proc = nodeProcess;
                nodeProcess = null;
            }

            if (proc == null) return;

            try
            {
                try { proc.Exited -= OnNodeExited; } catch { }
                try { proc.EnableRaisingEvents = false; } catch { }

                bool hasExited = false;
                try { hasExited = proc.HasExited; }
                catch (ObjectDisposedException) { hasExited = true; }
                catch (InvalidOperationException) { hasExited = true; }

                if (!hasExited)
                {
                    // Attempt graceful local HTTP shutdown first so pricing cache flushes and Steam disconnects cleanly
                    try
                    {
                        if (Program.IsPortListening(port))
                        {
                            Program.TrySendLocalApiPost(port, "/api/system/shutdown", "{}", 1200);
                            proc.WaitForExit(2000);
                        }
                    }
                    catch { }

                    try { hasExited = proc.HasExited; }
                    catch { hasExited = true; }

                    if (!hasExited)
                    {
                        try
                        {
                            proc.Kill();
                            proc.WaitForExit(3000);
                        }
                        catch { }
                    }
                }
            }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private void RestartServer()
        {
            if (IsShuttingDown()) return;
            if (Interlocked.CompareExchange(ref restartingFlag, 1, 0) != 0) return;

            SetUiStatus("Steam Auto-Seller - Restarting...", "Steam Auto-Seller (Restarting...)");
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    StopNodeProcess();
                    lock (processLock)
                    {
                        exit42Timestamps.Clear();
                    }
                }
                finally
                {
                    Interlocked.Exchange(ref restartingFlag, 0);
                }

                if (!IsShuttingDown())
                {
                    StartServer(true, null);
                }
            });
        }

        private void QuitApp()
        {
            if (Interlocked.Exchange(ref shuttingDownFlag, 1) != 0) return;
            AppendLog("[TRAY] Shutting down Steam Auto-Seller...");

            RunOnUiThread(delegate
            {
                try
                {
                    if (trayIcon != null) trayIcon.Visible = false;
                }
                catch { }
            });

            ThreadPool.QueueUserWorkItem(delegate
            {
                StopNodeProcess();

                Control ctrl = syncControl;
                if (ctrl != null && !ctrl.IsDisposed && ctrl.IsHandleCreated)
                {
                    try
                    {
                        ctrl.BeginInvoke((MethodInvoker)delegate
                        {
                            CleanupTray();
                            ExitThread();
                        });
                        return;
                    }
                    catch { }
                }

                CleanupTray();
                Environment.Exit(Environment.ExitCode);
            });
        }

        private void CleanupTray()
        {
            if (Interlocked.Exchange(ref cleanedUpFlag, 1) != 0) return;

            try { Application.ApplicationExit -= OnApplicationExit; } catch { }

            if (sessionSwitchSubscribed)
            {
                sessionSwitchSubscribed = false;
                try { SystemEvents.SessionSwitch -= OnSessionSwitch; } catch { }
            }

            try
            {
                if (startupTimer != null)
                {
                    startupTimer.Stop();
                    startupTimer.Tick -= OnStartupTimerTick;
                    startupTimer.Dispose();
                    startupTimer = null;
                }
            }
            catch { }

            try
            {
                if (trayIcon != null)
                {
                    trayIcon.Visible = false;
                    trayIcon.ContextMenuStrip = null;
                    trayIcon.Dispose();
                    trayIcon = null;
                }
            }
            catch { }

            try
            {
                if (ownedTrayIcon != null)
                {
                    ownedTrayIcon.Dispose();
                    ownedTrayIcon = null;
                }
            }
            catch { }

            try
            {
                if (menu != null)
                {
                    menu.Dispose();
                    menu = null;
                }
            }
            catch { }

            try
            {
                if (boldMenuFont != null)
                {
                    boldMenuFont.Dispose();
                    boldMenuFont = null;
                }
            }
            catch { }

            try
            {
                if (menuFont != null)
                {
                    menuFont.Dispose();
                    menuFont = null;
                }
            }
            catch { }

            try
            {
                if (syncControl != null)
                {
                    syncControl.Dispose();
                    syncControl = null;
                }
            }
            catch { }
        }

        private void OnApplicationExit(object sender, EventArgs e)
        {
            Interlocked.Exchange(ref shuttingDownFlag, 1);
            StopNodeProcess();
            CleanupTray();
        }
    }
}
