# RP-615 helper: deliver a console control event to every process attached to
# the console of <TargetPid>. Research only. Exit 0 = event generated,
# 3 = AttachConsole failed, 4 = GenerateConsoleCtrlEvent failed.
# usage: powershell -NoProfile -ExecutionPolicy Bypass -File ctrl-event.ps1 -TargetPid <pid> -Kind c|break [-Group]
# Without -Group the event goes to group 0 of the target's console: EVERY
# process on that console, the caller's own included when it shares it.
param([Parameter(Mandatory = $true)][int]$TargetPid, [ValidateSet('c', 'break')][string]$Kind = 'c', [switch]$Group)
$source = @"
using System;
using System.Runtime.InteropServices;
public static class Rp615Ctl {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint processGroupId);
}
"@
Add-Type -TypeDefinition $source
if ($Group) {
  # -Group: this helper already shares the target's console; deliver only to
  # the process group whose leader is <TargetPid> (CTRL_BREAK only: Windows
  # does not deliver CTRL_C to a non-zero group).
  if (-not [Rp615Ctl]::GenerateConsoleCtrlEvent(1, [uint32]$TargetPid)) { exit 4 }
  exit 0
}
[void][Rp615Ctl]::FreeConsole()
if (-not [Rp615Ctl]::AttachConsole([uint32]$TargetPid)) { exit 3 }
[void][Rp615Ctl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
$eventId = if ($Kind -eq 'break') { 1 } else { 0 }
if (-not [Rp615Ctl]::GenerateConsoleCtrlEvent([uint32]$eventId, 0)) { exit 4 }
Start-Sleep -Milliseconds 500
exit 0
