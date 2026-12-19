using System.Threading;
using System.Windows.Forms;

namespace MagpieCodexAutoLogin;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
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

        using var mutex = new Mutex(true, @"Local\MagpieCodexAutoLoginGui", out bool createdNew);
        if (!createdNew)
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
}
