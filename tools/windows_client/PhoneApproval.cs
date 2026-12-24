using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;
using EvaHub.Remote;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHubConnect
{
    // A phone which signed in with the right password and now waits for the owner of this computer.
    // It can wait in several realms, even behind one relay address. The ID names exactly one request.
    internal sealed class WaitingPhone
    {
        internal string Id, Name, Platform, Key, Realm, Relay;
        internal DateTime LastTried;

        internal static List<WaitingPhone> Parse(string json)
        {
            var phones = new List<WaitingPhone>();
            foreach (object item in Json.ParseArray(json))
            {
                var data = item as Map;
                var phone = new WaitingPhone {
                    Id = data.Text("id"), Name = data.Text("name"), Platform = data.Text("platform"),
                    Key = data.Text("publicKey"), Realm = data.Text("realm"), Relay = data.Text("relay"),
                    LastTried = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)
                        .AddMilliseconds(Math.Max(0, data.Number("requestedAt"))).ToLocalTime()
                };
                if (!Regex.IsMatch(phone.Key, @"\A[A-Za-z0-9_-]{43}\z") || !Regex.IsMatch(phone.Id, @"\A[0-9a-f]{16}\z") ||
                    phone.Realm == "" || phone.Relay == "")
                    throw new InvalidDataException("远控引擎返回了无法识别的手机信息。");
                phones.Add(phone);
            }
            return phones;
        }
    }

    sealed partial class MainForm
    {
        private void ApprovePhones()
        {
            bool service = _snapshot.ServiceMode == "windows_service";
            RemoteOperation("读取等待批准的手机", async () => {
                var phones = await Task.Run(() => _service.WaitingPhones(service));
                if (phones.Count == 0)
                {
                    MessageBox.Show(this, "没有等待批准的手机。\n请先在新手机上登录并连接这台电脑，看到「电脑尚未批准这部手机」后再回到这里。",
                        "批准新手机", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return;
                }
                using (var dialog = PhoneDialog(phones, phone => _service.ApprovePhone(service, phone))) dialog.ShowDialog(this);
            });
        }

        // The key is the only proof. The owner compares it with the screen of the phone.
        internal Form PhoneDialog(List<WaitingPhone> phones, Action<WaitingPhone> approve)
        {
            int width = S(620);
            bool working = false;
            var dialog = new Form {
                Text = "批准新手机", StartPosition = FormStartPosition.CenterParent, AutoScaleMode = AutoScaleMode.None,
                FormBorderStyle = FormBorderStyle.FixedDialog, MinimizeBox = false, MaximizeBox = false, ShowInTaskbar = false,
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, BackColor = CardBg, ForeColor = InkCol, Font = Font
            };
            var stack = Stack(1);
            stack.Dock = DockStyle.None;
            stack.Padding = SP(16, 12, 16, 12);
            dialog.Controls.Add(stack);
            Func<string, bool, Label> text = (content, bold) => {
                var label = RemoteLabel(stack, content, bold);
                label.MaximumSize = new Size(width, 0);
                label.Margin = SP(0, 3, 0, 5);
                return label;
            };

            text("这些手机用正确的账号和密码登录过，正在等待这台电脑批准。", false);
            var list = new ListView {
                Name = "waitingPhones", View = View.Details, Size = new Size(width, S(132)), FullRowSelect = true,
                MultiSelect = false, HideSelection = false, ShowItemToolTips = true, HeaderStyle = ColumnHeaderStyle.Nonclickable,
                BorderStyle = BorderStyle.FixedSingle, Font = UiFont("Microsoft YaHei UI", 9f), Margin = SP(0, 2, 0, 8)
            };
            list.Columns.Add("手机名称", S(130));
            list.Columns.Add("系统", S(65));
            list.Columns.Add("注册域", S(100));
            list.Columns.Add("经过的中继", S(180));
            list.Columns.Add("最近尝试", S(120));
            foreach (var phone in phones)
                list.Items.Add(new ListViewItem(new[] { phone.Name, phone.Platform, phone.Realm, phone.Relay, phone.LastTried.ToString("yyyy-MM-dd HH:mm") }) {
                    Tag = phone, ToolTipText = phone.Name + "\n注册域 " + phone.Realm + "\n" + phone.Relay
                });
            stack.Controls.Add(list);

            text("所选手机的安全密钥", true);
            var key = new TextBox {
                Name = "phoneKey", ReadOnly = true, Width = width, BorderStyle = BorderStyle.FixedSingle, BackColor = BgColor,
                ForeColor = InkCol, Font = UiFont("Consolas", 12f), Margin = SP(0, 2, 0, 6)
            };
            stack.Controls.Add(key);
            text("在手机上打开「设置 → 网络详情」，点开「安全密钥」，与上面的密钥完整核对。\n手机名称由对方填写，不能当作依据。同一部手机可能在多个注册域等待，每次只批准选中的那一行。", false);
            text("有不认识的手机，说明有人知道远控密码。请不要批准，并尽快修改密码。", false).ForeColor = WarnCol;
            var confirmed = new CheckBox {
                Name = "keyMatches", AutoSize = true, Text = "我已完整核对，手机上显示的安全密钥与上面一致",
                Font = UiFont("Microsoft YaHei UI", 9f, FontStyle.Bold), Margin = SP(0, 6, 0, 6)
            };
            stack.Controls.Add(confirmed);
            var result = text("", true);
            result.Name = "approvalResult";

            var row = new FlowLayoutPanel {
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, WrapContents = false,
                Anchor = AnchorStyles.Right, Margin = Padding.Empty
            };
            stack.Controls.Add(row);
            // Every phone needs its own comparison.
            Action select = () => {
                key.Text = list.SelectedItems.Count == 1 ? ((WaitingPhone)list.SelectedItems[0].Tag).Key : "";
                confirmed.Checked = false;
            };
            var accept = RemoteAction(row, "批准这部手机", async delegate {
                var item = list.SelectedItems[0];
                var phone = (WaitingPhone)item.Tag;
                string failure = null;
                working = true;
                stack.Enabled = false;
                try { await Task.Run(() => approve(phone)); }
                catch (Exception ex) { failure = ex.Message; }
                working = false;
                stack.Enabled = true;
                result.ForeColor = failure == null ? OkCol : DangerCol;
                result.Text = failure ?? "已批准「" + phone.Name + "」，只对注册域 " + phone.Realm + "（" + phone.Relay + "）生效。请在手机上重新连接。";
                if (failure == null)
                {
                    Log("手机远控 · 已批准「" + phone.Name + "」在注册域 " + phone.Realm + " 通过 " + phone.Relay + " 连接。");
                    item.Remove();
                    if (list.Items.Count > 0) list.Items[0].Selected = true;
                }
                select();
                list.Select();
            }, true);
            accept.Name = "approvePhone";
            Action update = () => {
                accept.Enabled = confirmed.Checked && list.SelectedItems.Count == 1;
                accept.BackColor = accept.FlatAppearance.BorderColor = accept.Enabled ? PrimaryCol : Color.FromArgb(222, 232, 246);
            };
            update();
            var close = RemoteAction(row, "关闭", delegate { dialog.Close(); });
            close.Margin = SP(0, 5, 0, 2);
            dialog.CancelButton = close;
            dialog.FormClosing += (sender, e) => e.Cancel = working;
            confirmed.CheckedChanged += delegate { update(); };
            list.SelectedIndexChanged += delegate { select(); };
            dialog.Shown += delegate { list.Items[0].Selected = true; list.Select(); };
            return dialog;
        }
    }
}
