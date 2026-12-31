using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using EvaHubConnect;
using GitRelease = EvaHub.Remote.GitRelease;

// A console-mode stand-in for the supervisor lets the test check the actual child window
// and the command received over an isolated pipe. No registry or service changes.
static class WindowsDaemonLogin
{
    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    static extern IntPtr GetConsoleWindow();

    public static int Main(string[] args)
    {
        if (args.Length > 0)
        {
            if (args[0] != "--run-user-daemon") return 1;
            using (var pipe = new System.IO.Pipes.NamedPipeServerStream(args.Last(),
                System.IO.Pipes.PipeDirection.InOut, 1, System.IO.Pipes.PipeTransmissionMode.Byte,
                System.IO.Pipes.PipeOptions.Asynchronous))
            {
                if (!pipe.WaitForConnectionAsync().Wait(5000)) return 1;
                string command = new StreamReader(pipe).ReadLine();
                bool valid = GetConsoleWindow() == IntPtr.Zero && command == "{\"command\":\"status\"}";
                if (valid) File.WriteAllText("login.ok", "ok");
                byte[] reply = Encoding.ASCII.GetBytes(valid ? "{\"ok\":true}\n" : "{\"ok\":false}\n");
                pipe.Write(reply, 0, reply.Length);
                pipe.WaitForPipeDrain();
                return valid ? 0 : 1;
            }
        }

        string root = Path.Combine(Environment.CurrentDirectory, "isolated state");
        string path = Path.Combine(root, "remote", "daemon", "EvaHubRemoteService.exe");
        string pipeName = "Test.Remote." + Guid.NewGuid().ToString("N");
        string self = typeof(WindowsDaemonLogin).Assembly.Location;
        var client = new RemoteServiceClient(pipeName + ".service", pipeName, root, root);
        string old = "\"" + path + "\" --run-user-daemon --state-dir \"" + root + "\" --pipe-name \"" + pipeName + "\"";
        string next = "\"" + self + "\" --remote-at-logon";
        if (client.DaemonLoginCommand(old, self) != next || client.DaemonLoginCommand(null, self) != null ||
            client.DaemonLoginCommand(old + " --custom", self) != null || client.DaemonLoginCommand(next, self) != null)
            return 2;
        Directory.CreateDirectory(Path.GetDirectoryName(path));
        string settings = EvaHub.Remote.RuntimeSettings.SettingsFile(root);
        File.WriteAllText(path, "");
        File.WriteAllText(settings, "{\"auto_start\":false}");
        client.RunDaemonAtLogon(); // Disabled, must not try starting the invalid file.
        File.Copy(self, path, true);
        File.WriteAllText(settings, "{\"auto_start\":true,\"desired_state\":\"stopped\"}");
        client.RunDaemonAtLogon();
        return File.Exists(Path.Combine(Path.GetDirectoryName(path), "login.ok")) ? 0 : 3;
    }
}

// Exercises the real client protocol in memory, without opening a socket or loading a user profile.
static class ChatSnapshotTests
{
    static void Check(bool ok)
    {
        if (!ok) throw new Exception("Unexpected snapshot transfer or client state");
    }

    static ParsedChat Example(int n)
    {
        var chat = new ParsedChat { ChatId = "demo", Title = "title", Summary = "summary", Archived = true };
        for (int i = 1; i <= n; i++)
        {
            var message = new Dictionary<string, object> {
                { "seq", i }, { "role", "assistant" }, { "content", "item:" + i }
            };
            if (i == 1)
            {
                message["role"] = "user";
                message["author"] = "张三";
                message["created_at"] = 1700000000L;
                message["content"] = "汉字：🌊\nline";
            }
            chat.Messages.Add(message);
        }
        return chat;
    }

    static HttpReply Receipt(int next, bool done)
    {
        var response = new Dictionary<string, object> {
            { "ok", true }, { "complete", done }, { "next_seq", next }
        };
        if (done) response["stored_messages"] = next - 1;
        else response["upload_id"] = "pending";
        return new HttpReply { Ok = true, Status = 200, Body = JsonUtil.NewSerializer().Serialize(response) };
    }

    static void Reject<T>(Action operation, string hint = "") where T : Exception
    {
        try { operation(); }
        catch (T ex)
        {
            Check(ex.Message.Contains(hint) && !ex.Message.Contains("unsafe-response-data"));
            return;
        }
        throw new Exception("Client accepted unsafe input or an invalid receipt");
    }

