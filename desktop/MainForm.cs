using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace MagpieCodexAutoLogin;

public sealed class MainForm : Form
{
    private readonly BackendManager _backend = new();
    private readonly WebView2 _webView = new();
    private readonly Panel _loadingPanel = new();
    private readonly Label _statusLabel = new();
    private readonly FlowLayoutPanel _loadingStack = new();
    private bool _closing;
    private bool _initialized;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    public MainForm()
    {
        _backend.UpdateExitRequested += () =>
        {
            if (IsDisposed || _closing) return;
            try
            {
                BeginInvoke(() =>
                {
                    if (IsDisposed || _closing) return;
                    _closing = true;
                    _backend.Stop();
                    Close();
                });
            }
            catch
            {
                // ignore
            }
        };

        var dark = IsDarkTheme();
        var bg = dark ? Color.FromArgb(15, 19, 27) : Color.FromArgb(244, 245, 249);
        var titleColor = dark ? Color.FromArgb(237, 241, 248) : Color.FromArgb(27, 34, 51);
        var mutedColor = dark ? Color.FromArgb(169, 179, 198) : Color.FromArgb(91, 100, 120);

        SuspendLayout();
        AutoScaleDimensions = new SizeF(96f, 96f);
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "Magpie Codex 自动重登";
        ClientSize = new Size(1280, 1080);
        MinimumSize = new Size(1000, 700);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = bg;
        try
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        }
        catch
        {
            // ignore
        }

        _webView.Dock = DockStyle.Fill;
        _webView.Visible = false;
        Controls.Add(_webView);

        _loadingPanel.Dock = DockStyle.Fill;
        _loadingPanel.BackColor = bg;
        Controls.Add(_loadingPanel);

        _loadingStack.AutoSize = true;
        _loadingStack.FlowDirection = FlowDirection.TopDown;
        _loadingStack.WrapContents = false;
        _loadingStack.Margin = new Padding(0);
        _loadingStack.Padding = new Padding(0);

        var iconBox = new Panel
        {
            Size = new Size(68, 68),
            BackColor = Color.FromArgb(242, 107, 33),
            Margin = new Padding(0, 0, 0, 18),
        };
        var iconText = new Label
        {
            Dock = DockStyle.Fill,
            Text = "M",
            ForeColor = Color.White,
            Font = new Font("Segoe UI", 26f, FontStyle.Bold),
            TextAlign = ContentAlignment.MiddleCenter,
            BackColor = Color.Transparent,
        };
        iconBox.Controls.Add(iconText);
        iconBox.Resize += (_, _) => RoundControl(iconBox, 18);

        var titleLabel = new Label
        {
            AutoSize = true,
            Text = "Magpie Codex 自动重登",
            ForeColor = titleColor,
            Font = new Font("Microsoft YaHei UI", 16f, FontStyle.Bold),
            Margin = new Padding(0, 0, 0, 8),
            BackColor = Color.Transparent,
        };
        _statusLabel.AutoSize = true;
        _statusLabel.Text = "正在启动本地服务…";
        _statusLabel.ForeColor = mutedColor;
        _statusLabel.Font = new Font("Microsoft YaHei UI", 10f, FontStyle.Regular);
        _statusLabel.Margin = new Padding(0);
        _statusLabel.BackColor = Color.Transparent;

