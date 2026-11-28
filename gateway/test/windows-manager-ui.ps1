# Same-session test driver. Each stdin JSON line produces one stdout JSON line.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility, System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies ([Accessibility.IAccessible].Assembly.Location) @'
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Text;
using Accessibility;

public static class ManagerTestWindows {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    delegate bool EnumWindow(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumWindow callback, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int maximum);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
    public static int Owner(IntPtr window) {
        int pid;
        return GetWindowThreadProcessId(window, out pid) == 0 ? 0 : pid;
    }
    public static string Title(IntPtr window) {
        var text = new StringBuilder(256);
        GetWindowText(window, text, text.Capacity);
        return text.ToString();
    }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rectangle rectangle);
    [StructLayout(LayoutKind.Sequential)] struct Rectangle { public int Left, Top, Right, Bottom; }

    public sealed class ControlInfo {
        public long Handle;
        public string Name;
        public string Class;
        public bool Visible, Enabled;
        public int Width, Height;
    }

    public static ControlInfo[] Children(IntPtr parent) {
        var result = new List<ControlInfo>();
        EnumChildWindows(parent, (window, parameter) => {
            try {
                var name = new StringBuilder(256);
                GetClassName(window, name, name.Capacity);
                Rectangle rectangle;
                if (GetWindowRect(window, out rectangle)) {
                    result.Add(new ControlInfo { Handle = window.ToInt64(), Name = Client(window).get_accName(0),
                        Class = name.ToString(), Visible = IsWindowVisible(window), Enabled = IsWindowEnabled(window),
                        Width = rectangle.Right - rectangle.Left, Height = rectangle.Bottom - rectangle.Top });
                }
            } catch (COMException) { }
            return true;
        }, IntPtr.Zero);
        return result.ToArray();
    }
    [DllImport("oleacc.dll")]
    static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint objectId, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IAccessible accessible);

    static IAccessible Client(IntPtr hwnd) {
        var iid = typeof(IAccessible).GUID;
        IAccessible accessible;
        Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(hwnd, 0xfffffffc, ref iid, out accessible));
        return accessible;
    }

    public static string Read(IntPtr hwnd) { return Client(hwnd).get_accValue(0); }
    public static void Write(IntPtr hwnd, string value) { Client(hwnd).set_accValue(0, value); }
    public static void Activate(IntPtr hwnd) { Client(hwnd).accDoDefaultAction(0); }
}
'@
# Match the capture helper's physical-pixel coordinate space before any Screen
# or UIA queries. The borrowed standard-user session may use display scaling.
$null = [ManagerTestWindows]::SetProcessDPIAware()

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($session -eq 0 -or -not [Environment]::UserInteractive -or
    $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run the UI driver in an interactive, non-elevated user session.'
}

# Keep handles to the exact owned processes so PID reuse cannot satisfy an exit check.
$tracked = @{}
function Manager-Window($targetPid) {
    $process = Get-Process -Id $targetPid
    if ($process.SessionId -ne $session) { throw 'Manager is in a different session' }
    return $process.MainWindowHandle
}

