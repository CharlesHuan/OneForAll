using System;
using System.Diagnostics;
using System.IO;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    // The process handle, fresh IPC filename and PID must all belong to this launch.
    internal sealed class WorkerProcess
    {
        private readonly RuntimeSettings settings;
        private readonly UserSessionLauncher launcher;
        private readonly VersionStore store;
        private readonly Action<string> log;
        private Process child;
        private string ipc;
        private readonly Stopwatch age = new Stopwatch();
        private readonly Stopwatch backoff = new Stopwatch();
        private int delay, failures, misses;
        private bool ready;
        private static readonly int[] intervals = { 5, 15, 30, 60 };
        internal bool Alive { get { return child != null && !child.HasExited; } }
        internal bool Started { get { return child != null; } }
        internal int Pid { get { return Alive ? child.Id : 0; } }
        internal bool ReloadPending;
        internal bool NodeMissing { get; private set; }
        internal string Error = "";
        internal Map Status { get; private set; }

        internal WorkerProcess(RuntimeSettings settings, UserSessionLauncher launcher, VersionStore store, Action<string> log)
        {
            this.settings = settings;
            this.launcher = launcher;
            this.store = store;
            this.log = log;
        }
        internal bool Start()
        {
            if (child != null || store.Current == null) throw new InvalidOperationException();
            ipc = Path.Combine(settings.Profile, "remote-" + Guid.NewGuid().ToString("N") + ".ipc.json");
            child = launcher.Start(store.Entry(store.Current), "--config", settings.ConfigFile, "--ipc-file", ipc,
                "--lock-file", Path.Combine(settings.Profile, "remote-host.lock"),
                "--data-dir", Path.Combine(settings.Profile, "remote-host"), "--service-mode", settings.Mode);
            if (child == null) return false;
            age.Restart();
            ReloadPending = false;
            NodeMissing = false;
            Error = "";
            misses = 0;
            ready = false;
            log("worker_started");
            return true;
        }
        private Map Call(string operation)
        {
            if (!Alive) throw new InvalidOperationException();
            // Scope user impersonation strictly to reading the private IPC file.
            // HttpWebRequest must run under the service identity, never an impersonated WTS token.
            Map endpoint;
            using (launcher.ImpersonateUser()) endpoint = Json.Read(ipc);
            return Http.Worker(endpoint, child.Id, store.Current.Version, operation);
        }
        internal Map Probe()
        {
            try { Status = Call("status"); ready = true; }
            catch { Status = null; }
            return Status;
        }

        // M2 holds admission closed even if drain times out. Resume via reload
        // on cancellation or a race with a newly admitted task.
        internal bool Drain()
        {
            try
            {
                if (Call("drain").Flag("can_update")) return true;
            }
            catch { }
            ReloadPending = true;
            return false;
        }
        internal bool Stop(bool updating = false)
        {
            if (child == null) return true;
            if (Alive)
            {
                bool acknowledged = false;
                try { acknowledged = Call("shutdown").Flag("ok"); }
                catch
                {
                    if (updating && Alive) { ReloadPending = true; return false; }
                }
                if (!child.WaitForExit(acknowledged ? 4000 : 100))
                {
                    if (updating) { ReloadPending = true; return false; }
                    try { child.Kill(); }
                    catch (InvalidOperationException) { }
                    child.WaitForExit(2000);
                }
            }
            child.Dispose();
            child = null;
            Status = null;
            try { using (launcher.ImpersonateUser()) File.Delete(ipc); }
            catch { log("ipc_cleanup_deferred"); }
            log("worker_stopped");
            return true;
        }
        internal void Reset()
        {
            delay = failures = 0;
            NodeMissing = false;
            Error = "";
        }
        private void Failed(string error)
        {
            Error = error;
            Stop();
            delay = intervals[Math.Min(failures++, intervals.Length - 1)];
            backoff.Restart();
            log(error + " restart_in_seconds=" + delay);
        }
        internal void Monitor(bool poll)
        {
            if (Started && !Alive) Failed("worker_exited");
            if (!Started)
            {
                if (store.Current == null || backoff.Elapsed.TotalSeconds < delay) return;
                try { Start(); }
                catch (NodeRuntimeMissingException)
                {
                    NodeMissing = true;
                    Failed("node_runtime_missing");
                }
                catch { Failed("worker_start_failed"); }
                return;
            }
            if (ReloadPending)
            {
                try { Call("reload-config"); ReloadPending = false; Error = ""; }
                catch { Error = "reload_failed"; }
            }
            if (!poll) return;
            bool warming = !ready && age.Elapsed.TotalSeconds < 15;
            if (Probe() == null)
            {
                if (!warming && ++misses >= 3) Failed("worker_ipc_unresponsive");
                return;
            }
            misses = 0;
            if (age.Elapsed.TotalSeconds >= 120) Reset();
        }
    }
}
