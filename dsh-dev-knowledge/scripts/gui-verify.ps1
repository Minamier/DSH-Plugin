param(
  [string]$Action = 'shot',   # shot | max | click | esc | type | reload | list
  [int]$X = 0,
  [int]$Y = 0,
  [string]$Text = '',
  [string]$Out = '',
  [string]$TitleMatch = 'DeepSeek Harness',
  [int]$ProcessId = 0
)
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Drawing, System.Windows.Forms @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Drawing;
public static class DshWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr Find(int pid, string titleMatch) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, 512);
      string t = sb.ToString();
      uint wpid; GetWindowThreadProcessId(h, out wpid);
      bool pidOk = pid == 0 || (int)wpid == pid;
      bool titleOk = string.IsNullOrEmpty(titleMatch) || t.Contains(titleMatch);
      if (pidOk && titleOk) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string Info(IntPtr h) {
    var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
    RECT r; GetWindowRect(h, out r);
    return string.Format("hwnd={0} title={1} rect={2},{3},{4},{5}", h, sb.ToString(), r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top);
  }
  public static string Shot(IntPtr h, string outPath) {
    RECT r; GetWindowRect(h, out r);
    int w = r.Right - r.Left, ht = r.Bottom - r.Top;
    if (w <= 0 || ht <= 0) return "bad rect";
    using (var bmp = new Bitmap(w, ht)) {
      using (var g = Graphics.FromImage(bmp)) {
        g.CopyFromScreen(r.Left, r.Top, 0, 0, new Size(w, ht));
      }
      bmp.Save(outPath, System.Drawing.Imaging.ImageFormat.Png);
    }
    return string.Format("{0},{1},{2},{3}", r.Left, r.Top, w, ht);
  }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(120);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(60);
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
  }
}
"@
[DshWin]::SetProcessDPIAware() | Out-Null
$h = [DshWin]::Find($ProcessId, $TitleMatch)
if ($h -eq [IntPtr]::Zero) { Write-Output "NO_WINDOW"; exit 2 }
if ([DshWin]::IsIconic($h)) { [DshWin]::ShowWindow($h, 5) | Out-Null; Start-Sleep -Milliseconds 300 }
switch ($Action) {
  'list' { [DshWin]::Info($h) }
  'max' {
    [DshWin]::ShowWindow($h, 3) | Out-Null
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 900
    [DshWin]::Info($h)
  }
  'foreground' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 300
    [DshWin]::Info($h)
  }
  'click' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 300
    [DshWin]::Click($X, $Y)
    Start-Sleep -Milliseconds 1100
    [DshWin]::Info($h)
  }
  'esc' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 250
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 600
    [DshWin]::Info($h)
  }
  'type' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 250
    [System.Windows.Forms.SendKeys]::SendWait($Text)
    Start-Sleep -Milliseconds 800
    [DshWin]::Info($h)
  }
  'reload' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 250
    [System.Windows.Forms.SendKeys]::SendWait('^{F5}')
    Start-Sleep -Milliseconds 3500
    [DshWin]::Info($h)
  }
  'shot' {
    [DshWin]::SetForegroundWindow($h) | Out-Null
    Start-Sleep -Milliseconds 350
    $rect = [DshWin]::Shot($h, $Out)
    Write-Output ("SHOT rect=" + $rect + " out=" + $Out)
  }
}
