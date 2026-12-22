using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.RegularExpressions;

namespace EvaHub.Remote
{
    internal sealed class NodeRuntimeMissingException : FileNotFoundException
    {
        internal NodeRuntimeMissingException() : base("Node.js 20+ runtime is missing.") { }
    }

    // Manages verification and atomic installation of the portable Windows x64 Node.js runtime.
    // Compiled into both EvaHubRemoteService.exe and EVA-Hub-Connect.exe.
    internal static class NodeRuntime
    {
        internal const int MinMajor = 20;
        internal const int MaxArchive = 128 << 20;
        internal const int MaxExecutable = 256 << 20;
        internal const string Component = "node_win_x64";
        internal const string ExecutableName = "node.exe";
        internal const string MetadataName = "runtime.json";
        internal const string DefaultArtifact = "node-win-x64.zip";

        private static readonly Regex VersionPattern = new Regex(@"\Av([0-9]+)\.([0-9]+)\.([0-9]+)(?:[-+][^\r\n\s]+)?\z",
            RegexOptions.CultureInvariant);
        private static readonly Regex PlainVersionPattern = new Regex(@"\A([0-9]+)\.([0-9]+)\.([0-9]+)(?:[-+][^\r\n\s]+)?\z",
            RegexOptions.CultureInvariant);
        private static readonly ConcurrentDictionary<string, bool> Cache = new ConcurrentDictionary<string, bool>(StringComparer.Ordinal);

        internal static string BundledDirectory(string runtimeRoot)
        {
            return Path.Combine(runtimeRoot, "runtime", "node");
        }

        internal static string BundledPath(string runtimeRoot)
        {
            return Path.Combine(BundledDirectory(runtimeRoot), ExecutableName);
        }

        internal static IEnumerable<string> CandidatesInPath(string pathEnv)
        {
            if (String.IsNullOrWhiteSpace(pathEnv)) yield break;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string item in pathEnv.Split(';'))
            {
                string dir = item.Trim().Trim('"').Replace('/', '\\');
                if (dir.Length < 3 || dir[1] != ':' || dir[2] != '\\' || dir.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
                    continue;
                string candidate;
                try { candidate = Path.GetFullPath(Path.Combine(dir, ExecutableName)); }
                catch { continue; }
                if (seen.Add(candidate) && File.Exists(candidate)) yield return candidate;
            }
        }

        internal static bool ParseUsableVersion(string output)
        {
            string line = (output ?? "").Trim();
            Match m = VersionPattern.Match(line);
            int major;
            return m.Success && Int32.TryParse(m.Groups[1].Value, out major) && major >= MinMajor;
        }

        internal static bool IsUsableNode(string exePath, Func<string, bool> probe = null)
        {
            if (String.IsNullOrWhiteSpace(exePath)) return false;
            string full;
            try { full = Path.GetFullPath(exePath); }
            catch { return false; }
            if (full.StartsWith(@"\\") || full.IndexOf(':', 2) >= 0 || !File.Exists(full)) return false;
            FileInfo info;
            try
            {
                info = new FileInfo(full);
                if (!info.Exists || info.Length <= 0) return false;
            }
            catch { return false; }
            string key = full.ToLowerInvariant() + "|" + info.Length + "|" + info.LastWriteTimeUtc.Ticks;
            bool cached;
            if (Cache.TryGetValue(key, out cached)) return cached;
            bool ok = probe != null ? probe(full) : ProbeNodeVersion(full);
            if (Cache.Count > 64) Cache.Clear();
            Cache[key] = ok;
            return ok;
        }

        private static bool ProbeNodeVersion(string fullPath)
        {
            try
            {
                var start = new ProcessStartInfo(fullPath, "--version") {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    WorkingDirectory = Path.GetDirectoryName(fullPath)
                };
                using (var process = Process.Start(start))
                {
                    if (process == null) return false;
                    var output = process.StandardOutput.ReadLineAsync();
                    if (!process.WaitForExit(5000))
                    {
                        try { process.Kill(); } catch { }
                        return false;
                    }
                    if (process.ExitCode != 0 || !output.Wait(1000)) return false;
                    return ParseUsableVersion(output.Result);
                }
            }
            catch { return false; }
        }

        internal static string FindSystemNode(string pathEnv)
        {
            foreach (string candidate in CandidatesInPath(pathEnv))
                if (IsUsableNode(candidate)) return candidate;
            return null;
        }

