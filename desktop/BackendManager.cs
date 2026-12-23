using System.Diagnostics;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MagpieCodexAutoLogin;

public sealed class BackendManager : IDisposable
{
    private const string PayloadResourceName = "payload.zip";
    private static readonly Regex UrlRegex = new(@"http://127\.0\.0\.1:\d+", RegexOptions.Compiled);

    public const int UpdateExitCode = 42;

    public string DataDir { get; }
    public string PayloadDir { get; }
    public string AppDir { get; }
    public string ConfigPath { get; }
    public string LogPath { get; }

    private readonly object _logLock = new();
    private readonly StringBuilder _recent = new();
    private Process? _process;
    private volatile bool _stopping;

    public event Action? UpdateExitRequested;

    public BackendManager()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        DataDir = Path.Combine(localAppData, "MagpieCodexAutoLogin");
        PayloadDir = Path.Combine(DataDir, "payload");
        AppDir = Path.Combine(PayloadDir, "app");
        ConfigPath = Path.Combine(DataDir, "config.json");
        LogPath = Path.Combine(DataDir, "server.log");
        Directory.CreateDirectory(DataDir);
    }

    public async Task<string> StartAsync(Action<string>? progress = null, CancellationToken ct = default)
    {
        progress?.Invoke("正在准备运行环境…");
        await Task.Run(() => EnsurePayload(progress), ct).ConfigureAwait(false);
        EnsureConfig();
        return await LaunchServerAsync(progress, ct).ConfigureAwait(false);
    }

    private void EnsurePayload(Action<string>? progress)
    {
        var asm = Assembly.GetExecutingAssembly();
        using var res = asm.GetManifestResourceStream(PayloadResourceName)
            ?? throw new InvalidOperationException("内置运行资源缺失，程序文件可能已损坏。");
        var markerPath = Path.Combine(DataDir, ".payload-version");
        var exePath = Environment.ProcessPath ?? string.Empty;
        var exeStamp = File.Exists(exePath) ? File.GetLastWriteTimeUtc(exePath).Ticks.ToString() : "0";
        var version = $"{exeStamp}|{res.Length}";
        var markerOk = File.Exists(markerPath)
            && string.Equals(File.ReadAllText(markerPath).Trim(), version, StringComparison.Ordinal)
            && File.Exists(Path.Combine(PayloadDir, "node.exe"))
            && File.Exists(Path.Combine(AppDir, "server.mjs"));
        if (markerOk) return;

        progress?.Invoke("首次启动，正在解压内置组件（约需几秒）…");
        var zipPath = Path.Combine(DataDir, "payload.zip.tmp");
        try
        {
            if (Directory.Exists(PayloadDir))
            {
                for (var attempt = 0; attempt < 4; attempt++)
                {
                    try
                    {
                        Directory.Delete(PayloadDir, true);
                        break;
                    }
                    catch (IOException) when (attempt < 3)
                    {
                        Thread.Sleep(350);
                    }
                    catch (UnauthorizedAccessException) when (attempt < 3)
                    {
                        Thread.Sleep(350);
                    }
                }
            }
            using (var fs = File.Create(zipPath))
            {
                res.CopyTo(fs);
            }
            ZipFile.ExtractToDirectory(zipPath, PayloadDir);
            File.WriteAllText(markerPath, version);
        }
        finally
        {
            try
            {
                if (File.Exists(zipPath)) File.Delete(zipPath);
            }
            catch
            {
                // ignore
            }
        }
        if (!File.Exists(Path.Combine(PayloadDir, "node.exe")) || !File.Exists(Path.Combine(AppDir, "server.mjs")))
        {
            throw new InvalidOperationException("内置运行环境解压不完整，请重试或检查磁盘空间。");
        }
    }

    private void EnsureConfig()
    {
        if (File.Exists(ConfigPath)) return;
        var docs = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments);
        var cfg = new Dictionary<string, object?>
        {
            ["credentialsPath"] = Path.Combine(docs, "GPT.md"),
            ["magpieExe"] = "",
            ["port"] = 18321,
            ["showBrowser"] = false,
            ["proxy"] = "",
            ["loginTimeoutSec"] = 120,
            ["loginMaxAttempts"] = 2,
            ["smsTimeoutSec"] = 120,
            ["emailCodeTimeoutSec"] = 180,
            ["autoReadEmailCode"] = true,
        };
        var json = JsonSerializer.Serialize(cfg, new JsonSerializerOptions { WriteIndented = true });
        File.WriteAllText(ConfigPath, json + Environment.NewLine, new UTF8Encoding(false));
    }

    private async Task<string> LaunchServerAsync(Action<string>? progress, CancellationToken ct)
    {
        progress?.Invoke("正在启动本地服务…");
        var nodeExe = Path.Combine(PayloadDir, "node.exe");
        var psi = new ProcessStartInfo
        {
            FileName = nodeExe,
            Arguments = "server.mjs --no-open",
            WorkingDirectory = AppDir,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.Environment["NO_OPEN"] = "1";
        psi.Environment["CODEX_AUTOLOGIN_CONFIG"] = ConfigPath;
        psi.Environment["CODEX_AUTOLOGIN_PARENT_PID"] = Environment.ProcessId.ToString();
        var exePath = Environment.ProcessPath;
        if (!string.IsNullOrEmpty(exePath))
        {
            psi.Environment["CODEX_AUTOLOGIN_APP_EXE"] = exePath;
            psi.Environment["CODEX_AUTOLOGIN_NOOP_BROWSER"] = exePath;
        }

        try
        {
            File.WriteAllText(LogPath, string.Empty, new UTF8Encoding(false));
        }
        catch
        {
            // ignore
        }

        var tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        _stopping = false;

        var process = new Process { StartInfo = psi, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data == null) return;
            Log(e.Data);
            var m = UrlRegex.Match(e.Data);
            if (m.Success) tcs.TrySetResult(m.Value);
        };
        process.ErrorDataReceived += (_, e) =>
        {
            if (e.Data != null) Log("[stderr] " + e.Data);
        };
        process.Exited += (_, _) =>
        {
            var exitCode = -1;
            try
            {
                exitCode = process.ExitCode;
            }
            catch
            {
                // ignore
            }

            if (!_stopping && exitCode == UpdateExitCode)
            {
                _stopping = true;
                Log("收到自动更新重启指令，正在关闭主窗口以完成替换…");
                UpdateExitRequested?.Invoke();
            }
            else if (!_stopping)
            {
                tcs.TrySetException(new InvalidOperationException("本地服务意外退出。\n" + SnapshotOutput()));
            }
        };

        if (!process.Start())
        {
            throw new InvalidOperationException("无法启动内置 Node 服务。");
        }
        _process = process;
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(45));
        using var reg = timeoutCts.Token.Register(() =>
        {
            if (ct.IsCancellationRequested)
                tcs.TrySetCanceled(ct);
            else
                tcs.TrySetException(new TimeoutException("启动本地服务超时。\n" + SnapshotOutput()));
        });

        return await tcs.Task.ConfigureAwait(false);
    }

    private void Log(string line)
    {
        lock (_logLock)
        {
            _recent.AppendLine(line);
            if (_recent.Length > 6000)
            {
                _recent.Remove(0, _recent.Length - 4000);
            }
            try
            {
                File.AppendAllText(LogPath, line + Environment.NewLine, new UTF8Encoding(false));
            }
            catch
            {
                // ignore
            }
        }
    }

    private string SnapshotOutput()
    {
        lock (_logLock)
        {
            var s = _recent.ToString().Trim();
            if (s.Length > 1200) s = s[^1200..];
            return s;
        }
    }

    public void Stop()
    {
        _stopping = true;
        var p = _process;
        _process = null;
        if (p == null) return;
        try
        {
            if (!p.HasExited)
            {
                p.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // ignore
        }
        try
        {
            p.WaitForExit(1500);
        }
        catch
        {
            // ignore
        }
        try
        {
            p.Dispose();
        }
        catch
        {
            // ignore
        }
    }

    public void Dispose() => Stop();
}
