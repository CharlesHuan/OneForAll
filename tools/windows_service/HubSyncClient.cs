using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Security;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal sealed class AuthorizationDenied : Exception { }

    internal static class Http
    {
        internal static byte[] Request(string url, string pin, string token, object body, int limit, int timeout)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Proxy = null;
            request.Timeout = request.ReadWriteTimeout = timeout;
            request.UserAgent = "EvaHubRemoteService/" + RuntimeSettings.ClientVersion;
            if (String.Equals(request.RequestUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                    String.IsNullOrEmpty(pin) ? errors == SslPolicyErrors.None :
                    cert != null && String.Equals(pin, Json.Digest(cert.GetRawCertData()), StringComparison.OrdinalIgnoreCase);
            }
            else if (!String.IsNullOrEmpty(pin))
            {
                throw new InvalidOperationException();
            }
            if (!String.IsNullOrEmpty(token)) request.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
            try
            {
                if (body != null)
                {
                    byte[] bytes = Json.Utf8.GetBytes(Json.Encode(body));
                    request.Method = "POST";
                    request.ContentType = "application/json";
                    request.ContentLength = bytes.Length;
                    using (Stream output = request.GetRequestStream()) output.Write(bytes, 0, bytes.Length);
                }
                using (var response = (HttpWebResponse)request.GetResponse())
                using (Stream input = response.GetResponseStream())
                using (var output = new MemoryStream())
                {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > limit)
                        throw new InvalidDataException();
                    var buffer = new byte[16384];
                    int count;
                    while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        if (count + output.Length > limit) throw new InvalidDataException();
                        output.Write(buffer, 0, count);
                    }
                    return output.ToArray();
                }
            }
            catch (WebException ex)
            {
                using (var response = ex.Response as HttpWebResponse)
                {
                    if (response != null && (response.StatusCode == HttpStatusCode.Forbidden ||
                        response.StatusCode == HttpStatusCode.Unauthorized)) throw new AuthorizationDenied();
                }
                throw;
            }
        }

        internal static long DownloadToFile(string url, string pin, string destPath, long limit, int timeout)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            request.Proxy = null;
            request.Timeout = request.ReadWriteTimeout = timeout;
            request.UserAgent = "EvaHubRemoteService/" + RuntimeSettings.ClientVersion;
            if (String.Equals(request.RequestUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                request.ServerCertificateValidationCallback = (sender, cert, chain, errors) =>
                    String.IsNullOrEmpty(pin) ? errors == SslPolicyErrors.None :
                    cert != null && String.Equals(pin, Json.Digest(cert.GetRawCertData()), StringComparison.OrdinalIgnoreCase);
            }
            else if (!String.IsNullOrEmpty(pin))
            {
                throw new InvalidOperationException();
            }
            try
            {
                using (var response = (HttpWebResponse)request.GetResponse())
                using (Stream input = response.GetResponseStream())
                using (var output = new FileStream(destPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    if (response.StatusCode != HttpStatusCode.OK || response.ContentLength > limit)
                        throw new InvalidDataException();
                    var buffer = new byte[65536];
                    long total = 0;
                    int count;
                    while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        total += count;
                        if (total > limit) throw new InvalidDataException();
                        output.Write(buffer, 0, count);
                    }
                    output.Flush(true);
                    return total;
                }
            }
            catch (WebException ex)
            {
                using (var response = ex.Response as HttpWebResponse)
                {
                    if (response != null && (response.StatusCode == HttpStatusCode.Forbidden ||
                        response.StatusCode == HttpStatusCode.Unauthorized)) throw new AuthorizationDenied();
                }
                throw;
            }
        }

        internal static Map Worker(Map endpoint, int pid, string version, string operation)
        {
            long port = endpoint.Number("port");
            string token = endpoint.Text("token");
            if (endpoint.Number("pid") != pid || endpoint.Text("version") != version ||
                port < 1 || port > 65535 || !Regex.IsMatch(token, @"\A[a-zA-Z0-9_-]{16,256}\z"))
                throw new InvalidDataException();
            var result = Json.Parse(Json.Utf8.GetString(Request("http://127.0.0.1:" + port + "/" + operation, "", token,
                operation == "status" ? null : new Map(), 256 * 1024, operation == "reload-config" ? 5000 : 1500)));
            if (operation == "status" && (result.Number("pid") != pid || result.Text("remote_version") != version ||
                !Regex.IsMatch(result.Text("state"), @"\A(offline|connecting|online|busy|degraded|disabled|error)\z") ||
                !(result.Get("can_update") is bool))) throw new InvalidDataException();
            return result;
        }

        // The legacy supervisor has no drain command. Only the unelevated, bound
        // client can read its private Worker endpoint. Never pass it to UAC.
        internal static void WithIdleWorker(string profile, int pid, string version, Action<string> migrate)
        {
            if (pid <= 0 || String.IsNullOrEmpty(version) ||
                (File.GetAttributes(profile) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException();
            foreach (var path in Directory.EnumerateFiles(profile, "remote-*.ipc.json"))
            {
                if (!Regex.IsMatch(Path.GetFileName(path), @"\Aremote-[0-9a-f]{32}\.ipc\.json\z")) continue;
                Map endpoint;
                try
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) continue;
                    endpoint = Json.Read(path);
                }
                // Interrupted workers can leave stale descriptors behind.
                catch (IOException) { continue; }
                catch (UnauthorizedAccessException) { continue; }
                catch (InvalidDataException) { continue; }
                catch (ArgumentException) { continue; }
                catch (InvalidOperationException) { continue; }
                if (endpoint.Number("pid") != pid || endpoint.Text("version") != version) continue;
                var status = Worker(endpoint, pid, version, "status");
                if (!status.Flag("can_update") || status.Number("active_tasks") != 0 || status.Text("update_state") != "idle")
                    throw new InvalidOperationException();

                // Approval may be cancelled or left unanswered. Bound the pause
                // and refuse stale elevation requests after the lease expires.
                var until = DateTime.UtcNow.AddSeconds(60);
                Action resume = () => {
                    lock (endpoint)
                    {
                        if (!File.Exists(path)) return;
                        try { Worker(endpoint, pid, version, "reload-config"); }
                        catch { } // The old worker may already be exiting.
                    }
                };
                using (var timeout = new System.Threading.Timer(_ => resume(), null, 65000, -1))
                {
                    try
                    {
                        var drained = Worker(endpoint, pid, version, "drain");
                        if (!drained.Flag("can_update") || drained.Number("active_tasks") != 0 ||
                            drained.Text("update_state") != "draining") throw new InvalidOperationException();
                        migrate(until.Ticks.ToString(CultureInfo.InvariantCulture));
                    }
                    finally { resume(); }
                }
                return;
            }
            throw new InvalidOperationException();
        }
    }

    // A snapshot of one device. Never send its bearer token to the Web/download listener.
    internal sealed class HubSyncClient
    {
        private readonly List<string> api = new List<string>();
        private readonly List<string> web = new List<string>();
        private readonly string token, pin;
        private readonly string configPath;
        internal HubSyncClient(string path)
        {
            configPath = path;
            var data = Json.Read(path);
            token = data.Text("token");
            pin = data.Text("cert_sha256").Trim().Replace(":", "");
            if (token == "" || (pin != "" && !Regex.IsMatch(pin, @"\A[0-9a-fA-F]{64}\z")))
                throw new InvalidDataException();
            foreach (var url in data.Items("hub_urls").OfType<string>()) Add(api, url);
            Add(api, data.Text("hub_url"));
            foreach (var url in data.Items("endpoints").OfType<string>()) Add(api, url);
            if (api.Count == 0) throw new InvalidDataException();
            Add(web, data.Text("web"));
            Add(web, data.Text("web_url"));
            if (web.Count == 0) web.AddRange(api);
        }
        private void Add(List<string> list, string address)
        {
            Uri uri;
            if (list.Count >= 8 || !Uri.TryCreate(address, UriKind.Absolute, out uri) ||
                (uri.Scheme != "https" && (uri.Scheme != "http" || !uri.IsLoopback || pin != "")) ||
                uri.UserInfo != "" || uri.Query != "" || uri.Fragment != "") return;
            string root = uri.AbsoluteUri.TrimEnd('/');
            if (root.EndsWith("/mcp", StringComparison.OrdinalIgnoreCase)) root = root.Substring(0, root.Length - 4);
            if (!list.Contains(root)) list.Add(root);
        }
        private Map Post(string path, Map body)
        {
            foreach (string address in api)
            {
                try
                {
                    var result = Json.Parse(Json.Utf8.GetString(Http.Request(address + path, pin, token, body, 8 << 20, 4000)));
                    if (result.Flag("ok")) return result;
                }
                catch (WebException) { }
            }
            throw new IOException();
        }
        internal Map FetchConfig()
        {
            Map data = Post("/api/remote/config", new Map());
            if (!(data.Get("remote_enabled") is bool)) throw new InvalidDataException();
            data.Remove("ok");
            return data;
        }
        internal void Heartbeat(Map payload) { Post("/api/remote/heartbeat", payload); }
        private Map ResolveUpdate(string component, out string origin)
        {
            origin = null;
            Map manifest;
            var source = GitRelease.Resolve(configPath, web, pin, false, component, out manifest);
            if (manifest == null) return null;
            var item = manifest.Get(component) as Map;
            if (item == null) throw new InvalidDataException();
            if (source != null) item["_source"] = source;
            origin = web[0];
            return item;
        }
        internal Map Manifest(out string origin)
        {
            var update = ResolveUpdate("remote", out origin);
            if (update != null) return update;
            foreach (string address in web)
            {
                try
                {
                    var data = Json.Parse(Json.Utf8.GetString(Http.Request(address + "/api/releases/manifest", pin,
                        null, null, 1 << 20, 4000)));
                    if (data.Number("schema_version") != 2 || !(data.Get("remote") is Map)) continue;
                    origin = address;
                    return (Map)data["remote"];
                }
                catch (WebException) { }
            }
            throw new IOException();
        }
        internal byte[] Download(string origin, Map release)
        {
            string name = release.Text("artifact_name");
            string path = release.Text("download_path");
            if (!Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip\z") ||
                path != "/download/remote/" + name || !web.Contains(origin)) throw new InvalidDataException();
            var source = release.Get("_source") as GitRelease;
            return source != null ? source.Download(path, release.Number("size_bytes")) :
                Http.Request(origin + path, pin, null, null, (int)release.Number("size_bytes"), 30000);
        }

        internal Map RuntimeManifest(out string origin)
        {
            var update = ResolveUpdate("runtime", out origin);
            if (update != null) return update;
            foreach (string address in web)
            {
                try
                {
                    var data = Json.Parse(Json.Utf8.GetString(Http.Request(address + "/api/releases/manifest", pin,
                        null, null, 1 << 20, 4000)));
                    if (data.Number("schema_version") != 2 || !(data.Get("runtime") is Map)) continue;
                    origin = address;
                    return (Map)data["runtime"];
                }
                catch (WebException) { }
            }
            throw new IOException();
        }

        internal long DownloadRuntimeToFile(string origin, Map release, string destPath)
        {
            string name = release.Text("artifact_name");
            string path = release.Text("download_path");
            long size = release.Number("size_bytes");
            if (!Regex.IsMatch(name, @"\A[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.zip\z") ||
                path != "/download/runtime/" + name || !web.Contains(origin) ||
                size <= 0 || size > NodeRuntime.MaxArchive) throw new InvalidDataException();
            var source = release.Get("_source") as GitRelease;
            long written = source != null ? source.DownloadRuntime(path, destPath, size) :
                Http.DownloadToFile(origin + path, pin, destPath, size, 180000);
            if (written != size) throw new InvalidDataException();
            return written;
        }

        private static IEnumerable<string> Destinations(Map data, string realm)
        {
            return data.Items("routes").OfType<Map>()
                .Where(r => r.Text("realm_id") == realm && r.Flag("enabled"))
                .Select(r => Json.Encode(new object[] { r.Text("id"), r.Text("endpoint"), r.Text("ca_pem"), r.Flag("force_relay"), r.Text("identity_realm") }))
                .OrderBy(s => s, StringComparer.Ordinal);
        }

        // M1 consumes each code on delivery. A poll while the worker is stopped must
        // not discard a still-valid, unconsumed provision. M2 removes it on success.
        internal static void Publish(string path, Map data)
        {
            if (data.Flag("remote_enabled") && File.Exists(path))
            {
                Map prior;
                try { prior = Json.Read(path); }
                catch (ArgumentException) { prior = null; }
                catch (InvalidDataException) { prior = null; }
                var items = data.Items("provisions").OfType<Map>().ToList();
                var now = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
                foreach (var pending in prior.Items("provisions").OfType<Map>())
                {
                    string realm = pending.Text("realm_id");
                    if (pending.Number("expires_at") > now && !items.Any(x => x.Text("realm_id") == realm) &&
                        Destinations(data, realm).SequenceEqual(Destinations(prior, realm)))
                        items.Add(pending);
                }
                data["provisions"] = items.ToArray();
            }
            Json.Write(path, data, true);
        }
    }
}
