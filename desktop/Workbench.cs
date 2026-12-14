using System.Diagnostics;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

sealed partial class Workbench : Form
{
    readonly string root, home;
    readonly Service service;
    readonly bool verify;
    readonly WebView2 web = new() { Dock = DockStyle.Fill };
    readonly NotifyIcon tray = new();
    readonly Form details = new() { Text = "AgentWorkbench · 服务详情", Size = new(560, 395),
        StartPosition = FormStartPosition.CenterScreen, MinimizeBox = true, MaximizeBox = false };
    readonly TextBox messages = new() { Multiline = true, ReadOnly = true, Dock = DockStyle.Fill,
        BorderStyle = BorderStyle.None, ScrollBars = ScrollBars.Vertical };
    readonly Button cancel = new() { Text = "取消等待", Dock = DockStyle.Bottom, Height = 38, Visible = false };
    readonly Label title = new() { Dock = DockStyle.Top, Height = 48, TextAlign = ContentAlignment.MiddleLeft };
    readonly ToolStripMenuItem summary = new() { Enabled = false };
    readonly ToolStripMenuItem recent = new() { Enabled = false };
    readonly System.Windows.Forms.Timer monitor = new() { Interval = 6000 };
    readonly Dictionary<string, Icon> icons = new();
    bool running, quitting, initialized, offline, polling, waitingCancelled;
    string route = "";
    public int Result { get; private set; }
    string LogFile => Path.Combine(home, "desktop.log");

    public Workbench(string root, string home, int port, string data, bool verify)
    {
        this.root = root;
        this.home = home;
        this.verify = verify;
        service = new(root, home, port, data, Log, verify);
        Text = "AgentWorkbench";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        Size = new(1360, 890);
        MinimumSize = new(760, 500);
        Opacity = 0;
        BackColor = Color.FromArgb(20, 29, 41);
        Controls.Add(web);
        details.Icon = Icon;
        details.Padding = new Padding(18, 4, 18, 14);
        details.BackColor = messages.BackColor = BackColor;
        details.ForeColor = messages.ForeColor = Color.FromArgb(223, 232, 245);
        details.Font = new Font("Microsoft YaHei UI", 10);
        title.Font = new Font(details.Font, FontStyle.Bold);
        details.Controls.AddRange([messages, title, cancel]);
        cancel.ForeColor = Color.Black;
        cancel.Click += (_, _) => waitingCancelled = true;
        details.FormClosing += (_, e) => {
            if (!quitting && e.CloseReason == CloseReason.UserClosing) { e.Cancel = true; details.Hide(); }
        };
        var menu = new ContextMenuStrip();
        tray.ContextMenuStrip = menu;
        menu.Items.AddRange(new ToolStripItem[] { summary, recent, new ToolStripSeparator() });
        void Item(string label, string command) =>
            menu.Items.Add(label, null, async (_, _) => await Run(command));
        Item("打开工作台", "--open");
        menu.Items.Add(new ToolStripSeparator());
        AddUpdates(menu);
        Item("重新构建并重启", "--update");
        Item("仅重启服务", "--restart");
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("服务详情", null, (_, _) => ShowDetails());
        menu.Items.Add("查看日志", null, (_, _) => {
            using var viewer = Process.Start(new ProcessStartInfo("notepad.exe") { ArgumentList = { LogFile } });
        });
        menu.Items.Add(new ToolStripSeparator());
        Item("彻底退出", "--exit");
        tray.DoubleClick += async (_, _) => await Run("--open");
        FormClosing += (_, e) => {
            if (quitting || e.CloseReason != CloseReason.UserClosing) return;
            e.Cancel = true;
            Hide();
            var notice = Path.Combine(home, "tray-tip");
            if (!verify && !File.Exists(notice))
            {
                tray.ShowBalloonTip(3000, Text, "工作台已收起，双击托盘图标可恢复。", ToolTipIcon.Info);
                File.WriteAllText(notice, "");
            }
        };
        State("正在启动", Color.Goldenrod);
        tray.Visible = !verify;
        monitor.Tick += async (_, _) => {
            if (running || polling || !initialized) return;
            polling = true;
            var live = await service.Online();
            polling = false;
            if (!running && !quitting && offline == live)
            {
                offline = !live;
                State(live ? service.Label : "服务离线，点击打开重试", live ? Color.SeaGreen : Color.Firebrick);
            }
        };
        monitor.Start();
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);

