using System.Text.Json;
using Microsoft.Web.WebView2.Core;

sealed partial class Workbench
{
    readonly ToolStripMenuItem checkItem = new("检查更新");
    readonly ToolStripMenuItem applyItem = new("立即更新") { Enabled = false };
    readonly ToolStripMenuItem branchInfo = new("尚未检查更新") { Enabled = false };
    BranchStatus snapshot = new("checking", "准备检查更新");
    bool checking, scheduled, updateDot;
    string? pendingCommit;
    static readonly JsonSerializerOptions UpdateJson = new(JsonSerializerDefaults.Web);

    void AddUpdates(ContextMenuStrip menu)
    {
        menu.Items.AddRange(new ToolStripItem[] { branchInfo, checkItem, applyItem, new ToolStripSeparator() });
        checkItem.Click += async (_, _) => await CheckUpdates(true);
        applyItem.Click += async (_, _) => await ApplyUpdate();
        pendingCommit = ReadPending();
    }

    string? ReadPending()
    {
        try { return service.Read<string>("pending-update"); }
        catch (Exception) { return null; }
    }

    static BranchStatus NeedsManager() => new("failed", "请先从托盘选择“重新构建并重启”，接管工作台服务后再检查更新");

    async Task ScheduleCheck()
    {
        if (verify || scheduled) return;
        if (!service.Managed) { Publish(NeedsManager()); return; }
        Publish(new("checking", "准备检查更新"));
        scheduled = true;
        await Task.Delay(5000);
        while (running && !quitting && !IsDisposed) await Task.Delay(500);
        if (!quitting && !IsDisposed && snapshot.State == "checking") await CheckUpdates(false);
    }

    void SendSnapshot()
    {
        if (quitting || IsDisposed || web.CoreWebView2 == null) return;
        try { web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(snapshot, UpdateJson)); }
        catch (InvalidOperationException) { }
    }

    async void UpdateMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        if (quitting || !Uri.TryCreate(e.Source, UriKind.Absolute, out var page) ||
            page.GetLeftPart(UriPartial.Path) != service.Url + "/" || web.Source?.GetLeftPart(UriPartial.Path) != service.Url + "/") return;
        string? type;
        try
        {
            using var message = JsonDocument.Parse(e.WebMessageAsJson);
            var obj = message.RootElement;
            if (obj.ValueKind != JsonValueKind.Object || !obj.TryGetProperty("type", out var value) ||
                value.ValueKind != JsonValueKind.String) return;
            type = value.GetString();
        }
        catch (JsonException) { return; }
        if (!service.Managed)
        {
            if (type is "update:check" or "update:apply" or "update:status") Publish(NeedsManager());
            return;
        }
        if (type == "update:status") SendSnapshot();
        if (type == "update:check") await CheckUpdates(true);
        if (type == "update:apply") await ApplyUpdate();
    }

    void Publish(BranchStatus value)
    {
        if (quitting || IsDisposed) return;
        snapshot = value;
        bool busy = value.State is "checking" or "applying";
        bool dot = value.Behind > 0 || value.Retry;
        branchInfo.Text = (dot ? "● " : "") + value.Reason;
        branchInfo.ForeColor = dot ? Color.Firebrick : SystemColors.MenuText;
        checkItem.Enabled = !busy;
        applyItem.Text = value.Retry ? "重试构建并重启" : "立即更新";
        applyItem.Enabled = value.CanApply;
        if (updateDot != dot)
        {
            updateDot = dot;
            if (initialized && !offline) State(service.Label, Color.SeaGreen);
        }
        SendSnapshot();
    }

    async Task CheckUpdates(bool manual)
    {
        if (running || checking || quitting) { SendSnapshot(); return; }
        if (!service.Managed) { Publish(NeedsManager()); return; }
        checking = true;
        try
        {
            Publish(snapshot with { State = "checking", Reason = "正在检查更新", Retry = false });
            var result = await new BranchUpdates(root).Check();
            if (quitting || IsDisposed) return;
            if (!service.Managed) { Publish(NeedsManager()); return; }
            if (result.State == "current" && result.Head == pendingCommit)
                result = RetryBuild(result);
            Publish(result);
            if (manual && !verify) tray.ShowBalloonTip(3000, "检查更新", result.Reason, ToolTipIcon.Info);
        }
        finally { checking = false; }
    }

    static BranchStatus RetryBuild(BranchStatus source) => source with {
        State = "failed", Reason = "代码已拉取，尚未启用。请重试构建并重启", Retry = true,
        Head = source.Target, Ahead = 0, Behind = 0
    };

    async Task ApplyUpdate()
    {
        if (checking || running || quitting || !snapshot.CanApply) { SendSnapshot(); return; }
        if (!service.Managed) { Publish(NeedsManager()); return; }
        running = true;
        waitingCancelled = false;
        var source = snapshot;
        var git = new BranchUpdates(root);
        try
        {
            Publish(source with { State = "applying", Reason = "正在核对更新条件", Retry = false });
            Directory.CreateDirectory(Path.Combine(root, "build"));
            using var gate = new FileStream(Path.Combine(root, "build", "launch.lock"), FileMode.OpenOrCreate,
                FileAccess.ReadWrite, FileShare.None);
            if (!service.Managed || !await service.Online()) throw new IOException("请先打开受管理的工作台");
            await CheckDraft();
            ShowDetails();
            Log("正在核对分支 " + source.Branch + " 和远端提交");
            if (!source.Retry)
            {
                service.Save("pending-update", source.Target);
                pendingCommit = source.Target;
                await git.Advance(source);
            }
            else
            {
                var current = await git.Check();
                if (current.State != "current" || current.Head != source.Target || current.Branch != source.Branch ||
                    current.Upstream != source.Upstream) throw new IOException("仓库状态已变化，请重新检查");
            }
            await git.EnsureSource(source, source.Target);
            Log("正在构建 " + source.Target[..8]);
            var id = await Build();
            await git.EnsureSource(source, source.Target);
            await Switch(id, service.Read<Versions>("versions"), beforeStop: () => git.EnsureSource(source, source.Target));
            pendingCommit = null;
            try { service.Save("pending-update", ""); }
            catch (IOException) { Log("无法清除重试记录，请检查目录权限"); }
            offline = false;
            Text = $"AgentWorkbench · {source.Branch} {source.Target[..8]}";
            recent.Text = "更新成功 · " + source.Target[..8];
            Log(recent.Text);
            Publish(source with { State = "current", Reason = "更新成功，已启用 " + source.Target[..8],
                Head = source.Target, Behind = 0, Retry = false });
            State(service.Label, Color.SeaGreen);
            details.Hide();
            FocusWindow();
        }
        catch (Exception ex)
        {
            string reason = ex is IOException or OperationCanceledException ? ex.Message : "更新失败，请查看服务详情";
            Log("未完成更新 · " + reason);
            if (!service.Managed) { Publish(NeedsManager()); ShowDetails(); return; }
            var status = await git.Check();
            Publish(status.State == "current" && status.Head == pendingCommit ? RetryBuild(status) :
                status with { State = "failed", Reason = reason });
            ShowDetails();
        }
        finally { running = false; web.Enabled = true; }
    }
}
