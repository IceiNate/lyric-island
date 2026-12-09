// win_rect.cs — 目标播放器主窗口几何跟踪助手（per-monitor DPI aware，输出物理像素）
// 编译：csc /target:exe /out:win_rect.exe win_rect.cs /nologo /optimize+
// 用法：win_rect.exe <processName> [intervalMs] [--once] [--debug] [--list]
// 输出：每行一个 JSON，仅在状态变化时输出
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class WinRect
{
    // ── user32 ──────────────────────────────────────────────
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll")] static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    // ── kernel32 ────────────────────────────────────────────
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    const int GWL_EXSTYLE = -20;
    const long WS_EX_TOOLWINDOW = 0x00000080;
    const uint GW_OWNER = 4;
    const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

    /// <summary>枚举所有顶层窗口，挑出属于目标 exe 的那个（面积最大者优先）</summary>
    static IntPtr FindMainWindow(string exeName, string titleHint)
    {
        IntPtr best = IntPtr.Zero;
        long bestArea = -1;

        EnumWindows((hWnd, _) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            if (GetWindow(hWnd, GW_OWNER) != IntPtr.Zero) return true;
            long ex = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
            if ((ex & WS_EX_TOOLWINDOW) != 0) return true;

            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (pid == 0) return true;

            bool match = false;
            string image = GetProcessImageName(pid);
            if (image != null &&
                string.Equals(Path.GetFileName(image), exeName, StringComparison.OrdinalIgnoreCase))
            {
                match = true;
            }
            else if (!string.IsNullOrEmpty(titleHint) &&
                     string.Equals(GetTitle(hWnd), titleHint, StringComparison.Ordinal))
            {
                match = true;
            }
            if (!match) return true;

            RECT r;
            if (!GetWindowRect(hWnd, out r)) return true;
            long area = (long)Math.Max(0, r.Right - r.Left) * Math.Max(0, r.Bottom - r.Top);
            if (area > bestArea)
            {
                bestArea = area;
                best = hWnd;
            }
            return true;
        }, IntPtr.Zero);

        return best;
    }

    static string GetProcessImageName(uint pid)
    {
        IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            var sb = new StringBuilder(1024);
            uint size = (uint)sb.Capacity;
            if (QueryFullProcessImageNameW(h, 0, sb, ref size)) return sb.ToString(0, (int)size);
            return null;
        }
        catch { return null; }
        finally { CloseHandle(h); }
    }

    static string GetTitle(IntPtr hWnd)
    {
        var sb = new StringBuilder(512);
        int n = GetWindowTextW(hWnd, sb, sb.Capacity);
        return n <= 0 ? "" : sb.ToString(0, n);
    }

    static string GetClass(IntPtr hWnd)
    {
        var sb = new StringBuilder(256);
        int n = GetClassNameW(hWnd, sb, sb.Capacity);
        return n <= 0 ? "" : sb.ToString(0, n);
    }

    static void DumpWindows(StreamWriter writer, string exeName)
    {
        writer.WriteLine("#exe=" + exeName);
        EnumWindows((hWnd, _) =>
        {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string image = GetProcessImageName(pid);
            string file = image == null ? "?" : Path.GetFileName(image);
            if (string.Equals(file, exeName, StringComparison.OrdinalIgnoreCase))
            {
                RECT r;
                GetWindowRect(hWnd, out r);
                writer.WriteLine(string.Format(
                    "#hwnd={0} pid={1} vis={2} owned={3} rect=({4},{5}) {6}x{7} class={8} title={9}",
                    hWnd.ToInt64(), pid, IsWindowVisible(hWnd) ? 1 : 0, GetWindow(hWnd, GW_OWNER).ToInt64(),
                    r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top, GetClass(hWnd), GetTitle(hWnd)));
            }
            return true;
        }, IntPtr.Zero);
    }

    static int Main(string[] args)
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }

        string procName = args.Length > 0 ? args[0] : "";
        if (procName.Length == 0)
        {
            Console.WriteLine("usage: win_rect.exe <process-name> [--once] [--debug] [--list]");
            return 2;
        }
        if (!procName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) procName += ".exe";
        string titleHint = "";

        int interval = 40;
        bool once = false;
        bool debug = false;
        bool list = false;
        for (int i = 1; i < args.Length; i++)
        {
            string a = args[i];
            if (string.Equals(a, "--once", StringComparison.OrdinalIgnoreCase)) once = true;
            else if (string.Equals(a, "--debug", StringComparison.OrdinalIgnoreCase)) debug = true;
            else if (string.Equals(a, "--list", StringComparison.OrdinalIgnoreCase)) list = true;
            else if (string.Equals(a, "--title", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) titleHint = args[++i];
            else int.TryParse(a, out interval);
        }
        if (interval < 10) interval = 10;

        var outStream = Console.OpenStandardOutput();
        var writer = new StreamWriter(outStream, new UTF8Encoding(false));
        writer.AutoFlush = true;

        if (list)
        {
            DumpWindows(writer, procName);
            return 0;
        }

        string last = "";
        IntPtr hwnd = IntPtr.Zero;

        while (true)
        {
            if (hwnd == IntPtr.Zero || !IsWindow(hwnd)) hwnd = FindMainWindow(procName, titleHint);

            string line;
            if (hwnd == IntPtr.Zero)
            {
                line = "{\"found\":false}";
            }
            else
            {
                RECT r;
                bool ok = GetWindowRect(hwnd, out r);
                IntPtr fg = GetForegroundWindow();
                bool isFg = fg != IntPtr.Zero && GetAncestor(fg, 2) == hwnd;
                if (!ok)
                {
                    hwnd = IntPtr.Zero;
                    line = "{\"found\":false}";
                }
                else
                {
                    line = string.Format(
                        "{{\"found\":true,\"hwnd\":{0},\"x\":{1},\"y\":{2},\"w\":{3},\"h\":{4},\"min\":{5},\"vis\":{6},\"fg\":{7}}}",
                        hwnd.ToInt64(), r.Left, r.Top, Math.Max(0, r.Right - r.Left), Math.Max(0, r.Bottom - r.Top),
                        IsIconic(hwnd) ? "true" : "false",
                        IsWindowVisible(hwnd) ? "true" : "false",
                        isFg ? "true" : "false");
                }
            }

            if (debug) writer.WriteLine("#tick " + line);

            if (line != last)
            {
                try { writer.WriteLine(line); }
                catch (IOException) { return 0; }
                catch (ObjectDisposedException) { return 0; }
                last = line;
            }

            if (once) return 0;

            Thread.Sleep(interval);
        }
    }
}
