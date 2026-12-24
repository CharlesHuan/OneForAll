using System;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace EvaHubConnect
{
    sealed partial class MainForm
    {
        private readonly bool _offline;
        private readonly RemoteServiceClient _service;
        private bool _remoteBusy, _trayChanging, _checkingOta;
        private string _pendingEngine = "", _engineBefore = "", _engineFeedback = "";
        private bool _engineSucceeded;
        private DateTime _engineRequestedAt;
        internal event Action<string, bool> EngineNotification;
        private RemoteStatus _snapshot;
        private Panel _panelRemote;
        private Button _btnTabRemote, _install, _start, _stop, _restart, _reload, _remove;
        private Button _logs, _approve;
        private Label _state, _mode, _grant, _counts, _identity, _notice, _clientVer, _engineVer, _updateHint;
        private CheckBox _asService, _withWindows;
        private ListView _routes;
        internal event Action RemoteChanged;
        internal bool RemoteBusy { get { return _remoteBusy || _updatingOta; } }
        internal bool TrayChanging
        {
            set { _trayChanging = value; UpdateRemoteButtons(); }
        }

        // Each card grows independently. Flow rows wrap controls at the actual
        // client width, while the outer scroll panel handles short desktops.
        private TableLayoutPanel Stack(int columns)
        {
            var stack = new TableLayoutPanel {
                ColumnCount = columns, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Dock = DockStyle.Top, Margin = Padding.Empty, Padding = Padding.Empty
            };
            for (int i = 0; i < columns; ++i) stack.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f / columns));
            return stack;
        }

        // WinForms measures nested wrapping rows at their minimum width when
        // determining preferred height. Fit each card to the actual row heights.
        private sealed class ContentCard : TableLayoutPanel
        {
            protected override void OnLayout(LayoutEventArgs e)
            {
                base.OnLayout(e);
                if (!Visible || Width == 0) return;
                int height = Padding.Vertical;
                foreach (Control child in Controls)
                    if (child.Visible) height += child.Height + child.Margin.Vertical;
                if (height != Height) Height = height;
            }
        }

        private TableLayoutPanel RemoteCard(TableLayoutPanel parent)
        {
            var card = new ContentCard { ColumnCount = 1, Dock = DockStyle.Top };
            card.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
            card.BackColor = CardBg;
            card.Padding = SP(14, 11, 14, 11);
            card.Margin = SP(0, 0, 0, 10);
            card.Paint += (sender, e) => {
                using (var pen = new Pen(BorderCol)) e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
            };
            parent.Controls.Add(card);
            return card;
        }

        private FlowLayoutPanel RemoteRow(TableLayoutPanel parent)
        {
            var flow = new FlowLayoutPanel {
                Dock = DockStyle.Top, WrapContents = true, AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink, Margin = Padding.Empty
            };
            parent.Controls.Add(flow);
            return flow;
        }

        private Label RemoteLabel(Control parent, string text, bool bold = false, int wrapOffset = 0)
        {
            var label = new Label {
                Text = text, UseMnemonic = false, AutoSize = true, ForeColor = bold ? InkCol : MutedCol,
                Font = UiFont("Microsoft YaHei UI", bold ? 9.5f : 9f, bold ? FontStyle.Bold : FontStyle.Regular),
                Margin = SP(0, 3, 16, 5)
            };
            if (wrapOffset > 0) { label.Tag = wrapOffset; _wrapLabels.Add(label); }
            parent.Controls.Add(label);
            return label;
        }

        private Button RemoteAction(Control parent, string text, EventHandler action, bool primary = false)
        {
            var button = MakeBtn(text, primary ? PrimaryCol : Color.White, primary ? Color.White : InkCol, 60);
            button.Margin = SP(0, 5, 7, 2);
            button.Click += action;
            parent.Controls.Add(button);
            return button;
        }

        private Panel BuildRemoteTabPanel()
        {
            var panel = new Panel {
                Name = "remoteTab", Dock = DockStyle.Fill, AutoScroll = true,
                Padding = SP(16, 8, 16, 6), BackColor = BgColor
            };
            var stack = Stack(1);
            panel.Controls.Add(stack);

            var card = RemoteCard(stack);
            var row = RemoteRow(card);
            _state = RemoteLabel(row, "正在读取状态", true);
            _state.Padding = SP(8, 2, 8, 2);
            _state.Margin = SP(0, 0, 14, 4);
            _mode = RemoteLabel(row, "运行模式 · —", true);
            _grant = RemoteLabel(row, "后台授权 · —");
            _counts = RemoteLabel(row, "手机 — 台    活跃任务 —");
            _identity = RemoteLabel(card, "Host ID  —      指纹  —", false, 118);
            _notice = RemoteLabel(card, "", false, 118);
            _notice.ForeColor = WarnCol;
            _notice.Visible = false;

            row = RemoteRow(card);
            _asService = new CheckBox { AutoSize = true, Checked = true, Text = "安装为 Windows 服务（取消提权后转为用户后台）", Margin = SP(0,5,16,3) };
            _withWindows = new CheckBox { AutoSize = true, Checked = true, Text = "开机自动启动托盘和远控", Margin = SP(0,5,0,3) };
            row.Controls.AddRange(new Control[] { _asService, _withWindows });

            row = RemoteRow(card);
            _install = RemoteAction(row, "安装并启用远控", delegate { InstallRemote(); }, true);
            _start = RemoteAction(row, "启动", delegate { Command("启动", _service.StartRemote); });
            _stop = RemoteAction(row, "停止", delegate { Command("停止", _service.StopRemote); });
            _restart = RemoteAction(row, "重启", delegate { Command("重启", _service.RestartRemote); });
            _reload = RemoteAction(row, "刷新状态与同步配置", delegate {
                if (_snapshot != null && _snapshot.Reachable) Command("同步配置", _service.ReloadConfig);
                else if (RemoteChanged != null) RemoteChanged();
            });
            _approve = RemoteAction(row, "批准新手机", delegate { ApprovePhones(); });
            _remove = RemoteAction(row, "卸载远控组件", delegate { UninstallRemote(); });
            _remove.ForeColor = DangerCol;

            card = RemoteCard(stack);
            RemoteLabel(card, "远控线路", true);
            _routes = new ListView {
                Name = "remoteRoutes", Dock = DockStyle.Top, View = View.Details, Height = S(121),
                HeaderStyle = ColumnHeaderStyle.Nonclickable, FullRowSelect = true, HideSelection = false,
                BorderStyle = BorderStyle.FixedSingle, Font = UiFont("Microsoft YaHei UI", 9f),
                ShowItemToolTips = true, Margin = SP(0, 2, 0, 2)
            };
            foreach (string label in new[] { "线路名称", "类型", "连接状态", "延迟 (ms)", "当前激活" })
                _routes.Columns.Add(label);
            _routes.SizeChanged += delegate {
                int width = _routes.ClientSize.Width - SystemInformation.VerticalScrollBarWidth - S(4);
                int unit = Math.Max(S(86), width / 6);
                _routes.Columns[0].Width = Math.Max(S(108), width - unit * 4);
                for (int i = 1; i < 5; i++) _routes.Columns[i].Width = unit;
            };
            card.Controls.Add(_routes);

            card = RemoteCard(stack);
            var versions = Stack(2);
            _clientVer = RemoteLabel(versions, "", true);
            _engineVer = RemoteLabel(versions, "", true);
            card.Controls.Add(versions);
            _updateHint = RemoteLabel(card, "使用窗口上方的「检查更新」查看客户端和引擎版本。", false, 116);
            row = RemoteRow(card);
            _logs = RemoteAction(row, "查看后台服务日志", delegate { ShowRemoteLogs(); });
            UpdateRemoteButtons();
            return panel;
        }

        private static string RouteKind(string kind)
        {
            switch (kind)
            {
                case "lan": return "LAN";
                case "zerotier": return "ZeroTier";
                case "public": return "公网";
                case "relay": return "中继";
                default: return kind;
            }
        }

        internal void RenderRemoteStatus(RemoteStatus value)
        {
            _snapshot = value;
            string state = value.DisplayState;
            string label = TrayApp.StateText(state);
            Color color = TrayApp.StateColor(state);
            RemoteButton.Text = "远控 · " + label + " ▾";
            _state.Text = "●  " + label;
            _state.ForeColor = RemoteButton.ForeColor = ControlPaint.Dark(color, 0.22f);
            _state.BackColor = Color.FromArgb(235 + color.R / 13, 235 + color.G / 13, 235 + color.B / 13);
            _mode.Text = "运行模式 · " + TrayApp.ModeText(value);
            _grant.Text = "后台授权 · " + (!value.Reachable ? "待确认" : value.RemoteEnabled ? "已开启" : "未在后台开启");
            _counts.Text = "手机 " + value.ConnectedClients + " 台    活跃任务 " + value.ActiveTasks;
            _identity.Text = "Host ID  " + (value.HostDeviceId == "" ? "—" : value.HostDeviceId)
                + "      指纹  " + (value.HostFingerprint == "" ? "—" : value.HostFingerprint);
            _notice.Text = value.LegacyHarnessDetected
                ? "检测到旧版 DeepSeek Harness。请先完成原有任务，再决定是否启用新组件。EVA Hub 不会停止旧进程。"
                : value.LastError == "client_upgrade_required" ? "请在窗口上方检查更新。首次切换后台组件需确认管理员授权。"
                : value.LastError == "downloading_node_runtime" ? "正在从 EVA Hub 服务端自动下载内置 Node.js 运行环境…"
                : value.LastError == "node_runtime_missing" ? "未检测到 Node.js 20+，后台将自动尝试从 EVA Hub 服务端下载内置运行环境。"
                : value.LastError != "" ? "后台报告 · " + value.LastError
                : !value.Installed ? "未装 Node.js 20+ 时会自动从 EVA Hub 服务端下载内置运行环境（无需外网）。请先接入设备并在后台开启远控。"
                : !value.Reachable ? "后台暂未响应。请启动远控或稍后刷新。"
                : !value.RemoteEnabled ? "请在 Hub 后台为本机开启远程控制，然后刷新状态与同步配置。" : "";
            _notice.Visible = _notice.Text != "";
            _routes.BeginUpdate();
            try
            {
                int i = 0;
                foreach (var route in value.Routes)
                {
                    var fields = new[] { route.Name == "" ? route.Id : route.Name, RouteKind(route.Kind),
                        TrayApp.StateText(route.State), route.LatencyMs.HasValue ? route.LatencyMs.Value.ToString() : "—",
                        route.Active ? "是" : "—" };
                    if (i == _routes.Items.Count) _routes.Items.Add(new ListViewItem(fields));
                    var item = _routes.Items[i++];
                    for (int j = 0; j < fields.Length; j++) item.SubItems[j].Text = fields[j];
                    item.ToolTipText = fields[0];
                    item.ForeColor = route.Active ? PrimaryCol : InkCol;
                }
                while (_routes.Items.Count > i) _routes.Items.RemoveAt(_routes.Items.Count - 1);
            }
            finally { _routes.EndUpdate(); }
            ObserveEngineUpdate(value);
            UpdateRemoteButtons();
        }

        private async Task UpdateEngineAsync(string target)
        {
            _engineBefore = _snapshot.RemoteVersion;
            _engineSucceeded = false;
            _engineFeedback = "";
            SetUpdateProgress("正在准备远控引擎 v" + target + "…");
            var progress = new Progress<string>(text => {
                if (!IsDisposed && _updatingOta && _pendingEngine == "" && !_engineSucceeded)
                    SetUpdateProgress(text);
            });
            await Task.Run(() => _service.RequestEngineUpdate(target, ((IProgress<string>)progress).Report));
            _pendingEngine = target;
            _engineRequestedAt = DateTime.UtcNow;
            // Tray probes pause while the UI owns an update. An IPC acknowledgement
            // alone does not mean the candidate has passed its health check.
            while (_pendingEngine != "")
            {
                var current = await Task.Run(() => RemoteStatus.Read(_service));
                RenderRemoteStatus(current);
                if (_pendingEngine != "") await Task.Delay(1500);
            }
            if (!_engineSucceeded) throw new InvalidOperationException(_engineFeedback);
        }

        private void ObserveEngineUpdate(RemoteStatus status)
        {
            if (_pendingEngine == "") return;
            if (status.ConfirmedEngineUpdate(_pendingEngine))
                FinishEngineUpdate("远控引擎更新成功  v" + _engineBefore + " → v" + _pendingEngine + "，已通过健康检查。", true);
            else if (status.UpdateResult == "rolled_back" || status.UpdateState == "rolled_back")
                FinishEngineUpdate("健康检查失败，已回滚至 v" + status.RemoteVersion + "。", false);
            else if (status.UpdateResult == "failed" || status.UpdateResult == "cancelled")
                FinishEngineUpdate(status.LastError == "release_changed" ? "发布版本已变化，请重新检查更新。"
                    : "引擎未更新，请检查后台服务日志后重试。", false);
            else if (status.UpdateResult == "up_to_date" && status.RemoteVersion == _pendingEngine &&
                     status.Reachable && status.WorkerPid > 0 && status.UpdateState == "idle" &&
                     (status.State == "online" || status.State == "busy" || status.State == "degraded"))
                FinishEngineUpdate("远控后台已就绪，引擎版本 v" + _pendingEngine + "。", true);
            else if (status.UpdateState == "waiting_for_idle") _engineRequestedAt = DateTime.UtcNow;
            else if ((DateTime.UtcNow - _engineRequestedAt).TotalMinutes > 5)
                FinishEngineUpdate("尚未确认更新结果，请刷新状态查看实际版本。", false);
        }

        private void FinishEngineUpdate(string message, bool success)
        {
            _pendingEngine = "";
            _engineFeedback = message;
            _engineSucceeded = success;
            Log(message);
            if (!_updatingOta && EngineNotification != null) EngineNotification(message, success);
        }

        private static string EnginePhase(string phase)
        {
            switch (phase)
            {
                case "checking": return "核对版本";
                case "downloading": return "下载更新包";
                case "verifying": return "校验更新包并自检";
                case "draining": return "等待当前任务结束";
                case "installing": return "切换引擎";
                case "health_check": return "验证新引擎";
                default: return "确认运行状态";
            }
        }

        private void UpdateRemoteButtons()
        {
            var status = _snapshot ?? new RemoteStatus();
            bool idle = !RemoteBusy && !_trayChanging;
            bool live = status.Reachable && idle;
            bool updating = status.DisplayState == "updating";
            bool waiting = status.DisplayState == "waiting_for_idle";
            _install.BackColor = status.Installed ? Color.White : PrimaryCol;
            _install.FlatAppearance.BorderColor = status.Installed ? BorderCol : PrimaryCol;
            _install.Enabled = idle && _snapshot != null && !status.Installed && status.State != "error";
            _asService.Visible = _withWindows.Visible = !status.Installed;
            _asService.Enabled = _withWindows.Enabled = _install.Enabled;
            _start.Enabled = idle && status.Installed && (!status.Reachable || status.DesiredState == "stopped");
            _stop.Enabled = live && status.DesiredState != "stopped";
            _restart.Enabled = live && !updating;
            _reload.Enabled = idle;
            _remove.Enabled = idle && status.Installed && !updating;
            _logs.Enabled = live;
            _approve.Enabled = live && status.RemoteVersion != "";
            _clientVer.Text = "EVA Hub 客户端版本  v" + HubCore.ClientVersion;
            _engineVer.Text = "EVA Remote 引擎版本  " + (status.RemoteVersion != "" ? "v" + status.RemoteVersion : status.Installed ? "待确认" : "未安装");
            string message = "使用窗口上方的「检查更新」查看客户端和引擎版本。";
            if (_checkingOta) message = "正在检查客户端和远控引擎…";
            else if (_remoteBusy) message = "正在处理远控请求…";
            else if (_updatingOta) message = _updateProgress;
            else if (_engineFeedback != "") message = _engineFeedback;
            else if (status.UpdateState == "rolled_back") message = "远控引擎更新失败，已自动回滚。请查看后台服务日志。";
            if (updating || _pendingEngine != "") message = "正在更新引擎 · " + EnginePhase(status.UpdateState) + "…";
            if (waiting) message = "远控任务进行中，空闲后继续本次更新。";
            _updateHint.Text = message;
            _updateHint.ForeColor = waiting || status.UpdateState == "rolled_back" ? WarnCol :
                _updatingOta || updating || _pendingEngine != "" || _remoteBusy ? PrimaryCol :
                _engineFeedback == "" ? MutedCol : _engineSucceeded ? OkCol : WarnCol;
            RenderUpdatePanel(_pendingEngine == "" ? _updateProgress : message);
        }

        private async void RemoteOperation(string name, Func<Task> action)
        {
            if (RemoteBusy || _trayChanging || _offline) return;
            _remoteBusy = true;
            UpdateRemoteButtons();
            if (RemoteChanged != null) RemoteChanged();
            try
            {
                await action();
                Log("手机远控 · " + name + "请求已完成。");
            }
            catch (Exception ex)
            {
                Log("手机远控 · " + name + "失败。" + ex.Message);
                MessageBox.Show(this, ex.Message, name + "失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            finally
            {
                _remoteBusy = false;
                UpdateRemoteButtons();
                if (RemoteChanged != null) RemoteChanged();
            }
        }

        private void Command(string name, Action send)
        {
            RemoteOperation(name, () => Task.Run(send));
        }

        private void InstallRemote()
        {
            bool service = _asService.Checked, start = _withWindows.Checked;
            RemoteOperation("安装", async () => {
                await _service.InstallRemoteComponentAsync(service, start, msg => {
                    if (!IsDisposed) BeginInvoke((Action)(() => Log("手机远控 · " + msg)));
                });
                TrayApp.SetTrayAutoStart(start);
                var current = await Task.Run(() => RemoteStatus.Read(_service));
                if (service && current.ServiceMode == "user_daemon")
                    Log("已取消管理员授权，远控已在用户后台独立运行。");
            });
        }

        private void UninstallRemote()
        {
            if (MessageBox.Show(this, "将停止远控任务并删除后台程序和运行目录。\n保留 ~/.eva-hub 中的设备身份、登录态和手机配对记录。\n\n确定卸载？",
                "卸载远控组件", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) == DialogResult.Yes)
                RemoteOperation("卸载", _service.UninstallRemoteComponentAsync);
        }

        private void ShowRemoteLogs()
        {
            RemoteOperation("读取日志", async () => {
                string text = await Task.Run(() => _service.GetLogs());
                using (var dialog = new Form { Text = "手机远控 · 后台服务日志", Size = new Size(S(660), S(420)),
                    StartPosition = FormStartPosition.CenterParent, MinimizeBox = false, ShowInTaskbar = false })
                {
                    dialog.Controls.Add(new TextBox { ReadOnly = true, Multiline = true, Dock = DockStyle.Fill,
                        ScrollBars = ScrollBars.Both, WordWrap = false, Font = UiFont("Consolas", 9.5f), Text = text });
                    dialog.ShowDialog(this);
                }
            });
        }
    }
}
