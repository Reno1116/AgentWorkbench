using System.Diagnostics;
using System.IO.Pipes;
using System.Net.Http.Json;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

record Health(string App, string Version, int Pid, string? Instance, string? Build);
record Receipt(int Pid, long Started, string Instance, string Build, string Pipe);
record Versions(string Current, string? Previous);

sealed class Service(string root, string home, int port, string data, Action<string> log, bool probe = false) : IDisposable
{
    public readonly string Url = $"http://127.0.0.1:{port}";
    readonly HttpClient client = new(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        { Timeout = TimeSpan.FromSeconds(3) };
    Process? process;
    NamedPipeServerStream? channel;
    StreamReader? reader;
    StreamWriter? writer;
    Receipt? receipt;
    public bool Managed => process is { HasExited: false } && receipt != null;
    public bool Legacy => process is { HasExited: false } && receipt == null;
    public string? LegacyIdentity => Legacy ? $"{process!.Id}-{process.StartTime.ToFileTimeUtc()}" : null;
    public string? BuildId => receipt?.Build;
    public string Label { get; private set; } = "服务未启动";
    string FileOf(string name) => Path.Combine(home, (probe && name == "running" ? "probe-" + port : name) + ".json");
    public string DirectoryOf(string id) => Guid.TryParseExact(id, "N", out _)
        ? Path.Combine(home, "versions", id) : throw new IOException("无效的构建编号");
    public T? Read<T>(string name) where T : class =>
        File.Exists(FileOf(name)) ? JsonSerializer.Deserialize<T>(File.ReadAllText(FileOf(name))) : null;
    public void Save<T>(string name, T value)
    {
        string file = FileOf(name);
        File.WriteAllText(file + ".tmp", JsonSerializer.Serialize(value));
        File.Move(file + ".tmp", file, true);
    }

    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int kind, uint reserved);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);

    public int Listener()
    {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0);
        var table = Marshal.AllocHGlobal(size + 4096);
        try
        {
            size += 4096;
            if (GetExtendedTcpTable(table, ref size, false, 2, 3, 0) != 0)
                throw new IOException("无法确认端口归属");
            for (int i = 0; i < Marshal.ReadInt32(table); i++)
            {
                // MIB_TCPROW_OWNER_PID, IPv4 listener table.
                var row = table + 4 + i * 24;
                int address = Marshal.ReadInt32(row, 4);
                if ((address == 0 || address == 0x0100007f) &&
                    Marshal.ReadByte(row, 8) * 256 + Marshal.ReadByte(row, 9) == port)
                    return Marshal.ReadInt32(row, 20);
            }
            return 0;
        }
        finally { Marshal.FreeHGlobal(table); }
    }

    async Task<Health> HealthCheck()
    {
        var h = await client.GetFromJsonAsync<Health>(Url + "/api/health");
        if (h?.App != "agent-dialogue" || process == null || process.HasExited || Listener() != process.Id)
            throw new IOException("端口由其他进程占用，已保留原进程");
        if (receipt != null && (h.Instance != receipt.Instance || h.Build != receipt.Build ||
            h.Pid != process.Id || process.StartTime.ToFileTimeUtc() != receipt.Started))
            throw new IOException("服务实例与启动记录不一致");
        return h;
    }

    async Task Bind()
    {
        channel?.Dispose();
        channel = new(receipt!.Pipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var connected = channel.WaitForConnectionAsync(limit.Token);
        var ended = process!.WaitForExitAsync(limit.Token);
        if (await Task.WhenAny(connected, ended) == ended && process.HasExited)
            throw new IOException($"服务启动失败，退出码 {process.ExitCode}");
        await connected;
        limit.Cancel();
        if (!GetNamedPipeClientProcessId(channel.SafePipeHandle, out uint pid) || pid != process!.Id)
            throw new IOException("管理管道身份不符");
        reader = new(channel);
        writer = new(channel) { AutoFlush = true };
        var h = await HealthCheck();
        Label = $"v{h.Version} · {receipt.Build[..8]} · PID {pid}";
        log("服务身份与端口已核实  " + Label);
    }

    public async Task<string> Command(string command)
    {
        if (!Managed || channel?.IsConnected != true) throw new IOException("管理连接不可用，请重新打开工作台");
        await writer!.WriteLineAsync(command);
        return await reader!.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5)) ?? throw new IOException("服务连接已关闭");
    }

    public async Task<bool> Attach()
    {
        int pid = Listener();
        if (pid == 0) return false;
        var p = Process.GetProcessById(pid);
        _ = p.Handle;
        if (p.ProcessName != "node") throw new IOException($"端口被 PID {pid} 占用，未结束任何进程");
        var saved = Read<Receipt>("running");
        if (saved?.Pid == pid && p.StartTime.ToFileTimeUtc() == saved.Started)
        {
            process = p;
            receipt = saved;
            await Bind();
            return true;
        }
        if (!await MatchesLegacy(p)) throw new IOException($"端口 {port} 归属不明，未操作 PID {pid}");
        process = p;
        receipt = null;
        var h = await HealthCheck();
        if (h.Instance != null) throw new IOException("另一桌面实例已在管理此服务");
        Label = $"旧版运行中 · v{h.Version} · PID {pid}";
        log(Label);
        return true;
    }

    async Task<bool> MatchesLegacy(Process p)
    {
        // Return only a boolean from CIM, never record the command line.
        var info = Hidden("powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
            "$c=(Get-CimInstance Win32_Process -Filter 'ProcessId=" + p.Id + "').CommandLine; " +
            "if ($c -match ('^\\s*(?:\"[^\"]*node\\.exe\"|\\S*node(?:\\.exe)?)\\s+\"?' + " +
            "[regex]::Escape($env:AW_ENTRY) + '\"?\\s*$')) {exit 0}; exit 1");
        info.Environment["AW_ENTRY"] = Path.Combine(root, "server.mjs");
        using var check = Process.Start(info)!;
        await check.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(12));
        return check.ExitCode == 0 && !p.HasExited;
    }

    public static ProcessStartInfo Hidden(string exe, params string[] args)
    {
        var info = new ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true };
        foreach (var arg in args) info.ArgumentList.Add(arg);
        return info;
    }

    public async Task Start(string id)
    {
        if (Listener() != 0 || Managed || Legacy) throw new IOException("端口或原服务仍在使用中");
        string dir = DirectoryOf(id);
        var start = probe ? Hidden("node.exe", Path.Combine(root, "desktop/probe.mjs"), dir)
            : Hidden("node.exe", Path.Combine(dir, "server.mjs"));
        start.WorkingDirectory = root;
        var env = start.Environment;
        env["AGENT_DIALOGUE_DATA"] = data;
        env["AGENT_DIALOGUE_PORT"] = port.ToString();
        env["WORKBENCH_SOURCE_ROOT"] = root;
        env["WORKBENCH_BUILD"] = id;
        string instance = Guid.NewGuid().ToString("N"), pipe = "AW-" + Guid.NewGuid().ToString("N");
        env["WORKBENCH_INSTANCE"] = instance;
        env["WORKBENCH_PIPE"] = pipe;
        process = Process.Start(start)!;
        receipt = new(process.Id, process.StartTime.ToFileTimeUtc(), instance, id, pipe);
        Save("running", receipt);
        await Bind();
    }

    public async Task<bool> Stop(bool allowLegacy)
    {
        if (!Legacy && !Managed) return true;
        var p = process!;
        var h = await HealthCheck();
        if (Legacy)
        {
            if (!allowLegacy || h.Instance != null || !await MatchesLegacy(p) || Listener() != p.Id)
                throw new IOException("旧版服务未确认，保留原进程");
            p.Kill(); // only the confirmed old script's process, never its tree
        }
        else if (await Command("stop") != "closing") return false;
        await p.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(12));
        log($"旧进程 PID {p.Id} 已退出");
        channel?.Dispose();
        File.Delete(FileOf("running"));
        process = null;
        receipt = null;
        p.Dispose();
        if (Listener() != 0) throw new IOException("端口已被占用，未启动第二份服务");
        log($"端口 {port} 已释放");
        return true;
    }

    public async Task<bool> Online()
    {
        try { await HealthCheck(); return true; }
        catch { return false; }
    }
    public void Dispose()
    {
        channel?.Dispose();
        process?.Dispose();
        client.Dispose();
    }
}