function Test-FixtureCapture($request) {
    $handle = [IntPtr][long]$request.handle
    if (-not [ManagerTestWindows]::IsWindowVisible($handle)) { return @{ matched=$false; reason='fixture_not_visible' } }
    # Establish ownership from the HWND that the fixture published, not UIA's
    # accessible Name: WPF may derive that name from a window's content rather
    # than its native title. The production helper also enumerates native titles.
    $owner = [ManagerTestWindows]::Owner($handle)
    $title = [ManagerTestWindows]::Title($handle)
    if ($owner -ne $request.pid -or $title -cne 'Node Goblin disposable application') {
        return @{ matched=$false; reason='fixture_identity_mismatch'; owner=$owner; title=$title }
    }
    $element = [Windows.Automation.AutomationElement]::FromHandle($handle)
    if ($element.Current.ProcessId -ne $request.pid) { return @{ matched=$false; reason='fixture_uia_owner_mismatch' } }
    $rectangle = $element.Current.BoundingRectangle
    $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $diagnostic = @{ matched=$false; reason='fixture_outside_primary'; owner=$owner; title=$title; accessibleName=$element.Current.Name;
        primary=@{ left=$bounds.Left; top=$bounds.Top; width=$bounds.Width; height=$bounds.Height };
        fixture=@{ left=$rectangle.Left; top=$rectangle.Top; right=$rectangle.Right; bottom=$rectangle.Bottom } }
    # The helper resizes the primary display. Compare its JPEG against a live
    # reference in the fixture's region, allowing for lossy JPEG encoding.
    $left = [int][Math]::Ceiling($rectangle.Left) + 8
    $top = [int][Math]::Ceiling($rectangle.Top) + 8
    $right = [int][Math]::Floor($rectangle.Right) - 8
    $bottom = [int][Math]::Floor($rectangle.Bottom) - 8
    if ($left -lt $bounds.Left -or $top -lt $bounds.Top -or
        $right -ge $bounds.Right -or $bottom -ge $bounds.Bottom -or
        $right -le $left -or $bottom -le $top) { return $diagnostic }
    $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($request.jpeg))
    try {
        $jpeg = [Drawing.Bitmap]::new($stream)
        try {
            $diagnostic.jpegWidth = $jpeg.Width; $diagnostic.jpegHeight = $jpeg.Height
            if ($jpeg.Width -ne $request.width -or $jpeg.Height -ne $request.height) {
                $diagnostic.reason = 'capture_dimensions_mismatch'; return $diagnostic
            }
            $local = [Drawing.Bitmap]::new($bounds.Width, $bounds.Height)
            try {
                $graphics = [Drawing.Graphics]::FromImage($local)
                try { $graphics.CopyFromScreen($bounds.Location, [Drawing.Point]::Empty, $bounds.Size) }
                finally { $graphics.Dispose() }
                $scaled = [Drawing.Bitmap]::new($local, $jpeg.Width, $jpeg.Height)
                try {
                    $matches = 0
                    for ($row = 0; $row -lt 9; $row++) {
                        $y = [int][Math]::Floor(($top - $bounds.Top + ($bottom - $top) * $row / 8) * $jpeg.Height / $bounds.Height)
                        for ($column = 0; $column -lt 9; $column++) {
                            $x = [int][Math]::Floor(($left - $bounds.Left + ($right - $left) * $column / 8) * $jpeg.Width / $bounds.Width)
                            $actual = $jpeg.GetPixel($x, $y)
                            $expected = $scaled.GetPixel($x, $y)
                            if ([Math]::Abs([int]$actual.R - [int]$expected.R) -le 32 -and
                                [Math]::Abs([int]$actual.G - [int]$expected.G) -le 32 -and
                                [Math]::Abs([int]$actual.B - [int]$expected.B) -le 32) { $matches++ }
                        }
                    }
                    $diagnostic.matched = ($matches -ge 73)
                    $diagnostic.reason = 'pixels_compared'
                    $diagnostic.matches = $matches; $diagnostic.samples = 81
                    return $diagnostic
                } finally { $scaled.Dispose() }
            } finally { $local.Dispose() }
        } finally { $jpeg.Dispose() }
    } finally { $stream.Dispose() }
}

