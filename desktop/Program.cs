using System.Diagnostics;
using System.Globalization;
using System.Threading;
using System.Windows.Forms;

namespace MagpieCodexAutoLogin;

internal static class Program
{
    private const string MutexName = @"Local\MagpieCodexAutoLoginGui";

    [STAThread]
    private static void Main(string[] args)
    {
        if (HasOption(args, "--apply-update"))
        {
            ApplyUpdate(args);
            return;
        }

        // magpie 会用 BROWSER 指定的程序打开授权链接；本程序被以 URL 参数调用时静默退出，
        // 这样不会弹出系统默认浏览器，也不会触发单实例提示框。
        foreach (var arg in args)
        {
            if (arg.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                || arg.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                || arg.Equals("--noop-open", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
        }

        var waitPid = ParseIntOption(args, "--wait-pid");
        if (waitPid > 0)
        {
            WaitForProcessExit(waitPid, 5000);
        }

        var cleanupFile = GetOption(args, "--cleanup-file");
        if (cleanupFile != null)
        {
            StartCleanup(cleanupFile);
        }

        using var mutex = new Mutex(true, MutexName, out bool createdNew);
        var ownsMutex = createdNew;
        var shouldRetryMutex = HasOption(args, "--wait-pid") || HasOption(args, "--cleanup-file");
        if (!ownsMutex && shouldRetryMutex)
        {
            var deadline = Stopwatch.GetTimestamp() + (long)(Stopwatch.Frequency * 5.0);
            while (Stopwatch.GetTimestamp() < deadline)
            {
                try
                {
                    if (mutex.WaitOne(150))
                    {
                        ownsMutex = true;
                        break;
                    }
                }
                catch (AbandonedMutexException)
                {
                    ownsMutex = true;
                    break;
                }
            }
        }

        if (!ownsMutex)
        {
            MessageBox.Show(
                "Magpie Codex 自动重登 已经在运行，请查看任务栏中的窗口。",
                "Magpie Codex 自动重登",
                MessageBoxButtons.OK,
                MessageBoxIcon.Information);
            return;
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new MainForm());
    }

    private static bool HasOption(string[] args, string optionName)
    {
        foreach (var arg in args)
        {
            if (arg.Equals(optionName, StringComparison.OrdinalIgnoreCase)
                || arg.StartsWith(optionName + "=", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string? GetOption(string[] args, string optionName)
    {
        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg.Equals(optionName, StringComparison.OrdinalIgnoreCase))
            {
                return i + 1 < args.Length ? args[i + 1] : null;
            }

            var prefix = optionName + "=";
            if (arg.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return arg[prefix.Length..];
            }
        }
        return null;
    }

    private static int ParseIntOption(string[] args, string optionName)
    {
        var value = GetOption(args, optionName);
        return int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var result)
            ? result
            : 0;
    }

    private static void ApplyUpdate(string[] args)
    {
        var targetValue = GetOption(args, "--target");
        if (string.IsNullOrWhiteSpace(targetValue)
            || !targetValue.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
        {
            ShowUpdateError("更新目标路径无效，目标文件必须是 .exe 文件。", targetValue);
            return;
        }

        string sourcePath;
        string targetPath;
        try
        {
            sourcePath = Path.GetFullPath(Environment.ProcessPath
                ?? throw new InvalidOperationException("无法确定当前更新文件路径。"));
            targetPath = Path.GetFullPath(targetValue);
        }
        catch (Exception ex)
        {
            ShowUpdateError("无法解析更新文件路径。\n" + ex.Message, targetValue);
            return;
        }

        if (!File.Exists(sourcePath))
        {
            ShowUpdateError("找不到已下载的更新文件。", sourcePath);
            return;
        }

        if (!TryGetCleanupPath(sourcePath, out _))
        {
            ShowUpdateError("为确保安全，自动更新仅允许从应用更新目录执行替换。", sourcePath);
            return;
        }

        if (string.Equals(sourcePath, targetPath, StringComparison.OrdinalIgnoreCase))
        {
            ShowUpdateError("下载的更新文件与当前程序路径相同，无法执行替换。", sourcePath);
            return;
        }

        var oldPid = ParseIntOption(args, "--pid");
        if (oldPid > 0)
        {
            WaitForProcessExit(oldPid, 25000);
        }
        Thread.Sleep(250);

        var backupPath = targetPath + ".old";
        if (!TryDeleteWithRetries(backupPath, out var backupDeleteError))
        {
            ShowUpdateError("无法清理旧的更新备份文件。\n" + backupDeleteError?.Message, sourcePath);
            return;
        }

        if (File.Exists(targetPath)
            && !TryMoveWithRetries(targetPath, backupPath, overwrite: false, out var moveError))
        {
            if (moveError is UnauthorizedAccessException)
            {
                ShowPermissionDenied(sourcePath);
            }
            else
            {
                ShowUpdateError("无法替换当前程序文件。\n" + moveError?.Message, sourcePath);
            }
            return;
        }

        if (!TryCopyWithRetries(sourcePath, targetPath, out var copyError))
        {
            if (File.Exists(backupPath))
            {
                TryMoveWithRetries(backupPath, targetPath, overwrite: true, out _);
            }
            ShowUpdateError("更新文件复制失败，已尝试恢复原程序。\n"
                + copyError?.Message, sourcePath);
            return;
        }

        TryDeleteWithRetries(backupPath, out _);
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = targetPath,
                WorkingDirectory = Path.GetDirectoryName(targetPath) ?? Environment.CurrentDirectory,
                UseShellExecute = false,
            };
            startInfo.ArgumentList.Add("--cleanup-file");
            startInfo.ArgumentList.Add(sourcePath);
            startInfo.ArgumentList.Add("--wait-pid");
            startInfo.ArgumentList.Add(Environment.ProcessId.ToString(CultureInfo.InvariantCulture));
            Process.Start(startInfo);
        }
        catch (Exception ex)
        {
            ShowUpdateError("更新已完成，但重启程序失败。\n" + ex.Message, sourcePath);
        }
    }

    private static void WaitForProcessExit(int pid, int timeoutMilliseconds)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            process.WaitForExit(timeoutMilliseconds);
        }
        catch
        {
            // The process already exited or cannot be opened.
        }
    }

