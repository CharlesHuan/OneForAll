using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text.RegularExpressions;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal sealed class Release
    {
        internal readonly string Version, Sha;
        internal object Pointer { get { return new { version = Version, sha256 = Sha }; } }

        internal Release(string version, string sha)
        {
            if (!Regex.IsMatch(version, @"\A[0-9]+(?:\.[0-9]+){1,3}(?:-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)?\z") ||
                version.Length > 64 || !Regex.IsMatch(sha, @"\A[0-9a-fA-F]{64}\z")) throw new InvalidDataException();
            Version = version;
            Sha = sha.ToUpperInvariant();
        }
        internal bool Matches(Map data)
        {
            return data.Text("version") == Version && data.Text("sha256").ToUpperInvariant() == Sha;
        }
    }

    // Only version pointers change during a switch. The service executable used by SCM
    // lives outside this tree and is never replaced with bytes received from a user URL.
    internal sealed class VersionStore
    {
        internal const string Script = "eva-remote-host.mjs";
        internal const int MaxBundle = 32 << 20;
        internal readonly string Root;
        private readonly string versions, current, previous, blocked, pending;
        internal Release Current { get; private set; }
        internal Release Interrupted { get; private set; }
        internal bool BlockListFailed { get; private set; }

        internal VersionStore(string root)
        {
            Root = root;
            versions = Path.Combine(root, "versions");
            Directory.CreateDirectory(versions);
            current = Path.Combine(root, "current.json");
            previous = Path.Combine(root, "previous.json");
            blocked = Path.Combine(root, "blocked.json");
            pending = Path.Combine(root, "pending.json");
            Current = Read(current);
            if (File.Exists(pending))
            {
                Release candidate = Read(pending);
                if (Current != null && candidate.Version == Current.Version && candidate.Sha == Current.Sha)
                {
                    Interrupted = candidate;
                    Rollback(true);
                }
                else
                {
                    // A previous rollback may have restored current.json just before an I/O failure.
                    if (Json.Read(pending).Flag("failed")) Block(candidate);
                    if (!BlockListFailed) File.Delete(pending);
                }
            }
        }
        private static Release Read(string file)
        {
            if (!File.Exists(file)) return null;
            var data = Json.Read(file);
            return new Release(data.Text("version"), data.Text("sha256"));
        }
        internal string DirectoryOf(Release release) { return Path.Combine(versions, release.Version); }
        internal string Entry(Release release) { return Path.Combine(DirectoryOf(release), Script); }
        private List<Map> Blocked()
        {
            return File.Exists(blocked) ? Json.Read(blocked).Items("blocked").OfType<Map>().ToList() : new List<Map>();
        }
        internal bool IsBlocked(Release release) { return Blocked().Any(release.Matches); }

        internal void Switch(Release next)
        {
            if (Current == null) File.Delete(previous);
            else Json.Write(previous, Current.Pointer);
            Json.Write(pending, next.Pointer);
            Json.Write(current, next.Pointer);
            Current = next;
        }
        internal void Commit() { File.Delete(pending); }
        private void Block(Release failed)
        {
            try
            {
                var bad = Blocked();
                if (!bad.Any(failed.Matches))
                {
                    bad.Add(new Map { {"version", failed.Version}, {"sha256", failed.Sha} });
                    Json.Write(blocked, new { blocked = bad });
                }
            }
            // Failing closed for updates must never prevent restarting the prior worker.
            catch { BlockListFailed = true; }
        }
        internal void Rollback(bool failure)
        {
            var prior = Read(previous);
            if (failure)
            {
                Block(Current);
                if (BlockListFailed)
                {
                    try { Json.Write(pending, new { version = Current.Version, sha256 = Current.Sha, failed = true }); }
                    catch (IOException) { }
                    catch (UnauthorizedAccessException) { }
                }
            }
            if (prior == null) File.Delete(current);
            else Json.Write(current, prior.Pointer);
            Current = prior;
            if (!BlockListFailed) File.Delete(pending);
        }

        internal string Staging()
        {
            string path = Path.Combine(Root, ".stage-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(path);
            return path;
        }
        internal static void Cleanup(string path)
        {
            try { Directory.Delete(path, true); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
        internal static string Unpack(string zip, string stage)
        {
            // Exact flat allowlist excludes ../, drive/UNC/ADS names, symlinks and duplicates.
            var allowed = new HashSet<string> { "bundle.json", Script, "EvaHubRemoteService.exe" };
            using (var archive = ZipFile.OpenRead(zip))
            {
                foreach (var entry in archive.Entries)
                {
                    if (!allowed.Remove(entry.FullName) || entry.Length <= 0 || entry.Length > MaxBundle)
                        throw new InvalidDataException();
                    using (var input = entry.Open())
                    using (var output = new FileStream(Path.Combine(stage, entry.FullName), FileMode.CreateNew))
                    {
                        var buffer = new byte[32768];
                        int count;
                        while ((count = input.Read(buffer, 0, buffer.Length)) != 0)
                        {
                            if (output.Length + count > entry.Length) throw new InvalidDataException();
                            output.Write(buffer, 0, count);
                        }
                        if (output.Length != entry.Length) throw new InvalidDataException();
                    }
                }
            }
            if (allowed.Contains(Script) || allowed.Contains("bundle.json")) throw new InvalidDataException();
            return Json.Read(Path.Combine(stage, "bundle.json")).Text("version");
        }

        internal void Publish(string stage, Release release)
        {
            string destination = DirectoryOf(release);
            if (Directory.Exists(destination))
            {
                // A corrected build may reuse the version number of a rolled-back release.
                if (Current != null && String.Equals(Current.Version, release.Version, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException();
                string stale = Path.Combine(Root, ".unused-" + Guid.NewGuid().ToString("N"));
                Directory.Move(destination, stale);
                Cleanup(stale);
            }
            Directory.Move(stage, destination);
        }
        internal void Bootstrap(string zip)
        {
            if (new FileInfo(zip).Length > MaxBundle) throw new InvalidDataException();
            string stage = Staging();
            try
            {
                string version = Unpack(zip, stage);
                var release = new Release(version, Json.Digest(File.ReadAllBytes(zip)));
                if (Current != null && Current.Version == release.Version && Current.Sha == release.Sha) return;
                Publish(stage, release);
                Json.Write(current, release.Pointer);
                Current = release;
            }
            finally { Cleanup(stage); }
        }
    }
}
