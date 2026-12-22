using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal sealed class UpdateCoordinator
    {
        private readonly VersionStore store;
        private readonly WorkerProcess worker;
        private readonly UserSessionLauncher launcher;
        private readonly Action<string> log;
        private Task<Release> preparation;
        private CancellationTokenSource cancel;
        private bool applying;
        private volatile string target = "";
        internal string Target { get { return target; } }
        internal string Result { get; private set; }
        private Release ready;
        private readonly Stopwatch health = new Stopwatch();
        private readonly Stopwatch retry = new Stopwatch();
        private int successes;
        private volatile string state = "idle";
        internal string State { get { return state; } }
        internal string Error { get; private set; }
        internal bool NodeMissing { get; private set; }
        internal bool CheckingHealth { get { return health.IsRunning; } }

        internal UpdateCoordinator(VersionStore store, WorkerProcess worker, UserSessionLauncher launcher, Action<string> log)
        {
            this.store = store;
            this.worker = worker;
            this.launcher = launcher;
            this.log = log;
            Error = "";
            Result = "";
            if (store.Interrupted != null) RolledBack("interrupted_update");
        }
        private void Transition(string next)
        {
            if (state != next) log("update_" + next);
            state = next;
        }
        private void RolledBack(string reason)
        {
            Error = reason;
            Result = "rolled_back";
            Transition("rolled_back");
        }
        internal void ResetNodeMissing() { NodeMissing = false; if (Error == "node_runtime_missing") Error = ""; }
        internal void Bootstrap(HubSyncClient hub)
        {
            if (store.Current == null && !store.BlockListFailed) Begin(hub, true, "");
        }
        internal bool Begin(HubSyncClient hub, bool apply, string expected)
        {
            if (preparation != null || ready != null || CheckingHealth) return false;
            applying = apply;
            Error = Result = target = "";
            NodeMissing = false;
            Transition("checking");
            cancel = new CancellationTokenSource();
            preparation = Task.Run(() => Prepare(hub, apply, expected, cancel.Token));
            return true;
        }

        private sealed class RejectedRelease : Exception
        {
            internal readonly string Code;
            internal RejectedRelease(string code) { Code = code; }
        }
        // Keep downloading and preflight off the supervision thread. Only the
        // supervision thread may drain the active worker or move the pointers.
        private Release Prepare(HubSyncClient hub, bool apply, string expected, CancellationToken token)
        {
            string origin;
            Map manifest = hub.Manifest(out origin);
            if (!manifest.Flag("available")) throw new RejectedRelease("release_unavailable");
            var release = new Release(manifest.Text("version"), manifest.Text("sha256"));
            target = release.Version;
            if (expected != "" && expected != release.Version) throw new RejectedRelease("release_changed");
            if (store.Current != null && (store.Current.Version == release.Version ||
                new Version(store.Current.Version.Split('-')[0]) > new Version(release.Version.Split('-')[0]))) return null;
            if (store.BlockListFailed || store.IsBlocked(release)) throw new RejectedRelease("release_blocked");
            string minimum = manifest.Text("min_client_version");
            if (minimum != "" && new Version(minimum) > new Version(RuntimeSettings.ClientVersion))
                throw new NotSupportedException();
            long size = manifest.Number("size_bytes");
            if (size <= 0 || size > VersionStore.MaxBundle) throw new InvalidDataException();
            token.ThrowIfCancellationRequested();
            if (!apply) return release;
            Transition("downloading");
            string stage = store.Staging();
            try
            {
                string zip = Path.Combine(stage, "download.zip");
                byte[] data = hub.Download(origin, manifest);
                File.WriteAllBytes(zip, data);
                token.ThrowIfCancellationRequested();
                Transition("verifying");
                if (data.LongLength != size || Json.Digest(data) != release.Sha ||
                    VersionStore.Unpack(zip, stage) != release.Version) throw new InvalidDataException();
                File.Delete(zip);
                token.ThrowIfCancellationRequested();
                using (var check = launcher.Start(Path.Combine(stage, VersionStore.Script), "--self-test"))
                {
                    if (check == null) throw new InvalidOperationException();
                    var timer = Stopwatch.StartNew();
                    while (!check.WaitForExit(200))
                    {
                        if (!token.IsCancellationRequested && timer.Elapsed.TotalSeconds <= 30) continue;
                        check.Kill();
                        check.WaitForExit(2000);
                        token.ThrowIfCancellationRequested();
                        throw new TimeoutException();
                    }
                    if (check.ExitCode != 0) throw new InvalidDataException();
                }
                token.ThrowIfCancellationRequested();
                store.Publish(stage, release);
                return release;
            }
            finally { VersionStore.Cleanup(stage); }
        }
        private void FinishPreparation()
        {
            if (preparation == null || !preparation.IsCompleted) return;
            try
            {
                var candidate = preparation.GetAwaiter().GetResult();
                if (cancel.IsCancellationRequested) return;
                if (candidate == null || !applying)
                {
                    Result = candidate == null ? "up_to_date" : "available";
                    Transition("idle");
                    return;
                }
                ready = candidate;
                Error = "";
                retry.Reset();
                Transition("waiting_for_idle");
            }
            catch (Exception ex)
            {
                if (cancel.IsCancellationRequested) return;
                var rejected = ex as RejectedRelease;
                if (rejected != null) Error = rejected.Code;
                else if (ex is NodeRuntimeMissingException)
                {
                    NodeMissing = true;
                    Error = "node_runtime_missing";
                }
                else
                {
                    Error = ex is NotSupportedException ? "client_upgrade_required" :
                        state == "verifying" ? "bundle_verification_failed" : "release_fetch_failed";
                }
                log(Error);
                Result = "failed";
                Transition("idle");
            }
            finally
            {
                if (cancel.IsCancellationRequested) Transition("idle");
                preparation = null;
                cancel.Dispose();
                cancel = null;
            }
        }
        internal void Cancel()
        {
            if (preparation != null || ready != null || CheckingHealth) Result = "cancelled";
            if (cancel != null) cancel.Cancel();
            FinishPreparation();
            ready = null;
            if (CheckingHealth)
            {
                worker.Stop();
                store.Rollback(false);
                health.Reset();
            }
            if (State != "rolled_back") Transition("idle");
        }
        internal void Tick()
        {
            FinishPreparation();
            if (CheckingHealth)
            {
                if (!worker.Alive || health.Elapsed.TotalSeconds >= 15)
                {
                    FailHealth();
                    return;
                }
                if (retry.ElapsedMilliseconds < 400) return;
                retry.Restart();
                var result = worker.Probe();
                if (result == null) { successes = 0; return; }
                if (result.Text("state") == "error" || result.Text("state") == "disabled")
                {
                    FailHealth();
                    return;
                }
                if (++successes >= 2 && worker.Alive && health.Elapsed.TotalSeconds < 15)
                {
                    store.Commit();
                    worker.Reset();
                    health.Reset();
                    Result = "updated";
                    Transition("idle");
                }
                return;
            }
            if (ready == null || (retry.IsRunning && retry.ElapsedMilliseconds < 2000)) return;
            retry.Restart();
            if (worker.Started)
            {
                var status = worker.Probe();
                // A release cannot opt out of the local user's active-task protection.
                if (status == null || !status.Flag("can_update") || status.Number("active_tasks") != 0) return;
                Transition("draining");
                if (!worker.Drain() || !worker.Stop(true))
                {
                    Transition("waiting_for_idle");
                    return;
                }
            }
            Transition("installing");
            try
            {
                store.Switch(ready);
                health.Restart();
                retry.Restart();
                successes = 0;
                Transition("health_check");
                if (!worker.Start()) throw new InvalidOperationException();
            }
            catch
            {
                if (CheckingHealth) FailHealth();
                else
                {
                    Error = "switch_failed";
                    Result = "failed";
                    Transition("idle");
                }
            }
            finally { ready = null; }
        }
        private void FailHealth()
        {
            worker.Stop();
            store.Rollback(true);
            worker.Reset();
            health.Reset();
            RolledBack("worker_health_check_failed");
            // Monitor starts the old version immediately, subject to the same authorization gate.
        }
    }
}
