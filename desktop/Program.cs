using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Net;
using System.Net.Sockets;

static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        string root = Path.GetFullPath(Environment.CurrentDirectory);
        bool verify = args.Contains("--verify");
        string command = args.FirstOrDefault() ?? "--open";
        if (!File.Exists(Path.Combine(root, "desktop/build.mjs"))) {
            MessageBox.Show("请使用安装好的桌面快捷方式或项目目录中的启动脚本。");
            return 1;
        }
        var port = int.Parse(Environment.GetEnvironmentVariable("AGENT_DIALOGUE_PORT") ?? "4520");
        if (verify)
        {
            using var tcp = new TcpListener(IPAddress.Loopback, 0);
            tcp.Start();
            port = ((IPEndPoint)tcp.LocalEndpoint).Port;
        }
        string key = "AgentWorkbench-" + port;
        string home = verify ? Path.Combine(root, "build", "verify-" + Guid.NewGuid().ToString("N")) :
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AgentWorkbench", Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root.ToUpperInvariant() + port)))[..16]);
        Directory.CreateDirectory(Path.Combine(home, "versions"));
        string data = verify ? Path.Combine(home, "data") : Path.GetFullPath(
            Environment.GetEnvironmentVariable("AGENT_DIALOGUE_DATA") ?? Path.Combine(root, "data"));
        using var mutex = new Mutex(true, @"Local\" + key, out bool created);
        try
        {
            if (!created) return Forward(key, command).GetAwaiter().GetResult();
            if (command == "--exit") return 0;
            using var app = new Workbench(root, home, port, data, verify);
            app.Shown += async (_, _) =>
            {
                _ = Receive(key, app);
                await app.Run(command);
            };
            Application.Run(app);
            return app.Result;
        }
        catch (Exception ex)
        {
            File.AppendAllText(Path.Combine(home, "desktop.log"), ex.GetType().Name + " " + ex.Message + Environment.NewLine);
            if (!verify) MessageBox.Show(ex.Message, "AgentWorkbench");
            return 1;
        }
    }

    static async Task<int> Forward(string key, string command)
    {
        using var pipe = new NamedPipeClientStream(".", key, PipeDirection.InOut, PipeOptions.Asynchronous);
        await pipe.ConnectAsync(8000);
        using var writer = new StreamWriter(pipe) { AutoFlush = true };
        await writer.WriteLineAsync(command);
        return await new StreamReader(pipe).ReadLineAsync() == "ok" ? 0 : 1;
    }

    static async Task Receive(string key, Workbench app)
    {
        while (!app.IsDisposed)
        {
            var pipe = new NamedPipeServerStream(key, PipeDirection.InOut, -1, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            await pipe.WaitForConnectionAsync();
            _ = Dispatch(pipe, app);
        }
    }

    static async Task Dispatch(NamedPipeServerStream pipe, Workbench app)
    {
        using (pipe)
        try
        {
            var cmd = await new StreamReader(pipe).ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5));
            var writer = new StreamWriter(pipe) { AutoFlush = true };
            bool success = cmd is "--open" or "--background" or "--restart" or "--update" or "--exit" && await app.Run(cmd);
            await writer.WriteLineAsync(success ? "ok" : "failed");
        }
        catch (Exception ex) when (ex is IOException or TimeoutException) { }
    }
}
