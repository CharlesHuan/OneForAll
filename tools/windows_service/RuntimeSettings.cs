using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal static class Json
    {
        internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);
        private static JavaScriptSerializer Serializer()
        {
            return new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024, RecursionLimit = 32 };
        }

        internal static string Encode(object value) { return Serializer().Serialize(value); }
        internal static Map Parse(string text)
        {
            var result = Serializer().DeserializeObject(text) as Map;
            if (result == null) throw new InvalidDataException();
            return result;
        }
        internal static object[] ParseArray(string text)
        {
            var result = Serializer().DeserializeObject(text) as object[];
            if (result == null) throw new InvalidDataException();
            return result;
        }
        internal static Map Read(string path)
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
            using (var reader = new StreamReader(stream, Utf8))
            {
                if (stream.Length > 8 * 1024 * 1024) throw new InvalidDataException();
                return Parse(reader.ReadToEnd());
            }
        }
        internal static object Get(this Map data, string key)
        {
            object value;
            return data != null && data.TryGetValue(key, out value) ? value : null;
        }
        internal static string Text(this Map data, string key) { return data.Get(key) as string ?? ""; }
        internal static bool Flag(this Map data, string key) { return true.Equals(data.Get(key)); }
        internal static long Number(this Map data, string key)
        {
            object n = data.Get(key);
            return n is long || n is int ? Convert.ToInt64(n) : -1;
        }
        internal static object[] Items(this Map data, string key) { return data.Get(key) as object[] ?? new object[0]; }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileEx(string from, string to, int flags);

        // Move the protected file itself. File.Replace would preserve a possibly permissive old DACL.
        internal static void Write(string path, object value, bool privateFile = false, bool allowSystem = false)
        {
            string dir = Path.GetDirectoryName(path);
            Directory.CreateDirectory(dir);
            string temp = Path.Combine(dir, ".eva-" + Guid.NewGuid().ToString("N") + ".tmp");
            FileSecurity acl = null;
            if (privateFile)
            {
                acl = new FileSecurity();
                acl.SetAccessRuleProtection(true, false);
                using (var user = WindowsIdentity.GetCurrent())
                {
                    acl.SetOwner(user.User);
                    if (allowSystem)
                        acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(
                            WellKnownSidType.LocalSystemSid, null), FileSystemRights.Read, AccessControlType.Allow));
                    acl.AddAccessRule(new FileSystemAccessRule(user.User, FileSystemRights.FullControl, AccessControlType.Allow));
                }
            }
            try
            {
                byte[] bytes = Utf8.GetBytes(Encode(value));
                using (var output = new FileStream(temp, FileMode.CreateNew, FileSystemRights.Write,
                    FileShare.None, 4096, FileOptions.None, acl))
                {
                    output.Write(bytes, 0, bytes.Length);
                    output.Flush(true);
                }
                if (!MoveFileEx(temp, path, 1 | 8))
                    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            }
            finally { File.Delete(temp); }
        }
        internal static string Digest(byte[] bytes)
        {
            using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "");
        }
    }

    internal sealed class RuntimeSettings
    {
        internal const string Name = "EvaHubRemoteService";
        internal const string ClientVersion = "2.5.14";
        // 2.5.7–2.5.9 advertise git_updates but cannot read a Gitee release.
        internal static readonly Version GiteeSupervisorVersion = new Version(2, 5, 10);
        internal static bool NeedsGitSupervisor(Map status)
        {
            Version installed;
            return status.Flag("manual_update") && Version.TryParse(status.Text("client_version"), out installed) &&
                installed < GiteeSupervisorVersion;
        }
        internal static readonly string ServiceRoot =
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "EVAHub");
        internal static readonly string DaemonRoot =
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "EVAHub");
        internal static string CurrentSid
        {
            get { using (var id = WindowsIdentity.GetCurrent()) return id.User.Value; }
        }
        internal static string DaemonPipe { get { return "EVA.Hub.RemoteDaemon." + CurrentSid + ".Pipe"; } }
        internal const string ServicePipe = "EVA.Hub.RemoteService.Pipe";

        internal readonly bool Service;
        internal readonly string Root, Home, Sid, Node, Pipe;
        internal bool AutoStart;
        internal bool Running = true;
        internal string Mode { get { return Service ? "windows_service" : "user_daemon"; } }
        internal string MutexName
        {
            get { return Service ? @"Global\EVA.Hub.RemoteService.Lock" : @"Local\EVA.Hub.RemoteDaemon." + Sid + ".Lock"; }
        }
        internal string Runtime { get { return Path.Combine(Root, "remote"); } }
        internal string Profile { get { return Path.Combine(Home, ".eva-hub"); } }
        internal string ConfigFile { get { return Path.Combine(Profile, "remote-config.json"); } }
        internal string DeviceFile { get { return Path.Combine(Profile, "device.json"); } }

        private static string LocalPath(string path)
        {
            if (String.IsNullOrWhiteSpace(path)) throw new ArgumentException();
            path = Path.GetFullPath(path);
            if (path.StartsWith(@"\\") || path.IndexOf(':', 2) >= 0) throw new ArgumentException();
            return path;
        }
        internal RuntimeSettings(bool service, string root, string home, string sid, string node, string pipe)
        {
            Service = service;
            Root = LocalPath(root);
            Home = LocalPath(home);
            Sid = new SecurityIdentifier(sid).Value;
            if (Sid == "S-1-5-18" || Sid == "S-1-5-19" || Sid == "S-1-5-20") throw new ArgumentException();
            Node = node == "node.exe" ? node : LocalPath(node);
            Pipe = pipe;
            if (String.IsNullOrEmpty(pipe) || pipe.Length > 200 || pipe.IndexOfAny(new [] {'\\','/',':'}) >= 0)
                throw new ArgumentException();
        }

        internal static string SettingsFile(string root) { return Path.Combine(root, "service-config.json"); }
        internal void Save()
        {
            Json.Write(SettingsFile(Root), new {
                user_home = Home, user_sid = Sid, node_path = Node, auto_start = AutoStart,
                desired_state = Running ? "running" : "stopped"
            }, !Service);
        }
        internal static RuntimeSettings Load(bool service, string root, Map options)
        {
            string file = SettingsFile(root);
            Map saved = service || File.Exists(file) ? Json.Read(file) : new Map();
            string home = service ? saved.Text("user_home") :
                (options.Get("user-home") as string ?? saved.Get("user_home") as string ??
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile));
            string node = options.Get("node-path") as string ?? saved.Get("node_path") as string ?? "node.exe";
            string pipe = service ? ServicePipe : (options.Get("pipe-name") as string ?? DaemonPipe);
            return new RuntimeSettings(service, root, home, service ? saved.Text("user_sid") : CurrentSid, node, pipe) {
                Running = saved.Text("desired_state") != "stopped", AutoStart = saved.Flag("auto_start")
            };
        }
    }
}
