using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Cache;
using System.Net.Security;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    // Shared by the tray and supervisor. Only the already-pinned Hub can choose
    // an origin and trust anchor. A Git release's own updates.json is never used.
    internal sealed class GitRelease
    {
        const int MaxJson = 1 << 20;
        const string Part = @"[A-Za-z0-9][A-Za-z0-9._-]{0,99}";
        const string Digest = @"\A[A-Fa-f0-9]{64}\z";
        const string Source = "/api/releases/source";
        const string Refresh = "/api/releases/manifest?refresh=1";
        readonly string hub, pin, repository, origin, api;
        readonly bool github, gitee;
        readonly Map profile;
        readonly Dictionary<string, Map> assets = new Dictionary<string, Map>(StringComparer.Ordinal);
        string tag;
        internal string Description { get { return (github ? "GitHub" : gitee ? "Gitee" : "Gitea") + " · " + tag; } }

        sealed class Offline : Exception { }
        static void Require(bool ok)
        {
            if (!ok) throw new InvalidDataException("发布源、签名或安装包校验失败，已停止更新。");
        }

        // Load only the assembly embedded in this executable. Never probe for a
        // similarly named DLL in Downloads, a user directory, or the service PATH.
        delegate bool VerifySignature(byte[] signature, int offset, byte[] key, int keyOffset,
                                      byte[] message, int messageOffset, int length);
        static readonly Lazy<VerifySignature> Verifier = new Lazy<VerifySignature>(() => {
            using (var input = typeof(GitRelease).Assembly.GetManifestResourceStream("BouncyCastle.Cryptography.dll"))
            using (var bytes = new MemoryStream())
            {
                Require(input != null);
                input.CopyTo(bytes);
                Type ed = Assembly.Load(bytes.ToArray()).GetType("Org.BouncyCastle.Math.EC.Rfc8032.Ed25519", true);
                return (VerifySignature)Delegate.CreateDelegate(typeof(VerifySignature), ed, "Verify");
            }
        });

        static bool PrivateIp(Uri uri)
        {
            IPAddress ip;
            if (!IPAddress.TryParse(uri.DnsSafeHost, out ip)) return false;
            if (IPAddress.IsLoopback(ip)) return true;
            var b = ip.GetAddressBytes();
            if (b.Length == 16) return (b[0] & 254) == 252;
            return b[0] == 10 || (b[0] == 192 && b[1] == 168) ||
                (b[0] == 172 && b[1] >= 16 && b[1] < 32) ||
                (b[0] == 100 && b[1] >= 64 && b[1] < 128);
        }

        internal GitRelease(string hub, string pin, Map settings)
        {
            this.hub = hub;
            this.pin = pin;
            profile = settings;
            foreach (var field in settings)
                Require(field.Value is string && (field.Key == "provider" || field.Key == "server" ||
                    field.Key == "repository" || field.Key == "releaseTag" || field.Key == "publicKey" ||
                    field.Key == "manifestSha256"));
            repository = settings.Text("repository");
            Require(Regex.IsMatch(repository, @"\A" + Part + "/" + Part + @"\z"));
            string server = settings.Text("server").TrimEnd('/');
            github = settings.Text("provider") == "github";
            gitee = settings.Text("provider") == "gitee";
            if (github)
            {
                Require(server == "" || server == "https://github.com");
                origin = "https://github.com";
            }
            else if (gitee)
            {
                Require(!settings.ContainsKey("server"));
                origin = "https://gitee.com";
            }
            else
            {
                Uri url = null;
                Require(settings.Text("provider") == "gitea" && server.Length <= 512 &&
                    Uri.TryCreate(server, UriKind.Absolute, out url) && url.UserInfo == "" &&
                    url.Host != "" && url.Query == "" && url.Fragment == "" && url.AbsolutePath == "/" &&
                    url.Port > 0 && (url.Scheme == "https" || (url.Scheme == "http" && PrivateIp(url))));
                origin = url.GetLeftPart(UriPartial.Authority);
            }
            api = (github ? "https://api.github.com" : origin + (gitee ? "/api/v5" : "/api/v1")) +
                "/repos/" + repository + "/releases";
            if (settings.ContainsKey("publicKey"))
                Require(!settings.ContainsKey("releaseTag") && !settings.ContainsKey("manifestSha256") &&
                        Convert.FromBase64String(settings.Text("publicKey")).Length == 32);
            else
                Require(ValidTag(settings.Text("releaseTag")) && Regex.IsMatch(settings.Text("manifestSha256"), Digest));
        }

        static bool ValidTag(string value)
        {
            return Regex.IsMatch(value, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z");
        }

        // Network failure is distinct from invalid signatures, TLS failures,
        // malformed metadata and redirects. Only the former allows a retry via Hub.
        static bool Transient(WebExceptionStatus status)
        {
            return status == WebExceptionStatus.ConnectFailure || status == WebExceptionStatus.NameResolutionFailure ||
                status == WebExceptionStatus.Timeout || status == WebExceptionStatus.ConnectionClosed ||
                status == WebExceptionStatus.ReceiveFailure || status == WebExceptionStatus.SendFailure;
        }

        internal static string AssetRedirect(string provider, string location)
        {
            Uri cdn;
            Require(Uri.TryCreate(location, UriKind.Absolute, out cdn) &&
                location.Length <= 8192 && cdn.Scheme == "https" && cdn.IsDefaultPort &&
                cdn.UserInfo == "" && cdn.Fragment == "" && !cdn.AbsolutePath.StartsWith("//", StringComparison.Ordinal));
            if (provider == "gitee")
                Require(cdn.Host == "foruda.gitee.com" && cdn.AbsolutePath.StartsWith("/attach_file/", StringComparison.Ordinal));
            else
                Require(provider == "github" && (cdn.Host == "release-assets.githubusercontent.com" ||
                    cdn.Host == "objects.githubusercontent.com" || cdn.Host == "github-releases.githubusercontent.com"));
            return cdn.AbsoluteUri;
        }

        static byte[] Read(string url, string pinned, int limit, int timeout, string assetProvider = null,
                           bool poll = false, Stream destination = null)
        {
            for (int hop = 0; ; hop++)
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.AllowAutoRedirect = request.KeepAlive = request.UseDefaultCredentials = false;
                request.Proxy = null;
                request.UserAgent = "EVA-Remote/" + RuntimeSettings.ClientVersion;
                request.Timeout = request.ReadWriteTimeout = timeout;
                request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
                request.ConnectionGroupName = Guid.NewGuid().ToString("N");
                if (assetProvider != null) request.Accept = "application/octet-stream";
                if (pinned == null)
                {
                    // The tray's global certificate callback is reserved for Hub onboarding.
                    request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                        cert != null && errors == SslPolicyErrors.None;
                }
                else
                {
                    Require(request.RequestUri.Scheme == "https");
                    request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                        cert != null && String.Equals(Json.Digest(cert.GetRawCertData()), pinned, StringComparison.OrdinalIgnoreCase);
                }
                try
                {
                    using (var response = (HttpWebResponse)request.GetResponse())
                    {
                        int code = (int)response.StatusCode;
                        if (assetProvider != null && hop == 0 &&
                            (code == 301 || code == 302 || code == 303 || code == 307 || code == 308))
                        {
                            url = AssetRedirect(assetProvider, response.Headers["Location"]);
                            continue;
                        }
                        if (poll && response.StatusCode == HttpStatusCode.Accepted) return null;
                        Require(response.StatusCode == HttpStatusCode.OK && response.ContentLength <= limit);
                        using (var input = response.GetResponseStream())
                        using (var buffer = destination == null ? new MemoryStream() : null)
                        {
                            var output = destination ?? buffer;
                            byte[] block = new byte[65536];
                            int count, total = 0;
                            while ((count = input.Read(block, 0, block.Length)) != 0)
                            {
                                total += count;
                                Require(total <= limit);
                                output.Write(block, 0, count);
                            }
                            Require(response.ContentLength < 0 || total == response.ContentLength);
                            return buffer == null ? null : buffer.ToArray();
                        }
                    }
                }
                catch (WebException ex)
                {
                    using (var response = ex.Response as HttpWebResponse)
                    {
                        int code = response == null ? 0 : (int)response.StatusCode;
                        if (code == 404 && pinned != null && url.EndsWith(Source, StringComparison.Ordinal)) return null;
                        if (Transient(ex.Status) || code >= 500 || code == 429 || (pinned == null && (code == 404 || code == 403)))
                            throw new Offline();
                        throw new InvalidDataException("更新连接或证书校验失败，已停止更新。");
                    }
                }
                finally { request.ServicePoint.CloseConnectionGroup(request.ConnectionGroupName); }
            }
        }

        static Map Parse(byte[] bytes)
        {
            try { return Json.Parse(Json.Utf8.GetString(bytes)); }
            catch { throw new InvalidDataException("发布源返回了无效的数据。"); }
        }

        static Map RefreshHub(string address, string pin)
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed.TotalSeconds < 120)
            {
                var result = Read(address + Refresh, pin, MaxJson, 8000, poll: true);
                if (result != null)
                {
                    var data = Parse(result);
                    Require(data.Number("schema_version") == 2 && !data.Flag("updates_disabled"));
                    return data;
                }
                Thread.Sleep(1500);
            }
            throw new IOException("Hub 刷新超时，请稍后重试。");
        }

        static string ProfileCache(string configPath, string address, string pin)
        {
            string identity = Json.Digest(Json.Utf8.GetBytes(address + "\n" + pin.ToUpperInvariant()));
            return Path.Combine(Path.GetDirectoryName(Path.GetFullPath(configPath)), "updates-" + identity + ".json");
        }

        // Enrollment can prime a single public profile without contacting Git
        // or querying any version. Only an explicit check calls Index().
        internal static void Prime(string path, string web, string pin)
        {
            Uri uri;
            if (!Uri.TryCreate(web, UriKind.Absolute, out uri) || uri.Scheme != "https" ||
                uri.UserInfo != "" || uri.Query != "" || uri.Fragment != "" || String.IsNullOrEmpty(pin)) return;
            pin = pin.Replace(":", "").Trim();
            string address = uri.AbsoluteUri.TrimEnd('/');
            if (File.Exists(ProfileCache(path, address, pin))) return;
            FromHub(path, new[] { address }, pin, true);
        }

        static GitRelease FromHub(string path, IList<string> addresses, string pin, bool trayCheck)
        {
            Require(!String.IsNullOrEmpty(pin) && Regex.IsMatch(pin, Digest));
            foreach (string address in addresses)
            {
                byte[] bytes;
                try { bytes = Read(address + Source, pin, 8192, 4000); }
                catch (Offline) { continue; }
                if (bytes == null)
                {
                    if (trayCheck)
                    {
                        try { File.Delete(ProfileCache(path, address, pin)); }
                        catch (IOException) { }
                        catch (UnauthorizedAccessException) { }
                    }
                    return null; // Pre-direct Hub, preserve its existing read-only flow.
                }
                Map settings = Parse(bytes);
                bool disabled = settings.Text("provider") == "disabled";
                if (disabled) Require(settings.Count == 1);
                var release = disabled ? null : new GitRelease(address, pin, settings);
                if (trayCheck)
                {
                    // Cache public settings only. The service never writes a file
                    // to a user-writable directory on behalf of a client.
                    try { Json.Write(ProfileCache(path, address, pin), settings, true, true); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
                if (disabled) throw new InvalidDataException("Hub 未启用更新，请在后台「客户端下载」查看发布源设置。");
                return release;
            }
            // A user-writable profile may only be used by the same user's tray.
            // Neither the supervisor nor a bundle that may be elevated via UAC
            // can read it, even if its recorded Hub and certificate match.
            if (!trayCheck) throw new Offline();
            foreach (string address in addresses)
            {
                string file = ProfileCache(path, address, pin);
                if (!File.Exists(file) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0 ||
                    new FileInfo(file).Length > 8192) continue;
                Map settings = Json.Read(file);
                if (settings.Text("provider") == "disabled") throw new InvalidDataException("Hub 未启用更新。");
                return new GitRelease(address, pin, settings);
            }
            throw new Offline();
        }

        internal static GitRelease Resolve(string path, IList<string> addresses, string pin, bool tray,
                                            string kind, out Map manifest)
        {
            manifest = null;
            try
            {
                GitRelease source = FromHub(path, addresses, pin, tray && kind == "check");
                if (source == null) return null;
                try
                {
                    manifest = source.Index(kind);
                    return source;
                }
                catch (Offline)
                {
                    manifest = RefreshHub(source.hub, pin);
                    return null;
                }
            }
            catch (Offline) { throw new IOException("发布源和 Hub 刷新均不可用，请稍后再试。"); }
            catch (FormatException) { throw new InvalidDataException("请核对后台发布源的验签配置。"); }
        }

        internal void ReadRelease(Func<string, byte[]> fetch)
        {
            string expected = profile.Text("releaseTag");
            var release = Parse(fetch(api + (expected == "" ? "/latest" : "/tags/" + expected)));
            tag = release.Text("tag_name");
            Require(((gitee && !release.ContainsKey("draft")) || false.Equals(release.Get("draft"))) &&
                false.Equals(release.Get("prerelease")) &&
                ValidTag(tag) && (expected == "" || tag == expected));
            object[] files = release.Items("assets");
            if (gitee)
            {
                // The release's assets include generated source archives and lack sizes.
                // Only the attachment API supplies exact file lengths and download IDs.
                long id = release.Number("id");
                Require(id > 0);
                byte[] rows = fetch(api + "/" + id + "/attach_files?per_page=100");
                try { files = Json.ParseArray(Json.Utf8.GetString(rows)); }
                catch { throw new InvalidDataException("Gitee 返回了无效的发布附件列表。"); }
            }
            Require(files.Length > 0 && files.Length <= 1024);
            foreach (object value in files)
            {
                var item = value as Map;
                string name = item.Text("name");
                Require(Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,199}\z") &&
                    item.Number("size") > 0 && !assets.ContainsKey(name));
                if (gitee)
                {
                    string prefix = origin + "/" + repository;
                    string link = item.Text("browser_download_url");
                    Require(item.Number("id") > 0 && link.StartsWith(origin + "/", StringComparison.Ordinal) &&
                        link.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) &&
                        link.Substring(prefix.Length) == "/releases/download/" + tag + "/" + name);
                    item["gitee_url"] = prefix + "/attach_files/" + item.Number("id") + "/download/" + name;
                }
                assets.Add(name, item);
            }
        }

        byte[] Asset(string name, int limit, Stream output = null)
        {
            Map item;
            if (!assets.TryGetValue(name, out item)) throw new Offline();
            long size = item.Number("size");
            Require(size <= limit && (!github || item.Number("id") > 0));
            string url = github ? api + "/assets/" + item.Number("id") : gitee ? item.Text("gitee_url") :
                origin + "/" + repository + "/releases/download/" + tag + "/" + name;
            byte[] bytes = Read(url, null, (int)size, limit > MaxJson ? 60000 : 10000,
                github || gitee ? profile.Text("provider") : null, destination: output);
            Require((bytes == null ? output.Position : bytes.Length) == size);
            return bytes;
        }

        Map Index(string kind)
        {
            ReadRelease(url => Read(url, null, MaxJson, 8000));
            byte[] bytes = Asset("clients.json", 8192);
            if (profile.ContainsKey("publicKey"))
            {
                Require(assets.ContainsKey("clients.json.sig"));
                var sig = Asset("clients.json.sig", 64);
                var key = Convert.FromBase64String(profile.Text("publicKey"));
                Require(sig.Length == 64 && Verifier.Value(sig, 0, key, 0, bytes, 0, bytes.Length));
            }
            else Require(String.Equals(Json.Digest(bytes), profile.Text("manifestSha256"), StringComparison.OrdinalIgnoreCase));
            var data = Parse(bytes);
            Require(data.Number("schemaVersion") == 1 && data.Text("provider") == profile.Text("provider") &&
                data.Text("repository") == repository && data.Text("tag") == tag);
            var windows = data.Get("windows") as Map;
            var files = windows.Get("files") as Map;
            Require(files != null && Regex.IsMatch(windows.Text("sha256"), Digest));
            var result = new Map { { "schema_version", 2 } };
            // The flat attachments must be byte-for-byte copies of the signed
            // kit's component manifests. The large Windows ZIP is not needed.
            foreach (var component in kind == "check" ? new[] { "client", "remote" } : new[] { kind })
            {
                string name = component + "_manifest.json";
                string relative = (component == "client" ? "" : component + "/") + name;
                string hash = files.Text(relative);
                Require(Regex.IsMatch(hash, Digest));
                var payload = Asset(name, MaxJson);
                Require(String.Equals(Json.Digest(payload), hash, StringComparison.OrdinalIgnoreCase));
                var entry = Parse(payload);
                if (component == "client")
                {
                    entry["artifact_name"] = "EVA-Hub-Connect.exe";
                    entry["size_bytes"] = entry.Number("exe_size");
                    entry["sha256"] = entry.Text("exe_sha256");
                }
                string artifact = entry.Text("artifact_name");
                string expected = component == "client" ? "EVA-Hub-Connect.exe" :
                    component == "remote" ? "eva-remote-bundle.zip" : "node-win-x64.zip";
                Require(artifact == expected && Regex.IsMatch(entry.Text("sha256"), Digest) &&
                    entry.Number("size_bytes") > 0 && entry.Number("size_bytes") <=
                    (component == "runtime" ? NodeRuntime.MaxArchive : VersionStore.MaxBundle));
                if (!assets.ContainsKey(artifact)) throw new Offline();
                Require(assets[artifact].Number("size") == entry.Number("size_bytes"));
                entry["available"] = true;
                result[component] = entry;
            }
            return result;
        }

        internal byte[] Download(string path, long size)
        {
            Require(size > 0 && size <= VersionStore.MaxBundle);
            try
            {
                try { return Asset(Path.GetFileName(path), (int)size); }
                catch (Offline)
                {
                    // The caller still enforces the size and digest from the
                    // previously authenticated Git manifest on these same bytes.
                    RefreshHub(hub, pin);
                    return Http.Request(hub + path, pin, null, null, (int)size, 60000);
                }
            }
            catch (Offline) { throw new IOException("安装包暂时无法下载。"); }
        }

        internal long DownloadRuntime(string path, string destination, long size)
        {
            Require(path == "/download/runtime/node-win-x64.zip" && size > 0 && size <= NodeRuntime.MaxArchive);
            bool created = false;
            try
            {
                using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    created = true;
                    Asset(NodeRuntime.DefaultArtifact, (int)size, output);
                    return output.Length;
                }
            }
            catch (Offline)
            {
                if (created) File.Delete(destination);
                try
                {
                    RefreshHub(hub, pin);
                    return Http.DownloadToFile(hub + path, pin, destination, size, 180000);
                }
                catch (Offline) { throw new IOException("运行环境包暂时无法下载。"); }
            }
            catch
            {
                if (created) File.Delete(destination);
                throw;
            }
        }
    }
}
