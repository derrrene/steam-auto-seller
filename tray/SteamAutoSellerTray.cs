using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace SteamAutoSellerTray
{
    static class Program
    {
        private const string MutexName = "Local\\SteamAutoSeller_SingleInstance_v1";
        private const int DefaultPort = 3456;

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        static void Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }

            string appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            string url = "http://127.0.0.1:" + DefaultPort;
            string runJobId = ParseRunJobArg(args);

            bool createdNew = false;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Another instance is already running.
                    // If user double-clicked the icon, open the dashboard; if Windows Task Scheduler
                    // fired a timed job while already running, let the running server handle it silently.
                    if (string.IsNullOrEmpty(runJobId))
                    {
                        OpenBrowser(url);
                    }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayAppContext(appDir, DefaultPort, runJobId));
            }
        }

        private static string ParseRunJobArg(string[] args)
        {
            if (args == null) return null;
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], "--run-job", StringComparison.OrdinalIgnoreCase))
                {
                    string id = args[i + 1] != null ? args[i + 1].Trim() : "";
                    if (id.Length > 0 && id.Length <= 48)
                    {
                        bool safe = true;
                        for (int j = 0; j < id.Length; j++)
                        {
                            char c = id[j];
                            if (!(char.IsLetterOrDigit(c) || c == '-' || c == '_'))
                            {
                                safe = false;
                                break;
                            }
                        }
                        if (safe) return id;
                    }
                }
            }
            return null;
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
        private readonly string appDir;
        private readonly int port;
        private readonly string dashboardUrl;
        private readonly string dataDir;
        private readonly string logFile;
        private readonly string startupJobId;
        private readonly object logLock = new object();

        private NotifyIcon trayIcon;
        private ContextMenuStrip menu;
        private ToolStripMenuItem statusItem;
        private Process nodeProcess;
        private volatile bool shuttingDown = false;
        private volatile bool restartingManually = false;

        public TrayAppContext(string appDir, int port, string startupJobId)
        {
            this.appDir = appDir;
            this.port = port;
            this.startupJobId = startupJobId;
            this.dashboardUrl = "http://127.0.0.1:" + port;
            this.dataDir = Path.Combine(appDir, "data");
            this.logFile = Path.Combine(this.dataDir, "server.log");

            try
            {
                if (!Directory.Exists(this.dataDir))
                {
                    Directory.CreateDirectory(this.dataDir);
                }
            }
            catch { }

            BuildTrayUi();
            Application.ApplicationExit += OnApplicationExit;
            bool isTimedAutoStart = !string.IsNullOrEmpty(this.startupJobId);
            StartServer(!isTimedAutoStart, this.startupJobId);
        }

        private void BuildTrayUi()
        {
            menu = new ContextMenuStrip();
            menu.ShowImageMargin = false;
            menu.BackColor = Color.FromArgb(22, 27, 34);
            menu.ForeColor = Color.FromArgb(230, 237, 243);
            menu.Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);
            menu.Renderer = new DarkMenuRenderer();
            menu.Padding = new Padding(4, 6, 4, 6);

            statusItem = new ToolStripMenuItem("Steam Auto-Seller - Starting...");
            statusItem.Enabled = false;
            statusItem.Padding = new Padding(6, 4, 12, 4);

            ToolStripMenuItem openItem = new ToolStripMenuItem("Open Dashboard");
            openItem.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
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
                    if (!Directory.Exists(dataDir)) Directory.CreateDirectory(dataDir);
                    Process.Start(new ProcessStartInfo(dataDir) { UseShellExecute = true });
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
                    trayIcon.Icon = new Icon(icoPath);
                }
                else
                {
                    trayIcon.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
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

        private void SetUiStatus(string menuText, string tooltipText)
        {
            try
            {
                if (menu != null && menu.InvokeRequired)
                {
                    menu.BeginInvoke((MethodInvoker)delegate
                    {
                        statusItem.Text = menuText;
                        trayIcon.Text = tooltipText.Length > 63 ? tooltipText.Substring(0, 63) : tooltipText;
                    });
                }
                else if (statusItem != null && trayIcon != null)
                {
                    statusItem.Text = menuText;
                    trayIcon.Text = tooltipText.Length > 63 ? tooltipText.Substring(0, 63) : tooltipText;
                }
            }
            catch { }
        }

        private void AppendLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            lock (logLock)
            {
                try
                {
                    File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine);
                }
                catch { }
            }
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

        private bool IsPortListening()
        {
            try
            {
                using (TcpClient client = new TcpClient())
                {
                    IAsyncResult res = client.BeginConnect("127.0.0.1", port, null, null);
                    bool ok = res.AsyncWaitHandle.WaitOne(250);
                    if (ok && client.Connected)
                    {
                        client.EndConnect(res);
                        return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private void StartServer(bool openBrowserWhenReady, string runJobId)
        {
            if (shuttingDown) return;

            if (IsPortListening())
            {
                SetUiStatus("Steam Auto-Seller - Running", "Steam Auto-Seller (Running)");
                if (openBrowserWhenReady) Program.OpenBrowser(dashboardUrl);
                return;
            }

            string nodeExe = FindNodeExecutable();
            if (string.IsNullOrEmpty(nodeExe))
            {
                MessageBox.Show(
                    "Node.js was not found on this PC.\n\nPlease install Node.js LTS (https://nodejs.org/) or re-run the installer.",
                    "Steam Auto-Seller",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                QuitApp();
                return;
            }

            string serverScript = Path.Combine(appDir, "src", "server.js");
            if (!File.Exists(serverScript))
            {
                MessageBox.Show(
                    "Could not find src\\server.js in:\n" + appDir,
                    "Steam Auto-Seller",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                QuitApp();
                return;
            }

            bool isJobMode = !string.IsNullOrEmpty(runJobId);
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
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                nodeProcess = proc;
            }
            catch (Exception ex)
            {
                AppendLog("[TRAY] Failed to start node: " + ex.Message);
                MessageBox.Show(
                    "Failed to start Steam Auto-Seller:\n" + ex.Message,
                    "Steam Auto-Seller",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                QuitApp();
                return;
            }

            // Wait in background for localhost server to accept connections
            ThreadPool.QueueUserWorkItem(delegate
            {
                int waited = 0;
                while (waited < 20000 && !shuttingDown)
                {
                    if (proc.HasExited) return;
                    if (IsPortListening())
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

                if (!shuttingDown && !proc.HasExited)
                {
                    SetUiStatus("Steam Auto-Seller - Slow Start", "Steam Auto-Seller (Check logs)");
                }
            });
        }

        private void OnNodeExited(object sender, EventArgs e)
        {
            Process exited = sender as Process;
            if (shuttingDown || restartingManually || exited == null || exited != nodeProcess) return;

            int code = -1;
            try { code = exited.ExitCode; } catch { }

            AppendLog("[TRAY] Server process exited with code " + code);

            // Exit code 42 = in-app "Update & Restart"
            if (code == 42)
            {
                Thread.Sleep(600);
                StartServer(false, null);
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
            try
            {
                trayIcon.ShowBalloonTip(
                    5000,
                    "Steam Auto-Seller Stopped",
                    "The local server exited unexpectedly (code " + code + "). Right-click tray icon -> Open Logs Folder to inspect.",
                    ToolTipIcon.Error
                );
            }
            catch { }
        }

        private void StopNodeProcess()
        {
            Process proc = nodeProcess;
            nodeProcess = null;
            if (proc != null)
            {
                try { proc.Exited -= OnNodeExited; } catch { }
                try { proc.EnableRaisingEvents = false; } catch { }
                try
                {
                    if (!proc.HasExited)
                    {
                        proc.Kill();
                        proc.WaitForExit(3000);
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
            }
        }

        private void RestartServer()
        {
            restartingManually = true;
            StopNodeProcess();
            restartingManually = false;
            StartServer(true, null);
        }

        private void QuitApp()
        {
            if (shuttingDown) return;
            shuttingDown = true;
            AppendLog("[TRAY] Shutting down Steam Auto-Seller...");
            StopNodeProcess();

            try
            {
                if (menu != null && menu.InvokeRequired)
                {
                    menu.BeginInvoke((MethodInvoker)delegate
                    {
                        CleanupTray();
                        ExitThread();
                    });
                }
                else
                {
                    CleanupTray();
                    ExitThread();
                }
            }
            catch
            {
                CleanupTray();
                Environment.Exit(0);
            }
        }

        private void CleanupTray()
        {
            try
            {
                if (trayIcon != null)
                {
                    trayIcon.Visible = false;
                    trayIcon.Dispose();
                    trayIcon = null;
                }
            }
            catch { }
        }

        private void OnApplicationExit(object sender, EventArgs e)
        {
            shuttingDown = true;
            StopNodeProcess();
            CleanupTray();
        }
    }
}
