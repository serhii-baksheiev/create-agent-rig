# RP-615 helper: which processes hold these files open, via the Windows
# Restart Manager (rstrtmgr.dll). Research only. Prints one pid per line.
# Exit 0 on success, 3 when a Restart Manager call fails (code on stderr).
param([Parameter(Mandatory = $true)][string[]]$Paths)
$source = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Rp615Rm {
  [StructLayout(LayoutKind.Sequential)] public struct UniqueProcess { public int ProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME StartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct ProcessInfo {
    public UniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string AppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string ServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] public static extern int RmRegisterResources(uint session, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] public static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] info, ref uint reasons);
  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint session);
}
"@
Add-Type -TypeDefinition $source
$session = 0
$key = New-Object System.Text.StringBuilder 64
$rc = [Rp615Rm]::RmStartSession([ref]$session, 0, $key)
if ($rc -ne 0) { [Console]::Error.WriteLine("RmStartSession $rc"); exit 3 }
try {
  $rc = [Rp615Rm]::RmRegisterResources($session, [uint32]$Paths.Length, $Paths, 0, [IntPtr]::Zero, 0, $null)
  if ($rc -ne 0) { [Console]::Error.WriteLine("RmRegisterResources $rc"); exit 3 }
  $needed = 0; $count = 0; $reasons = 0
  $rc = [Rp615Rm]::RmGetList($session, [ref]$needed, [ref]$count, $null, [ref]$reasons)
  if ($rc -eq 234) {
    $info = New-Object Rp615Rm+ProcessInfo[] $needed
    $count = $needed
    $rc = [Rp615Rm]::RmGetList($session, [ref]$needed, [ref]$count, $info, [ref]$reasons)
    if ($rc -ne 0) { [Console]::Error.WriteLine("RmGetList $rc"); exit 3 }
    for ($i = 0; $i -lt $count; $i++) { $info[$i].Process.ProcessId }
  } elseif ($rc -ne 0) { [Console]::Error.WriteLine("RmGetList $rc"); exit 3 }
} finally { [void][Rp615Rm]::RmEndSession($session) }
exit 0