    static void InterruptedUpload()
    {
        var chat = Example(161);
        int next = 1, begins = 0, batches = 0;
        bool cancel = false;
        Func<string, string, HttpReply> transport = (path, body) => {
            Check(path == "/api/chats/snapshot");
            var d = JsonUtil.NewSerializer().Deserialize<Dictionary<string, object>>(body);
            Check((string)d["chat_id"] == "demo" && (string)d["source"] == "codex" && !d.ContainsKey("replace"));
            if ((string)d["action"] == "begin")
            {
                begins++;
                Check((string)d["project"] == "new" && (bool)d["archived"] && (int)d["total_messages"] == 161);
                Check((string)d["sha256"] == "d624bb45a4c9ab47a0a062ca95bee7e7c061f907f6d2732828a617fe638e4823");
                return Receipt(next, next == 162);
            }
            Check((string)d["action"] == "batch" && (string)d["upload_id"] == "pending");
            var list = (ArrayList)d["messages"];
            Check(list.Count == Math.Min(80, 162 - next));
            foreach (Dictionary<string, object> m in list) Check((int)m["seq"] == next++);
            if (++batches == 1) cancel = true;
            if (next == 162) throw new IOException("Lost the last reply");
            return Receipt(next, false);
        };
        Func<int> send = () => ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "new", () => cancel, transport);
        Reject<OperationCanceledException>(() => send());
        Check(next == 81 && batches == 1);
        cancel = false;
        Reject<IOException>(() => send(), "Lost the last reply");
        Check(next == 162 && batches == 3);
        Check(send() == 161 && begins == 3 && batches == 3);
    }

    static void InvalidReceipts()
    {
        var chat = Example(161);
        foreach (var invalid in new[] {
            Receipt(0, false), Receipt(162, false), Receipt(81, true), Receipt(163, true),
            new HttpReply { Ok = true, Status = 200, Body = "unsafe-response-data" },
            new HttpReply { Ok = true, Status = 200, Body = "{\"ok\":true,\"complete\":false,\"next_seq\":1}" },
            new HttpReply { Ok = true, Status = 200, Body = "{\"ok\":true,\"complete\":true,\"next_seq\":162,\"stored_messages\":159}" },
            new HttpReply { Status = 409, Body = "unsafe-response-data" }
        }) Reject<IOException>(() => ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "", null, (p, b) => invalid));
        int calls = 0;
        Reject<IOException>(() => ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "", null, (p, b) => {
            Check(++calls == 1 && p == "/api/chats/snapshot");
            return new HttpReply { Status = 404, Body = "unsafe-response-data" };
        }), "升级服务端");
        foreach (var invalid in new[] {
            Receipt(1, false), Receipt(82, false), Receipt(162, true),
            new HttpReply { Ok = true, Status = 200, Body = "{\"ok\":true,\"complete\":false,\"next_seq\":81,\"upload_id\":\"changed\"}" }
        })
        {
            calls = 0;
            Reject<IOException>(() => ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "", null,
                (p, b) => ++calls == 1 ? Receipt(1, false) : invalid));
            Check(calls == 2);
        }
    }

    static void Limits()
    {
        var chat = Example(4);
        foreach (var m in chat.Messages) m["content"] = new string('"', 512 * 1024);
        int next = 1;
        int sent = ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "", null, (p, b) => {
            Check(Encoding.UTF8.GetByteCount(b) <= 4 * 1024 * 1024);
            var d = JsonUtil.NewSerializer().Deserialize<Dictionary<string, object>>(b);
            if (d.ContainsKey("messages"))
            {
                foreach (Dictionary<string, object> m in (ArrayList)d["messages"])
                {
                    Check((int)m["seq"] == next++ && ((string)m["content"]).Length == 512 * 1024);
                }
            }
            return Receipt(next, next == 5);
        });
        Check(next == 5 && sent == 4);
        Func<string, string, HttpReply> noRequest = (p, b) => { throw new Exception("Should not send a request"); };
        chat.Messages[0]["content"] = new string('汉', 175000);
        Reject<InvalidDataException>(() => ChatSyncEngine.UploadParsedChat(chat, "codex", "full", "", null, noRequest));
        Reject<InvalidDataException>(() => ChatSyncEngine.UploadParsedChat(Example(0), "codex", "full", "", null, noRequest));
        var gap = Example(2);
        gap.Messages[1]["seq"] = 3;
        Reject<InvalidDataException>(() => ChatSyncEngine.UploadParsedChat(gap, "codex", "full", "", null, noRequest));
        Check(ChatSyncEngine.UploadParsedChat(chat, "codex", "summary", "", null, (p, b) => {
            Check(p == "/api/chats/push" && !b.Contains("\"messages\""));
            return new HttpReply { Ok = true, Status = 200, Body = "{\"ok\":true}" };
        }) == 4);
    }

    static void LargeCodexRecords()
    {
        string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, Guid.NewGuid().ToString("N") + ".jsonl");
        var item = new LocalChatItem { Source = "codex", ChatId = "large", FilePath = path };
        string start = "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":\"";
        string small = start + "首条\"}}";
        string end = start + "最后一条\"}}";
        try
        {
            using (var writer = new StreamWriter(path, false, new UTF8Encoding(true)))
            {
                writer.Write(small + "\r\n");
                writer.Write("{\"replacement_history\":[{\"type\":\"response_item\",\"text\":\"");
                string block = new string('a', 65536);
                for (int i = 0; i < 275; i++) writer.Write(block);
                writer.Write("\"}],\"type\":\"compacted\"}\r");
                writer.Write("{\"payload\":{\"type\":\"function_call_output\",\"output\":\"" + new string('x', 300000)
                    + "\"},\"type\":\"response_item\"}\n");
                writer.Write("{\"pay\\u006coad\":{\"role\":\"assistant\",\"content\":[{\"type\":\"input_image\",\"image_url\":\""
                    + new string('x', 400000) + "\"},{\"text\":\"图片后的回复\"}],\"\\u0074ype\":\"message\"},\"\\u0074ype\":\"response_item\"}\n");
                writer.Write(end);
            }
            int checks = 0;
            Reject<OperationCanceledException>(() => ChatSyncEngine.ParseForSync(item, true, () => ++checks > 8));
            var parsed = ChatSyncEngine.ParseForSync(item, true);
            Check(parsed.Messages.Count == 3 && (string)parsed.Messages[0]["content"] == "首条" &&
                (string)parsed.Messages[1]["content"] == "图片后的回复" &&
                (string)parsed.Messages[2]["content"] == "最后一条" && (int)parsed.Messages[2]["seq"] == 3);
            // Invalid input cannot be skipped merely because it looks like a tool or compacted record.
            File.WriteAllText(path, small + "\n{\"type\":\"compacted\",\"text\":\"" + new string('a', 300000));
            Reject<InvalidDataException>(() => ChatSyncEngine.ParseForSync(item, true));
            File.WriteAllText(path, start + new string('x', 65535 - start.Length) + "中🌐\"}}\n",
                new UTF8Encoding(false));
            var split = ChatSyncEngine.ParseForSync(item, true);
            Check(split.Messages.Count == 1 && ((string)split.Messages[0]["content"]).EndsWith("中🌐"));
            // U+FFFE and U+FFFF are valid in JSON, but the framework's forward-only reader refuses them.
            string wide = new string('x', 300000) + "\uFFFE\uFFFF";
            File.WriteAllText(path, small + "\n{\"type\":\"response_item\",\"payload\":{\"type\":\"function_call_output\",\"output\":\""
                + wide + "\"}}\n" + start + wide + "\"}}\n" + end, new UTF8Encoding(false));
            foreach (bool complete in new[] { true, false })
            {
                var kept = ChatSyncEngine.ParseForSync(item, complete);
                Check(kept.Messages.Count == 3 && (string)kept.Messages[1]["content"] == wide);
            }
        }
        finally { File.Delete(path); }
    }

    // One record above the limit ends a complete upload. A summary still covers the other messages.
    static void OversizedRecord()
    {
        string path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, Guid.NewGuid().ToString("N") + ".jsonl");
        var item = new LocalChatItem { Source = "codex", ChatId = "oversized", FilePath = path };
        Func<string, string> message = text => "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":\"" + text + "\"}}";
        try
        {
            foreach (string last in new[] { "\n" + message("最后一条"), "" })
            {
                using (var writer = new StreamWriter(path, false, new UTF8Encoding(false)))
                {
                    writer.Write(message("首条") + "\n{\"type\":\"compacted\",\"text\":\"");
                    string block = new string('a', 1024 * 1024);
                    for (int i = 0; i < 64; i++) writer.Write(block);
                    writer.Write("\"}" + last);
                }
                Reject<InvalidDataException>(() => ChatSyncEngine.ParseForSync(item, true));
                var summary = ChatSyncEngine.ParseForSync(item);
                Check((string)summary.Messages[0]["content"] == "首条" && summary.Messages.Count == (last == "" ? 1 : 2));
                Check(last == "" || (string)summary.Messages[1]["content"] == "最后一条");
            }
        }
        finally { File.Delete(path); }
    }

    static void CompressedRecords()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string fixture = Path.Combine(root, "frame.zst");
        if (!File.Exists(fixture)) return;
        var frame = File.ReadAllBytes(fixture);
        string file = Path.Combine(root, Guid.NewGuid().ToString("N") + ".jsonl.zst");
        var item = new LocalChatItem { Source = "codex", ChatId = "compressed", FilePath = fixture };
        Func<int> nodeBytes = () => ZstdNative.ReadTool("node.exe", ZstdNative.NodeDecoder + "\"" + item.FilePath + "\"",
            new byte[65536], null).Sum(chunk => chunk.Count);
        Check(nodeBytes() > 65536);
        Check(ChatSyncEngine.ParseForSync(item, true).Messages.Count == 8000);
        item.FilePath = file;
        try
        {
            File.WriteAllBytes(file, frame.Take(frame.Length - 1).ToArray());
            Reject<InvalidDataException>(() => nodeBytes());
            Reject<InvalidDataException>(() => ChatSyncEngine.ParseForSync(item, true));
            File.WriteAllBytes(file, frame.Concat(frame).ToArray());
            Reject<InvalidDataException>(() => nodeBytes());
            // Native and CLI decoders read both frames. Node-only systems must reject a partial transcript.
            try { Check(ChatSyncEngine.ParseForSync(item, true).Messages.Count == 16000); }
            catch (InvalidDataException) { Check(!File.Exists(Path.Combine(Environment.SystemDirectory, "archiveint.dll"))); }
        }
        finally { File.Delete(file); }
    }

    static void ParseErrors()
    {
        var path = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, Guid.NewGuid().ToString("N") + ".jsonl");
        var item = new LocalChatItem { Source = "codex", ChatId = "checked", FilePath = path, UpdatedAt = 1700000000L };
        var line = JsonUtil.NewSerializer().Serialize(new {
            type = "response_item", timestamp = "2024-01-01T00:00:00Z",
            payload = new { type = "message", role = "assistant", content = new string('z', 512 * 1024) }
        });
        using (File.Open(path, FileMode.CreateNew, FileAccess.Write)) { }
        try
        {
            File.WriteAllText(path, line + "\n");
            var parsed = ChatSyncEngine.ParseForSync(item, true);
            Check(parsed.Messages.Count == 1 && parsed.UpdatedAt == 1704067200L);
            Check(((string)parsed.Messages[0]["content"]).Length == 512 * 1024);
            File.AppendAllText(path, "{\"type\":");
            Reject<InvalidDataException>(() => ChatSyncEngine.ParseForSync(item, true));
            Check(ChatSyncEngine.ParseForSync(item).Messages.Count == 1);
            File.WriteAllBytes(path, new byte[] { 0xc3, 0x28 });
            Reject<DecoderFallbackException>(() => ChatSyncEngine.ParseForSync(item, true));
        }
        finally { File.Delete(path); }
    }

    static void Handoff()
    {
        var first = new CloudChatItem { ChatKey = "device:codex:one", SavedPath = "private-path", Title = "untrusted-title" };
        var second = new CloudChatItem { ChatKey = "device:claude:two", Summary = "do-not-include" };
        string one = ChatSyncEngine.BuildHandoffPrompt(new[] { first });
        string many = ChatSyncEngine.BuildHandoffPrompt(new[] { first, second, first });
        foreach (var prompt in new[] { one, many })
        {
            Check(prompt.IndexOf("context_get(chat_key=\"device:codex:one\")", StringComparison.Ordinal) > 0);
            Check(prompt.IndexOf("context_get", StringComparison.Ordinal) < prompt.IndexOf("chat_get", StringComparison.Ordinal));
            Check(prompt.Contains("mode=\"summary\"") && prompt.Contains("pagination.next_seq"));
            Check(prompt.Contains("禁止自动执行") && prompt.Contains("确认保存记忆") &&
                prompt.Contains("bm_read") && prompt.Contains("bm_edit") && prompt.Contains("bm_write"));
            Check(!prompt.Contains(first.SavedPath) && !prompt.Contains(first.Title) && !prompt.Contains(second.Summary));
        }
        Check(!one.Contains(second.ChatKey) && many.Contains("context_get(chat_key=\"device:claude:two\")"));
        Check(many.Split(new[] { "context_get(" }, StringSplitOptions.None).Length == 3);
        Reject<InvalidDataException>(() => ChatSyncEngine.BuildHandoffPrompt(new CloudChatItem[0]));
        Reject<InvalidDataException>(() => ChatSyncEngine.BuildHandoffPrompt(new[] { new CloudChatItem { ChatKey = "bad\nkey" } }));

        var chat = Example(3);
        chat.Messages[0]["content"] = "初始要求";
        chat.Messages[1]["content"] = "上次结果";
        chat.Messages[2]["role"] = "user";
        chat.Messages[2]["content"] = "# Files mentioned by the user:\nprivate-path\n## My request:\n最新要求";
        string summary = ChatSyncEngine.BuildAutoSummary(chat.Messages);
        Check(summary.Contains("初始要求") && summary.Contains("最新要求") && summary.Contains("上次结果"));
        Check(summary.Contains("早于最近要求") && !summary.Contains("private-path"));
        chat.Messages[2]["content"] = "初始要求";
        Check(!ChatSyncEngine.BuildAutoSummary(chat.Messages).Contains("最近用户要求"));
        chat.Messages[2]["content"] = "api_key=" + Guid.NewGuid().ToString();
        Check(ChatSyncEngine.BuildAutoSummary(chat.Messages).Contains("已省略"));
        chat.Messages[2]["content"] = new string('字', 479) + "🌊" + new string('字', 4096);
        chat.Summary = ChatSyncEngine.BuildAutoSummary(chat.Messages);
        Check(chat.Summary.Length < 1700);
        new UTF8Encoding(false, true).GetBytes(chat.Summary);
        int posts = 0;
        ChatSyncEngine.UploadParsedChat(chat, "codex", "summary", "P", null, (path, body) => {
            posts++;
            Check(path == "/api/chats/push" && !body.Contains("\"messages\"") && !body.Contains("private-path"));
            return new HttpReply { Ok = true, Status = 200, Body = "{\"ok\":true}" };
        });
        Check(posts == 1);
    }

    static void SkipRules()
    {
        Check(ChatSyncEngine.SourceName("claude") == "Claude Code" && ChatSyncEngine.SourceName("new-tool") == "new-tool");
        var local = new LocalChatItem { Source = "codex", Project = "P", UpdatedAt = 123 };
        var cloud = new CloudChatItem { Project = "P", UpdatedAt = 123, Completeness = "full", MessageCount = 80 };
        Check(!cloud.IsCurrentFor(local, "full", ""));
        Check(cloud.IsCurrentFor(local, "summary", ""));
        cloud.SnapshotVerified = true;
        Check(!cloud.IsCurrentFor(local, "full", "")); // Same second and title still require a digest check.
        Check(!cloud.IsCurrentFor(local, "summary", "Other"));
        local.Title = "changed";
        Check(!cloud.IsCurrentFor(local, "summary", ""));
        local.Title = "";
        local.Archived = true;
        Check(!cloud.IsCurrentFor(local, "summary", ""));
        local.Archived = false;
        local.UpdatedAt++;
        Check(!cloud.IsCurrentFor(local, "summary", ""));
    }

    static void GiteeRelease()
    {
        const string api = "https://gitee.com/api/v5/repos/demo/OneForAll/releases";
        const string browser = "https://gitee.com/demo/oneforall/releases/download/v1/clients.json";
        const string cdn = "https://foruda.gitee.com/attach_file/1/clients.json";
        const string row = "[{\"name\":\"clients.json\",\"id\":123,\"size\":17,\"browser_download_url\":\"" + browser + "\"}]";
        const string meta = "{\"id\":7,\"tag_name\":\"v1\",\"prerelease\":false,\"assets\":[{\"name\":\"v1.zip\"}]}";
        var settings = new Dictionary<string, object> {
            {"provider", "gitee"}, {"repository", "demo/OneForAll"}, {"releaseTag", "v1"}, {"manifestSha256", new string('a', 64)}
        };
        Func<string, string, GitRelease> parse = (metadata, attachments) => {
            var release = new GitRelease("https://hub.invalid", "", settings);
            release.ReadRelease(url => {
                if (url == api + "/tags/v1") return Encoding.UTF8.GetBytes(metadata);
                Check(url == api + "/7/attach_files?per_page=100");
                return Encoding.UTF8.GetBytes(attachments);
            });
            return release;
        };
        Check(parse(meta, row).Description == "Gitee · v1");
        Reject<InvalidDataException>(() => parse(meta.Replace("false", "true"), row));
        Reject<InvalidDataException>(() => parse(meta.Replace("v1", "v2"), row));
        Reject<InvalidDataException>(() => parse(meta, row.Replace("17", "0")));
        Reject<InvalidDataException>(() => parse(meta, row.Replace("123", "-1")));
        Reject<InvalidDataException>(() => parse(meta, row.Replace("/demo/", "/other/")));
        Reject<InvalidDataException>(() => parse(meta, row.Replace("/v1/", "/v0/")));
        Reject<InvalidDataException>(() => parse(meta, row.Replace("gitee.com", "gitee.com.invalid")));
        Reject<InvalidDataException>(() => parse(meta, row.TrimEnd(']') + "," + row.TrimStart('[')));
        settings.Add("server", "https://other.invalid");
        Reject<InvalidDataException>(() => parse(meta, row));
        Check(GitRelease.AssetRedirect("gitee", cdn) == cdn);
        foreach (string invalid in new[] { cdn.Replace("https:", "http:"), cdn.Replace(".com/", ".com.invalid/"),
            cdn.Replace(".com/", ".com:8888/"), cdn.Replace("/attach_file/", "/other/"), cdn + "#fragment" })
            Reject<InvalidDataException>(() => GitRelease.AssetRedirect("gitee", invalid));
        Reject<InvalidDataException>(() => GitRelease.AssetRedirect("github", cdn));
        Reject<InvalidDataException>(() => GitRelease.AssetRedirect("gitea", cdn));
    }

    static void HubOrigins()
    {
        const string a = "a.example.invalid", b = "b.example.invalid";
        const string hubA = "https://" + a + ":19095", hubB = "https://" + b + ":29095";
        const string webB = "https://" + b + ":29096";
        // Enrollment stores the working console, even when it was the second choice.
        var settings = new DeviceConfig {
            web = webB, endpoints = new List<string> { hubA + "/mcp", hubB + "/mcp" }
        };
        foreach (bool reverse in new[] { false, true })
        {
            if (reverse) settings.endpoints.Reverse();
            Check(HubCore.ConfiguredOrigin(a, settings, true) == "https://" + a + ":18096");
            Check(HubCore.ConfiguredOrigin(b, settings, true) == webB);
            Check(HubCore.ConfiguredOrigin(a, settings, false) == hubA);
            Check(HubCore.ConfiguredOrigin(b, settings, false) == hubB);
        }

        // A separate reverse-proxy hostname belongs to the first MCP endpoint only.
        settings.web = "https://console.example.invalid:8443";
        Check(HubCore.ConfiguredOrigin(b, settings, true) == settings.web);
        Check(HubCore.ConfiguredOrigin(b, settings, false) == hubB);
        Check(HubCore.ConfiguredOrigin(a, settings, true) == "https://" + a + ":18096");
    }

    static void HubProbes()
    {
        const string a = "a.example.invalid", b = "b.example.invalid";
        const string webA = "https://" + a + ":18096", webB = "https://" + b + ":19096";
        const string hubA = "https://" + a + ":18095", hubB = "https://" + b + ":19095";
        const string device = "0123456789abcdef";
        var settings = new DeviceConfig {
            web = webB, endpoints = new List<string> { hubA + "/mcp", hubB + "/mcp" }
        };
        var calls = new List<string>();
        Func<string, bool> bootstrap = web => { calls.Add(web); return true; };
        Func<string, string, string> status = (hub, id) => {
            calls.Add(hub);
            return id == device && hub == hubB ? "approved" : "";
        };

        // A reachable console alone cannot confirm an enrolled device.
        var route = HubCore.ProbeRoutes(a, b, settings, device, bootstrap, status);
        Check(calls.SequenceEqual(new[] { webA, hubA, webB, hubB }));
        Check(route != null && route.Web == webB && route.Hub == hubB &&
            route.Label == "备用线路" && route.Status == "approved");

        calls.Clear();
        route = HubCore.ProbeRoutes(a, b, settings, "", bootstrap, status);
        Check(calls.SequenceEqual(new[] { webA }));
        Check(route != null && route.Web == webA && route.Hub == hubA &&
            route.Label == "首选线路" && route.Status == "");

        // Authorization decisions are authoritative, even when the backup would approve.
        foreach (string decision in new[] { "pending", "paused", "revoked", "denied", "expired" })
        {
            calls.Clear();
            route = HubCore.ProbeRoutes(a, b, settings, device, bootstrap, (hub, id) => {
                calls.Add(hub);
                return hub == hubA ? decision : "approved";
            });
            Check(calls.SequenceEqual(new[] { webA, hubA }));
            Check(route != null && route.Hub == hubA && route.Status == decision);
        }

        calls.Clear();
        Check(HubCore.ProbeRoutes(a, b, settings, device, web => {
            calls.Add(web); return false;
        }, status) == null);
        Check(calls.SequenceEqual(new[] { webA, webB }));
        Check(HubCore.ProbeRoutes(a, b, settings, device, bootstrap, (hub, id) => "") == null);
        route = HubCore.ProbeRoutes(a, b, settings, device, bootstrap, (hub, id) => "approved");
        Check(route != null && route.Web == webA && route.Hub == hubA &&
            route.Label == "首选线路" && route.Status == "approved");
    }

    // The log names every address and its own cause. Only another certificate offers the comparison.
    static void HubFailures()
    {
        const string a = "https://a.example.invalid:18096", b = "https://b.example.invalid:19096";
        Func<WebExceptionStatus, SocketError, HttpReply> lost = (status, code) => new HttpReply {
            Failure = new WebException("", code == SocketError.Success ? null : new SocketException((int)code), status, null)
        };
        Func<HubProbe, string[], bool> says = (probe, parts) => parts.All(probe.Message.Contains);
        Check(says(new HubProbe(), new[] { "首选主机" }));

        var closed = new HubProbe();
        closed.Failed(a, lost(WebExceptionStatus.Timeout, SocketError.Success));
        closed.Failed(b, lost(WebExceptionStatus.ConnectFailure, SocketError.ConnectionRefused));
        closed.Failed(b, lost(WebExceptionStatus.ConnectFailure, SocketError.ConnectionRefused));
        Check(says(closed, new[] { "无法连接", "a.example.invalid:18096 连接超时；b.example.invalid:19096 拒绝连接。", "ZeroTier" }));
        Check(closed.OtherPin == "");

        var forbidden = new HubProbe();
        Check(!forbidden.Reached(a, new HttpReply { Status = 403, Body = "{}" }));
        Check(says(forbidden, new[] { "无法连接", "a.example.invalid:18096 不允许本机所在的网段访问", "EVA_HUB_ALLOWED_NETS" }));

        var device = new HubProbe();
        Check(device.Reached(a, new HttpReply { Ok = true, Status = 200, Body = "{}" }));
        device.Failed(a, new HttpReply { Status = 502, Body = "" });
        Check(says(device, new[] { "控制台可达", "a.example.invalid:18096 返回 HTTP 502" }));

        // Another request has just seen a certificate. This one was refused without seeing any itself.
        HubCore.ObservedCertSha256 = new string('A', 64);
        var unseen = new HubProbe();
        unseen.Failed(a, lost(WebExceptionStatus.Timeout, SocketError.Success));
        unseen.Failed(b, lost(WebExceptionStatus.TrustFailure, SocketError.Success));
        Check(unseen.OtherPin == "" && unseen.OtherFrom == "" && !unseen.Message.Contains("更换"));
        Check(says(unseen, new[] { "a.example.invalid:18096 连接超时；b.example.invalid:19096 的证书无法核对。", "重连 Hub" }));
    }

    static void CodexConfig()
    {
        const string exe = @"C:\Users\$1\EVA-Hub-Connect.exe";
        const string command = "\"C:\\\\Users\\\\$1\\\\EVA-Hub-Connect.exe\"", args = "[\"--bridge\", \"codex\"]";
        const string launch = "command = " + command + "\nargs = " + args + "\n";
        const string own = "# BEGIN EVA-HUB-MCP\n[mcp_servers.eva-hub]\n" + launch + "# END EVA-HUB-MCP\n";
        string folder = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "codex");
        string file = Path.Combine(folder, "config.toml");
        Func<string[]> backups = () => Directory.GetFiles(folder, "config.toml.bak-*");
        Action clean = () => {
            Directory.CreateDirectory(folder);
            foreach (string path in Directory.GetFiles(folder)) File.Delete(path);
        };
        Action<string, string> becomes = (text, expected) => {
            clean();
            File.WriteAllText(file, text);
            HubCore.UpdateCodexConfig(file, exe);
            Check(File.ReadAllText(file) == expected);
            Check(backups().Length == 1 && File.ReadAllText(backups()[0]) == text);
            // Nothing is left to do for another setup.
            File.Delete(backups()[0]);
            HubCore.UpdateCodexConfig(file, exe);
            Check(File.ReadAllText(file) == expected && backups().Length == 0);
        };
        Action<byte[]> refused = bytes => {
            clean();
            File.WriteAllBytes(file, bytes);
            bool stopped = false;
            try { HubCore.UpdateCodexConfig(file, exe); }
            catch (InvalidDataException) { stopped = true; }
            Check(stopped && File.ReadAllBytes(file).SequenceEqual(bytes) && backups().Length == 0);
        };

        if (Directory.Exists(folder)) Directory.Delete(folder, true);
        HubCore.UpdateCodexConfig(file, exe);
        Check(File.ReadAllText(file) == own && backups().Length == 0);
        becomes("model = \"a\"\r\n", "model = \"a\"\r\n\r\n" + own.Replace("\n", "\r\n"));
        // Only the two launch fields change. Everything else belongs to the user, also in this table, and
        // Codex itself adds tables in front of the comment at the end.
        const string settings = "model = \"a\"\n\n# BEGIN EVA-HUB-MCP\n{0} # mine\nenabled = false\ncommand = {1} # path\n"
            + "disabled_tools = [\"vault_get\"]\nargs = {2}\ntool_timeout_sec = 30\n\n"
            + "[mcp_servers.eva-hub.tools.vault_get]\napproval_mode = \"approve\"\n\n"
            + "# mine\n[mcp_servers.github]\ncommand = \"npx\"\n# END EVA-HUB-MCP\n\n[features]\nundo = true";
        foreach (string header in new[] { "[mcp_servers.eva-hub]", "[ mcp_servers . 'eva-hub' ]", "[\"mcp_servers\".\"eva-hub\"]" })
        {
            becomes(string.Format(settings, header, "'C:\\old'", "[\n  \"a]\", # \"b\"\n]"),
                string.Format(settings, header, command, args));
            becomes(header + "\nenabled = false\n", header + "\n" + launch + "enabled = false\n");
            Check(HubCore.HasCodexServer(header));
        }
        // The web page of the Hub suggests a direct connection. Codex does not start with a command and a URL.
        becomes("[mcp_servers.eva-hub]\nurl = \"https://hub.example.invalid/mcp\"\nhttp_headers = { A = \"b\" }\nenabled = false\n",
            "[mcp_servers.eva-hub]\n" + launch + "enabled = false\n");
        // A text that looks like the table is not the table.
        const string note = "developer_instructions = \"\"\"\nWrite:\n[mcp_servers.eva-hub]\ncommand = \"x\"\n\"\"\"\n"
            + "note = '''\n[mcp_servers.eva-hub]'''\nlist = [\n  \"[mcp_servers.eva-hub]\", # [mcp_servers.eva-hub]\n]\n";
        becomes(note, note + "\n" + own);
        Check(!HubCore.HasCodexServer(note));

        foreach (string text in new[] {
            // Other ways to write the table.
            "[mcp_servers]\neva-hub = { command = \"old\", enabled = false }\n",
            "[mcp_servers]\neva-hub.command = \"old\"\n",
            "mcp_servers = { github = { command = \"npx\" } }\n",
            "[[mcp_servers.eva-hub]]\ncommand = \"old\"\n",
            "[mcp_servers.eva-hub]\ncommand = \"a\"\n\n[mcp_servers.\"eva-hub\"]\nenabled = false\n",
            // Codex cannot read these either.
            "[mcp_servers.eva-hub]\ncommand = \"old\nenabled = false\n",
            "note = \"\"\"\n[mcp_servers.eva-hub]\n",
            "list = [\n[mcp_servers.eva-hub]\n"
        }) refused(Encoding.ASCII.GetBytes(text));
        refused(new byte[] { (byte)'#', 0xC4, 0xE3, (byte)'\n' }); // GBK
    }

    public static void Run()
    {
        CodexConfig();
        GiteeRelease();
        HubOrigins();
        HubProbes();
        HubFailures();
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        var web = "https://hub.example.invalid:19096";
        var mcp = "https://hub.example.invalid:19095/mcp";
        var settings = new DeviceConfig { web = web, endpoints = new List<string> { mcp } };
        File.WriteAllText(Path.Combine(directory, "endpoints.json"), JsonUtil.NewSerializer().Serialize(settings));
        var startup = HubCore.InitialEndpoints(directory);
        Check(HubCore.ConfiguredOrigin("hub.example.invalid", startup, true) == web);
        Check(HubCore.ConfiguredOrigin("hub.example.invalid", startup, false) + "/mcp" == mcp);
        string path = Path.Combine(directory, "device.json");
        HubCore.SaveDeviceConfig(path, startup);
        HubCore.SaveDeviceConfig(path, HubCore.LoadDeviceConfig(path));
        var saved = HubCore.LoadDeviceConfig(path);
        Check(saved.endpoints.Count == 1 && saved.endpoints[0] == mcp && saved.web == web);
        var old = new Dictionary<string, object> {
            { "manual_update", true }, { "client_version", "2.5.6" }, { "installed", true },
            { "remote_version", "2.0.12" }, { "remote_enabled", true }, { "desired_state", "running" },
            { "state", "online" }, { "worker_pid", 1 }, { "can_update", true }, { "active_tasks", 0 }
        };
        var available = new OtaInfo { Checked = true, RemoteVersion = HubCore.ClientVersion, EngineVersion = "2.0.12" };
        Check(OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        Check(!RemoteStatus.Parse(old).HasEngineUpdate("2.0.11"));
        old["git_updates"] = true;
        old["client_version"] = HubCore.ClientVersion;
        Check(!OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        Check(RemoteStatus.Parse(old).HasEngineUpdate("2.0.13"));
        old["remote_version"] = available.EngineVersion = "2.0.13";
        old["client_version"] = available.RemoteVersion = "2.5.9";
        Check(!OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        available.RemoteVersion = "2.5.10";
        Check(OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        old["client_version"] = "2.5.10";
        Check(!OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        old["client_version"] = "2.5.11";
        Check(!OtaPlan.Create(available, RemoteStatus.Parse(old)).InstallEngine);
        ChatPagesTests.Run();
        InterruptedUpload();
        InvalidReceipts();
        Limits();
        ParseErrors();
        LargeCodexRecords();
        OversizedRecord();
        CompressedRecords();
        SkipRules();
        Handoff();
        Console.WriteLine("PASS Windows snapshots: digest, cancellation, resume, lost ACK, invalid receipts, byte limits, skip rules");
    }

    public static void Main() { Run(); }
}

// Independently compiled entry point. Only the Python test's isolated, pinned loopback Hub
// is allowed. Its short-lived device configuration never goes in a process argument.
static class WindowsReleaseHttps
{
    public static int Main(string[] args)
    {
        int stage = 1;
        try
        {
            var cfg = JsonUtil.NewSerializer().Deserialize<DeviceConfig>(Console.In.ReadToEnd());
            var uri = new Uri(cfg.web);
            if (uri.Scheme != "https" || uri.Host != "127.0.0.1" || cfg.cert_sha256.Length != 64) return stage;
            HubCore.InitTls();
            string root = AppDomain.CurrentDomain.BaseDirectory;
            string path = Path.Combine(root, "test-device.json");
            HubCore.SaveDeviceConfig(path, cfg);
            if (args[0] == "prime")
            {
                EvaHub.Remote.GitRelease.Prime(path, cfg.web, cfg.cert_sha256);
                EvaHub.Remote.GitRelease.Prime(path, cfg.web, cfg.cert_sha256);
                return 0;
            }
            if (args[0] == "service-no-hub" || args[0] == "install-no-hub")
            {
                string value;
                try
                {
                    if (args[0] == "service-no-hub") new EvaHub.Remote.HubSyncClient(path).Manifest(out value);
                    else HubCore.DownloadRemoteBundle(path, out value);
                }
                catch (IOException) { return 0; }
                return 10;
            }
            if (args[0] == "reject")
            {
                var rejected = HubCore.CheckForUpdate(null, path, "");
                return !rejected.Checked && !rejected.HasUpdate && rejected.EngineVersion == "" ? 0 : 2;
            }
            if (args[0] == "fallback" || args[0] == "direct" || args[0] == "service")
            {
                if (args[0] == "service")
                {
                    var hub = new EvaHub.Remote.HubSyncClient(path);
                    string origin;
                    var item = hub.Manifest(out origin);
                    return Encoding.UTF8.GetString(hub.Download(origin, item)) == "host" ? 0 : 7;
                }
                var info = HubCore.CheckForUpdate(null, path, "");
                if (!info.Checked || info.EngineVersion != "2.0.1" || info.RemoteVersion != "1.2.3" ||
                    info.HasUpdate || (info.Release == null) != (args[0] == "fallback")) return 8;
                if (info.Release != null &&
                    Encoding.UTF8.GetString(info.Release.Download(info.DownloadPath, info.RemoteSize)) != "tray") return 9;
                return 0;
            }
            if (args[0] == "disabled")
            {
                var disabled = HubCore.CheckForUpdate(null, path, "");
                return (!disabled.Checked && !disabled.HasUpdate && disabled.Error.Contains("未启用更新")) ? 0 : 2;
            }
            if (args[0] == "missing-manifest")
            {
                var missing = HubCore.CheckForUpdate(null, path, "");
                return (!missing.Checked && !missing.HasUpdate && missing.Error.Contains("统一版本清单")) ? 0 : 2;
            }
            if (args[0] == "not-ready")
            {
                string unavailable;
                try { HubCore.DownloadRemoteBundle(path, out unavailable); }
                catch (InvalidDataException ex) { return ex.Message.Contains("暂无可用") ? 0 : 2; }
                return 2;
            }
            stage = 3;
            string version, sha;
            byte[] bundle = HubCore.DownloadRemoteBundle(path, out version);
            if (Encoding.UTF8.GetString(bundle) != "host" || version != "2.0.1") return stage;
            stage = 4;
            var check = HubCore.CheckForUpdate(null, path, "");
            if (!check.Checked || check.EngineVersion != version || check.RemoteVersion != "1.2.3") return stage;
            stage = 5;
            string node = Path.Combine(root, "test-node.zip");
            HubCore.DownloadNodeRuntimeToFile(path, node, out version, out sha);
            return File.ReadAllText(node) == "node" && version == "24.1.0" ? 0 : stage;
        }
        catch (Exception) { return stage; }
    }
}

// The real Hub on a loopback address, seen by new, enrolled and mismatched computers.
static class WindowsHubConnection
{
    public static int Main(string[] args)
    {
        int stage = 1;
        try
        {
            var cfg = JsonUtil.NewSerializer().Deserialize<DeviceConfig>(Console.In.ReadToEnd());
            var uri = new Uri(cfg.web);
            if (uri.Scheme != "https" || uri.Host != "127.0.0.1" || cfg.cert_sha256.Length != 64) return stage;
            HubCore.InitTls();
            HubProbe probe = null;
            Func<string, string, HubRoute> find = (pin, id) => HubCore.FindHub(uri.Host, "",
                new DeviceConfig { web = cfg.web, endpoints = cfg.endpoints, cert_sha256 = pin }, id, probe = new HubProbe());
            const string device = "0123456789abcdef";
            if (args[0] == "other")
            {
                // Two Hubs with different certificates have both answered before either failure is looked at.
                Func<string, HttpReply> ask = web => HubCore.HttpCall(web + "/api/bootstrap/state", "GET", null, null, 5000);
                HubCore.ExpectedCertSha256 = new string('0', 64);
                string[] webs = { cfg.web, args[1] }, pins = { cfg.cert_sha256, args[2] };
                var replies = webs.Select(ask).ToArray();
                for (int i = 0; i < 2; i++)
                {
                    string at = new Uri(webs[i]).Authority;
                    probe = new HubProbe();
                    probe.Failed(webs[i], replies[i]);
                    if (probe.OtherPin != pins[i] || probe.OtherFrom != at) return stage + i;
                    if (!probe.Message.Contains(at + " 的证书与本机保存的不一致。如果重装过 Hub")) return 3;
                }
                // Refused, but this request did not see the certificate itself. The latest one belongs to the other Hub.
                probe = new HubProbe();
                probe.Failed(cfg.web, new HttpReply { Failure = replies[0].Failure });
                return replies[0].Failure.Status == WebExceptionStatus.TrustFailure && probe.OtherPin == "" ? 0 : 4;
            }
            if (args[0] != "open")
            {
                // The certificate is the saved one. Another cause must not offer the comparison.
                bool enrolled = args[0] == "device";
                if (find(cfg.cert_sha256, enrolled ? device : "") != null || probe.OtherPin != "") return stage;
                return probe.Message.StartsWith(
                    enrolled ? "控制台可达，但无法核对设备状态：" + new Uri(cfg.endpoints[0]).Authority + " 拒绝连接。"
                    : "无法连接 Hub 控制台：" + uri.Authority + (args[0] == "closed" ? " 拒绝连接。" : args[0] == "broken" ? " 连接中断。" : " 不允许"),
                    StringComparison.Ordinal) ? 0 : 2;
            }
            // An enrolled computer never looks past its own certificate, not even without a saved one.
            stage = 3;
            foreach (string pin in new[] { "", new string('0', 64) })
            {
                if (find(pin, device) != null || probe.OtherPin != cfg.cert_sha256 || probe.OtherFrom != uri.Authority) return stage;
                stage++;
            }
            // A new computer sees the certificate before it has saved one, also after a refused application.
            var route = find("", "");
            if (route == null || route.Web != cfg.web || HubCore.ObservedCertSha256 != cfg.cert_sha256 || HubCore.AllowTofuCert) return stage;
            stage = 6;
            route = find(cfg.cert_sha256, device);
            return route != null && route.Status == "unregistered" ? 0 : stage;
        }
        catch (Exception) { return stage; }
    }
}

// The real window, never shown. The Hub holds back the answer to one status request until the window has connected again.
static class WindowsStatusPoll
{
    // An async event handler returns nothing to wait for. It reports its start, its end and its error here.
    sealed class Handlers : SynchronizationContext
    {
        readonly SynchronizationContext _window = new WindowsFormsSynchronizationContext();
        internal int Running;
        internal bool Failed;
        public override void OperationStarted() { Interlocked.Increment(ref Running); }
        public override void OperationCompleted() { Interlocked.Decrement(ref Running); }
        public override void Post(SendOrPostCallback call, object state)
        {
            _window.Post(value => { try { call(value); } catch (Exception) { Failed = true; } }, state);
        }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        int stage = 1;
        try
        {
            var cfg = JsonUtil.NewSerializer().Deserialize<DeviceConfig>(Console.In.ReadToEnd());
            var web = new Uri(cfg.web);
            if (web.Scheme != "https" || web.Host != "127.0.0.1" || cfg.cert_sha256.Length != 64) return stage;
            string root = AppDomain.CurrentDomain.BaseDirectory;
            using (var window = new MainForm(0, true, new RemoteServiceClient("EVA.Test.Poll.Service", "EVA.Test.Poll.Daemon", root, root)))
            {
                const BindingFlags hidden = BindingFlags.Instance | BindingFlags.NonPublic;
                Func<string, object> get = name => typeof(MainForm).GetField(name, hidden).GetValue(window);
                Action<string, object> set = (name, value) => typeof(MainForm).GetField(name, hidden).SetValue(window, value);
                var handlers = new Handlers();
                Action<string, object[]> start = (name, values) => {
                    SynchronizationContext.SetSynchronizationContext(handlers);
                    typeof(MainForm).GetMethod(name, hidden).Invoke(window, values);
                };
                Action<int> finish = running => {
                    do { Application.DoEvents(); Thread.Sleep(1); } while (handlers.Running > running || (bool)get("_busy"));
                    Application.DoEvents();
                };
                var timer = (System.Windows.Forms.Timer)get("_pollTimer");
                timer.Interval = Int32.MaxValue; // The test asks itself.
                ((TextBox)get("_txtZtHost")).Text = web.Host;
                set("_cfg", cfg);
                set("_addresses", cfg);
                start("ProbeHubAsync", new object[] { false });
                finish(0);
                if ((string)get("_remoteStatus") != "pending" || !timer.Enabled) return stage;

                // Nothing new, so it asks again. The third request waits, and there is only one at a time.
                stage = 2;
                start("PollStatusAsync", null);
                finish(0);
                start("PollStatusAsync", null);
                start("PollStatusAsync", null);
                if (handlers.Running != 1) return stage;
                // What accepting another certificate leaves behind: no record until the next application.
                if (args[0] == "certificate") set("_cfg", null);
                start("ProbeHubAsync", new object[] { false });
                finish(1);
                string hub = (string)get("_activeHub"), badge = ((Label)get("_lblStatusBadge")).Text;
                if (hub == "" || handlers.Failed) return stage;

                stage = 3;
                bool polls = timer.Enabled;
                HubCore.HttpCall(cfg.web + "/api/bootstrap/state?answer", "GET", null, null, 5000);
                finish(0);
                if (handlers.Failed) return stage;
                stage = 4;
                return (string)get("_remoteStatus") == "pending" && (string)get("_activeHub") == hub && timer.Enabled == polls &&
                    ((Label)get("_lblStatusBadge")).Text == badge ? 0 : stage;
            }
        }
        catch (Exception) { return stage; }
    }
}

static class WindowsSnapshotHttps
{
    public static int Main()
    {
        int stage = 1;
        try
        {
            var json = JsonUtil.NewSerializer();
            var cfg = json.Deserialize<DeviceConfig>(Console.In.ReadToEnd());
            var uri = new Uri(cfg.web);
            if (uri.Scheme != "https" || uri.Host != "127.0.0.1" ||
                cfg.endpoints.Count != 0 || cfg.cert_sha256.Length != 64) return stage;
            HubCore.InitTls();
            string root = AppDomain.CurrentDomain.BaseDirectory;
            var item = new LocalChatItem {
                Source = "codex", ChatId = "demo", Title = "同步测试", Project = "样本", Archived = true,
                FilePath = Path.Combine(root, "demo.jsonl"), UpdatedAt = 1700000000L
            };
            Func<int> upload = () => ChatSyncEngine.SyncChatToHub(cfg, cfg.web, item, "full", "", null, null);
            stage = 2;
            try { upload(); return stage; } // Server rejects the second batch exactly once.
            catch (IOException) { }
            stage = 3;
            if (upload() != 241 || upload() != 241) return stage;
            stage = 4;
            var cloud = ChatSyncEngine.FetchCloudChats(cfg, cfg.web, 10).Items;
            if (cloud.Count != 1 || !cloud[0].SnapshotVerified || cloud[0].SnapshotRevision.Length != 64 ||
                cloud[0].MessageCount != 241 || cloud[0].Project != item.Project || !cloud[0].Archived) return stage;
            stage = 5;
            foreach (string format in new[] { "json", "md" })
            {
                string path = ChatSyncEngine.DownloadCloudChat(cfg, cfg.web, cloud[0], root, format, null);
                string existing;
                if (!ChatSyncEngine.IsLocalDownloadUpToDate(cloud[0], root, format, out existing) ||
                    existing != path || !File.ReadAllText(path).Contains("item:241")) return stage;
                stage++;
            }
            return 0;
        }
        catch (Exception) { return stage; } // No HTTP bodies or device data in diagnostics.
    }
}

// The Python test installs a stand-in engine below this folder. No supervisor, pipe or user profile is involved.
static class WindowsPhoneApproval
{
    [STAThread]
    public static int Main()
    {
        int stage = 1;
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            var client = new RemoteServiceClient("EVA.Test.Phones.Service", "EVA.Test.Phones.Daemon",
                Path.Combine(root, "state"), Path.Combine(root, "home"));
            var phones = client.WaitingPhones(false);
            if (phones.Count != 3 || phones[0].Name != "小米 15" || phones[0].Platform != "android" || phones[0].Realm != "one" ||
                phones[0].LastTried.ToUniversalTime() != new DateTime(2023, 11, 14, 22, 13, 20, DateTimeKind.Utc)) return stage;
            stage = 2;
            client.ApprovePhone(false, phones[0]);
            stage = 3;
            try { client.ApprovePhone(false, phones[1]); return stage; } // The engine refuses this one.
            catch (InvalidOperationException) { }
            stage = 4;
            string valid = File.ReadAllText(Path.Combine(root, "home", "phones.json"));
            if (WaitingPhone.Parse(valid).Count != 3) return stage;
            foreach (string unsafeReply in new[] { "{}", "[null]", valid.Replace(phones[0].Key, "-x"),
                valid.Replace(phones[0].Id, "1 --server x"), valid.Replace("\"id\"", "\"other\""), valid.Replace("\"realm\"", "\"other\"") })
                try { WaitingPhone.Parse(unsafeReply); return stage; }
                catch (InvalidDataException) { }
            stage = 5;
            if (!Window(client, phones)) return stage;
            stage = 6;
            File.WriteAllText(Path.Combine(root, "home", "outdated"), "");
            try { client.WaitingPhones(false); return stage; }
            catch (InvalidOperationException ex) { return ex.Message.Contains("检查更新") ? 0 : stage; }
        }
        catch (Exception) { return stage; }
    }

    // The real window, outside the screen. The first two requests come from one phone, through one address.
    // Each request needs its own confirmation, and a refused one stays.
    static bool Window(RemoteServiceClient client, List<WaitingPhone> phones)
    {
        bool passed = false;
        var asked = new List<WaitingPhone>();
        using (var engine = new ManualResetEvent(false))
        using (var owner = new MainForm(3, true, client))
        using (var window = owner.PhoneDialog(phones, phone => {
            asked.Add(phone);
            engine.WaitOne(10000);
            if (asked.Count == 1) throw new InvalidOperationException("refused");
        }))
        {
            Func<string, Control> find = name => window.Controls.Find(name, true).Single();
            var list = (ListView)find("waitingPhones");
            var confirmed = (CheckBox)find("keyMatches");
            var accept = (Button)find("approvePhone");
            Func<int, WaitingPhone, bool> waits = (count, phone) => list.Items.Count == count &&
                find("phoneKey").Text == (phone == null ? "" : phone.Key) && !confirmed.Checked && !accept.Enabled &&
                (phone == null ? list.SelectedItems.Count == 0 : list.SelectedItems[0].Tag == phone);
            Func<string, Task<bool>> approve = async answer => {
                confirmed.Checked = true;
                accept.PerformClick();
                window.Close(); // Has no effect until the engine has answered.
                engine.Set();
                while (!list.Enabled) await Task.Delay(20);
                return find("approvalResult").Text.Contains(answer);
            };
            window.StartPosition = FormStartPosition.Manual;
            window.Location = new Point(-20000, -20000);
            window.Shown += async delegate {
                bool first = waits(3, phones[0]);
                confirmed.Checked = true;
                bool ready = accept.Enabled;
                list.Items[2].Selected = true;
                bool other = waits(3, phones[2]);
                list.Items[1].Selected = true;
                Func<int, string> only = index => "只对注册域 " + phones[index].Realm + "（" + phones[index].Relay + "）生效";
                passed = first && ready && other && waits(3, phones[1]) &&
                    await approve("refused") && waits(3, phones[1]) &&
                    await approve(only(1)) && waits(2, phones[0]) &&
                    await approve(only(0)) && waits(1, phones[2]) &&
                    await approve(only(2)) && waits(0, null) &&
                    asked.SequenceEqual(new[] { phones[1], phones[1], phones[0], phones[2] });
                window.Close();
            };
            Application.Run(window);
        }
        return passed;
    }
}

static class ChatPagesTests
{
    static Dictionary<string, object> Page(int start, int count)
    {
        int stop = Math.Min(start + 200, count + 1);
        var rows = new ArrayList();
        for (int i = start; i < stop; i++)
            rows.Add(new Dictionary<string, object> { { "seq", i }, { "content", "item" } });
        return new Dictionary<string, object> {
            { "chat_key", "demo" }, { "snapshot_verified", true }, { "snapshot_revision", new string('a', 64) },
            { "updated_at", 1700000000 }, { "completeness", "full" }, { "message_count", count },
            { "messages", rows }, { "pagination", new Dictionary<string, object> {
                { "start_seq", start }, { "returned", rows.Count }, { "next_seq", stop },
                { "has_more", stop <= count }, { "total_stored", count }
            }}
        };
    }

    static void Reject(Action<Dictionary<string, object>> change)
    {
        try
        {
            ChatSyncEngine.ReadCloudPages("demo", new List<Dictionary<string, object>>(), start => {
                var data = Page(start, 202);
                if (start == 201) change(data);
                return data;
            });
        }
        catch (IOException) { return; }
        throw new Exception("Invalid cloud page accepted");
    }

    public static void Run()
    {
        var output = new List<Dictionary<string, object>>();
        ChatSyncEngine.ReadCloudPages("demo", output, start => Page(start, 10001));
        if (output.Count != 10001) throw new Exception("Export truncated at page 50");
        Reject(data => data["snapshot_revision"] = new string('b', 64));
        Reject(data => data["updated_at"] = 1700000001);
        Reject(data => data["snapshot_verified"] = false);
        Reject(data => ((Dictionary<string, object>)((ArrayList)data["messages"])[1])["seq"] = 203);
        Reject(data => {
            ((ArrayList)data["messages"]).RemoveAt(1);
            ((Dictionary<string, object>)data["pagination"])["returned"] = 1;
        });
    }
}