    private static bool TryDeleteWithRetries(string path, out Exception? error)
    {
        error = null;
        for (var attempt = 0; attempt < 20; attempt++)
        {
            if (!File.Exists(path)) return true;
            try
            {
                File.Delete(path);
                return true;
            }
            catch (IOException ex)
            {
                error = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                error = ex;
            }

            if (attempt < 19) Thread.Sleep(350);
        }
        return false;
    }

    private static bool TryMoveWithRetries(string source, string destination, bool overwrite, out Exception? error)
    {
        error = null;
        for (var attempt = 0; attempt < 20; attempt++)
        {
            try
            {
                File.Move(source, destination, overwrite);
                return true;
            }
            catch (IOException ex)
            {
                error = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                error = ex;
            }

            if (attempt < 19) Thread.Sleep(350);
        }
        return false;
    }

    private static bool TryCopyWithRetries(string source, string destination, out Exception? error)
    {
        error = null;
        for (var attempt = 0; attempt < 20; attempt++)
        {
            try
            {
                File.Copy(source, destination, overwrite: true);
                return true;
            }
            catch (IOException ex)
            {
                error = ex;
            }
            catch (UnauthorizedAccessException ex)
            {
                error = ex;
            }

            if (attempt < 19) Thread.Sleep(350);
        }
        return false;
    }

    private static void StartCleanup(string? path)
    {
        if (!TryGetCleanupPath(path, out var cleanupPath)) return;

        _ = Task.Run(() =>
        {
            for (var attempt = 0; attempt < 20; attempt++)
            {
                if (!File.Exists(cleanupPath)) return;
                try
                {
                    File.Delete(cleanupPath);
                    return;
                }
                catch (IOException)
                {
                    // Retry while the helper process releases its image lock.
                }
                catch (UnauthorizedAccessException)
                {
                    // Retry while the helper process releases its image lock.
                }

                if (attempt < 19) Thread.Sleep(300);
            }
        });
    }

    private static bool TryGetCleanupPath(string? value, out string cleanupPath)
    {
        cleanupPath = string.Empty;
        if (string.IsNullOrWhiteSpace(value)) return false;

        try
        {
            cleanupPath = Path.GetFullPath(value);
            var updatesDir = Path.GetFullPath(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "MagpieCodexAutoLogin",
                "updates"));
            if (Directory.Exists(updatesDir)
                && (File.GetAttributes(updatesDir) & FileAttributes.ReparsePoint) != 0)
            {
                cleanupPath = string.Empty;
                return false;
            }
            var updatesPrefix = updatesDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
                + Path.DirectorySeparatorChar;
            var isInsideUpdates = cleanupPath.StartsWith(updatesPrefix, StringComparison.OrdinalIgnoreCase);
            var isAllowedExtension = cleanupPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                || cleanupPath.EndsWith(".part", StringComparison.OrdinalIgnoreCase);
            if (!isInsideUpdates || !isAllowedExtension)
            {
                cleanupPath = string.Empty;
                return false;
            }
            if (File.Exists(cleanupPath)
                && (File.GetAttributes(cleanupPath) & FileAttributes.ReparsePoint) != 0)
            {
                cleanupPath = string.Empty;
                return false;
            }
            return true;
        }
        catch
        {
            cleanupPath = string.Empty;
            return false;
        }
    }

    private static void ShowPermissionDenied(string sourcePath)
    {
        MessageBox.Show(
            "更新失败，当前程序所在目录没有写入权限。\n"
                + "新的程序已保存在：\n" + sourcePath,
            "Magpie Codex 自动重登",
            MessageBoxButtons.OK,
            MessageBoxIcon.Warning);
        try
        {
            Process.Start(new ProcessStartInfo
            {
                FileName = "explorer.exe",
                Arguments = $"/select,\"{sourcePath}\"",
                UseShellExecute = true,
            });
        }
        catch
        {
            // ignore
        }
    }

    private static void ShowUpdateError(string message, string? sourcePath)
    {
        var details = string.IsNullOrWhiteSpace(sourcePath)
            ? message
            : message + "\n\n下载文件：\n" + sourcePath;
        MessageBox.Show(
            details,
            "Magpie Codex 自动重登",
            MessageBoxButtons.OK,
            MessageBoxIcon.Error);
    }
}
