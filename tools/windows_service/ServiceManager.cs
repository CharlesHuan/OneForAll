using Microsoft.Win32;
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal static class ServiceManager
    {
        private const string Name = RuntimeSettings.Name;
        private static string Exe { get { return typeof(Program).Assembly.Location; } }
        private static readonly SecurityIdentifier Admin = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        private static readonly SecurityIdentifier SystemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);

        private static void Sc(params string[] args)
        {
            var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "sc.exe"),
                String.Join(" ", args.Select(UserSessionLauncher.Quote))) { UseShellExecute = false, CreateNoWindow = true };
            using (var process = Process.Start(info))
            {
                if (!process.WaitForExit(30000) || process.ExitCode != 0)
                    throw new InvalidOperationException("SCM operation failed");
            }
        }
        private static void RequireAdmin()
        {
            using (var id = WindowsIdentity.GetCurrent())
                if (!new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator)) throw new UnauthorizedAccessException();
        }
        private static void VerifyOwner(string path)
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
            var owner = Directory.GetAccessControl(path).GetOwner(typeof(SecurityIdentifier));
            if (!owner.Equals(Admin) && !owner.Equals(SystemSid)) throw new UnauthorizedAccessException();
        }
        private static void SecureDirectory(string dir, SecurityIdentifier reader, bool traverseOnly = false)
        {
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            acl.SetOwner(Admin);
            var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            foreach (var sid in new[] { Admin, SystemSid })
                acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, inherit,
                    PropagationFlags.None, AccessControlType.Allow));
            if (reader != null)
                acl.AddAccessRule(new FileSystemAccessRule(reader,
                    traverseOnly ? FileSystemRights.Traverse | FileSystemRights.ReadAttributes | FileSystemRights.ReadPermissions : FileSystemRights.ReadAndExecute,
                    traverseOnly ? InheritanceFlags.None : inherit,
                    PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(dir, acl);
            VerifyOwner(dir);
            Directory.SetAccessControl(dir, acl);
        }
        private static void ValidateProfile(RuntimeSettings settings)
        {
            string profile = Registry.GetValue(
                @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\" + settings.Sid,
                "ProfileImagePath", null) as string;
            if (String.IsNullOrEmpty(profile) || !String.Equals(Path.GetFullPath(profile).TrimEnd('\\'),
                settings.Home.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) throw new ArgumentException();
        }
        internal static void Install(Map options)
        {
            RequireAdmin();
            string root = RuntimeSettings.ServiceRoot;
            var settings = new RuntimeSettings(true, root, options.Text("user-home"), options.Text("user-sid"),
                options.Get("node-path") as string ?? "node.exe", RuntimeSettings.ServicePipe);
            ValidateProfile(settings);
            settings.AutoStart = Boolean.Parse(options.Get("auto-start") as string ?? "true");
            var user = new SecurityIdentifier(settings.Sid);
            SecureDirectory(root, user, true);
            SecureDirectory(settings.Runtime, user);
            string bin = Path.Combine(root, "service");
            SecureDirectory(bin, user); // Read-only source for the bound user’s elevated uninstaller.
            string executable = Path.Combine(bin, Name + ".exe");
            // Never register an executable in a user-writable download or version directory.
            File.Copy(Exe, executable, false);
            try
            {
                if (options.ContainsKey("bundle")) new VersionStore(settings.Runtime).Bootstrap(options.Text("bundle"));
                if (options.ContainsKey("node-bundle")) NodeRuntime.InstallFromZip(options.Text("node-bundle"), settings.Runtime);
                settings.Save();
                Sc("create", Name, "binPath=", UserSessionLauncher.Quote(executable), "start=",
                    settings.AutoStart ? "delayed-auto" : "demand", "obj=", "LocalSystem");
            }
            catch { File.Delete(executable); throw; }
            Sc("description", Name, "Supervises EVA Remote in the authorized user's Windows session.");
            Sc("failure", Name, "reset=", "86400", "actions=", "restart/5000/restart/15000/restart/60000");
            StartService();
        }
        internal static void StartService()
        {
            using (var sc = new ServiceController(Name))
            {
                if (sc.Status == ServiceControllerStatus.Stopped) sc.Start();
                sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(30));
            }
        }

        private static void StopService(ServiceController sc)
        {
            sc.Refresh();
            if (sc.Status == ServiceControllerStatus.Stopped) return;
            if (sc.Status != ServiceControllerStatus.StopPending) sc.Stop();
            sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(40));
        }

        // SCM can report Stopped just before the image mapping is released.
        private static void ReplaceStoppedImage(string source, string destination, string backup)
        {
            for (int attempts = 0; ; attempts++)
            {
                try { File.Replace(source, destination, backup); return; }
                catch (IOException error)
                {
                    int code = error.HResult & 0xffff;
                    if (attempts >= 20 || (code != 32 && code != 33 && code != 1224)) throw;
                    System.Threading.Thread.Sleep(100);
                }
            }
        }

        // One explicit UAC-approved migration from legacy supervisors. Never
        // bootstrap an engine here: leave the version journal and SCM settings
        // intact and require the client to send the user's apply_update request.
        internal static void Upgrade(Map options)
        {
            RequireAdmin();
            long deadline = Int64.Parse(options.Text("deadline"), NumberStyles.None, CultureInfo.InvariantCulture);
            string root = RuntimeSettings.ServiceRoot;
            string bin = Path.Combine(root, "service");
            string exe = Path.Combine(bin, Name + ".exe");
            VerifyOwner(root);
            VerifyOwner(bin);
            foreach (var path in new[] { exe, RuntimeSettings.SettingsFile(root) })
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
            var settings = RuntimeSettings.Load(true, root, new Map());
            if (settings.Sid != options.Text("user-sid") || !settings.Running) throw new UnauthorizedAccessException();
            string image = Registry.GetValue(@"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services\" + Name,
                "ImagePath", null) as string;
            if (!String.Equals(image, UserSessionLauncher.Quote(exe), StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(image, exe, StringComparison.OrdinalIgnoreCase)) throw new UnauthorizedAccessException();

            string stage = Path.Combine(bin, ".upgrade-" + Guid.NewGuid().ToString("N"));
            string backup = stage + ".old";
            using (var sc = new ServiceController(Name))
            {
                if (sc.Status != ServiceControllerStatus.Running) throw new InvalidOperationException();
                try
                {
                    File.Copy(Exe, stage, false);
                    var request = new Map { {"command", "status"} };
                    var before = ServiceIpc.Call(RuntimeSettings.ServicePipe, request, 3000);
                    if (!before.Flag("ok") || (before.Flag("manual_update") && !RuntimeSettings.NeedsGitSupervisor(before)) ||
                        before.Text("service_mode") != "windows_service" ||
                        before.Text("desired_state") != "running" || !before.Flag("remote_enabled") ||
                        !before.Flag("can_update") || before.Number("active_tasks") != 0 ||
                        (before.Text("update_state") != "idle" && before.Text("update_state") != "rolled_back") ||
                        deadline <= DateTime.UtcNow.Ticks || deadline > DateTime.UtcNow.AddSeconds(60).Ticks)
                        throw new InvalidOperationException();

                    StopService(sc);
                    bool replaced = false;
                    try
                    {
                        ReplaceStoppedImage(stage, exe, backup);
                        replaced = true;
                        StartService();
                        var active = ServiceIpc.Call(RuntimeSettings.ServicePipe, request, 10000);
                        if (!active.Flag("ok") || !active.Flag("manual_update") || !active.Flag("git_updates") ||
                            active.Text("service_mode") != "windows_service" ||
                            active.Text("remote_version") != before.Text("remote_version"))
                            throw new InvalidOperationException();
                    }
                    catch
                    {
                        if (replaced)
                        {
                            StopService(sc);
                            ReplaceStoppedImage(backup, exe, null);
                        }
                        StartService();
                        throw;
                    }
                    File.Delete(backup);
                }
                finally { File.Delete(stage); }
            }
        }
        internal static Map OfflineStatus()
        {
            using (var sc = new ServiceController(Name))
            {
                try
                {
                    return new Map {
                        {"ok", true}, {"installed", true}, {"service_mode", "windows_service"},
                        {"scm_state", sc.Status.ToString()}, {"state", "offline"}, {"worker_pid", 0}
                    };
                }
                catch (InvalidOperationException ex)
                {
                    var cause = ex.InnerException as System.ComponentModel.Win32Exception;
                    if (cause == null || cause.NativeErrorCode != 1060) throw;
                    return new Map {
                        {"ok", true}, {"installed", false}, {"service_mode", "none"},
                        {"state", "not_installed"}, {"worker_pid", 0}
                    };
                }
            }
        }
        internal static void Uninstall(bool purge)
        {
            RequireAdmin();
            using (var sc = new ServiceController(Name))
            {
                StopService(sc);
            }
            Sc("delete", Name);
            string root = RuntimeSettings.ServiceRoot;
            VerifyOwner(root);
            string bin = Path.Combine(root, "service");
            VerifyOwner(bin);
            File.Delete(Path.Combine(bin, Name + ".exe"));
            File.Delete(RuntimeSettings.SettingsFile(root));
            string runtime = Path.Combine(root, "remote");
            if (purge && Directory.Exists(runtime))
            {
                VerifyOwner(runtime);
                Directory.Delete(runtime, true);
            }
        }
        internal static void Autostart(RuntimeSettings settings, bool enabled)
        {
            if (settings.Service) Sc("config", Name, "start=", enabled ? "delayed-auto" : "demand");
            else
            {
                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
                {
                    const string value = "EvaHubRemoteDaemon";
                    if (enabled)
                        key.SetValue(value, UserSessionLauncher.Quote(Exe) + " --run-user-daemon --state-dir " +
                            UserSessionLauncher.Quote(settings.Root) + " --pipe-name " + UserSessionLauncher.Quote(settings.Pipe));
                    else key.DeleteValue(value, false);
                }
            }
            settings.AutoStart = enabled;
            settings.Save();
        }
    }
}