        internal static string FileSha256Upper(string path)
        {
            using (var sha = SHA256.Create())
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToUpperInvariant();
        }

        private static void RejectLink(string path)
        {
            if (Directory.Exists(path) || File.Exists(path))
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new UnauthorizedAccessException("Runtime path contains an unsupported reparse point.");
        }

        internal static string InstallFromZip(string zipPath, string runtimeRoot, string expectedSha = null)
        {
            if (String.IsNullOrWhiteSpace(zipPath) || String.IsNullOrWhiteSpace(runtimeRoot))
                throw new ArgumentException();
            string fullZip = Path.GetFullPath(zipPath);
            string fullRoot = Path.GetFullPath(runtimeRoot);
            RejectLink(fullZip);
            RejectLink(fullRoot);
            var zipInfo = new FileInfo(fullZip);
            if (!zipInfo.Exists || zipInfo.Length <= 0 || zipInfo.Length > MaxArchive)
                throw new InvalidDataException("Invalid runtime archive size.");
            if (!String.IsNullOrEmpty(expectedSha))
            {
                string actualSha = FileSha256Upper(fullZip);
                if (!String.Equals(actualSha, expectedSha.Trim(), StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Runtime archive digest mismatch.");
            }
            Directory.CreateDirectory(fullRoot);
            string runtimeParent = Path.Combine(fullRoot, "runtime");
            Directory.CreateDirectory(runtimeParent);
            RejectLink(runtimeParent);

            string stage = Path.Combine(runtimeParent, ".node-stage-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(stage);
            try
            {
                // Exact flat allowlist prevents zip-slip, symlinks, extra binaries, or duplicates.
                var allowed = new HashSet<string>(StringComparer.Ordinal) { MetadataName, ExecutableName };
                using (var archive = ZipFile.OpenRead(fullZip))
                {
                    foreach (var entry in archive.Entries)
                    {
                        long cap = entry.FullName == ExecutableName ? MaxExecutable : 64 * 1024;
                        if (!allowed.Remove(entry.FullName) || entry.Length <= 0 || entry.Length > cap)
                            throw new InvalidDataException("Unexpected entry in runtime archive.");
                        using (var input = entry.Open())
                        using (var output = new FileStream(Path.Combine(stage, entry.FullName), FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        {
                            var buffer = new byte[65536];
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
                if (allowed.Count != 0) throw new InvalidDataException("Incomplete runtime archive.");

                var meta = Json.Read(Path.Combine(stage, MetadataName));
                if (meta.Text("component") != Component || meta.Text("executable") != ExecutableName)
                    throw new InvalidDataException("Unexpected runtime metadata.");
                string ver = meta.Text("version").TrimStart('v', 'V');
                Match vm = PlainVersionPattern.Match(ver);
                int major;
                if (!vm.Success || !Int32.TryParse(vm.Groups[1].Value, out major) || major < MinMajor)
                    throw new InvalidDataException("Unsupported Node.js runtime version.");
                string nodeSha = meta.Text("node_sha256").Trim();
                if (!Regex.IsMatch(nodeSha, @"\A[0-9a-fA-F]{64}\z"))
                    throw new InvalidDataException("Missing runtime executable digest.");

                string stagedExe = Path.Combine(stage, ExecutableName);
                if (!String.Equals(FileSha256Upper(stagedExe), nodeSha, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Runtime executable digest mismatch.");
                if (!IsUsableNode(stagedExe))
                    throw new InvalidDataException("Runtime executable self-check failed.");

                string destination = BundledDirectory(fullRoot);
                RejectLink(destination);
                string backup = null;
                if (Directory.Exists(destination))
                {
                    backup = Path.Combine(runtimeParent, ".node-old-" + Guid.NewGuid().ToString("N"));
                    Directory.Move(destination, backup);
                }
                try
                {
                    Directory.Move(stage, destination);
                    stage = null;
                }
                catch
                {
                    if (backup != null && !Directory.Exists(destination) && Directory.Exists(backup))
                        try { Directory.Move(backup, destination); } catch { }
                    throw;
                }
                if (backup != null) VersionStore.Cleanup(backup);
                return BundledPath(fullRoot);
            }
            finally
            {
                if (stage != null) VersionStore.Cleanup(stage);
            }
        }
    }
}
