# RP-615 helper: start a command in a NEW console process group that shares
# this helper's console and standard handles, write its pid to -PidFile, wait
# for it and exit with its exit code. Node's spawn cannot set
# CREATE_NEW_PROCESS_GROUP without also setting DETACHED_PROCESS (no console),
# which is why this exists. Research only.
#
# With -ReportFile the child is also created SUSPENDED, put in a new job object
# before its first instruction runs, and resumed; every process it starts is
# then in the job unless it asks to break away. After the child exits the
# helper writes {"atExit":[pids], "afterLinger":[pids], "reaped":[pids]} to
# -ReportFile: who was still in the job when the child exited, who was still
# there -LingerSeconds later, and who was gone after TerminateJobObject.
#
# usage: powershell -NoProfile -ExecutionPolicy Bypass -File spawn-group.ps1
#          -PidFile <f> -CommandLine <windows command line> [-ReportFile <f> [-LingerSeconds <n>]]
param(
  [Parameter(Mandatory = $true)][string]$PidFile,
  [Parameter(Mandatory = $true)][string]$CommandLine,
  [string]$ReportFile = '',
  [int]$LingerSeconds = 10,
  # -NewConsole: a hidden console of the child's own instead of a new process
  # group on this one (CTRL_C cannot be aimed at a group, only at a console)
  [switch]$NewConsole
)
$source = @"
using System;
using System.Runtime.InteropServices;
public static class Rp615Spawn {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct StartupInfo {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars;
    public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;
    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] public struct ProcessInformation { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool CreateProcess(string app, System.Text.StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInformation pi);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  public static int[] JobPids(IntPtr job) {
    int size = 8 + 8 * 4096;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job, 3, buffer, (uint)size, IntPtr.Zero)) return null;
      int count = Marshal.ReadInt32(buffer, 4);
      int[] pids = new int[count];
      for (int i = 0; i < count; i++) pids[i] = (int)Marshal.ReadInt64(buffer, 8 + 8 * i);
      return pids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
}
"@
Add-Type -TypeDefinition $source
$withJob = $ReportFile -ne ''
$job = [IntPtr]::Zero
if ($withJob) {
  $job = [Rp615Spawn]::CreateJobObject([IntPtr]::Zero, [NullString]::Value)
  if ($job -eq [IntPtr]::Zero) { [Console]::Error.WriteLine('CreateJobObject failed'); exit 127 }
}
$si = New-Object Rp615Spawn+StartupInfo
$si.cb = [Runtime.InteropServices.Marshal]::SizeOf($si)
$si.dwFlags = 0x100
$si.hStdInput = [Rp615Spawn]::GetStdHandle(-10)
$si.hStdOutput = [Rp615Spawn]::GetStdHandle(-11)
$si.hStdError = [Rp615Spawn]::GetStdHandle(-12)
$pi = New-Object Rp615Spawn+ProcessInformation
$cmd = New-Object System.Text.StringBuilder $CommandLine
# CREATE_NEW_PROCESS_GROUP (or CREATE_NEW_CONSOLE + SW_HIDE with -NewConsole),
# plus CREATE_SUSPENDED when a job must hold the child from its first instruction
$flags = if ($NewConsole) { 0x00000010 } else { 0x00000200 }
if ($withJob) { $flags = $flags -bor 0x00000004 }
if ($NewConsole) {
  $si.dwFlags = $si.dwFlags -bor 0x1
  $si.wShowWindow = 0
}
# [NullString]::Value, not $null: PowerShell turns $null into "" for a string parameter.
if (-not [Rp615Spawn]::CreateProcess([NullString]::Value, $cmd, [IntPtr]::Zero, [IntPtr]::Zero, $true, [uint32]$flags, [IntPtr]::Zero, (Get-Location).Path, [ref]$si, [ref]$pi)) {
  [Console]::Error.WriteLine("CreateProcess failed: " + [Runtime.InteropServices.Marshal]::GetLastWin32Error()); exit 127
}
if ($withJob) {
  if (-not [Rp615Spawn]::AssignProcessToJobObject($job, $pi.hProcess)) {
    [Console]::Error.WriteLine("AssignProcessToJobObject failed: " + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  [void][Rp615Spawn]::ResumeThread($pi.hThread)
}
[IO.File]::WriteAllText($PidFile, [string]$pi.dwProcessId)
[void][Rp615Spawn]::WaitForSingleObject($pi.hProcess, [uint32]::MaxValue)
$code = 0
[void][Rp615Spawn]::GetExitCodeProcess($pi.hProcess, [ref]$code)
if ($withJob) {
  $atExit = [Rp615Spawn]::JobPids($job)
  Start-Sleep -Seconds $LingerSeconds
  $afterLinger = [Rp615Spawn]::JobPids($job)
  [void][Rp615Spawn]::TerminateJobObject($job, 1)
  Start-Sleep -Milliseconds 500
  $afterTerminate = [Rp615Spawn]::JobPids($job)
  $report = @{ atExit = @($atExit); afterLinger = @($afterLinger); afterTerminate = @($afterTerminate) }
  [IO.File]::WriteAllText($ReportFile, ($report | ConvertTo-Json -Compress))
}
exit [int]$code
