using System.Diagnostics;
using System.Net;
using System.Net.Sockets;

sealed partial class Workbench
{
    async Task<string> Build()
    {
        string id = Guid.NewGuid().ToString("N");
        var start = Service.Hidden("node.exe", Path.Combine(root, "desktop/build.mjs"), service.DirectoryOf(id), id);
        start.WorkingDirectory = root;
        start.StandardOutputEncoding = start.StandardErrorEncoding = System.Text.Encoding.UTF8;
        start.RedirectStandardOutput = start.RedirectStandardError = true;
        using var job = Process.Start(start)!;
        string? failure = null;
        async Task Read(StreamReader stream)
        {
            while (await stream.ReadLineAsync() is { } line)
            {
                if (line.StartsWith("正在") || line.StartsWith("架构检查通过")) Log(line);
                else if (line.StartsWith("Error: 构建期间") || line.StartsWith("Error: 复制期间")) failure = "构建期间源码改变，请重试";
                else if (line.Contains("error TS") || line.Contains("error code ") || line.Contains("已超过行数上限"))
                    failure = "构建检查未通过，请在项目内查看 npm run check 和前端构建输出";
            }
        }
        await Task.WhenAll(Read(job.StandardOutput), Read(job.StandardError), job.WaitForExitAsync());
        if (job.ExitCode != 0) throw new IOException(failure ?? "构建失败，请检查依赖、网络和源码");
        Log($"构建 {id[..8]} 完成");
        return id;
    }

    async Task Preflight(string id)
    {
        Log("首次迁移，正在临时端口验证候选版本");
        int port;
        using (var tcp = new TcpListener(IPAddress.Loopback, 0))
        {
            tcp.Start();
            port = ((IPEndPoint)tcp.LocalEndpoint).Port;
        }
        string dir = Path.Combine(home, "probe-" + id);
        Directory.CreateDirectory(dir);
        using var probe = new Service(root, home, port, dir, Log, true);
        try
        {
            await probe.Start(id);
            using var http = new HttpClient(new HttpClientHandler { UseProxy = false });
            if (!(await http.GetStringAsync(probe.Url)).Contains(id)) throw new IOException("候选版本验证失败");
        }
        finally { await probe.Stop(false); }
    }

    async Task StopWhenIdle(bool legacy, Func<Task>? beforeStop = null)
    {
        bool waiting = false;
        try
        {
            while (true)
            {
                if (waitingCancelled) throw new OperationCanceledException("已取消等待，原服务继续运行");
                string busy = service.Managed ? await service.Command("status") : "active";
                if (busy is "active" or "starting")
                {
                    web.Enabled = false;
                    await CheckDraft();
                    if (beforeStop != null) await beforeStop();
                    if (await service.Stop(legacy)) return;
                    web.Enabled = true;
                }
                if (!waiting)
                {
                    waiting = true;
                    Log(busy == "writing" ? "等待写入或工具调用完成" : "等待房间任务、排队或审查完成");
                    cancel.Visible = true;
                    ShowDetails();
                }
                await Task.Delay(900);
            }
        }
        finally { cancel.Visible = false; }
    }

    async Task Activate(string id, bool simulateFailure = false)
    {
        Log("正在启动并验证新实例");
        await service.Start(id);
        await LoadPage(service);
        if (simulateFailure) throw new IOException("测试候选版本失败");
        if (await service.Command("activate") != "active") throw new IOException("未能启用服务");
    }

    async Task Switch(string id, Versions? versions, bool simulateFailure = false, string? approvedLegacy = null, Func<Task>? beforeStop = null)
    {
        var old = service.Legacy ? null : service.BuildId ?? versions?.Current;
        if (service.Legacy)
        {
            await Preflight(id);
            if (approvedLegacy != null && approvedLegacy != service.LegacyIdentity)
                throw new IOException("原服务身份已有变化，已停止迁移");
            if (approvedLegacy == null && !ConfirmLegacy(false)) throw new OperationCanceledException("已取消迁移");
        }
        await StopWhenIdle(service.Legacy, beforeStop);
        try
        {
            await Activate(id, simulateFailure);
            service.Save("versions", new Versions(id, old == id ? versions?.Previous : old));
        }
        catch (Exception ex)
        {
            Log("候选版本失败 · " + ex.Message);
            if (!await service.Stop(false)) throw new IOException("候选服务仍忙，暂停恢复");
            var restore = old == id ? versions?.Previous : old;
            if (restore == null) throw new IOException("服务不可用，没有可恢复的已验证版本");
            Log("正在恢复 " + restore[..8]);
            try
            {
                await Activate(restore);
                service.Save("versions", new Versions(restore, old == restore ? versions?.Previous : null));
            }
            catch (Exception failure) { throw new IOException("恢复失败，服务不可用 · " + failure.Message); }
            throw new IOException("更新失败，已恢复旧版 " + restore[..8]);
        }
    }

    bool ConfirmLegacy(bool exit) => !verify && MessageBox.Show(details,
        "旧脚本启动的工作台不支持自动检查任务。请确认所有房间任务已结束，且已保存所有窗口中的草稿。\n\n" +
        (exit ? "确认结束原服务并退出？" : "首次切换不能保证恢复旧版。确认停止原服务，启用新版？"),
        "首次接管 · " + service.Label, MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
        MessageBoxDefaultButton.Button2) == DialogResult.Yes;

