using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHubConnect
{
    // A click applies only the versions shown to the user. Never infer permission
    // to enable Remote or to install a previously absent component.
    internal sealed class OtaPlan
    {
        public bool InstallClient { get; private set; }
        public bool InstallEngine { get; private set; }
        public int Count { get { return (InstallClient ? 1 : 0) + (InstallEngine ? 1 : 0); } }
        public string ClientLine { get; private set; }
        public string EngineLine { get; private set; }
        public string Hint { get; private set; }
        public bool NeedsAttention { get; private set; }
        private int started;

        internal static OtaPlan Create(OtaInfo info, RemoteStatus status)
        {
            var plan = new OtaPlan();
            var local = status ?? new RemoteStatus();
            bool waiting = local.DisplayState == "waiting_for_idle";
            bool busy = waiting || local.DisplayState == "updating";
            bool candidate = info.Checked && info.HasUpdate;
            plan.InstallClient = candidate && !busy;
            plan.ClientLine = "客户端    v" + HubCore.ClientVersion;
            if (!info.Checked)
            {
                plan.ClientLine += "    " + (String.IsNullOrEmpty(info.Error) ? "未能检查" : info.Error);
                plan.NeedsAttention = true;
            }
            else if (candidate)
                plan.ClientLine += info.RemoteVersion == HubCore.ClientVersion ? "    可修复当前版本" : "  →  v" + info.RemoteVersion;
            else plan.ClientLine += "    已是最新";

            plan.EngineLine = "远控引擎    ";
            if (status == null || (!local.Installed && local.State == "error"))
            {
                plan.EngineLine += "未能读取本机状态";
                plan.NeedsAttention = true;
            }
            else if (!local.Installed) plan.EngineLine += "未安装";
            else
            {
                string version = local.RemoteVersion;
                Version publishedClient;
                plan.EngineLine += String.IsNullOrEmpty(version) ? "本机版本未知" : "v" + version;
                if (String.IsNullOrEmpty(info.EngineVersion))
                {
                    plan.EngineLine += "    " + (String.IsNullOrEmpty(info.EngineError) ? "未能检查" : info.EngineError);
                    plan.NeedsAttention = true;
                }
                else if (String.IsNullOrEmpty(version))
                {
                    plan.EngineLine += "    请先启动远控并刷新";
                    plan.NeedsAttention = true;
                }
                else if (!local.HasEngineUpdate(info.EngineVersion))
                    plan.EngineLine += version == info.EngineVersion ? "    已是最新" : "    无需更新";
                else if (local.NeedsGitSupervisor && (!info.Checked ||
                    !Version.TryParse(info.RemoteVersion, out publishedClient) ||
                    publishedClient < EvaHub.Remote.RuntimeSettings.GiteeSupervisorVersion))
                {
                    plan.EngineLine += "    发布源尚未提供所需的后台服务";
                    plan.NeedsAttention = true;
                }
                else
                {
                    if (version != info.EngineVersion) plan.EngineLine += "  →  v" + info.EngineVersion;
                    if (local.NeedsSupervisorUpgrade(info.EngineVersion)) plan.EngineLine += "    需升级后台服务";
                    string reason = !local.Reachable || local.DesiredState != "running" ? "请先启动远控"
                        : !local.RemoteEnabled ? "远控未授权"
                        : local.NeedsSupervisorUpgrade(info.EngineVersion) && (!local.CanUpdate || local.ActiveTasks != 0 || local.WorkerPid <= 0)
                            ? "请等待引擎空闲" : "";
                    if (reason != "")
                    {
                        plan.EngineLine += "    " + reason;
                        plan.NeedsAttention = true;
                    }
                    else plan.InstallEngine = !busy;
                }
            }
            plan.Hint = waiting ? "远控任务进行中，空闲后继续本次更新。"
                : busy ? "远控引擎正在更新，请等待完成。"
                : plan.Count == 2 ? "先更新引擎，通过健康检查后自动更新并重启客户端。"
                : plan.InstallClient ? "仅更新客户端，完成后自动重启。"
                : plan.InstallEngine ? "仅更新远控引擎，当前任务结束后切换版本。"
                : plan.NeedsAttention ? "请按提示处理后重新检查。" : "当前没有需要更新的项目。";
            return plan;
        }

        internal async Task ApplyAsync(Func<Task> engine, Func<Task> client)
        {
            if (Interlocked.Exchange(ref started, 1) != 0)
                throw new InvalidOperationException("本次更新已开始，请勿重复提交。");
            if (InstallEngine) await engine();
            if (InstallClient) await client();
        }
    }

    static partial class HubCore
    {
        private const string ClientDownload = "/download/EVA-Hub-Connect.exe";
        private const string ReleaseManifest = "/api/releases/manifest";
        private const int MaxPackage = 32 << 20;

        internal static void PrimeReleaseSource(string web, string certificate)
        {
            ThreadPool.QueueUserWorkItem(_ => {
                try { EvaHub.Remote.GitRelease.Prime(DeviceFile, web, certificate); }
                catch (Exception) { /* Optional. The next manual check will retry and show any error. */ }
            });
        }

        private static bool IsDigest(string value)
        {
            return value != null && Regex.IsMatch(value, @"\A[0-9a-fA-F]{64}\z");
        }

        private static string CertificatePin(DeviceConfig device)
        {
            string pin = device == null ? "" : (device.cert_sha256 ?? "").Trim().Replace(":", "");
            if (!IsDigest(pin)) throw new InvalidDataException("请先完成设备接入并确认 Hub 证书指纹。");
            return pin;
        }

        // Release downloads never inherit first-contact trust, redirect handling or
        // connections from the onboarding client. No device authorization is sent.
        private sealed class ReleaseSource
        {
            private readonly List<string> addresses = new List<string>();
            private readonly string pin;
            private readonly string config;
            internal EvaHub.Remote.GitRelease Git { get; private set; }
            internal string Description { get; private set; }
            private int selected;

            internal ReleaseSource(string configPath, string activeWeb)
            {
                config = configPath;
                DeviceConfig device;
                try { device = LoadDeviceConfig(configPath); }
                catch { throw new InvalidDataException("无法解析本机设备配置。"); }
                pin = CertificatePin(device);
                AddOrigin(activeWeb);
                AddOrigin(device.web);
                // Earlier enrollment clients only persisted the MCP endpoints.
                if (String.IsNullOrWhiteSpace(device.web) && device.endpoints != null)
                {
                    foreach (string endpoint in device.endpoints)
                    {
                        Uri uri;
                        if (Uri.TryCreate(endpoint, UriKind.Absolute, out uri) && uri.Scheme == Uri.UriSchemeHttps &&
                            uri.UserInfo == "" && uri.Query == "" && uri.Fragment == "")
                            AddOrigin(Origin(uri.Host, DefaultWebPort));
                    }
                }
                if (addresses.Count == 0) throw new InvalidDataException("请配置有效的 HTTPS Hub 地址。");
            }

            private void AddOrigin(string url)
            {
                Uri uri;
                if (addresses.Count >= 8 || !Uri.TryCreate(url, UriKind.Absolute, out uri) ||
                    uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo != "" ||
                    uri.Query != "" || uri.Fragment != "" || uri.Port < 1) return;
                string origin = uri.AbsoluteUri.TrimEnd('/');
                if (!addresses.Contains(origin)) addresses.Add(origin);
            }

            private byte[] Get(string path, int limit, int timeout)
            {
                for (;;)
                {
                    try { return Fetch(addresses[selected] + path, limit, timeout); }
                    catch (WebException ex)
                    {
                        using (var response = ex.Response as HttpWebResponse)
                        {
                            if (response != null)
                            {
                                if (path == ReleaseManifest && response.StatusCode == HttpStatusCode.NotFound)
                                    throw new IOException("Hub 不提供统一版本清单，请检查服务端版本。");
                                throw new IOException("Hub 请求失败，HTTP " + (int)response.StatusCode);
                            }
                            // Never bypass a rejected certificate, redirect or malformed release.
                            if (ex.Status != WebExceptionStatus.ConnectFailure && ex.Status != WebExceptionStatus.Timeout &&
                                ex.Status != WebExceptionStatus.NameResolutionFailure)
                                throw new IOException("无法连接 Hub，请检查网络和证书指纹。");
                            if (++selected >= addresses.Count) throw new IOException("无法连接已配置的 Hub。");
                        }
                    }
                }
            }

            private byte[] Fetch(string url, int limit, int timeout)
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Proxy = null;
                request.AllowAutoRedirect = request.KeepAlive = false;
                request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
                request.Timeout = request.ReadWriteTimeout = timeout;
                request.ConnectionGroupName = Guid.NewGuid().ToString("N");
                request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                    cert != null && String.Equals(Sha256BytesUpper(cert.GetRawCertData()), pin, StringComparison.OrdinalIgnoreCase);
                try
                {
                    using (var response = (HttpWebResponse)request.GetResponse())
                    using (var input = response.GetResponseStream())
                    using (var result = new MemoryStream())
                    {
                        if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > limit)
                            throw new InvalidDataException("Hub 响应状态或内容大小无效。");
                        byte[] buffer = new byte[32768];
                        int n;
                        while ((n = input.Read(buffer, 0, buffer.Length)) != 0)
                        {
                            if (result.Length + n > limit) throw new InvalidDataException("下载内容超出大小限制。");
                            result.Write(buffer, 0, n);
                        }
                        return result.ToArray();
                    }
                }
                finally { request.ServicePoint.CloseConnectionGroup(request.ConnectionGroupName); }
            }

            internal Map Manifest(string kind)
            {
                Map direct;
                Git = EvaHub.Remote.GitRelease.Resolve(config, addresses, pin, true, kind, out direct);
                if (direct != null)
                {
                    Description = Git == null ? "Git 直连不可用，已通过 Hub 刷新" : Git.Description;
                    return direct;
                }
                Description = "当前 Hub 仅支持后台缓存";
                byte[] json = Get(ReleaseManifest, 1 << 20, 8000);
                Map manifest;
                try { manifest = JsonUtil.NewSerializer().DeserializeObject(new UTF8Encoding(false, true).GetString(json)) as Map; }
                catch { throw new InvalidDataException("无法解析 Hub 版本清单。"); }
                if (manifest == null || Number(manifest, "schema_version") != 2)
                    throw new InvalidDataException("Hub 版本清单格式无效。");
                object disabled;
                if (manifest.TryGetValue("updates_disabled", out disabled) && true.Equals(disabled))
                    throw new InvalidDataException("Hub 未启用更新，请在后台「客户端下载」查看发布源设置。");
                return manifest;
            }

            private long GetToFile(string path, string destPath, long limit, int timeout)
            {
                for (;;)
                {
                    try { return FetchToFile(addresses[selected] + path, destPath, limit, timeout); }
                    catch (WebException ex)
                    {
                        using (var response = ex.Response as HttpWebResponse)
                        {
                            if (response != null)
                                throw new IOException("Hub 请求失败，HTTP " + (int)response.StatusCode);
                            if (ex.Status != WebExceptionStatus.ConnectFailure && ex.Status != WebExceptionStatus.Timeout &&
                                ex.Status != WebExceptionStatus.NameResolutionFailure)
                                throw new IOException("无法连接 Hub，请检查网络和证书指纹。");
                            if (++selected >= addresses.Count) throw new IOException("无法连接已配置的 Hub。");
                        }
                    }
                }
            }

            private long FetchToFile(string url, string destPath, long limit, int timeout)
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Proxy = null;
                request.AllowAutoRedirect = request.KeepAlive = false;
                request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
                request.Timeout = request.ReadWriteTimeout = timeout;
                request.ConnectionGroupName = Guid.NewGuid().ToString("N");
                request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                    cert != null && String.Equals(Sha256BytesUpper(cert.GetRawCertData()), pin, StringComparison.OrdinalIgnoreCase);
                try
                {
                    using (var response = (HttpWebResponse)request.GetResponse())
                    using (var input = response.GetResponseStream())
                    using (var output = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > limit)
                            throw new InvalidDataException("Hub 响应状态或内容大小无效。");
                        byte[] buffer = new byte[65536];
                        long total = 0;
                        int n;
                        while ((n = input.Read(buffer, 0, buffer.Length)) != 0)
                        {
                            total += n;
                            if (total > limit) throw new InvalidDataException("下载内容超出大小限制。");
                            output.Write(buffer, 0, n);
                        }
                        output.Flush(true);
                        return total;
                    }
                }
                catch
                {
                    try { if (File.Exists(destPath)) File.Delete(destPath); } catch { }
                    throw;
                }
                finally { request.ServicePoint.CloseConnectionGroup(request.ConnectionGroupName); }
            }

            internal byte[] Download(OtaInfo info)
            {
                if (info.RemoteSize <= 0 || info.RemoteSize > MaxPackage || !IsDigest(info.RemoteSha256))
                    throw new InvalidDataException("缺少有效的更新包大小或 SHA-256。");
                var direct = info.Release ?? Git;
                return direct != null ? direct.Download(info.DownloadPath, info.RemoteSize) :
                    Get(info.DownloadPath, (int)info.RemoteSize, 60000);
            }

            internal long DownloadRuntime(string path, string destPath, long expectedSize)
            {
                if (expectedSize <= 0 || expectedSize > EvaHub.Remote.NodeRuntime.MaxArchive)
                    throw new InvalidDataException("运行环境包大小无效。");
                return Git != null ? Git.DownloadRuntime(path, destPath, expectedSize) :
                    GetToFile(path, destPath, expectedSize, 180000);
            }
        }

        private static string Field(Map map, string key)
        {
            object value;
            return map.TryGetValue(key, out value) ? value as string ?? "" : "";
        }

        private static long Number(Map map, string key)
        {
            object value;
            return map.TryGetValue(key, out value) && (value is int || value is long) ? Convert.ToInt64(value) : -1;
        }

        private static Version ReleaseVersion(string text)
        {
            Version version;
            if (String.IsNullOrEmpty(text) || text.Length > 64 ||
                !Regex.IsMatch(text, @"\A[0-9]+(?:\.[0-9]+){1,3}(?:-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)?\z") ||
                !Version.TryParse(text.Split('-')[0], out version))
                throw new InvalidDataException("更新版本号无效。");
            return version;
        }

        private static OtaInfo Component(Map manifest, bool remote)
        {
            object entry, available;
            string key = remote ? "remote" : "client";
            Map item = manifest.TryGetValue(key, out entry) ? entry as Map : null;
            if (item == null || !item.TryGetValue("available", out available) || !true.Equals(available))
                throw new InvalidDataException(remote ? "Hub 暂无可用的远控安装包。" : "Hub 暂无可用的客户端安装包。");
            string name = Field(item, "artifact_name"), path = Field(item, "download_path");
            if (remote)
            {
                if (!Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip\z") || path != "/download/remote/" + name)
                    throw new InvalidDataException("远控安装包路径无效。");
            }
            else
            {
                if (path != ClientDownload || name != "EVA-Hub-Connect.exe")
                    throw new InvalidDataException("客户端安装包路径无效。");
            }
            var info = new OtaInfo {
                RemoteVersion = Field(item, "version"),
                RemoteSize = Number(item, "size_bytes"),
                RemoteSha256 = Field(item, "sha256").ToUpperInvariant(),
                DownloadPath = path, Changelog = Field(item, "changelog")
            };
            ReleaseVersion(info.RemoteVersion);
            string minimum = Field(item, "min_client_version");
            if (minimum != "" && ReleaseVersion(minimum) > new Version(ClientVersion))
                throw new InvalidDataException("请先将客户端升级至 v" + minimum + " 或更高版本。");
            if (info.RemoteSize <= 0 || info.RemoteSize > MaxPackage || !IsDigest(info.RemoteSha256))
                throw new InvalidDataException("清单中的更新包大小或 SHA-256 无效。");
            return info;
        }

        public static OtaInfo CheckForUpdate(string activeWeb)
        {
            return CheckForUpdate(activeWeb, DeviceFile, InstalledExePath);
        }

        internal static OtaInfo CheckForUpdate(string activeWeb, string configPath, string installedPath)
        {
            var result = new OtaInfo();
            try
            {
                var source = new ReleaseSource(configPath, activeWeb);
                Map manifest = source.Manifest("check");
                try
                {
                    result = Component(manifest, false);
                    result.Release = source.Git;
                    result.ReleaseNote = source.Description;
                    result.LocalSha256 = ComputeFileSha256Upper(Process.GetCurrentProcess().MainModule.FileName);
                    string installed = ComputeFileSha256Upper(installedPath);
                    result.HasUpdate = ReleaseVersion(result.RemoteVersion) >= new Version(ClientVersion) &&
                        (result.LocalSha256 != result.RemoteSha256 || (installed != "" && installed != result.RemoteSha256));
                    result.Checked = true;
                }
                catch (Exception ex) { result.Error = ex.Message; }
                try
                {
                    var engine = Component(manifest, true);
                    result.EngineVersion = engine.RemoteVersion;
                    result.EngineChangelog = engine.Changelog;
                }
                catch (InvalidDataException ex) { result.EngineError = ex.Message; }
            }
            catch (Exception ex) { result.EngineError = result.Error = ex.Message; }
            return result;
        }

        private static void VerifyPackage(byte[] data, OtaInfo info)
        {
            if (data == null || data.Length == 0 || data.Length > MaxPackage || data.LongLength != info.RemoteSize)
                throw new InvalidDataException("下载包大小不匹配。");
            if (!String.Equals(Sha256BytesUpper(data), info.RemoteSha256, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("下载包 SHA-256 校验失败。");
        }

        internal static byte[] DownloadRemoteBundle(string configPath, out string version)
        {
            var source = new ReleaseSource(configPath, null);
            Map manifest = source.Manifest("remote");
            var info = Component(manifest, true);
            byte[] data = source.Download(info);
            VerifyPackage(data, info);
            version = info.RemoteVersion;
            return data;
        }

        internal static void DownloadNodeRuntimeToFile(string configPath, string destPath, out string version, out string sha256)
        {
            var source = new ReleaseSource(configPath, null);
            Map manifest = source.Manifest("runtime");
            object entry, available;
            Map item = manifest.TryGetValue("runtime", out entry) ? entry as Map : null;
            if (item == null || !item.TryGetValue("available", out available) || !true.Equals(available))
                throw new InvalidDataException("本机未检测到 Node.js 20+，且 Hub 服务端暂未发布内置 Node.js 运行包。");
            string name = Field(item, "artifact_name"), path = Field(item, "download_path");
            if (!Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip\z") || path != "/download/runtime/" + name)
                throw new InvalidDataException("服务端运行环境包路径无效。");
            version = Field(item, "version");
            ReleaseVersion(version.TrimStart('v', 'V'));
            long expectedSize = Number(item, "size_bytes");
            sha256 = Field(item, "sha256").ToUpperInvariant();
            if (expectedSize <= 0 || expectedSize > EvaHub.Remote.NodeRuntime.MaxArchive || !IsDigest(sha256))
                throw new InvalidDataException("服务端运行环境包大小或 SHA-256 无效。");
            long written = source.DownloadRuntime(path, destPath, expectedSize);
            if (written != expectedSize)
                throw new InvalidDataException("运行环境包下载大小不匹配。");
            string actualSha = EvaHub.Remote.NodeRuntime.FileSha256Upper(destPath);
            if (!String.Equals(actualSha, sha256, StringComparison.OrdinalIgnoreCase))
            {
                try { File.Delete(destPath); } catch { }
                throw new InvalidDataException("运行环境包 SHA-256 校验失败。");
            }
        }

        public static string PerformOtaUpdate(string activeWeb, OtaInfo info, Action<string> log)
        {
            return PerformOtaUpdate(activeWeb, info, log, null);
        }

        internal static string PerformOtaUpdate(string activeWeb, OtaInfo info, Action<string> log, string restartArg)
        {
            if (info == null || info.DownloadPath != ClientDownload || !info.Checked || !info.HasUpdate)
                throw new InvalidOperationException("请重新检查客户端更新。");
            if (log != null) log("正在下载客户端 v" + info.RemoteVersion + "…");
            byte[] data = new ReleaseSource(DeviceFile, activeWeb).Download(info);
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            if (log != null) log("正在校验更新包、备份旧版并执行自检…");
            InstallClientUpdate(data, info, exe, InstalledExePath, restartArg, null);
            return exe;
        }

        // This entry point runs before the tray singleton, network discovery, or
        // registration. A new installation has no device profile yet.
        internal static int HealthCheck(string home = null)
        {
            try
            {
                var assembly = Assembly.GetExecutingAssembly();
                if (AssemblyName.GetAssemblyName(assembly.Location).FullName != assembly.FullName ||
                    assembly.GetName().Version.ToString(3) != ClientVersion || assembly.EntryPoint == null ||
                    assembly.GetTypes().Length == 0) return 1;
                foreach (string type in new[] { "TrayApp", "MainForm", "ChatSyncEngine", "RemoteStatus", "RemoteServiceClient" })
                    assembly.GetType("EvaHubConnect." + type, true);
                var serializer = JsonUtil.NewSerializer();
                var probe = serializer.Deserialize<Map>(serializer.Serialize(new { version = ClientVersion }));
                if (Field(probe, "version") != ClientVersion || !IsDigest(ComputeFileSha256Upper(assembly.Location))) return 1;
                string config = home == null ? DeviceFile : Path.Combine(Path.GetFullPath(home), ".eva-hub", "device.json");
                if (File.Exists(config))
                {
                    var device = LoadDeviceConfig(config);
                    if (device == null || ConfiguredHosts(device).Count == 0) return 1;
                    if (!String.IsNullOrEmpty(device.cert_sha256)) CertificatePin(device);
                }
                return 0;
            }
            catch { return 1; }
        }

        private const string ReadyPrefix = @"Local\EVA.Hub.UpdateReady.";

        // The previous process still owns the tray mutex. Exercise the new UI
        // before signalling readiness, then let TrayApp wait for its predecessor.
        internal static bool SignalUpdateReady(string[] args)
        {
            int index = Array.IndexOf(args, "--update-ready");
            if (index < 0) return true;
            Guid nonce;
            if (index + 1 >= args.Length || !Guid.TryParseExact(args[index + 1], "N", out nonce)) return false;
            try
            {
                using (var ready = EventWaitHandle.OpenExisting(ReadyPrefix + nonce.ToString("N")))
                {
                    using (var window = new MainForm(0, true)) window.CreateControl();
                    return ready.Set();
                }
            }
            catch { return false; }
        }

        private static void RunCandidate(string exe, string args, EventWaitHandle ready)
        {
            using (var child = Process.Start(new ProcessStartInfo(exe, args) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(exe)
            }))
            {
                if (child == null) throw new InvalidOperationException("无法启动新版本。");
                if (ready == null)
                {
                    if (child.WaitForExit(15000))
                    {
                        if (child.ExitCode == 0) return;
                        throw new InvalidOperationException("新版客户端自检失败，退出码 " + child.ExitCode + "。");
                    }
                }
                else
                {
                    var elapsed = Stopwatch.StartNew();
                    while (elapsed.ElapsedMilliseconds < 20000)
                    {
                        if (ready.WaitOne(100) && !child.WaitForExit(150)) return;
                        if (child.HasExited) throw new InvalidOperationException("新版本启动时意外退出。");
                    }
                }
                if (!child.HasExited) { child.Kill(); child.WaitForExit(3000); }
                throw new TimeoutException(ready == null ? "新版客户端自检超时。" : "新版本启动超时。");
            }
        }

        private static void RemoveTemp(string path)
        {
            try { File.Delete(path); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }

        private static void SwapClient(string target, byte[] data, List<string> replaced)
        {
            // Windows permits renaming an in-use image. A running bridge may
            // still hold the backup from a previous successful update.
            string backup = target + ".rollback.bak";
            string stale = target + ".old-" + Guid.NewGuid().ToString("N");
            string staged = Path.Combine(Path.GetDirectoryName(target), ".eva-" + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                using (var file = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    file.Write(data, 0, data.Length);
                    file.Flush(true);
                }
                if (File.Exists(backup)) File.Move(backup, stale);
                try { File.Move(target, backup); }
                catch
                {
                    if (File.Exists(stale)) File.Move(stale, backup);
                    throw;
                }
                replaced.Add(target);
                RemoveTemp(stale);
                File.Move(staged, target);
            }
            finally { RemoveTemp(staged); }
        }

        private static bool RestoreClient(string target)
        {
            string failed = target + ".old-" + Guid.NewGuid().ToString("N");
            try
            {
                for (int attempt = 0; attempt < 20; attempt++)
                {
                    try
                    {
                        if (File.Exists(target)) File.Move(target, failed);
                        File.Move(target + ".rollback.bak", target);
                        return true;
                    }
                    catch (IOException) { Thread.Sleep(100); }
                    catch (UnauthorizedAccessException) { Thread.Sleep(100); }
                }
                return false;
            }
            finally { RemoveTemp(failed); }
        }

        // Portable and installed bridge copies form one transaction. A null
        // restart argument is the noninteractive --update mode.
        internal static void InstallClientUpdate(byte[] data, OtaInfo info, string currentExe,
            string installedExe, string restartArg, string testHome)
        {
            VerifyPackage(data, info);
            if (data.Length < 2 || data[0] != 'M' || data[1] != 'Z' ||
                ReleaseVersion(info.RemoteVersion) < new Version(ClientVersion))
                throw new InvalidDataException("客户端文件格式无效或版本过旧。");
            currentExe = Path.GetFullPath(currentExe);
            if (installedExe != null) installedExe = Path.GetFullPath(installedExe);
            string identity = Sha256HexLower((installedExe ?? currentExe).ToUpperInvariant());
            using (var update = new Mutex(false, @"Local\EVA.Hub.ClientUpdate." + identity))
            {
                try
                {
                    if (!update.WaitOne(0)) throw new InvalidOperationException("另一客户端正在执行更新。");
                }
                catch (AbandonedMutexException) { }
                var replaced = new List<string>();
                try
                {
                    SwapClient(currentExe, data, replaced);
                    if (!String.Equals(installedExe, currentExe, StringComparison.OrdinalIgnoreCase) && File.Exists(installedExe))
                        SwapClient(installedExe, data, replaced);
                    string check = "--health-check";
                    if (testHome != null) check += " --user-home \"" + Path.Combine(Path.GetFullPath(testHome), ".") + "\"";
                    // Hold the current image read-only from the disk digest through
                    // the GUI handoff, including the bridge copy's health check.
                    using (var current = File.OpenRead(currentExe))
                    {
                        foreach (string target in replaced)
                        {
                            using (var locked = File.OpenRead(target))
                            {
                                if (!String.Equals(ComputeFileSha256Upper(target), info.RemoteSha256, StringComparison.OrdinalIgnoreCase))
                                    throw new InvalidDataException("写入后的客户端 SHA-256 校验失败。");
                                RunCandidate(target, check, null);
                            }
                        }
                        if (restartArg == null) return;
                        string nonce = Guid.NewGuid().ToString("N");
                        using (var ready = new EventWaitHandle(false, EventResetMode.ManualReset, ReadyPrefix + nonce))
                        {
                            string args = restartArg + " --after-update " + Process.GetCurrentProcess().Id + " --update-ready " + nonce;
                            RunCandidate(currentExe, args.Trim(), ready);
                        }
                    }
                }
                catch (Exception ex)
                {
                    if (replaced.Count == 0) throw;
                    bool restored = true;
                    replaced.Reverse();
                    foreach (var target in replaced) restored &= RestoreClient(target);
                    throw new InvalidOperationException(ex.Message + (restored ? " 已回滚至更新前版本。" :
                        " 自动恢复未完成，请从同目录的 .rollback.bak 还原。"), ex);
                }
                finally { update.ReleaseMutex(); }
            }
        }
    }
}
