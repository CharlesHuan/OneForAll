using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal sealed class EngineSupervisor
    {
        private readonly RuntimeSettings settings;
        private readonly AutoResetEvent wake = new AutoResetEvent(false);
        private readonly Queue<string> logs = new Queue<string>();
        private readonly ConcurrentQueue<Action> commands = new ConcurrentQueue<Action>();
        private readonly Stopwatch clock = Stopwatch.StartNew();
        private UserSessionLauncher launcher;
        private WorkerProcess worker;
        private UpdateCoordinator updates;
        private VersionStore store;
        private HubSyncClient hub, syncing;
        private bool session, enabled, authorized, syncRequested = true, forceReload;
        private readonly List<Map> configuredRoutes = new List<Map>();
        private string revision = "", syncError = "", lastReport = "";
        private long nextSync, nextHeartbeat, nextProbe, nextSession, nextRuntimeAttempt;
        private volatile bool stopping, sessionChanged;
        private Task<Map> fetching;
        private Task reporting;
        private Task runtimeTask;
        private bool reloadOnFetch;
        private int authorizationEpoch, fetchEpoch, reportEpoch;

        internal EngineSupervisor(RuntimeSettings settings) { this.settings = settings; }
        internal void Stop() { stopping = true; wake.Set(); }
        internal void SessionChanged() { sessionChanged = true; wake.Set(); }
        private long Now { get { return clock.ElapsedMilliseconds; } }

        // Only constant event names and counters reach the ring, never exception
        // text, request bodies, worker output, URLs or authentication material.
        private void Log(string message)
        {
            lock (logs)
            {
                if (logs.Count >= 80) logs.Dequeue();
                logs.Enqueue(DateTime.UtcNow.ToString("o") + " " + message);
            }
        }
        private Map Request(Map request)
        {
            var reply = new TaskCompletionSource<Map>();
            commands.Enqueue(() => {
                try { reply.SetResult(Execute(request)); }
                catch { Log("command_failed"); reply.SetResult(new Map { {"ok", false}, {"error", "command_failed"} }); }
            });
            wake.Set();
            return reply.Task.Wait(20000) ? reply.Task.Result : new Map { {"ok", false}, {"error", "timeout"} };
        }

        private Map Execute(Map request)
        {
            string command = request.Text("command");
            switch (command)
            {
                case "status":
                case "logs": break;
                case "stop":
                case "start":
                case "restart":
                    bool wasRunning = settings.Running;
                    settings.Running = command != "stop";
                    try { settings.Save(); }
                    catch
                    {
                        if (settings.Running) settings.Running = wasRunning;
                        throw;
                    }
                    if (command != "start") Suspend();
                    // Starting after a stop requires a fresh grant, even if an older
                    // successful poll is still cached when the user clicks Start.
                    if (settings.Running && (!wasRunning || command == "restart"))
                        authorized = false;
                    worker.Reset();
                    syncRequested = true;
                    nextHeartbeat = 0;
                    break;
                case "reload_config":
                    forceReload = syncRequested = true;
                    break;
                case "check_update":
                case "apply_update":
                    if (!CanRun || hub == null)
                        return new Map { {"ok", false}, {"error", "remote_not_ready"} };
                    if (request.ContainsKey("target") && request.Text("target") == "")
                        return new Map { {"ok", false}, {"error", "invalid_request"} };
                    if (runtimeTask != null || !updates.Begin(hub, command == "apply_update", request.Text("target")))
                        return new Map { {"ok", false}, {"error", "update_busy"} };
                    break;
                case "set_autostart":
                    if (!(request.Get("enabled") is bool)) throw new ArgumentException();
                    ServiceManager.Autostart(settings, request.Flag("enabled"));
                    break;
                case "exit":
                    if (settings.Service) throw new ArgumentException();
                    stopping = true;
                    break;
                default: return new Map { {"ok", false}, {"error", "unknown_command"} };
            }
            if (command != "status" && command != "logs") Log("command_" + command);
            Map result = Snapshot();
            result["ok"] = true;
            result["worker_pid"] = worker.Pid;
            result["remote_enabled"] = enabled;
            result["desired_state"] = settings.Running ? "running" : "stopped";
            result["auto_start"] = settings.AutoStart;
            result["manual_update"] = true;
            result["git_updates"] = true;
            result["update_result"] = updates.Result;
            result["update_target"] = updates.Target;
            if (command == "logs") lock (logs) result["logs"] = logs.ToArray();
            return result;
        }

        private bool CanRun { get { return session && enabled && authorized && settings.Running; } }
        private void Suspend()
        {
            try { updates.Cancel(); }
            finally { worker.Stop(); }
        }
        private void Disable()
        {
            ++authorizationEpoch;
            enabled = false;
            authorized = true;
            revision = "";
            configuredRoutes.Clear();
            syncError = "";
            Suspend();
            worker.Reset();
            if (session)
            {
                using (launcher.ImpersonateUser())
                {
                    if (File.Exists(settings.ConfigFile))
                        Json.Write(settings.ConfigFile, new { remote_enabled = false, routes = new object[0] }, true);
                }
            }
            Log("permission_disabled");
        }
        private void RefreshSession()
        {
            if (!sessionChanged && Now < nextSession) return;
            sessionChanged = false;
            nextSession = Now + 3000;
            bool active = launcher.HasSession();
            if (session == active) return;
            session = active;
            authorized = false;
            enabled = false;
            configuredRoutes.Clear();
            hub = null;
            ++authorizationEpoch;
            revision = "";
            syncRequested = true;
            if (!active) Suspend();
            Log(active ? "session_ready" : "waiting_user");
        }

        private HubSyncClient Device()
        {
            if (session)
                using (launcher.ImpersonateUser()) return new HubSyncClient(settings.DeviceFile);
            // EvaHubConnect grants SYSTEM read access to device.json. Never follow
            // user-controlled junctions as SYSTEM while waiting for a logon.
            foreach (var path in new[] { settings.Home, settings.Profile, settings.DeviceFile })
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
            return new HubSyncClient(settings.DeviceFile);
        }

        private void Sync()
        {
            if (fetching != null && fetching.IsCompleted)
            {
                var done = fetching;
                fetching = null;
                try
                {
                    Map config = done.GetAwaiter().GetResult();
                    if (fetchEpoch == authorizationEpoch)
                    {
                        hub = syncing;
                        Apply(config);
                    }
                }
                catch (AuthorizationDenied) { if (fetchEpoch == authorizationEpoch) Disable(); }
                catch { SyncFailed(); }
            }
            if (fetching != null || (!syncRequested && Now < nextSync)) return;
            syncRequested = false;
            nextSync = Now + 20000;
            try
            {
                syncing = Device();
                if (!session)
                {
                    // Config would consume a one-time provision before the user can receive it.
                    hub = syncing;
                    return;
                }
                reloadOnFetch = forceReload;
                forceReload = false;
                fetchEpoch = authorizationEpoch;
                fetching = Task.Run((Func<Map>)syncing.FetchConfig);
            }
            catch { SyncFailed(); }
        }
        private void SyncFailed()
        {
            syncError = "config_sync_failed";
            nextSync = Now + 5000;
            Log(syncError);
        }
        private void Apply(Map config)
        {
            if (!config.Flag("remote_enabled"))
            {
                if (enabled || !authorized) Disable();
                return;
            }
            string next = config.Text("revision");
            if (next == "") throw new InvalidDataException();
            bool changed = revision != next || config.Items("provisions").Length > 0;
            using (launcher.ImpersonateUser())
            {
                if (changed || !File.Exists(settings.ConfigFile))
                {
                    HubSyncClient.Publish(settings.ConfigFile, config);
                    changed = true;
                    revision = next;
                    Log("config_published");
                }
            }
            if ((changed || reloadOnFetch) && worker.Alive) worker.ReloadPending = true;
            // Preserve route names when the engine is stopped or starting. Do
            // not expose endpoints, trust material or provisions over IPC.
            configuredRoutes.Clear();
            foreach (var item in config.Items("routes"))
            {
                var route = item as Map;
                configuredRoutes.Add(new Map {
                    {"id", route.Text("id")}, {"kind", route.Text("kind")}, {"name", route.Text("name")},
                    {"active", false}, {"state", "disabled"}
                });
            }
            authorized = enabled = true;
            syncError = "";
            // Syncing configuration or resuming after a restart never authorizes an upgrade.
            if (CanRun && store.Current == null) updates.Bootstrap(hub);
        }

        private Map Snapshot()
        {
            var status = worker.Alive ? worker.Status : null;
            var payload = new Map();
            if (status != null)
            {
                foreach (var key in new[] { "state", "routes", "host_device_id", "host_fingerprint",
                    "active_route_id", "active_route_label", "active_tasks", "connected_clients",
                    "can_update", "busy_detail", "last_error" })
                    if (status.ContainsKey(key)) payload[key] = status[key];
            }
            else
            {
                payload["routes"] = configuredRoutes.ToArray();
                payload["state"] = !session ? "offline" : authorized && !enabled ? "disabled" :
                    worker.Alive ? "connecting" : store.Current == null && CanRun ? "not_installed" : "offline";
            }
            payload["last_error"] = !session ? "waiting_user" :
                runtimeTask != null ? "downloading_node_runtime" :
                updates.Error != "" ? updates.Error :
                worker.Error != "" ? worker.Error : syncError != "" ? syncError : status.Text("last_error");
            payload["installed"] = true;
            payload["client_version"] = RuntimeSettings.ClientVersion;
            payload["remote_version"] = store.Current == null ? "" : store.Current.Version;
            payload["service_mode"] = settings.Mode;
            payload["update_state"] = updates.State;
            return payload;
        }

        private void Heartbeat()
        {
            if (reporting != null)
            {
                if (!reporting.IsCompleted) return;
                var done = reporting;
                reporting = null;
                try { done.GetAwaiter().GetResult(); }
                catch (AuthorizationDenied) { if (reportEpoch == authorizationEpoch) Disable(); return; }
                catch { Log("heartbeat_failed"); }
            }
            if (hub == null || (session && (!authorized || !enabled))) return;
            var payload = Snapshot();
            string signature = payload.Text("state") + "|" + updates.State + "|" + payload.Text("last_error") + "|" + worker.Pid;
            if (Now < nextHeartbeat && lastReport == signature) return;
            nextHeartbeat = Now + 20000;
            lastReport = signature;
            var client = hub;
            reportEpoch = authorizationEpoch;
            reporting = Task.Run(() => client.Heartbeat(payload));
        }

        private void EnsureNodeRuntime(HubSyncClient client)
        {
            string origin;
            Map manifest = client.RuntimeManifest(out origin);
            if (!manifest.Flag("available")) throw new InvalidDataException();
            string sha = manifest.Text("sha256").Trim();
            if (sha.Length != 64) throw new InvalidDataException();
            string stage = store.Staging();
            try
            {
                string zip = Path.Combine(stage, "node-runtime.zip");
                client.DownloadRuntimeToFile(origin, manifest, zip);
                NodeRuntime.InstallFromZip(zip, settings.Runtime, sha);
            }
            finally { VersionStore.Cleanup(stage); }
        }

        private void ManageRuntime()
        {
            if (runtimeTask != null)
            {
                if (!runtimeTask.IsCompleted) return;
                var done = runtimeTask;
                runtimeTask = null;
                try
                {
                    done.GetAwaiter().GetResult();
                    Log("runtime_ready");
                    worker.Reset();
                    updates.ResetNodeMissing();
                    nextRuntimeAttempt = 0;
                    nextHeartbeat = 0;
                    if (store.Current == null && hub != null) updates.Bootstrap(hub);
                }
                catch
                {
                    Log("runtime_download_failed");
                    nextRuntimeAttempt = Now + 60000;
                }
                return;
            }
            if ((!worker.NodeMissing && !updates.NodeMissing) || hub == null || Now < nextRuntimeAttempt) return;
            Log("runtime_downloading");
            var client = hub;
            nextHeartbeat = 0;
            runtimeTask = Task.Run(() => EnsureNodeRuntime(client));
        }

        private void Tick()
        {
            Action command;
            for (int i = 0; i < 8 && commands.TryDequeue(out command); i++) command();
            if (stopping) return;
            RefreshSession();
            Sync();
            if (CanRun)
            {
                ManageRuntime();
                if (runtimeTask == null)
                {
                    updates.Tick();
                    if (!updates.CheckingHealth)
                    {
                        bool poll = Now >= nextProbe;
                        if (poll) nextProbe = Now + 2000;
                        worker.Monitor(poll);
                    }
                }
            }
            else Suspend();
            Heartbeat();
        }

        // All mutations of process ownership, user intent and version pointers
        // are serialized on the mutex-owning thread, including SCM notifications.
        internal void Run()
        {
            using (var mutex = new Mutex(false, settings.MutexName))
            {
                try { if (!mutex.WaitOne(0)) throw new InvalidOperationException("already_running"); }
                catch (AbandonedMutexException) { }
                try
                {
                    settings.Save();
                    using (launcher = new UserSessionLauncher(settings.Service, settings.Sid, settings.Home,
                        settings.Node, NodeRuntime.BundledPath(settings.Runtime)))
                    {
                        store = new VersionStore(settings.Runtime);
                        worker = new WorkerProcess(settings, launcher, store, Log);
                        updates = new UpdateCoordinator(store, worker, launcher, Log);
                        using (new ServiceIpc(settings, Request))
                        {
                            Log("supervisor_started");
                            try
                            {
                                while (!stopping)
                                {
                                    try { Tick(); }
                                    catch { Log("supervisor_cycle_failed"); }
                                    if (!stopping) wake.WaitOne(200);
                                }
                            }
                            finally { Suspend(); }
                        }
                    }
                }
                finally { mutex.ReleaseMutex(); }
            }
        }
    }
}
