using System;
using System.Net;
using System.Runtime.InteropServices;
using System.ServiceProcess;
using System.Threading;
using TimeoutException = System.TimeoutException;
using Map = System.Collections.Generic.Dictionary<string, object>;

namespace EvaHub.Remote
{
    internal sealed class EvaRemoteWindowsService : ServiceBase
    {
        private EngineSupervisor engine;
        private Thread thread;
        internal EvaRemoteWindowsService()
        {
            ServiceName = RuntimeSettings.Name;
            CanHandleSessionChangeEvent = CanShutdown = CanStop = true;
            AutoLog = false;
        }
        protected override void OnStart(string[] args)
        {
            engine = new EngineSupervisor(RuntimeSettings.Load(true, RuntimeSettings.ServiceRoot, new Map()));
            thread = new Thread(engine.Run) { Name = "EVA Remote supervisor", IsBackground = true };
            thread.Start();
        }
        protected override void OnSessionChange(SessionChangeDescription change)
        {
            if (change.Reason == SessionChangeReason.SessionLogon || change.Reason == SessionChangeReason.SessionLogoff ||
                change.Reason == SessionChangeReason.SessionUnlock) engine.SessionChanged();
        }
        protected override void OnStop()
        {
            RequestAdditionalTime(25000);
            engine.Stop();
            thread.Join(23000);
        }
        protected override void OnShutdown() { engine.Stop(); thread.Join(12000); }
    }

    internal static class Program
    {
        [DllImport("kernel32.dll")]
        private static extern uint GetConsoleProcessList([Out] uint[] ids, uint capacity);
        [DllImport("kernel32.dll")]
        private static extern bool FreeConsole();

        private static Map Options(string[] args, int first, params string[] accepted)
        {
            var options = new Map();
            for (int i = first; i < args.Length; i += 2)
            {
                if (!args[i].StartsWith("--") || i + 1 == args.Length ||
                    Array.IndexOf(accepted, args[i].Substring(2)) < 0) throw new ArgumentException();
                options.Add(args[i].Substring(2), args[i+1]);
            }
            return options;
        }
        private static Map Control(string[] args)
        {
            string command = args[0].Substring(2).Replace('-', '_');
            var request = new Map { {"command", command} };
            if (command == "set_autostart")
            {
                if (args.Length < 2 || (args[1] != "on" && args[1] != "off")) throw new ArgumentException();
                request["enabled"] = args[1] == "on";
            }
            var options = Options(args, command == "set_autostart" ? 2 : 1, "pipe-name");
            if (options.ContainsKey("pipe-name")) return ServiceIpc.Call(options.Text("pipe-name"), request, 3000);
            try { return ServiceIpc.Call(RuntimeSettings.ServicePipe, request, 500); }
            catch (TimeoutException)
            {
                try { return ServiceIpc.Call(RuntimeSettings.DaemonPipe, request, 500); }
                catch (TimeoutException)
                {
                    if (command == "status") return ServiceManager.OfflineStatus();
                    if (command != "start" && command != "restart") throw;
                    ServiceManager.StartService();
                    return ServiceIpc.Call(RuntimeSettings.ServicePipe, request, 5000);
                }
            }
        }
        internal static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            ServicePointManager.Expect100Continue = false;
            try
            {
                if (args.Length == 0) ServiceBase.Run(new EvaRemoteWindowsService());
                else switch (args[0])
                {
                    case "--run-user-daemon":
                        // Explorer creates a private console for an HKCU Run entry.
                        // Leave a parent CLI's console and Ctrl+C handling intact.
                        bool privateConsole = GetConsoleProcessList(new uint[2], 2) == 1;
                        if (privateConsole) FreeConsole();
                        var options = Options(args, 1, "state-dir", "user-home", "node-path", "pipe-name");
                        var settings = RuntimeSettings.Load(false,
                            options.Get("state-dir") as string ?? RuntimeSettings.DaemonRoot, options);
                        var engine = new EngineSupervisor(settings);
                        if (!privateConsole) Console.CancelKeyPress += (s, e) => { e.Cancel = true; engine.Stop(); };
                        engine.Run();
                        break;
                    case "--install":
                        ServiceManager.Install(Options(args, 1, "user-home", "user-sid", "node-path", "bundle", "node-bundle", "auto-start"));
                        break;
                    case "--upgrade-service":
                        ServiceManager.Upgrade(Options(args, 1, "user-sid", "deadline"));
                        break;
                    case "--uninstall":
                        if (args.Length > 2 || (args.Length == 2 && args[1] != "--purge-runtime")) throw new ArgumentException();
                        ServiceManager.Uninstall(args.Length == 2);
                        break;
                    case "--start": case "--stop": case "--restart": case "--status": case "--set-autostart":
                    case "--logs": case "--reload-config": case "--check-update": case "--apply-update":
                        Map response = Control(args);
                        Console.OutputEncoding = Json.Utf8;
                        Console.WriteLine(Json.Encode(response));
                        return response.Flag("ok") ? 0 : 1;
                    default: throw new ArgumentException();
                }
                return 0;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("EVA Remote operation failed (" + ex.GetType().Name + ").");
                return 1;
            }
        }
    }
}