    async Task Open()
    {
        await InitializeBrowser();
        if (!service.Managed && !service.Legacy) await service.Attach();
        var versions = service.Read<Versions>("versions");
        if (service.Managed || service.Legacy)
        {
            await LoadPage(service);
            if (service.Managed)
            {
                await service.Command("activate");
                if (versions?.Current != service.BuildId)
                    service.Save("versions", new Versions(service.BuildId!, versions?.Current));
            }
        }
        else await Switch(versions?.Current ?? await Build(), versions);
    }

    async Task Verify()
    {
        running = false;
        try
        {
            await CheckUpdates(false);
            if (snapshot.CanApply || updateDot || applyItem.Enabled || snapshot.State != "failed")
                throw new IOException("未接管服务不应允许更新");
            Log("未接管服务更新拦截通过");
        }
        finally { running = true; }
        await Open();
        var first = service.Read<Versions>("versions")!;
        int pid = service.Listener();
        await web.ExecuteScriptAsync("document.querySelector('[data-unsaved]').dataset.unsaved='true'");
        try { await CheckDraft(); throw new IOException("草稿未拦截"); }
        catch (IOException ex) when (ex.Message.Contains("请先处理草稿")) { Log("草稿保护通过"); }
        await web.ExecuteScriptAsync("document.querySelector('[data-unsaved]').dataset.unsaved='false'");
        await Preflight(first.Current);
        await Switch(first.Current, first);
        if (service.Listener() == pid) throw new IOException("重启未更换进程");
        var next = await Build();
        try { await Switch(next, first, true); }
        catch (IOException e) when (e.Message.Contains("已恢复旧版")) { Log(e.Message); }
        if (service.BuildId != first.Current || !await service.Online()) throw new IOException("回退失败");
        await Switch(next, first);
        if (service.BuildId != next || !await service.Online()) throw new IOException("切换失败");
        await StopWhenIdle(false);
        if (service.Listener() != 0) throw new IOException("退出后仍在监听");
        Log("隔离验证通过");
    }

    public async Task<bool> Run(string command)
    {
        if (running)
        {
            if (command == "--open" && initialized && web.Enabled) FocusWindow(); else ShowDetails();
            return command == "--open";
        }
        running = true;
        waitingCancelled = false;
        try
        {
            if (command is "--open" or "--background" && initialized && !offline && await service.Online())
            {
                if (command == "--open") FocusWindow();
                return true;
            }
            string? approved = command.StartsWith("--migrate=") ? command[10..] : null;
            string? revision = command.StartsWith("--update-open=") ? command[14..] : null;
            if (approved != null || revision != null) command = "--update";
            State("正在处理", Color.Goldenrod);
            if (command != "--background") ShowDetails();
            Log(command switch { "--restart" => "仅重启服务", "--update" => "准备新版本", "--exit" => "准备退出", _ => "正在打开工作台" });
            if (verify)
            {
                await Verify();
                Quit();
                return true;
            }
            if (command == "--exit")
            {
                if (!service.Managed && !service.Legacy && service.Listener() != 0 && service.BuildId != null)
                    throw new IOException("服务状态不明，请先核对端口");
                if (service.Legacy && !ConfirmLegacy(true)) throw new OperationCanceledException("已取消退出");
                await StopWhenIdle(service.Legacy);
                Quit();
                return true;
            }
            await InitializeBrowser();
            if (command is "--open" or "--background") await Open();
            else
            {
                if (!service.Managed && !service.Legacy) await service.Attach();
                var versions = service.Read<Versions>("versions");
                if (command == "--restart" && service.Legacy) throw new IOException("首次接管请选择“重新构建并重启”");
                var id = command == "--update" ? await Build() : service.BuildId ?? versions?.Current ?? await Build();
                if (approved != null && service.LegacyIdentity != approved) throw new IOException("原服务身份已变化");
                await Switch(id, versions, approvedLegacy: approved);
            }
            offline = false;
            _ = ScheduleCheck();
            recent.Text = $"{DateTime.Now:HH:mm} · " + (command == "--update" ? "更新成功" : command == "--restart" ? "重启成功" : "已打开");
            Log(recent.Text);
            State(service.Label, Color.SeaGreen);
            if (command == "--update")
            {
                Text = revision == null ? "AgentWorkbench" : $"AgentWorkbench · main {revision}";
                if (revision != null) Log($"已启用 main {revision}");
            }
            if (command == "--open" || approved != null || revision != null) { details.Hide(); FocusWindow(); }
            else if (command == "--background") Hide();
            else if (Opacity == 0) Hide();
            else tray.ShowBalloonTip(3000, recent.Text, service.Label, ToolTipIcon.Info);
            return true;
        }
        catch (Exception ex)
        {
            Result = 1;
            offline = !await service.Online();
            recent.Text = ex is OperationCanceledException ? "已取消" : "操作失败";
            Log(ex.GetType().Name + " · " + ex.Message);
            State(offline ? "服务不可用" : service.Label + " · " + recent.Text, offline ? Color.Firebrick : Color.DarkOrange);
            if (verify)
            {
                try { await service.Stop(false); } catch { }
                Quit();
            }
            else ShowDetails();
            return false;
        }
        finally { running = false; web.Enabled = true; }
    }

    void Quit()
    {
        quitting = true;
        tray.Visible = false;
        BeginInvoke(Close);
    }
}
