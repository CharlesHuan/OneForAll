using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using EvaHub.Remote;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using TimeoutException = System.TimeoutException;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHubConnect
{
    internal sealed class RemoteServiceClient
    {
        const string Exe = RuntimeSettings.Name + ".exe";
        readonly string servicePipe, daemonPipe, root, home;
        readonly Action<string, string> elevate;
        internal readonly bool Isolated;
        string Runtime { get { return Path.Combine(root, "remote"); } }
        string DaemonExe { get { return Path.Combine(Runtime, "daemon", Exe); } }

        public RemoteServiceClient()
        {
            elevate = RunElevated;
            servicePipe = RuntimeSettings.ServicePipe;
            daemonPipe = RuntimeSettings.DaemonPipe;
            root = Path.GetDirectoryName(HubCore.InstalledExePath);
            home = HubCore.HomeDir;
        }

        // An isolated instance never contacts SCM, the real pipes, HKCU Run or UAC.
        internal RemoteServiceClient(string servicePipe, string daemonPipe, string root, string home,
            Action<string, string> simulateElevation = null)
        {
            foreach (string pipe in new[] { servicePipe, daemonPipe })
                if (String.IsNullOrWhiteSpace(pipe) || pipe.IndexOfAny(new[] { '\\', '/', ':' }) >= 0 ||
                    pipe.Equals(RuntimeSettings.ServicePipe, StringComparison.OrdinalIgnoreCase) ||
                    pipe.Equals(RuntimeSettings.DaemonPipe, StringComparison.OrdinalIgnoreCase))
                    throw new ArgumentException("测试必须使用独立管道。");
            this.servicePipe = servicePipe;
            this.daemonPipe = daemonPipe;
            this.root = Path.GetFullPath(root);
            this.home = Path.GetFullPath(home);
            elevate = simulateElevation;
            Isolated = true;
        }

        static NamedPipeClientStream Connect(string name, int timeout)
        {
            var pipe = new NamedPipeClientStream(".", name, PipeAccessRights.ReadWrite, PipeOptions.Asynchronous,
                TokenImpersonationLevel.Identification, HandleInheritability.None);
            try { pipe.Connect(timeout); return pipe; }
            catch (TimeoutException) { pipe.Dispose(); return null; }
            catch { pipe.Dispose(); throw; }
        }

        static Map Exchange(NamedPipeClientStream pipe, string command, bool? enabled = null, string target = null)
        {
            if (pipe == null) throw new TimeoutException("后台远控未响应，请先启动。");
            var request = new Map { { "command", command } };
            if (enabled.HasValue) request["enabled"] = enabled.Value;
            if (target != null) request["target"] = target;
            Map reply;
            try { reply = ServiceIpc.Exchange(pipe, request); }
            catch (TimeoutException ex)
            {
                throw new IOException("后台响应超时，请刷新状态后再操作。", ex);
            }
            if (!reply.Flag("ok")) throw new InvalidOperationException("后台未完成操作，请查看远控日志。");
            return reply;
        }

        Map Send(string command, bool? enabled = null)
        {
            // Never replay a command after a connection has been established.
            using (var pipe = Connect(servicePipe, 300) ?? Connect(daemonPipe, 300))
                return Exchange(pipe, command, enabled);
        }

        public RemoteStatus GetStatus() { return RemoteStatus.Parse(Send("status")); }
        public void StartRemote() { StartOrRestart("start"); }
        public void StopRemote() { Send("stop"); }
        public void RestartRemote() { StartOrRestart("restart"); }
        public void ReloadConfig() { Send("reload_config"); }

        // Invoked only by an explicit one-click update. Earlier supervisors
        // install on check_update and cannot replace their own executable.
        internal void RequestEngineUpdate(string target, Action<string> progress)
        {
            var status = GetStatus();
            if (!status.HasEngineUpdate(target) || !status.RemoteEnabled || status.DesiredState != "running")
                throw new InvalidOperationException("版本或运行状态已变化，请重新检查更新。");
            if (status.NeedsSupervisorUpgrade(target))
            {
                if (!status.CanUpdate || status.ActiveTasks != 0 || status.WorkerPid <= 0 ||
                    (status.UpdateState != "idle" && status.UpdateState != "rolled_back"))
                    throw new InvalidOperationException("请等远控任务结束、引擎空闲后再更新。");
                progress("正在下载并校验独立更新所需的后台组件…");
                WithBundle(false, null, (exe, zip, node) => {
                    try
                    {
                        Http.WithIdleWorker(Path.Combine(home, ".eva-hub"), status.WorkerPid, status.RemoteVersion,
                            deadline => {
                                if (status.ServiceMode == "windows_service" && elevate != null)
                                {
                                    progress("首次升级后台服务，请在 Windows 中确认管理员授权…");
                                    elevate(exe, "--upgrade-service --user-sid " + Quote(RuntimeSettings.CurrentSid)
                                        + " --deadline " + deadline);
                                }
                                else if (status.ServiceMode == "user_daemon") UpgradeDaemon(exe);
                                else throw new InvalidOperationException();
                            });
                    }
                    catch (Exception error)
                    {
                        var cancelled = error as Win32Exception;
                        if (cancelled != null && cancelled.NativeErrorCode == 1223)
                            throw new InvalidOperationException("已取消管理员授权，未安装新引擎。");
                        throw new InvalidOperationException("未能安全切换后台组件。请确认远控空闲、服务运行正常后重试。");
                    }
                }, target);
                progress("后台组件已切换，正在等待远控服务就绪…");
                var timeout = Stopwatch.StartNew();
                while (true)
                {
                    if (timeout.Elapsed.TotalSeconds > 45) throw new TimeoutException("后台尚未就绪，请稍后重新检查更新。");
                    Thread.Sleep(500);
                    try { status = GetStatus(); }
                    catch (TimeoutException) { continue; }
                    if (status.ManualUpdate && !status.NeedsGitSupervisor && status.RemoteEnabled && status.DesiredState == "running" &&
                        status.WorkerPid > 0 && status.CanUpdate) break;
                }
            }
            progress("已请求更新，正在核对发布版本…");
            using (var pipe = Connect(status.ServiceMode == "windows_service" ? servicePipe : daemonPipe, 3000))
                Exchange(pipe, "apply_update", null, target);
        }

        void UpgradeDaemon(string exe)
        {
            foreach (string path in new[] { root, Runtime, Path.GetDirectoryName(DaemonExe), DaemonExe })
                RejectLink(path);
            string next = Path.Combine(Path.GetDirectoryName(exe), "daemon.next");
            string previous = next + ".old";
            File.Copy(exe, next);
            ExitDaemon();
            bool replaced = false;
            try
            {
                File.Replace(next, DaemonExe, previous);
                replaced = true;
                LaunchDaemon("status");
                var active = GetStatus();
                if (!active.ManualUpdate || active.NeedsGitSupervisor) throw new InvalidOperationException();
            }
            catch
            {
                if (replaced)
                {
                    try { ExitDaemon(); } catch (IOException) { }
                    File.Replace(previous, DaemonExe, null);
                }
                LaunchDaemon("status");
                throw;
            }
        }
        public void SetServiceAutoStart(bool enabled)
        {
            if (Isolated) throw new InvalidOperationException("隔离模式禁止更改开机启动。");
            var result = Send("set_autostart", enabled);
            if (enabled && result.Text("service_mode") == "user_daemon") UpgradeDaemonLogin();
        }
        public string GetLogs()
        {
            return String.Join(Environment.NewLine, Send("logs").Items("logs").OfType<string>());
        }

        internal List<WaitingPhone> WaitingPhones(bool service)
        {
            string json = RunEngine(service, "--trust-phone=list --json");
            if (json == null) throw new InvalidOperationException("无法读取等待批准的手机。远控引擎可能需要更新，请点窗口上方的「检查更新」后重试。");
            return WaitingPhone.Parse(json);
        }

        internal void ApprovePhone(bool service, WaitingPhone phone)
        {
            if (RunEngine(service, "--trust-phone=" + phone.Key + " --request=" + phone.Id) == null)
                throw new InvalidOperationException("没有批准成功。请关闭窗口，在手机上重新连接一次，再回来批准。");
        }

        // Only the engine reads and writes trust records. Its local commands run as the signed-in
        // user, like the engine itself, and involve neither the supervisor nor administrator rights.
        string RunEngine(bool service, string command)
        {
            string runtime = service && !Isolated ? Path.Combine(RuntimeSettings.ServiceRoot, "remote") : Runtime;
            var pointer = Json.Read(Path.Combine(runtime, "current.json"));
            string version = new Release(pointer.Text("version"), pointer.Text("sha256")).Version;
            string script = Path.Combine(runtime, "versions", version, VersionStore.Script);
            foreach (string path in new[] { runtime, Path.Combine(runtime, "versions"), Path.GetDirectoryName(script), script })
                RejectLink(path);
            string node = NodeRuntime.FindSystemNode(Environment.GetEnvironmentVariable("PATH")) ?? NodeRuntime.BundledPath(runtime);
            if (!NodeRuntime.IsUsableNode(node)) throw new FileNotFoundException("未找到 Node.js 20 或更高版本。");
            var info = new ProcessStartInfo(node, Quote(script) + " --data-dir "
                + Quote(Path.Combine(home, ".eva-hub", "remote-host")) + " " + command) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = home,
                RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            using (var engine = Process.Start(info))
            {
                var output = engine.StandardOutput.ReadToEndAsync();
                engine.StandardError.ReadToEndAsync();
                if (!engine.WaitForExit(30000))
                {
                    try { engine.Kill(); }
                    catch (InvalidOperationException) { }
                    throw new TimeoutException("远控引擎没有响应，请稍后重试。");
                }
                return engine.ExitCode == 0 ? output.Result : null;
            }
        }

        internal RemoteStatus InstalledStatus()
        {
            try { return GetStatus(); }
            catch (TimeoutException) { return OfflineStatus(); }
        }

        RemoteStatus OfflineStatus()
        {
            var result = new RemoteStatus();
            string runtime = Runtime;
            if (!Isolated)
            {
                using (var scm = new ServiceController(RuntimeSettings.Name))
                {
                    try
                    {
                        result.State = scm.Status == ServiceControllerStatus.Stopped ? "stopped" : "offline";
                        result.Installed = true;
                        result.ServiceMode = "windows_service";
                        runtime = Path.Combine(RuntimeSettings.ServiceRoot, "remote");
                        using (var key = Registry.LocalMachine.OpenSubKey(
                            @"SYSTEM\CurrentControlSet\Services\" + RuntimeSettings.Name))
                            result.AutoStart = key != null && Object.Equals(key.GetValue("Start"), 2);
                    }
                    catch (InvalidOperationException ex)
                    {
                        var cause = ex.InnerException as Win32Exception;
                        if (cause == null || cause.NativeErrorCode != 1060) throw;
                    }
                }
            }
            if (!result.Installed && File.Exists(DaemonExe))
            {
                result.Installed = true;
                result.State = "stopped";
                result.ServiceMode = "user_daemon";
            }
            if (result.Installed)
            {
                try
                {
                    if (result.ServiceMode == "user_daemon")
                        result.AutoStart = Json.Read(RuntimeSettings.SettingsFile(root)).Flag("auto_start");
                    result.RemoteVersion = Json.Read(Path.Combine(runtime, "current.json")).Text("version");
                }
                catch (Exception) { result.LastError = "runtime_metadata_unavailable"; }
            }
            return result;
        }

        void StartOrRestart(string command)
        {
            try { Send(command); return; }
            catch (TimeoutException) { }
            RemoteStatus status = OfflineStatus();
            if (status.ServiceMode == "user_daemon") LaunchDaemon(command);
            else if (status.ServiceMode == "windows_service" && status.State == "stopped")
                ManageService("--start");
            else throw new InvalidOperationException("请先安装远控组件，或稍后刷新后台状态。");
        }

        static string Quote(string path)
        {
            if (String.IsNullOrWhiteSpace(path) || path.IndexOf('"') >= 0 || path.EndsWith("\\"))
                throw new ArgumentException("无效的本地路径。");
            return "\"" + path + "\"";
        }

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        const string DaemonValue = "EvaHubRemoteDaemon";
        internal const string DaemonLogin = "--remote-at-logon";

        // Explorer allocates a console before a console application's Main can call FreeConsole.
        // Keep the supervisor's normal CLI semantics and use the installed GUI as its logon launcher.
        internal string DaemonLoginCommand(string registered, string client)
        {
            string legacy = Quote(DaemonExe) + " --run-user-daemon --state-dir " + Quote(root)
                + " --pipe-name " + Quote(daemonPipe);
            if (!String.Equals(registered, legacy, StringComparison.OrdinalIgnoreCase)) return null;
            string command = Quote(client) + " " + DaemonLogin;
            return command.Length <= 260 ? command : null;
        }

        internal void UpgradeDaemonLogin()
        {
            if (Isolated || !File.Exists(DaemonExe)) return;
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (key == null) return;
                    string current = key.GetValue(DaemonValue, null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
                    string installed = HubCore.InstalledExePath;
                    string command = DaemonLoginCommand(current, installed);
                    if (command == null || !Json.Read(RuntimeSettings.SettingsFile(root)).Flag("auto_start")) return;
                    // A portable build must never hand logon to an older or unrelated installed copy.
                    string hash = HubCore.ComputeFileSha256Upper(installed);
                    if (hash == "" || hash != HubCore.ComputeFileSha256Upper(typeof(RemoteServiceClient).Assembly.Location))
                        return;
                    if (current == key.GetValue(DaemonValue) as string) key.SetValue(DaemonValue, command);
                }
            }
            // Keep an existing registration intact if the profile or Run key isn't accessible.
            catch (IOException) { }
            catch (InvalidDataException) { }
            catch (InvalidOperationException) { }
            catch (ArgumentException) { }
            catch (UnauthorizedAccessException) { }
            catch (System.Security.SecurityException) { }
        }

        internal void RunDaemonAtLogon()
        {
            RemoteStatus status = InstalledStatus();
            if (status.ServiceMode == "user_daemon" && status.AutoStart && !status.Reachable)
                LaunchDaemon("status"); // Do not override a manual stop.
        }

        void LaunchDaemon(string command)
        {
            foreach (string path in new[] { root, Runtime, Path.GetDirectoryName(DaemonExe), DaemonExe })
                RejectLink(path);
            string args = "--run-user-daemon --state-dir " + Quote(root) + " --user-home " + Quote(home)
                + " --pipe-name " + Quote(daemonPipe);
            var info = new ProcessStartInfo(DaemonExe, args) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(DaemonExe)
            };
            // Disposing the handle has no effect on the independent supervisor.
            using (var daemon = Process.Start(info))
            {
                if (daemon == null) throw new InvalidOperationException("无法启动用户后台进程。");
                using (var pipe = Connect(daemonPipe, 10000))
                {
                    int pid;
                    if (pipe == null || !GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || pid != daemon.Id)
                        throw new IOException("启动后无法确认远控守护进程，请刷新状态。");
                    Exchange(pipe, command);
                }
            }
        }

        static void RejectLink(string path)
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("远控目录包含不受支持的重解析点。");
        }

        static string ServiceExecutable()
        {
            string bin = Path.Combine(RuntimeSettings.ServiceRoot, "service");
            foreach (string dir in new[] { RuntimeSettings.ServiceRoot, bin })
            {
                RejectLink(dir);
                var owner = (SecurityIdentifier)Directory.GetAccessControl(dir).GetOwner(typeof(SecurityIdentifier));
                if (!owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid) &&
                    !owner.IsWellKnown(WellKnownSidType.LocalSystemSid)) throw new InvalidDataException("服务目录所有者无效。");
            }
            string exe = Path.Combine(bin, Exe);
            RejectLink(exe);
            return exe;
        }

        static void RunElevated(string exe, string args)
        {
            var info = new ProcessStartInfo(exe, args) {
                Verb = "runas", UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(exe),
                WindowStyle = ProcessWindowStyle.Hidden
            };
            using (var process = Process.Start(info))
            {
                if (process == null) throw new InvalidOperationException("系统未启动安装程序。");
                process.WaitForExit();
                if (process.ExitCode != 0) throw new InvalidOperationException("Windows 服务操作失败，请刷新运行状态。");
            }
        }

        void WithStaging(Action<string> action)
        {
            Directory.CreateDirectory(root);
            RejectLink(root);
            string stage = Path.Combine(root, ".remote-" + Guid.NewGuid().ToString("N"));
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (var sid in new[] {
                new SecurityIdentifier(RuntimeSettings.CurrentSid),
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null)
            })
                acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(stage, acl);
            RejectLink(stage);
            try { action(stage); }
            finally { VersionStore.Cleanup(stage); }
        }

        static byte[] Hash(Stream input)
        {
            using (var sha = SHA256.Create()) return sha.ComputeHash(input);
        }

        public Task InstallRemoteComponentAsync(bool windowsService, bool autoStart, Action<string> progress = null)
        {
            return Task.Run(() => {
                if (Isolated && (windowsService && elevate == null || autoStart)) throw new InvalidOperationException();
                if (InstalledStatus().Installed) throw new InvalidOperationException("远控组件已安装，请刷新状态。");
                bool needRuntime = !Isolated && NodeRuntime.FindSystemNode(Environment.GetEnvironmentVariable("PATH")) == null;
                WithBundle(needRuntime, progress, (exe, zip, nodeZip) =>
                    Install(exe, zip, nodeZip, windowsService, autoStart));
            });
        }

        void WithBundle(Action<string, string> action)
        {
            WithBundle(false, null, (exe, zip, nodeZip) => action(exe, zip));
        }

        void WithBundle(bool needNodeRuntime, Action<string> progress, Action<string, string, string> action,
                        string expectedVersion = null)
        {
            string version;
            byte[] data = HubCore.DownloadRemoteBundle(Path.Combine(home, ".eva-hub", "device.json"), out version);
            if (expectedVersion != null && version != expectedVersion)
                throw new InvalidOperationException("发布版本已变化，请重新检查更新。");
            if (data.Length == 0 || data.Length > VersionStore.MaxBundle) throw new InvalidDataException();
            WithStaging(stage => {
                string nodeZip = null, nodeSha = null;
                if (needNodeRuntime)
                {
                    if (progress != null) progress("本机未检测到 Node.js 20+，正在下载并校验内置运行环境…");
                    nodeZip = Path.Combine(stage, NodeRuntime.DefaultArtifact);
                    string nodeVersion;
                    HubCore.DownloadNodeRuntimeToFile(Path.Combine(home, ".eva-hub", "device.json"), nodeZip, out nodeVersion, out nodeSha);
                    if (progress != null) progress("已下载并校验内置 Node.js v" + nodeVersion + " 运行环境。");
                }
                VerifyAndRun(stage, data, version, nodeZip, nodeSha, action);
            });
        }

        static void VerifyAndRun(string stage, byte[] data, string version, string nodeZip, string nodeSha, Action<string, string, string> action)
        {
            string zip = Path.Combine(stage, "eva-remote-bundle.zip");
            string exe = Path.Combine(stage, Exe);
            using (var output = new FileStream(zip, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                output.Write(data, 0, data.Length);

            // Recheck downloaded files under read-only leases held through UAC and the
            // installer copy. Only the flat M3 bundle entries are accepted.
            using (var bundle = File.OpenRead(zip))
            {
                using (var memory = new MemoryStream(data, false))
                    if (!Hash(bundle).SequenceEqual(Hash(memory))) throw new InvalidDataException("下载包已被更改。");
                if (VersionStore.Unpack(zip, stage) != version || !File.Exists(exe))
                    throw new InvalidDataException("远控组件版本不符或缺少服务程序。");
                using (var helper = File.OpenRead(exe))
                {
                    using (var archive = ZipFile.OpenRead(zip))
                    using (var original = archive.GetEntry(Exe).Open())
                        if (!Hash(helper).SequenceEqual(Hash(original))) throw new InvalidDataException("安装程序已被更改。");
                    if (nodeZip != null)
                    {
                        using (var runtimeLease = File.OpenRead(nodeZip))
                        {
                            string actual = BitConverter.ToString(Hash(runtimeLease)).Replace("-", "").ToUpperInvariant();
                            if (!String.Equals(actual, nodeSha, StringComparison.OrdinalIgnoreCase))
                                throw new InvalidDataException("运行环境包已被更改。");
                            action(exe, zip, nodeZip);
                        }
                    }
                    else
                    {
                        action(exe, zip, null);
                    }
                }
            }
        }

        void Install(string exe, string zip, string nodeZip, bool windowsService, bool autoStart)
        {
            if (windowsService)
            {
                try
                {
                    string args = "--install --user-home " + Quote(home) + " --user-sid " +
                        Quote(RuntimeSettings.CurrentSid) + " --bundle " + Quote(zip) +
                        " --auto-start " + (autoStart ? "true" : "false");
                    if (nodeZip != null) args += " --node-bundle " + Quote(nodeZip);
                    elevate(exe, args);
                    return;
                }
                catch (Win32Exception ex)
                {
                    if (ex.NativeErrorCode != 1223) throw; // Only a cancelled UAC prompt changes mode.
                }
            }
            foreach (string path in new[] { Runtime, Path.Combine(Runtime, "versions"), Path.GetDirectoryName(DaemonExe) })
                RejectLink(Directory.CreateDirectory(path).FullName);
            new VersionStore(Runtime).Bootstrap(zip);
            if (nodeZip != null) NodeRuntime.InstallFromZip(nodeZip, Runtime);
            // The supervisor outlives engine switches, including rollback.
            File.Copy(exe, DaemonExe, false);
            LaunchDaemon("start");
            if (!Isolated)
            {
                using (var pipe = Connect(daemonPipe, 3000)) Exchange(pipe, "set_autostart", autoStart);
                if (autoStart) UpgradeDaemonLogin();
            }
        }

        void ManageService(string args)
        {
            if (Isolated) throw new InvalidOperationException();
            string executable;
            try { executable = ServiceExecutable(); }
            catch (UnauthorizedAccessException)
            {
                // Older M3 installations grant no read access to the SCM bin.
                // Obtain a fresh pinned helper rather than elevating an OTA worker.
                WithBundle((exe, zip) => RunElevated(exe, args));
                return;
            }
            if (args == "--start") { RunElevated(executable, args); return; }
            // M3 removes the SCM executable. Run a verified copy from outside
            // the tree that the elevated helper will delete.
            WithStaging(stage => {
                string copy = Path.Combine(stage, Exe);
                byte[] expected;
                using (var source = File.OpenRead(executable))
                {
                    using (var output = new FileStream(copy, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        source.CopyTo(output);
                    source.Position = 0;
                    expected = Hash(source);
                }
                using (var locked = File.OpenRead(copy))
                {
                    if (!Hash(locked).SequenceEqual(expected)) throw new InvalidDataException();
                    RunElevated(copy, args);
                }
            });
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out int processId);

        internal void ExitDaemon()
        {
            using (var pipe = Connect(daemonPipe, 1500))
            {
                int pid;
                if (pipe == null || !GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid))
                    throw new IOException("无法确认用户后台进程。");
                using (var process = Process.GetProcessById(pid))
                {
                    Exchange(pipe, "exit");
                    if (!process.WaitForExit(30000)) throw new TimeoutException("后台正在退出，请稍后重试卸载。");
                }
            }
        }

        public Task UninstallRemoteComponentAsync()
        {
            return Task.Run(() => {
                RemoteStatus status = InstalledStatus();
                if (status.ServiceMode == "windows_service" && !Isolated)
                {
                    ManageService("--uninstall --purge-runtime");
                    return;
                }
                if (status.ServiceMode != "user_daemon") throw new InvalidOperationException("未找到远控组件。");
                if (status.Reachable)
                {
                    if (!Isolated)
                        using (var pipe = Connect(daemonPipe, 1500)) Exchange(pipe, "set_autostart", false);
                    ExitDaemon();
                }
                if (Isolated) { RemoveRuntime(); return; }

                // A connect timeout alone does not prove that a busy daemon has
                // exited. Take the same instance lock M3 owns before deleting files.
                var settings = new RuntimeSettings(false, root, home, RuntimeSettings.CurrentSid, "node.exe", daemonPipe);
                using (var mutex = new Mutex(false, settings.MutexName))
                {
                    try { if (!mutex.WaitOne(0)) throw new IOException("后台仍在运行，请刷新后重试。"); }
                    catch (AbandonedMutexException) { }
                    try
                    {
                        if (!status.Reachable)
                            using (var key = Registry.CurrentUser.OpenSubKey(RunKey, true))
                                if (key != null) key.DeleteValue(DaemonValue, false);
                        RemoveRuntime();
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            });
        }

        void RemoveRuntime()
        {
            // Preserve the shared client root, profile, identity and pairings.
            // A manually launched daemon can have an unrelated custom state dir.
            if (!Isolated && !File.Exists(DaemonExe)) return;
            RejectLink(root);
            if (Directory.Exists(Runtime))
            {
                RejectLink(Runtime);
                Directory.Delete(Runtime, true);
            }
            File.Delete(RuntimeSettings.SettingsFile(root));
        }
    }
}
