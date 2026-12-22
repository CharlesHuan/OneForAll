using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    // One UTF-8 JSON request and one response per connection. Only the supervisor
    // implements commands. No paths, credentials or exception details go on the wire.
    internal sealed class ServiceIpc : IDisposable
    {
        private const int RequestLimit = 8192, ResponseLimit = 512 * 1024, MaxClients = 8;
        private readonly HashSet<NamedPipeServerStream> clients = new HashSet<NamedPipeServerStream>();
        private readonly Func<Map, Map> onCommand;
        private readonly string name;
        private readonly byte[] descriptor;
        private NamedPipeServerStream listener;

        internal ServiceIpc(RuntimeSettings settings, Func<Map, Map> onCommand)
        {
            this.onCommand = onCommand;
            name = settings.Pipe;
            var acl = new PipeSecurity();
            acl.SetAccessRuleProtection(true, false);
            if (settings.Service)
            {
                acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Deny));
                foreach (var sid in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
                    acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(sid, null),
                        PipeAccessRights.FullControl, AccessControlType.Allow));
            }
            // The service user needs data access, not permission to create competing servers.
            acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(settings.Sid),
                settings.Service ? PipeAccessRights.ReadWrite : PipeAccessRights.FullControl, AccessControlType.Allow));
            descriptor = acl.GetSecurityDescriptorBinaryForm();
            listener = Open(true);
            new Thread(Listen) { IsBackground = true, Name = "Remote IPC" }.Start();
        }

        // .NET Framework's PipeOptions cannot express FIRST_PIPE_INSTANCE or
        // REJECT_REMOTE_CLIENTS. Keep at least one instance open until disposal.
        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes
        {
            internal int Length;
            internal IntPtr Descriptor;
            internal int Inherit;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafePipeHandle CreateNamedPipe(string name, int access, int mode, int instances,
            int outputSize, int inputSize, int timeout, ref SecurityAttributes attributes);

        private NamedPipeServerStream Open(bool first)
        {
            const int Duplex = 3, Overlapped = 0x40000000, FirstPipeInstance = 0x80000, RejectRemoteClients = 8;
            GCHandle pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try
            {
                var security = new SecurityAttributes {
                    Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pin.AddrOfPinnedObject()
                };
                var handle = CreateNamedPipe(@"\\.\pipe\" + name, Duplex | Overlapped | (first ? FirstPipeInstance : 0),
                    RejectRemoteClients, MaxClients + 2, 16384, RequestLimit, 0, ref security);
                if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
                try { return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); }
                catch { handle.Dispose(); throw; }
            }
            finally { pin.Free(); }
        }

        private void Listen()
        {
            for (;;)
            {
                NamedPipeServerStream pipe;
                lock (clients)
                {
                    if (listener == null) return;
                    pipe = listener;
                }
                try { pipe.WaitForConnection(); }
                catch (IOException) { } // A client can disconnect before the handshake.
                catch (ObjectDisposedException) { return; }
                lock (clients)
                {
                    while (listener != null && clients.Count >= MaxClients) Monitor.Wait(clients);
                    if (listener == null) return;
                    listener = Open(false);
                    if (!pipe.IsConnected) pipe.Dispose();
                    else
                    {
                        clients.Add(pipe);
                        ThreadPool.QueueUserWorkItem(Serve, pipe);
                    }
                }
            }
        }

        private void Serve(object state)
        {
            var pipe = (NamedPipeServerStream)state;
            try
            {
                Map response;
                try { response = onCommand(Read(pipe, RequestLimit, 2000)); }
                catch { response = new Map { { "ok", false }, { "error", "invalid_request" } }; }
                Write(pipe, response, ResponseLimit);
            }
            catch (IOException) { }
            catch (InvalidOperationException) { }
            catch (InvalidDataException) { }
            catch (TimeoutException) { }
            finally
            {
                lock (clients)
                {
                    pipe.Dispose();
                    clients.Remove(pipe);
                    Monitor.Pulse(clients);
                }
            }
        }

        private static Map Read(PipeStream pipe, int limit, int timeout)
        {
            var elapsed = Stopwatch.StartNew();
            var bytes = new byte[limit];
            int offset = 0;
            while (offset < limit)
            {
                int remaining = timeout - (int)elapsed.ElapsedMilliseconds;
                if (remaining <= 0) throw new TimeoutException();
                var read = pipe.ReadAsync(bytes, offset, limit - offset);
                if (Task.WaitAny(new Task[] { read }, remaining) < 0) throw new TimeoutException();
                int count = read.GetAwaiter().GetResult();
                if (count == 0) throw new EndOfStreamException();
                int end = Array.IndexOf(bytes, (byte)'\n', offset, count);
                if (end >= 0) return Json.Parse(Json.Utf8.GetString(bytes, 0, end).TrimStart('\uFEFF'));
                offset += count;
            }
            throw new InvalidDataException();
        }

        private static void Write(PipeStream pipe, Map data, int limit)
        {
            byte[] bytes = Json.Utf8.GetBytes(Json.Encode(data) + "\n");
            if (bytes.Length > limit) throw new InvalidDataException();
            var write = pipe.WriteAsync(bytes, 0, bytes.Length);
            if (Task.WaitAny(new[] { write }, 2000) < 0) throw new TimeoutException();
            write.GetAwaiter().GetResult();
        }

        internal static Map Call(string pipe, Map request, int connectTimeout)
        {
            using (var client = new NamedPipeClientStream(".", pipe, PipeAccessRights.ReadWrite,
                PipeOptions.Asynchronous, TokenImpersonationLevel.Identification, HandleInheritability.None))
            {
                client.Connect(connectTimeout);
                return Exchange(client, request);
            }
        }

        // Client fallback is safe before a request is written. A response timeout
        // must never cause a mutating command to be replayed on another supervisor.
        internal static Map Exchange(NamedPipeClientStream client, Map request)
        {
            Write(client, request, RequestLimit);
            return Read(client, ResponseLimit, 30000);
        }

        public void Dispose()
        {
            lock (clients)
            {
                if (listener != null) listener.Dispose();
                listener = null;
                Monitor.PulseAll(clients);
                // Give the daemon's exit acknowledgement time to reach the caller.
                var elapsed = Stopwatch.StartNew();
                while (clients.Count != 0 && elapsed.ElapsedMilliseconds < 500) Monitor.Wait(clients, 50);
                foreach (var pipe in clients) pipe.Dispose();
            }
        }
    }
}
