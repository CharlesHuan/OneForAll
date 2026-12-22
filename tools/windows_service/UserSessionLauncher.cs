using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace EvaHub.Remote
{
    internal sealed class UserSessionLauncher : IDisposable
    {
        private readonly bool service;
        private readonly SecurityIdentifier sid;
        private readonly string home, node, bundledNode;
        private readonly HashSet<SafeFileHandle> jobs = new HashSet<SafeFileHandle>();
        private bool disposed;

        internal UserSessionLauncher(bool service, string userSid, string userHome, string nodePath, string bundledNodePath = null)
        {
            this.service = service;
            sid = new SecurityIdentifier(userSid);
            home = Path.GetFullPath(userHome).TrimEnd('\\');
            if (home.Length < 3 || home[1] != ':' || home[2] != '\\')
                throw new ArgumentException("An absolute local profile directory is required.");
            node = nodePath;
            bundledNode = String.IsNullOrWhiteSpace(bundledNodePath) ? null : Path.GetFullPath(bundledNodePath);
            if (sid.IsWellKnown(WellKnownSidType.LocalSystemSid) ||
                sid.IsWellKnown(WellKnownSidType.LocalServiceSid) ||
                sid.IsWellKnown(WellKnownSidType.NetworkServiceSid))
                throw new UnauthorizedAccessException("An interactive user SID is required.");
            if (!service)
            {
                using (var current = WindowsIdentity.GetCurrent())
                using (var impersonated = WindowsIdentity.GetCurrent(true))
                    if (impersonated != null || !sid.Equals(current.User))
                        throw new UnauthorizedAccessException("Daemon user mismatch.");
            }
        }

        // Keep disconnected sessions eligible (locked workstations, fast user switching, RDP).
        private WindowsIdentity FindUser()
        {
            IntPtr sessions;
            int count;
            if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out sessions, out count))
                throw new Win32Exception();
            try
            {
                int size = Marshal.SizeOf(typeof(Session));
                foreach (int state in new[] { 0, 4 }) // WTSActive, WTSDisconnected
                for (int i = 0; i < count; ++i)
                {
                    var session = (Session)Marshal.PtrToStructure(IntPtr.Add(sessions, i * size), typeof(Session));
                    IntPtr token;
                    if (session.Id == 0 || session.State != state || !WTSQueryUserToken(session.Id, out token))
                        continue;
                    try
                    {
                        // WindowsIdentity duplicates the primary token returned by WTS.
                        var identity = new WindowsIdentity(token);
                        if (sid.Equals(identity.User)) return identity;
                        identity.Dispose();
                    }
                    finally { CloseHandle(token); }
                }
                return null;
            }
            finally { WTSFreeMemory(sessions); }
        }

        internal bool HasSession()
        {
            if (!service) return true;
            using (var identity = FindUser()) return identity != null;
        }

        // Used only for synchronous access to the user's private config and IPC files.
        internal IDisposable ImpersonateUser()
        {
            if (!service) return null;
            using (var identity = FindUser())
            {
                if (identity == null) throw new InvalidOperationException("waiting_user");
                return identity.Impersonate();
            }
        }

        private static void LoadEnvironment(WindowsIdentity identity, StringDictionary env)
        {
            // The logged-on user's profile is loaded by Windows. Never merge Session 0's environment.
            env.Clear();
            IntPtr block;
            if (!CreateEnvironmentBlock(out block, identity.Token, false)) throw new Win32Exception();
            try
            {
                for (var ptr = block; Marshal.ReadInt16(ptr) != 0; )
                {
                    string entry = Marshal.PtrToStringUni(ptr);
                    int i = entry.IndexOf('=');
                    if (i > 0) env[entry.Substring(0, i)] = entry.Substring(i + 1);
                    ptr = IntPtr.Add(ptr, 2 * (entry.Length + 1));
                }
            }
            finally { DestroyEnvironmentBlock(block); }
        }

        private List<string> CollectNodeCandidates(string path)
        {
            var candidates = new List<string>();
            if (!String.IsNullOrWhiteSpace(node) && !String.Equals(node, "node.exe", StringComparison.OrdinalIgnoreCase)
                && !String.Equals(node, "node", StringComparison.OrdinalIgnoreCase))
            {
                string explicitPath = Path.GetFullPath(node);
                if (File.Exists(explicitPath)) candidates.Add(explicitPath);
            }
            foreach (string item in NodeRuntime.CandidatesInPath(path))
                if (!candidates.Contains(item)) candidates.Add(item);
            return candidates;
        }

        private string SelectNode(WindowsIdentity user, List<string> pathCandidates)
        {
            // When a managed bundled runtime exists under the protected runtime tree, check it
            // cleanly; otherwise prefer an existing Node.js 20+ on the user's PATH.
            Func<string, bool> probe = service && user != null
                ? (Func<string, bool>)(exe => ProbeNodeAsUser(user, exe))
                : null;
            foreach (string candidate in pathCandidates)
                if (NodeRuntime.IsUsableNode(candidate, probe)) return candidate;
            if (!String.IsNullOrEmpty(bundledNode) && File.Exists(bundledNode) && NodeRuntime.IsUsableNode(bundledNode))
                return bundledNode;
            throw new NodeRuntimeMissingException();
        }

        private bool ProbeNodeAsUser(WindowsIdentity user, string exePath)
        {
            var sa = new SecurityAttributes { Length = Marshal.SizeOf(typeof(SecurityAttributes)), Inherit = 1 };
            SafeFileHandle readPipe, writePipe;
            if (!CreatePipe(out readPipe, out writePipe, ref sa, 0)) return false;
            using (readPipe)
            using (writePipe)
            {
                if (!SetHandleInformation(readPipe, 1, 0)) return false;
                var info = new StartupInfo {
                    Size = Marshal.SizeOf(typeof(StartupInfo)),
                    Flags = 0x100, // STARTF_USESTDHANDLES
                    Output = writePipe.DangerousGetHandle(),
                    Error = writePipe.DangerousGetHandle()
                };
                var command = new StringBuilder(Quote(exePath) + " --version");
                const uint noWindow = 0x08000000;
                ProcessInfo pi;
                using (user.Impersonate())
                    if (!CreateProcessAsUser(user.Token, exePath, command, IntPtr.Zero, IntPtr.Zero, true,
                        noWindow, null, home, ref info, out pi)) return false;
                writePipe.Close();
                try
                {
                    using (var stream = new FileStream(readPipe, FileAccess.Read, 256))
                    using (var reader = new StreamReader(stream, Encoding.ASCII))
                    {
                        var readTask = reader.ReadLineAsync();
                        uint wait = WaitForSingleObject(pi.Process, 5000);
                        if (wait != 0)
                        {
                            TerminateProcess(pi.Process, 1);
                            return false;
                        }
                        uint exitCode;
                        if (!GetExitCodeProcess(pi.Process, out exitCode) || exitCode != 0) return false;
                        if (!readTask.Wait(1000)) return false;
                        return NodeRuntime.ParseUsableVersion(readTask.Result);
                    }
                }
                catch { return false; }
                finally { CloseHandle(pi.Thread); CloseHandle(pi.Process); }
            }
        }

        private List<string> ConfigureEnvironment(StringDictionary env)
        {
            // A logon notification can precede profile loading. Do not run against
            // a temporary profile or silently use another account's directory.
            if (service && !String.Equals(home, (env["USERPROFILE"] ?? "").TrimEnd('\\'),
                StringComparison.OrdinalIgnoreCase))
                throw new UnauthorizedAccessException("User profile unavailable.");
            // An explicit daemon sandbox must not inherit the operator's backend profiles.
            bool sandbox = !service && !String.Equals(home,
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile).TrimEnd('\\'),
                StringComparison.OrdinalIgnoreCase);
            env["USERPROFILE"] = env["HOME"] = home;
            if (sandbox || String.IsNullOrEmpty(env["APPDATA"])) env["APPDATA"] = Path.Combine(home, @"AppData\Roaming");
            if (sandbox || String.IsNullOrEmpty(env["LOCALAPPDATA"])) env["LOCALAPPDATA"] = Path.Combine(home, @"AppData\Local");
            env["DSH_HOME"] = Path.Combine(home, ".eva-hub", "remote-host");
            if (sandbox || String.IsNullOrEmpty(env["CODEX_HOME"])) env["CODEX_HOME"] = Path.Combine(home, ".codex");
            if (sandbox)
            {
                env["HOMEDRIVE"] = Path.GetPathRoot(home).TrimEnd('\\');
                env["HOMEPATH"] = home.Substring(env["HOMEDRIVE"].Length);
                env["TEMP"] = env["TMP"] = Path.Combine(env["LOCALAPPDATA"], "Temp");
                Directory.CreateDirectory(env["TEMP"]);
            }
            string path = env["PATH"] ?? Environment.SystemDirectory;
            return CollectNodeCandidates(path);
        }

        // CRT argv escaping: double backslashes before literal quotes and the closing quote.
        internal static string Quote(string arg)
        {
            if (arg.IndexOf('\0') >= 0) throw new ArgumentException("Invalid argument.");
            var value = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { ++slashes; continue; }
                value.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
                slashes = 0;
            }
            return value.Append('\\', 2 * slashes).Append('"').ToString();
        }

        internal Process Start(string script, params string[] args)
        {
            using (var user = service ? FindUser() : null)
            {
                if (service && user == null) return null;
                var start = new ProcessStartInfo { WorkingDirectory = home, UseShellExecute = false, CreateNoWindow = true };
                if (service) LoadEnvironment(user, start.EnvironmentVariables);
                List<string> candidates;
                using (service ? user.Impersonate() : null)
                    candidates = ConfigureEnvironment(start.EnvironmentVariables);
                string exe = SelectNode(user, candidates);
                start.FileName = exe;
                start.EnvironmentVariables["PATH"] = Path.GetDirectoryName(exe) + ";" +
                    (start.EnvironmentVariables["PATH"] ?? Environment.SystemDirectory);
                var command = new StringBuilder(Quote(Path.GetFullPath(script)));
                for (int i = 0; i < args.Length; ++i)
                {
                    string arg = i > 0 && args[i - 1] == "--dsh-home" ? start.EnvironmentVariables["DSH_HOME"] : args[i];
                    command.Append(' ').Append(Quote(arg));
                }
                start.Arguments = command.ToString();

                SafeFileHandle job = CreateJob();
                Process child = null;
                try
                {
                    if (service) child = StartAsUser(user, start, job);
                    else
                    {
                        child = Process.Start(start);
                        if (!AssignProcessToJobObject(job, child.Handle) && !child.HasExited)
                            throw new InvalidOperationException("Cannot supervise daemon child.");
                    }
                    child.Exited += delegate { Release(job); };
                    child.Disposed += delegate { Release(job); };
                    child.EnableRaisingEvents = true;
                    return child;
                }
                catch
                {
                    Release(job);
                    if (child != null)
                    {
                        try { if (!child.HasExited) child.Kill(); }
                        finally { child.Dispose(); }
                    }
                    throw;
                }
            }
        }

        private static Process StartAsUser(WindowsIdentity user, ProcessStartInfo start, SafeFileHandle job)
        {
            var keys = new List<string>();
            foreach (string key in start.EnvironmentVariables.Keys) keys.Add(key);
            keys.Sort(StringComparer.OrdinalIgnoreCase);
            var env = new StringBuilder();
            foreach (string key in keys) env.Append(key).Append('=').Append(start.EnvironmentVariables[key]).Append('\0');
            var command = new StringBuilder(Quote(start.FileName) + " " + start.Arguments);
            var info = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)), Desktop = @"winsta0\default" };
            const uint suspended = 4, unicodeEnvironment = 0x400, noWindow = 0x08000000;
            ProcessInfo pi;
            using (user.Impersonate())
                if (!CreateProcessAsUser(user.Token, start.FileName, command, IntPtr.Zero, IntPtr.Zero, false,
                    suspended | unicodeEnvironment | noWindow, env.Append('\0').ToString().ToCharArray(),
                    start.WorkingDirectory, ref info, out pi)) throw new Win32Exception();
            Process process = null;
            try
            {
                if (!AssignProcessToJobObject(job, pi.Process)) throw new Win32Exception();
                process = Process.GetProcessById(pi.Id);
                // Open the handle before resume, even for an immediately exiting self-test.
                if (process.Handle == IntPtr.Zero || ResumeThread(pi.Thread) == UInt32.MaxValue)
                    throw new Win32Exception();
                return process;
            }
            catch
            {
                TerminateProcess(pi.Process, 1);
                if (process != null) process.Dispose();
                throw;
            }
            finally { CloseHandle(pi.Thread); CloseHandle(pi.Process); }
        }

        // One unnamed job per launch. Supervisor failure closes the last handle; worker
        // termination also releases only its own descendants (including terminal backends).
        private SafeFileHandle CreateJob()
        {
            lock (jobs)
            {
                if (disposed) throw new ObjectDisposedException("UserSessionLauncher");
                var job = CreateJobObject(IntPtr.Zero, null);
                if (job.IsInvalid) throw new Win32Exception();
                var limits = new JobLimits { LimitFlags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                if (!SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits))))
                {
                    var error = new Win32Exception();
                    job.Dispose();
                    throw error;
                }
                jobs.Add(job);
                return job;
            }
        }

        private void Release(SafeFileHandle job)
        {
            lock (jobs) if (jobs.Remove(job)) job.Dispose();
        }

        public void Dispose()
        {
            lock (jobs)
            {
                disposed = true;
                foreach (var job in jobs) job.Dispose();
                jobs.Clear();
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Session { public int Id; public IntPtr Station; public int State; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            public int Size;
            public string Reserved, Desktop, Title;
            public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
            public ushort ShowWindow, ReservedSize;
            public IntPtr Reserved2, Input, Output, Error;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInfo { public IntPtr Process, Thread; public int Id, ThreadId; }
        [StructLayout(LayoutKind.Sequential)]
        private struct JobLimits
        {
            public long ProcessTime, JobTime;
            public uint LimitFlags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveLimit;
            public UIntPtr Affinity;
            public uint Priority, Scheduling;
            public ulong Reads, Writes, Other, BytesRead, BytesWritten, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
        }

        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr sessions, out int count);
        [DllImport("wtsapi32.dll")]
        private static extern void WTSFreeMemory(IntPtr sessions);
        [DllImport("wtsapi32.dll", SetLastError = true)]
        private static extern bool WTSQueryUserToken(int session, out IntPtr token);
        [DllImport("userenv.dll", SetLastError = true)]
        private static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
        [DllImport("userenv.dll")]
        private static extern bool DestroyEnvironmentBlock(IntPtr block);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcessAsUser(IntPtr token, string application, StringBuilder command,
            IntPtr processSecurity, IntPtr threadSecurity, bool inheritHandles, uint flags, [In] char[] environment,
            string directory, ref StartupInfo startup, out ProcessInfo process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll")]
        private static extern bool TerminateProcess(IntPtr process, uint status);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref JobLimits limits, int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, ref SecurityAttributes attributes, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetHandleInformation(SafeFileHandle handle, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    }
}