    void State(string text, Color color)
    {
        string key = color.Name + updateDot;
        if (!icons.TryGetValue(key, out var icon))
        {
            using var bmp = new Bitmap(32, 32);
            using var g = Graphics.FromImage(bmp);
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            using var brush = new SolidBrush(color);
            g.FillEllipse(brush, 1, 1, 30, 30);
            using var pen = new Pen(Color.White, 3);
            g.DrawLines(pen, new Point[] { new(7, 11), new(12, 22), new(16, 14), new(20, 22), new(25, 11) });
            if (updateDot) g.FillEllipse(Brushes.Red, 20, 0, 12, 12);
            var handle = bmp.GetHicon();
            icons[key] = icon = (Icon)Icon.FromHandle(handle).Clone();
            DestroyIcon(handle);
        }
        tray.Icon = icon;
        tray.Text = ("AgentWorkbench · " + text)[..Math.Min(127, ("AgentWorkbench · " + text).Length)];
        summary.Text = text;
        title.Text = text;
    }

    void Log(string line)
    {
        string record = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss}  {line}{Environment.NewLine}";
        messages.AppendText(record);
        try { File.AppendAllText(LogFile, record); } catch (IOException) { }
        if (running) title.Text = line;
    }

    void ShowDetails()
    {
        if (verify) return;
        details.Show();
        details.WindowState = FormWindowState.Normal;
        details.Activate();
    }

    void FocusWindow()
    {
        if (verify) return;
        Opacity = 1;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    async Task InitializeBrowser()
    {
        if (web.CoreWebView2 != null) return;
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(home, "browser"));
        await web.EnsureCoreWebView2Async(env);
        web.CoreWebView2!.WebMessageReceived += UpdateMessage;
        web.CoreWebView2.NavigationStarting += (_, e) => {
            if (!e.Uri.StartsWith(service.Url + "/", StringComparison.Ordinal)) e.Cancel = true;
        };
        web.CoreWebView2.NewWindowRequested += (_, e) => {
            e.Handled = true;
            if (Uri.TryCreate(e.Uri, UriKind.Absolute, out var u) && u.Scheme is "https" or "http" && e.IsUserInitiated)
                Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
        };
    }

    async Task CheckDraft()
    {
        if (!initialized || web.Source == null) return;
        string clean = await web.ExecuteScriptAsync("""
            !document.querySelector('[data-unsaved="true"],[role=dialog],dialog[open],.composer-quote,[aria-label="图片附件"]') &&
            !Array.from(document.querySelectorAll('textarea,[contenteditable=true]')).some(e => e.value || e.textContent)
            """);
        if (clean != "true") throw new IOException("请先处理草稿、附件或编辑窗口，再重试");
        route = JsonSerializer.Deserialize<string>(await web.ExecuteScriptAsync("location.hash")) ?? "";
    }

    async Task LoadPage(Service target)
    {
        var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Complete(object? s, CoreWebView2NavigationCompletedEventArgs e) => loaded.TrySetResult(e.IsSuccess);
        web.NavigationCompleted += Complete;
        try
        {
            web.CoreWebView2.Navigate(target.Url + "/?desktop=" + Guid.NewGuid().ToString("N") + route);
            if (!await loaded.Task.WaitAsync(TimeSpan.FromSeconds(25))) throw new IOException("页面加载失败");
        }
        finally { web.NavigationCompleted -= Complete; }
        if (target.Managed)
        {
            var timer = Stopwatch.StartNew();
            while (true)
            {
                string result = await web.ExecuteScriptAsync("""
                    document.querySelector('[data-workbench-ready]') && document.querySelector('meta[name="workbench-build"]')?.content
                    """);
                if (result == JsonSerializer.Serialize(target.BuildId)) break;
                if (timer.Elapsed.TotalSeconds > 45) throw new IOException("页面构建编号或首次数据读取未通过");
                await Task.Delay(250);
            }
            if (!await target.Online()) throw new IOException("页面加载后服务身份发生变化");
            Log("页面构建 " + target.BuildId![..8] + " 与服务一致，数据已加载");
        }
        initialized = true;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            monitor.Dispose();
            tray.Visible = false;
            tray.ContextMenuStrip?.Dispose();
            tray.Dispose();
            foreach (var item in icons.Values) item.Dispose();
            details.Dispose();
            service.Dispose();
        }
        base.Dispose(disposing);
    }
}
