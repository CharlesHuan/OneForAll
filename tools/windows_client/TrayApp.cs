using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace EvaHubConnect
{
    // The tray owns only the interactive UI. Neither closing it nor restarting
    // after an update sends a lifecycle command to the supervisor.
    internal sealed class TrayApp : ApplicationContext
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string TrayValue = "EVAHubTray";
        readonly NotifyIcon icon;
        readonly ContextMenuStrip menu;
        readonly ToolStripMenuItem show, status, mode, start, stop, startTray;
        readonly System.Windows.Forms.Timer tick;
        readonly EventWaitHandle[] signals;
        readonly RemoteServiceClient client;
        readonly bool offline;
        Icon glyph;
        string glyphState = "not_installed";
        RemoteStatus remote;
        MainForm window;
        bool exiting, notified, probing, changing;
        int generation;
        DateTime nextProbe;
        FormWindowState normalState = FormWindowState.Normal;
        internal MainForm Window { get { return window; } }
        internal bool TrayVisible { get { return icon.Visible; } }

        internal static string StateTone(string state)
        {
            switch (state)
            {
                case "online": case "busy": return "ok";
                case "connecting": case "degraded": case "updating": case "waiting_for_idle": return "info";
                case "offline": case "error": return "bad";
                default: return "idle";
            }
        }

        internal static string StateText(string state)
        {
            switch (state)
            {
                case "online": return "在线";
                case "busy": return "忙碌";
                case "connecting": return "连接中";
                case "degraded": return "连接降级";
                case "updating": return "更新中";
                case "waiting_for_idle": return "等待空闲";
                case "offline": return "离线";
                case "error": return "异常";
                case "disabled": return "已禁用";
                case "not_installed": return "未安装";
                case "stopped": return "已停止";
                case "standby": return "备用";
                default: return "待确认";
            }
        }
        internal static string ModeText(RemoteStatus value)
        {
            if (value.ServiceMode == "windows_service") return "Windows 服务";
            if (value.ServiceMode == "user_daemon") return "用户后台模式";
            return value.State == "error" ? "未知" : "未安装";
        }
        internal static string Describe(RemoteStatus value)
        {
            string line = value.ActiveRouteLabel;
            foreach (var route in value.Routes)
                if (route.Id == value.ActiveRouteId || (value.ActiveRouteId == "" && route.Active))
                {
                    if (line == "") line = route.Name;
                    if (line.Length > 26) line = line.Substring(0, 25) + "…";
                    if (route.LatencyMs.HasValue) line += " " + route.LatencyMs.Value + "ms";
                    break;
                }
            return StateText(value.DisplayState) + (line == "" ? "" : " (" + line + ")")
                + (value.Reachable ? " · " + value.ConnectedClients + " 台手机" : "");
        }

        // Read the current image directly, independent of Explorer's shortcut cache.
        internal static readonly Icon ApplicationIcon = new Icon(typeof(TrayApp), "OFA.ico");

        [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr handle);
        internal static Bitmap Glyph(string state)
        {
            string tone = StateTone(state);
            var bmp = new Bitmap(32,32);
            using (var g = Graphics.FromImage(bmp))
            {
                // The 16 pixel program icon, twice as large. The light covers an ear, the letters stay readable.
                if (!Pixel.Draw(g, Pixel.Sign, 0, 0, 2)) g.DrawIcon(ApplicationIcon, new Rectangle(0, 0, 32, 32));
                // The task bar can be dark or light, whatever the window is.
                Pixel.Box(g, new Rectangle(20, 0, 12, 12), 2, 1, Color.FromArgb(31, 31, 31), tone == "ok" ? Color.FromArgb(76, 195, 90)
                    : tone == "info" ? Color.FromArgb(98, 181, 255) : tone == "bad" ? Color.FromArgb(240, 82, 74) : Color.FromArgb(178, 178, 180));
            }
            return bmp;
        }

        internal static Icon MakeIcon(string state)
        {
            using (var bmp = Glyph(state))
            {
                IntPtr h = bmp.GetHicon();
                try { using (var src = Icon.FromHandle(h)) return (Icon)src.Clone(); }
                finally { DestroyIcon(h); }
            }
        }

        public static int Run(string[] args, int tab)
        {
            if (!HubCore.SignalUpdateReady(args)) return 1;
            bool hidden = Array.IndexOf(args,"--tray") >= 0;
            int after = Array.IndexOf(args,"--after-update"), previous;
            if (after >= 0 && after+1 < args.Length && Int32.TryParse(args[after+1],out previous))
            {
                try { using (var p = Process.GetProcessById(previous)) p.WaitForExit(30000); }
                catch (ArgumentException) {} catch (InvalidOperationException) {}
                catch (System.ComponentModel.Win32Exception) {}
                Native.RefreshExecutableIcon(Application.ExecutablePath);
                if (!String.Equals(Application.ExecutablePath, HubCore.InstalledExePath, StringComparison.OrdinalIgnoreCase)
                    && File.Exists(HubCore.InstalledExePath))
                    Native.RefreshExecutableIcon(HubCore.InstalledExePath);
            }
            string prefix;
            using (var identity = WindowsIdentity.GetCurrent())
                prefix = @"Local\EVA.Hub.UI." + identity.User.Value + ".";
            var handles = new EventWaitHandle[5];
            try
            {
                for(int i=0;i<handles.Length;i++)
                    handles[i] = new EventWaitHandle(false, EventResetMode.AutoReset, prefix+"Show"+i);
                bool created;
                using(var instance = new Mutex(false,prefix+"Instance",out created))
                {
                    if(!created) { if(!hidden) handles[tab+1].Set(); return 0; }
                    // A preview, a second launch or a portable build must not remove
                    // an installed client's pending update or backup.
                    if (String.Equals(Application.ExecutablePath, HubCore.InstalledExePath,
                        StringComparison.OrdinalIgnoreCase)) HubCore.CleanupOldUpdateFiles();
                    Appearance.Load();
                    using(var tray = new TrayApp(handles,false))
                    {
                        tray.client.UpgradeDaemonLogin();
                        if (!hidden)
                        {
                            tray.ShowWindow(tab);
                            if (after >= 0 && Array.IndexOf(args, "--update-ready") >= 0)
                                tray.window.ShowUpdateCompleted(Array.IndexOf(args, "--engine-updated") >= 0);
                        }
                        Application.Run(tray);
                    }
                }
            }
            finally { foreach(var e in handles) if(e!=null)e.Dispose(); }
            return 0;
        }

        internal TrayApp(EventWaitHandle[] activation, bool offlineMode, RemoteServiceClient service = null)
        {
            signals = activation;
            offline = offlineMode;
            client = service ?? new RemoteServiceClient();
            glyph = MakeIcon(glyphState);
            menu = new ContextMenuStrip { ShowImageMargin = false, ShowCheckMargin = true };
            show = Add("打开 OneForAll", delegate { ShowWindow(-1); });
            show.Font = new Font(menu.Font, FontStyle.Bold);
            Add("收起到托盘", delegate { HideWindow(); }).Name = "hide";
            menu.Items.Add(new ToolStripSeparator());
            status = Add("手机远控 · 检查中", delegate { ShowWindow(3); });
            mode = Add("运行模式：检查中", null);
            start = Add("启动手机远控", delegate { ChangeRemote(client.StartRemote); });
            stop = Add("停止手机远控", delegate { ChangeRemote(client.StopRemote); });
            startTray = Add("开机自动启动", delegate { ChangeRemote(ToggleAutoStart); });
            Add("检查更新", delegate { ShowWindow(-1); window.CheckOtaUpdateAsync(); });
            menu.Items.Add(new ToolStripSeparator());
            Add("退出界面（后台远控保持运行）", delegate { QuitUi(); });
            menu.Opening += delegate {
                PixelMenu.Dress(menu);
                menu.Items["hide"].Enabled = window != null && window.Visible;
                SetControls();
                RefreshStatus();
            };
            icon = new NotifyIcon { Icon = glyph, Text = "OneForAll", ContextMenuStrip = menu };
            icon.MouseClick += (s,e) => OnIconClick(e.Button);
            icon.BalloonTipClicked += delegate { ShowWindow(-1); };
            icon.Visible = true;
            tick = new System.Windows.Forms.Timer { Interval = 400 };
            tick.Tick += delegate {
                for (int i = 0; i < signals.Length; i++)
                    if (signals[i].WaitOne(0)) ShowWindow(i-1);
                if (DateTime.UtcNow >= nextProbe) RefreshStatus();
            };
            tick.Start();
            RefreshStatus();
        }

        internal void OnIconClick(MouseButtons button)
        {
            if (button == MouseButtons.Left) ShowWindow(-1);
        }

        ToolStripMenuItem Add(string caption, EventHandler action)
        {
            var item = new ToolStripMenuItem(caption) { AutoToolTip = false };
            if (action != null) item.Click += action;
            else item.Enabled = false;
            menu.Items.Add(item);
            return item;
        }

        static string TrayCommand { get { return "\"" + Application.ExecutablePath + "\" --tray"; } }
        static bool AutoStart()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKey))
                    return key != null && String.Equals(key.GetValue(TrayValue) as string, TrayCommand, StringComparison.OrdinalIgnoreCase);
            }
            catch { return false; }
        }

        internal static void SetTrayAutoStart(bool enabled)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (enabled) key.SetValue(TrayValue, TrayCommand);
                else key.DeleteValue(TrayValue, false);
            }
        }
        void ToggleAutoStart()
        {
            bool wasSet = AutoStart();
            bool enable = !(wasSet && (!remote.Installed || remote.AutoStart));
            SetTrayAutoStart(enable);
            try { if (remote.Installed) client.SetServiceAutoStart(enable); }
            catch { SetTrayAutoStart(wasSet); throw; }
        }

        void SetControls()
        {
            bool idle = !changing && remote != null && (!offline || client.Isolated) && (window == null || !window.RemoteBusy);
            start.Enabled = idle && remote.Installed && (!remote.Reachable || remote.DesiredState == "stopped");
            stop.Enabled = idle && remote.Reachable && remote.DesiredState != "stopped";
            startTray.Enabled = !offline && idle && (!remote.Installed || remote.Reachable);
            startTray.Checked = !offline && remote != null && AutoStart() && (!remote.Installed || remote.AutoStart);
            startTray.ToolTipText = remote != null && remote.Installed
                ? "同时设置托盘和远控后台启动。手动停止的远控将保持停止。" : "登录时显示托盘图标。";
        }

        async void ChangeRemote(Action command)
        {
            if (changing || (window != null && window.RemoteBusy)) return;
            changing = true;
            generation++;
            if (window != null) window.TrayChanging = true;
            try { await Task.Run(command); }
            catch (Exception ex) { MessageBox.Show("远控操作失败。" + ex.Message, "OneForAll"); }
            finally
            {
                changing = false;
                if (window != null) window.TrayChanging = false;
                RefreshStatus();
            }
        }

        internal async void RefreshStatus()
        {
            if (exiting || changing || probing || (offline && !client.Isolated) || (window != null && window.RemoteBusy)) return;
            int sample = generation;
            probing = true;
            try
            {
                var value = await Task.Run(() => RemoteStatus.Read(client));
                if (exiting || sample != generation) return;
                remote = value;
                nextProbe = DateTime.UtcNow.AddSeconds(value.DisplayState == "updating" ? 2 : 5);
                string label = "手机远控 · " + Describe(value);
                status.Text = label.Replace("&", "&&");
                mode.Text = "运行模式：" + ModeText(value);
                string tip = "OneForAll  |  " + label;
                icon.Text = tip.Length > 63 ? tip.Substring(0, 62) + "…" : tip;
                if (glyphState != value.DisplayState)
                {
                    glyphState = value.DisplayState;
                    var old = glyph;
                    icon.Icon = glyph = MakeIcon(glyphState);
                    old.Dispose();
                }
                SetControls();
                if (window != null) window.RenderRemoteStatus(value);
            }
            finally
            {
                probing = false;
                if (!exiting && sample != generation) nextProbe = DateTime.MinValue;
            }
        }

        internal void ShowWindow(int tab)
        {
            if (exiting) return;
            if (window == null)
            {
                window = new MainForm(Math.Max(0, tab), offline, client);
                if (offline) { window.StartPosition = FormStartPosition.Manual; window.Location = new Point(-18000,-18000); }
                window.TrayChanging = changing;
                window.EngineNotification += (message, success) => {
                    if (exiting || offline) return;
                    var title = success ? "更新成功" : "更新未完成";
                    if (window.Visible && window.WindowState != FormWindowState.Minimized)
                        MessageBox.Show(window, message, title, MessageBoxButtons.OK,
                            success ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
                    else icon.ShowBalloonTip(6000, title, message, success ? ToolTipIcon.Info : ToolTipIcon.Warning);
                };
                window.RemoteButton.Click += delegate {
                    menu.Show(window.RemoteButton, new Point(0,window.RemoteButton.Height));
                };
                window.RemoteChanged += delegate {
                    generation++;
                    SetControls();
                    RefreshStatus();
                };
                window.FormClosing += (s,e) => {
                    if (!exiting && e.CloseReason == CloseReason.UserClosing)
                    {
                        e.Cancel = true;
                        HideWindow();
                    }
                };
                window.FormClosed += (s,e) => { exiting = true; ExitThread(); };
                if (remote != null) window.RenderRemoteStatus(remote);
                RefreshStatus();
            }
            else if (tab >= 0) window.SwitchTab(tab);
            if (window.WindowState == FormWindowState.Minimized) window.WindowState = normalState;
            if (!window.Visible) window.Show();
            window.Activate();
        }

        private void HideWindow()
        {
            if(window==null || !window.Visible)return;
            if(window.WindowState!=FormWindowState.Minimized) normalState=window.WindowState;
            window.Hide();
            if(!notified && !offline)
            {
                notified=true;
                icon.ShowBalloonTip(2200,"OneForAll 已收进托盘","单击图标恢复窗口。手机远控独立运行，不受关窗影响。",ToolTipIcon.Info);
            }
        }

        internal void QuitUi()
        {
            if(changing || (window!=null && window.WorkInProgress))
            {
                MessageBox.Show("正在处理接入、传输或更新。请先收起窗口，完成后再退出界面。","OneForAll");
                return;
            }
            exiting=true;
            if(window!=null)window.Close();
            else ExitThread();
        }
        protected override void Dispose(bool disposing)
        {
            if(disposing)
            {
                exiting = true;
                tick.Dispose();
                icon.Visible=false;
                icon.Dispose();
                show.Font.Dispose();
                menu.Dispose();
                if(window!=null && !window.IsDisposed) window.Dispose();
                glyph.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