function Run-Request($request) {
    switch ($request.action) {
        'ready' { return $true }
        'compareCapture' { return (Test-FixtureCapture $request) }
        'registry' {
            $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
            if (-not $key) { return $null }
            try { return $key.GetValue('NodeGoblin') }
            finally { $key.Dispose() }
        }
        'track' {
            $process = Get-Process -Id $request.pid
            if ($process.SessionId -ne $session -or $process.MainModule.FileName -ine $request.exe) {
                throw 'Unexpected owned process'
            }
            $null = $process.Handle
            $tracked[$request.pid] = $process
            return $true
        }
        'exited' { return $tracked[$request.pid].HasExited }
        'terminate' {
            $process = $tracked[$request.pid]
            if (-not $process.HasExited) { $process.Kill(); $null = $process.WaitForExit(5000) }
            return $process.HasExited
        }
        'window' { return (Manager-Window $request.pid).ToInt64() }
    }

    $hwnd = Manager-Window $request.pid
    if (-not $hwnd -or -not [ManagerTestWindows]::IsWindowVisible($hwnd)) { throw 'Manager window is hidden' }
    $root = [Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root.Current.Name -cne 'Node Goblin') { throw 'Unexpected manager window' }
    if ($request.action -eq 'close') {
        $root.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
        return $true
    }

    if ($request.action -eq 'controls') {
        # Metadata only, never input values. The first-run fixture calls this
        # before entering a controller address, identity or pairing material.
        return [ManagerTestWindows]::Children($hwnd)
    }

    $name = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $request.name)
    $item = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $name)
    if (-not $item) {
        # Framework WinForms can expose an edit's explicit AccessibleName to
        # MSAA but omit it from UIA. Resolve only a unique, visible, nonempty
        # native edit in this exact manager window; do not select its caption.
        $native = @([ManagerTestWindows]::Children($hwnd) | Where-Object {
            $_.Name -ceq $request.name -and $_.Class.StartsWith('WindowsForms10.EDIT.') -and
            $_.Visible -and $_.Width -gt 0 -and $_.Height -gt 0
        })
        if ($native.Count -eq 1) {
            $handle = [IntPtr]$native[0].Handle
            if ($request.action -eq 'exists') { return $true }
            if ($request.action -eq 'enabled') { return $native[0].Enabled }
            if ($request.action -ne 'read' -and -not $native[0].Enabled) { throw 'Manager control is disabled' }
            switch ($request.action) {
                'read' { return [ManagerTestWindows]::Read($handle) }
                'set' { [ManagerTestWindows]::Write($handle, $request.value); return $true }
                default { throw 'Native edit does not support this action' }
            }
        }
        if ($request.action -eq 'exists') { return $false }
        throw 'Manager control was not found'
    }
    if ($request.action -eq 'exists') { return $true }
    if ($request.action -eq 'enabled') { return $item.Current.IsEnabled }
    if ($request.action -ne 'read' -and -not $item.Current.IsEnabled) { throw 'Manager control is disabled' }

    # Older WinForms controls can surface through UIA without the corresponding
    # pattern. Use the native accessibility default action/value on those HWNDs.
    $pattern = $null
    switch ($request.action) {
        'read' {
            if ($item.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { return $pattern.Current.Value }
        }
        'set' {
            if ($item.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { $pattern.SetValue($request.value); return $true }
        }
        'invoke' {
            if ($item.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); return $true }
        }
        'toggle' {
            if ($item.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle(); return $true }
        }
        default { throw 'Unknown UI action' }
    }
    $handle = [IntPtr]$item.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { throw 'Accessibility fallback requires a native control handle' }
    switch ($request.action) {
        'read' { return [ManagerTestWindows]::Read($handle) }
        'set' { [ManagerTestWindows]::Write($handle, $request.value) }
        default { [ManagerTestWindows]::Activate($handle) }
    }
    return $true
}

while ($null -ne ($line = [Console]::ReadLine())) {
    try {
        $request = ConvertFrom-Json -InputObject $line
        $reply = @{ ok = $true; value = (Run-Request $request) }
    } catch {
        # Exception messages can contain the request or an accessibility value.
        $reply = @{ ok = $false; error = $_.Exception.GetType().Name; line = $_.InvocationInfo.ScriptLineNumber }
    }
    [Console]::WriteLine((ConvertTo-Json -InputObject $reply -Compress -Depth 4))
}
