using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using EvaHub.Remote;
using Microsoft.Win32;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHubConnect
{
    internal sealed class RemoteRoute
    {
        public string Id, Name, Kind, State;
        public int? LatencyMs;
        public bool Active;

        internal static RemoteRoute Parse(Map data, string activeId)
        {
            string id = data.Text("id");
            if (id == "") id = data.Text("route_id");
            long ms = data.Number("rtt_ms");
            if (ms < 0) ms = data.Number("latency_ms");
            return new RemoteRoute {
                Id = id, Name = data.Text("name") != "" ? data.Text("name") : data.Text("label"),
                Kind = data.Text("kind"), State = data.Text("state") != "" ? data.Text("state") : data.Text("status"),
                LatencyMs = ms >= 0 && ms <= Int32.MaxValue ? (int?)ms : null,
                Active = data.Flag("active") || (id != "" && id == activeId)
            };
        }
    }

    // The supervisor is authoritative. Legacy detection never opens a profile,
    // counts network connections or issues commands to a Harness process.
    internal sealed class RemoteStatus
    {
        public bool Installed, Reachable, LegacyHarnessDetected, CanUpdate, AutoStart, RemoteEnabled;
        public int ConnectedClients, ActiveTasks, WorkerPid;
        public string State = "not_installed", ServiceMode = "none", RemoteVersion = "";
        public string ActiveRouteId = "", ActiveRouteLabel = "", HostDeviceId = "", HostFingerprint = "";
        public string UpdateState = "", LastError = "", DesiredState = "";
        public bool ManualUpdate, NeedsGitSupervisor;

        internal bool NeedsSupervisorUpgrade(string published)
        {
            Version next;
            return !ManualUpdate || (NeedsGitSupervisor && !String.IsNullOrEmpty(published) &&
                Version.TryParse(published.Split('-')[0], out next) && next >= new Version(2, 0, 12));
        }
        public string UpdateResult = "", UpdateTarget = "";

        internal bool HasEngineUpdate(string published)
        {
            Version current, next;
            return !String.IsNullOrEmpty(published) && Version.TryParse(RemoteVersion.Split('-')[0], out current)
                && Version.TryParse(published.Split('-')[0], out next) && (next > current ||
                    (next == current && NeedsGitSupervisor && NeedsSupervisorUpgrade(published)));
        }

        internal bool ConfirmedEngineUpdate(string target)
        {
            return Reachable && ManualUpdate && WorkerPid > 0 && UpdateState == "idle" &&
                UpdateResult == "updated" && !String.IsNullOrEmpty(target) && RemoteVersion == target &&
                UpdateTarget == target && (State == "online" || State == "busy" || State == "degraded");
        }
        public readonly List<RemoteRoute> Routes = new List<RemoteRoute>();

        // M3 reports the worker state separately from the persisted stop intent
        // and update phase. Preserve the wire values even while overriding the badge.
        public string DisplayState
        {
            get
            {
                if (DesiredState == "stopped") return "stopped";
                switch (UpdateState)
                {
                    case "waiting_for_idle": return UpdateState;
                    case "checking": case "downloading": case "verifying": case "draining": case "installing":
                    case "health_check": case "updating": return "updating";
                    default: return State;
                }
            }
        }

        private static int Count(Map data, string key)
        {
            long n = data.Number(key);
            return n > 0 && n <= Int32.MaxValue ? (int)n : 0;
        }

        internal static RemoteStatus Parse(Map data)
        {
            var status = new RemoteStatus {
                Reachable = true, Installed = data.Flag("installed"), ServiceMode = data.Text("service_mode"),
                State = data.Text("state"), RemoteVersion = data.Text("remote_version"),
                ActiveRouteId = data.Text("active_route_id"), ActiveRouteLabel = data.Text("active_route_label"),
                HostDeviceId = data.Text("host_device_id"), HostFingerprint = data.Text("host_fingerprint"),
                ConnectedClients = Count(data, "connected_clients"), ActiveTasks = Count(data, "active_tasks"),
                CanUpdate = data.Flag("can_update"), UpdateState = data.Text("update_state"),
                ManualUpdate = data.Flag("manual_update"), NeedsGitSupervisor = EvaHub.Remote.RuntimeSettings.NeedsGitSupervisor(data),
                UpdateResult = data.Text("update_result"),
                UpdateTarget = data.Text("update_target"),
                LastError = data.Text("last_error"), AutoStart = data.Flag("auto_start"),
                DesiredState = data.Text("desired_state"), RemoteEnabled = data.Flag("remote_enabled"),
                WorkerPid = Count(data, "worker_pid")
            };
            foreach (object route in data.Items("routes"))
                if (route is Map) status.Routes.Add(RemoteRoute.Parse((Map)route, status.ActiveRouteId));
            return status;
        }

        private static bool LegacyInstalled()
        {
            const string name = "DeepSeek Harness";
            try
            {
                bool running = false;
                using (var current = Process.GetCurrentProcess())
                    foreach (var process in Process.GetProcessesByName(name))
                    using (process)
                        try { running |= process.SessionId == current.SessionId; }
                        catch (InvalidOperationException) { }
                if (running) return true;
                foreach (var dir in new[] {
                    Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs")
                })
                    if (File.Exists(Path.Combine(dir, name, name + ".exe"))) return true;

                const string uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall";
                foreach (var hive in new[] { Registry.CurrentUser, Registry.LocalMachine })
                using (var apps = hive.OpenSubKey(uninstall))
                {
                    if (apps == null) continue;
                    foreach (var key in apps.GetSubKeyNames())
                    using (var app = apps.OpenSubKey(key))
                        if (app != null && app.GetValue("DisplayName") as string == name) return true;
                }
            }
            catch (Exception) { } // Legacy detection is advisory.
            return false;
        }

        public static RemoteStatus Read() { return Read(new RemoteServiceClient()); }

        public static RemoteStatus Read(RemoteServiceClient client)
        {
            try
            {
                var status = client.InstalledStatus();
                if (!status.Installed && !client.Isolated) status.LegacyHarnessDetected = LegacyInstalled();
                return status;
            }
            catch (Exception)
            {
                return new RemoteStatus { State = "error", LastError = "ipc_unavailable" };
            }
        }
    }
}