        _loadingStack.Controls.Add(iconBox);
        _loadingStack.Controls.Add(titleLabel);
        _loadingStack.Controls.Add(_statusLabel);
        _loadingPanel.Controls.Add(_loadingStack);
        _loadingPanel.Resize += (_, _) => CenterLoadingStack();
        _loadingStack.SizeChanged += (_, _) => CenterLoadingStack();
        CenterLoadingStack();
        ResumeLayout(true);
    }

    private static void RoundControl(Control c, int radius)
    {
        var r = c.ClientRectangle;
        if (r.Width <= 0 || r.Height <= 0) return;
        using var path = new GraphicsPath();
        var d = radius * 2;
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        c.Region = new Region(path);
    }

    private void CenterLoadingStack()
    {
        var x = Math.Max(0, (_loadingPanel.ClientSize.Width - _loadingStack.Width) / 2);
        var y = Math.Max(0, (_loadingPanel.ClientSize.Height - _loadingStack.Height) / 2);
        _loadingStack.Location = new Point(x, y);
    }

    private static bool IsDarkTheme()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("AppsUseLightTheme") is int v && v == 0;
        }
        catch
        {
            return false;
        }
    }

    private void ApplyTitleBarTheme()
    {
        if (!IsDarkTheme()) return;
        try
        {
            var dark = 1;
            DwmSetWindowAttribute(Handle, 20, ref dark, sizeof(int));
            DwmSetWindowAttribute(Handle, 19, ref dark, sizeof(int));
        }
        catch
        {
            // ignore
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyTitleBarTheme();
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        if (_initialized) return;
        _initialized = true;
        await InitializeAsync();
    }

    private void SetStatus(string text)
    {
        if (IsDisposed || _closing) return;
        if (InvokeRequired)
        {
            BeginInvoke(() => SetStatus(text));
            return;
        }
        _statusLabel.Text = text;
        CenterLoadingStack();
    }

    private async Task InitializeAsync()
    {
        try
        {
            var url = await _backend.StartAsync(SetStatus);
            SetStatus("正在加载界面…");

            var webviewData = Path.Combine(_backend.DataDir, "webview2");
            Directory.CreateDirectory(webviewData);
            var env = await CoreWebView2Environment.CreateAsync(null, webviewData, null);
            await _webView.EnsureCoreWebView2Async(env);
            if (_closing || IsDisposed) return;

            var core = _webView.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.IsSwipeNavigationEnabled = false;
            core.Settings.IsBuiltInErrorPageEnabled = false;
            core.DownloadStarting += (_, args) =>
            {
                try
                {
                    var suggested = string.IsNullOrWhiteSpace(args.ResultFilePath)
                        ? "magpie-download"
                        : Path.GetFileName(args.ResultFilePath);
                    if (string.IsNullOrWhiteSpace(suggested)) suggested = "magpie-download";
                    var downloads = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads");
                    Directory.CreateDirectory(downloads);
                    var target = Path.Combine(downloads, suggested);
                    var stem = Path.GetFileNameWithoutExtension(suggested);
                    var ext = Path.GetExtension(suggested);
                    for (var i = 1; File.Exists(target); i++)
                    {
                        target = Path.Combine(downloads, $"{stem} ({i}){ext}");
                    }
                    args.ResultFilePath = target;
                    // 隐藏 WebView2 默认下载弹层，直接静默保存到下载文件夹
                    args.Handled = true;
                }
                catch
                {
                    args.Cancel = true;
                    args.Handled = true;
                }
            };
            core.NewWindowRequested += (_, args) =>
            {
                args.Handled = true;
                OpenExternal(args.Uri);
            };
            _webView.DefaultBackgroundColor = BackColor;

            var navTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            void OnNav(object? s, CoreWebView2NavigationCompletedEventArgs args) => navTcs.TrySetResult(args.IsSuccess);
            core.NavigationCompleted += OnNav;
            try
            {
                _webView.Source = new Uri(url);
                await Task.WhenAny(navTcs.Task, Task.Delay(15000));
                if (navTcs.Task.IsCompletedSuccessfully && !navTcs.Task.Result)
                {
                    core.Reload();
                    await Task.Delay(1200);
                }
            }
            finally
            {
                core.NavigationCompleted -= OnNav;
            }

            if (_closing || IsDisposed) return;
            _webView.Visible = true;
            _webView.BringToFront();
            _loadingPanel.Visible = false;
        }
        catch (WebView2RuntimeNotFoundException)
        {
            ShowInitError("未检测到 Microsoft Edge WebView2 Runtime，请安装 WebView2 Runtime 后重试。");
        }
        catch (Exception ex)
        {
            ShowInitError(ex.Message);
        }
    }

    private void ShowInitError(string message)
    {
        if (_closing || IsDisposed) return;
        if (InvokeRequired)
        {
            BeginInvoke(() => ShowInitError(message));
            return;
        }
        SetStatus("启动失败");
        MessageBox.Show(
            this,
            "启动失败：" + message + "\n\n日志文件：" + _backend.LogPath,
            "Magpie Codex 自动重登",
            MessageBoxButtons.OK,
            MessageBoxIcon.Error);
        Close();
    }

    private static void OpenExternal(string uri)
    {
        try
        {
            if (Uri.TryCreate(uri, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https"))
            {
                Process.Start(new ProcessStartInfo { FileName = u.AbsoluteUri, UseShellExecute = true });
            }
        }
        catch
        {
            // ignore
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        _closing = true;
        _backend.Stop();
        base.OnFormClosing(e);
    }
}
