using System.Diagnostics;
using System.Text;
using System.Text.Json.Serialization;

record BranchStatus(string State, string Reason, string Branch = "", string Upstream = "",
    int Ahead = 0, int Behind = 0, bool Dirty = false,
    [property: JsonIgnore] string Head = "", [property: JsonIgnore] string Target = "", bool Retry = false)
{
    public string Type => "update:status";
    public DateTimeOffset CheckedAt { get; } = DateTimeOffset.Now;
    public bool CanApply => (State == "behind" && Behind > 0 || State == "failed" && Retry) && Ahead == 0 && !Dirty;
}

sealed class BranchUpdates(string root)
{
    async Task<string> Git(CancellationToken token, params string[] args)
    {
        var start = new ProcessStartInfo("git.exe") {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8
        };
        start.Environment["GIT_TERMINAL_PROMPT"] = "0";
        start.Environment["GCM_INTERACTIVE"] = "Never";
        start.Environment["GIT_SSH_COMMAND"] = "ssh -o BatchMode=yes";
        foreach (string arg in args) start.ArgumentList.Add(arg);
        token.ThrowIfCancellationRequested();
        using var job = Process.Start(start)!;
        job.StandardInput.Close();
        var output = job.StandardOutput.ReadToEndAsync();
        var errors = job.StandardError.ReadToEndAsync();
        try { await Task.WhenAll(output, errors, job.WaitForExitAsync()).WaitAsync(token); }
        catch (OperationCanceledException)
        {
            try { if (!job.HasExited) job.Kill(true); } catch (InvalidOperationException) { }
            throw;
        }
        if (job.ExitCode != 0) throw new IOException("Git 操作失败，请检查仓库、分支和访问权限");
        return output.Result.TrimEnd('\r', '\n');
    }

    async Task<string[]> Tracking(CancellationToken token)
    {
        string branch = await Git(token, "branch", "--show-current");
        if (branch.Length == 0) return [""];
        string row = await Git(token, "for-each-ref",
            "--format=%(refname:short)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)%00%(upstream)",
            "refs/heads/" + branch);
        var fields = row.Split('\0');
        if (fields.Length != 6 || fields[2] is "" or "." || fields[2].StartsWith('-') ||
            !fields[3].StartsWith("refs/heads/") || !fields[5].StartsWith("refs/remotes/")) return [branch];
        fields[0] = branch;
        return fields;
    }

    async Task<bool> Dirty(CancellationToken token) =>
        (await Git(token, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none")).Length > 0;

    public async Task<BranchStatus> Check()
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var token = timeout.Token;
        string branch = "", upstream = "";
        try
        {
            var fields = await Tracking(token);
            branch = fields[0];
            if (fields.Length == 1)
                return new("noUpstream", branch == "" ? "当前未检出分支" : "当前分支未关联远端分支", branch);
            upstream = fields[1];
            try
            {
                await Git(token, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=",
                    "--", fields[2], "+" + fields[3] + ":" + fields[5]);
            }
            catch (IOException) { return new("offline", "无法获取远端提交，请检查网络、分支和访问权限", branch, upstream); }
            string target = await Git(token, "rev-parse", "--verify", fields[5] + "^{commit}");
            string head = fields[4];
            var counts = (await Git(token, "rev-list", "--left-right", "--count", head + "..." + target)).Split('\t');
            int ahead = int.Parse(counts[0]), behind = int.Parse(counts[1]);
            bool dirty = await Dirty(token);
            if (!(await Tracking(token)).SequenceEqual(fields))
                return new("failed", "检查期间分支发生变化，请重新检查");
            var (state, reason) = (dirty, ahead, behind) switch {
                (true, _, _) => ("dirty", "存在本地改动，请先处理后再检查"),
                (_, > 0, > 0) => ("diverged", "双方都有新提交，请先处理分支分歧"),
                (_, > 0, _) => ("ahead", "本地有未推送的提交"),
                (_, _, > 0) => ("behind", $"远端有 {behind} 个新提交"),
                _ => ("current", "本地与远端提交一致")
            };
            return new(state, reason, branch, upstream, ahead, behind, dirty, head, target);
        }
        catch (OperationCanceledException) { return new("offline", "检查超时，请稍后重试", branch, upstream); }
        catch (Exception) { return new("failed", "无法检查更新，请确认已安装 Git 且目录是有效仓库", branch, upstream); }
    }

    public async Task EnsureSource(BranchStatus expected, string commit)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var token = timeout.Token;
        var fields = await Tracking(token);
        if (fields.Length != 6 || fields[0] != expected.Branch || fields[1] != expected.Upstream ||
            fields[4] != commit || await Git(token, "rev-parse", "--verify", fields[5]) != expected.Target ||
            await Dirty(token)) throw new IOException("分支或本地文件已变化，请重新检查");
    }

    public async Task Advance(BranchStatus expected)
    {
        if (!expected.CanApply) throw new IOException("当前状态不允许更新");
        var latest = await Check();
        if (!latest.CanApply || latest.Head != expected.Head || latest.Target != expected.Target ||
            latest.Branch != expected.Branch || latest.Upstream != expected.Upstream)
            throw new IOException("更新条件已变化，请重新检查。" + latest.Reason);
        await EnsureSource(expected, expected.Head);
        // Do not interrupt Git while it is writing the index and working tree.
        await Git(CancellationToken.None, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", expected.Target);
        await EnsureSource(expected, expected.Target);
    }
}
