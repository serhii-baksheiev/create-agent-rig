#!/usr/bin/env node
// RP-666 — gives every full-suite invocation an isolated, launcher-owned temp
// root instead of the shared OS TMPDIR, and refuses to start a run the
// fixture volume cannot afford.
//
// Invoked as `node scripts/test-launcher.mjs -- <command> [args…]`. Exactly
// one literal `--` is expected as the first argument; everything after it is
// the wrapped command, spawned as-is (no shell).
//
// What it does, in order: reclaim stale roots this launcher provably owns
// and that are provably dead (startup sweep, never crossing into a root it
// cannot prove is its own) → a free-space preflight on the base volume →
// create `<base>/rig-test-run-<id>/` (marker + `tmp/`), `<id>` a short
// random hex run id, retried on a name collision under `base` → spawn the
// command with `TMPDIR`/`TMP`/`TEMP` pointed at `<root>/tmp` → on exit,
// write a bounded tail of the child's stderr — or, when nothing was
// captured, a single line saying so — to
// `<base>/rig-test-diagnostics/<id>.log` (outside the root, so it survives
// the root's removal) ONLY when the run failed (nonzero exit, ›
// "propagates the child exit code on failure, removes the root, and writes
// bounded diagnostics outside it", and › "a failing child that writes
// nothing to stderr still leaves a diagnostics file") or was interrupted
// (› "an interrupted run writes diagnostics"), then on POSIX removes the root only after the
// child's process group is confirmed gone and preserves the child's exit
// code. A
// missing-binary spawn failure is reported the same way — named on stderr,
// root removed, nonzero exit — never an uncaught crash. SIGTERM
// (test/template/test-launcher.test.ts › "stops the child process tree and
// removes the root when SIGTERM reaches the launcher, exiting 143"), SIGINT
// (› "SIGINT stops the tree, removes the root and exits 130") and SIGHUP
// (› "SIGHUP stops the tree, removes the root and exits 129") to the
// launcher all stop the child's whole process tree and exit 128+signal. The
// SIGTERM/SIGINT/SIGHUP handlers are registered BEFORE `spawn()` is called
// (RP-686), so the same tree-stop/root-removal/128+signal outcome also holds
// for a signal delivered in the gap between the child being created and (the
// pre-fix) handler registration — see › "a SIGTERM that reaches the launcher
// while it is stalled between spawning the child and registering its signal
// handlers still stops the tree, removes the root, and exits 143", and the
// matching SIGINT/SIGHUP cases. A signal recorded before `spawn()` itself
// ran is never left to orphan a child: the launcher never starts one and
// exits with the signal's own code instead; not exercised by any test in
// this repository (see this file's Limits for why).
// A POSIX root is retained when cessation cannot be confirmed, including ›
// "retains its root when POSIX tree stop is denied only for the live fixture
// group" and › "retains its root when successful POSIX TERM and KILL leave
// the fixture group observable". An ordinary FAILING exit also stops whatever
// remains of the child's process group before the root is removed, on POSIX — ›
// "after a failing child exits, a grandchild it left behind is stopped
// before the root is removed"; the same path runs for an ordinary
// successful exit too, but that half is not exercised by any test in this
// repository.
//
// Env seams: `RIG_TEST_LAUNCHER_BASE` replaces `os.tmpdir()`,
// `RIG_TEST_MIN_FREE_BYTES` sets the preflight threshold, and
// `RIG_TEST_FAKE_FREE_BYTES` fakes the measured free space (tests only).
// `RIG_TEST_MIN_FREE_BYTES`, when set, must be a non-negative integer: empty
// or negative is refused before anything else runs (reclaim, preflight,
// spawn), rather than silently falling back to a passing default — see
// test/template/test-launcher.test.ts › "an empty or negative
// RIG_TEST_MIN_FREE_BYTES is refused, never disables the preflight".
// Whitespace-only and non-integer values are refused the same way, and
// `RIG_TEST_FAKE_FREE_BYTES` is validated identically; neither is exercised
// by any test in this repository.
//
// Limits, stated rather than implied:
//   - the startup reclaim sweep proves ownership from the marker file alone
//     (this launcher's name, this host, a pid the OS now reports dead via
//     `process.kill(pid, 0)` returning ESRCH, and — when the marker records
//     a lifecycle record: `empty` before spawn, or POSIX `running` with a
//     `childPgid` the OS also reports dead) — see
//     test/template/test-launcher.test.ts ›
//     "removes a stale rig-test-run-* root whose marker names this launcher,
//     this host, and a now-dead pid" and, beside it, the cases that must NOT
//     be reclaimed: › "never reclaims a root whose marker names a pid that is
//     still alive", › "never reclaims a rig-test-run-* directory with no
//     marker file at all", › "never reclaims a root whose marker names a
//     different launcher", › "never reclaims a root whose marker names a
//     different hostname", › "never reclaims a root whose marker file is not
//     valid JSON", and › "a later start retains a root whose launcher is
//     dead but whose child process group is still alive". A pid (launcher or
//     recorded `childPgid`) in another pid namespace that happens to share
//     this host's base directory and `hostname()` value — a container
//     started with `--uts=host` and a bind-mounted `/tmp`, for example — is
//     invisible to `process.kill` here and reads as ESRCH, i.e. dead, so such
//     a still-live run could be reclaimed out from under it; not test-backed,
//     and no namespace/container case exists in this repository's CI or test
//     suite. A reclaim candidate owned by a different uid on a shared POSIX
//     host is never removed — see the uid check in `reclaimStaleRoots`; not
//     exercised by any test in this repository. Likewise, an EPERM or a
//     malformed lifecycle or `childPgid` evidence reads as "retain", never
//     "reclaim" — see `reclaimableAfterDeadLauncher`. On Windows the
//     launcher never records a POSIX process group, so a dead marker is
//     retained rather than reclaimed unless its pre-spawn `empty` state
//     proves no child was created.
//   - a `rig-test-run-*` entry that is itself a symlink is never followed and
//     never removed, whatever its target looks like — see › "never follows a
//     rig-test-run-* symlink, and leaves its target untouched".
//   - stopping the child's process tree sends SIGTERM to the whole POSIX
//     process group first, then escalates to a hard kill after a short grace
//     period — a child that ignores SIGTERM is exactly what › "stops the
//     child process tree and removes the root
//     when SIGTERM reaches the launcher, exiting 143" and › "after a
//     failing child exits, a grandchild it left behind is stopped before
//     the root is removed" exercise. `stopTree`'s polling loop, which
//     returns as soon as the group is confirmed gone rather than always
//     sleeping out the full grace period, is not independently exercised by
//     any test in this repository (every test above tolerates either
//     timing). The ordinary (non-signaled) exit path only ever stops the
//     tree on POSIX. Windows uses its launch-scoped Job Object instead.
//   - a launcher killed by SIGKILL (or an OOM kill of the launcher itself)
//     runs no handler at all: `finish()` never executes, so the root is not
//     removed immediately. The next start's reclaim sweep is what eventually
//     removes it — correctly retained, not reclaimed, for as long as the
//     recorded `childPgid` (the child's own process group, which outlives
//     the launcher because it is spawned `detached`) is still alive.
//   - wiring this launcher into `test:unit`/`test` lengthens `TMPDIR` by one
//     `rig-test-run-<id>/tmp` segment under the base. On this machine, that
//     was enough to push `test/template/queue-claim-verified.test.ts`'s
//     same-account-claim race over a filesystem's name-length limit, because
//     that test derived a FILE NAME from a hex ENCODING of the absolute
//     path (which doubles the path's own length into the filename); it now
//     hashes the path instead (a fixed-length sha256 hex digest). The fix
//     belongs to that test, not to this launcher.
//   - `createRoot`'s retry on a run-id name collision (`EEXIST` from the
//     plain, non-recursive `mkdir`) is not exercised by any test in this
//     repository.
//   - a command that fails to spawn SYNCHRONOUSLY, rather than emitting
//     'error' (some Windows `EINVAL` shapes), is not handled by the
//     `child.on('error', …)` listener below — it propagates out of `main()`
//     to the top-level `.catch`, which prints it and exits 1, but leaves the
//     root for the next start's reclaim sweep rather than removing it
//     immediately. Not exercised by any test in this repository.
//   - the diagnostics directory itself is refused when it is a symlink
//     (`lstat`, never followed), and the diagnostics file's own mode denies
//     every group/other bit — see › "diagnostics are written with
//     owner-only permissions and never through a symlinked diagnostics
//     directory". Three related shapes the SAME code also produces are not
//     exercised by any test in this repository: a pre-existing non-directory
//     at the diagnostics path that is NOT a symlink (a plain file); the
//     directory's own `0o700` mode when this launcher creates it fresh; and
//     the file write's `flag: 'wx'` actually refusing an already-existing
//     path (rather than merely landing on a fresh one). A failing
//     `mkdir`/`writeFile` for any of these reasons is reported on stderr and
//     otherwise ignored: it never changes the child's exit code and never
//     blocks root removal. The same fallback-line substitution for an
//     empty capture (see › "a failing child that writes nothing to stderr
//     still leaves a diagnostics file") is exercised only for an ordinary
//     failing exit; an INTERRUPTED run (SIGTERM/SIGINT/SIGHUP) with no
//     captured stderr, and the placeholder line's exact content, are not
//     exercised by any test in this repository.
//   - (RP-686) the SIGTERM/SIGINT/SIGHUP handlers are registered before
//     `spawn()` is called, with no `await` between registration and the
//     call, so this launcher cannot itself observe a signal landing in that
//     now-zero-width window; the `child === null` branch inside the
//     handlers and the `handlingSignal` guard just before `spawn()` are
//     defensive and not exercised by any test in this repository. A signal
//     landing in an EARLIER `await` — before these handlers are even
//     registered (reclaim, the free-space preflight, root/marker creation)
//     — still takes the default action, exactly as it always has; this fix
//     narrows the pre-existing gap to that earlier window, it does not
//     close it, and no test in this repository exercises that window either.

import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { renameSync, writeFileSync } from 'node:fs';
import { constants as osConstants, hostname, tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { acknowledgeLiveWindowsJob } from './lib/windows-job.mjs';

const MARKER_FILE = '.rig-test-root.json';
const RUN_PREFIX = 'rig-test-run-';
const DIAGNOSTICS_DIR = 'rig-test-diagnostics';
const DIAGNOSTICS_BOUND_BYTES = 64 * 1024;
/** A marker file this launcher ever writes is a few hundred bytes; a file
 * larger than this was never produced by this launcher, so it is never read
 * in full. */
const MARKER_MAX_BYTES = 4096;
/**
 * Measured 2026-12-15 on macOS: an ordinary `pnpm test:unit` completed
 * with exit 0, 250 files and 7,652 passing tests. Thirty `du -sk` samples
 * under its dedicated fixture base peaked at 227,584 KiB, and the base
 * retained zero roots afterwards. The 512 MiB default is twice that sampled
 * peak, rounded up. This covers the unit+template run only and says nothing
 * about an E2E peak. The older incomplete sample remains in its journal.
 */
const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;
const GRACE_PERIOD_MS = 1500;
const GRACE_POLL_MS = 50;
const WINDOWS_STATUS_PREFIX = '.rig-windows-job-status-';
const WINDOWS_CANCEL_PREFIX = '.rig-windows-job-cancel-';
const WINDOWS_READY_PREFIX = '.rig-windows-job-ready-';
const WINDOWS_COMPLETE_PREFIX = '.rig-windows-job-complete-';

/** A private, ordinary-exit-only Windows Job Object supervisor. It has no
 * KILL_ON_JOB_CLOSE limit: after the direct child exits, Job accounting — not
 * the supervisor process closing — decides whether the launch root is safe to
 * remove. */
const WINDOWS_JOB_SUPERVISOR = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class RigJobResult
{
    public int ExitCode;
    public string State;
    public string SpawnError;
}

public static class RigJob
{
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint STARTF_USESTDHANDLES = 0x00000100;
    const uint HANDLE_FLAG_INHERIT = 0x00000001;
    const uint INFINITE = 0xffffffff;
    const uint WAIT_OBJECT_0 = 0;
    const uint WAIT_TIMEOUT = 258;
    const int JobObjectBasicAccountingInformation = 1;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = (IntPtr)0x0002000D;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
    static readonly IntPtr STD_INPUT_HANDLE = (IntPtr)(-10);
    static readonly IntPtr STD_OUTPUT_HANDLE = (IntPtr)(-11);
    static readonly IntPtr STD_ERROR_HANDLE = (IntPtr)(-12);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int infoClass,
        out JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info, int length, IntPtr returnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string application, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
        IntPtr environment, string currentDirectory, ref STARTUPINFOEX startupInfo,
        out PROCESS_INFORMATION processInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetStdHandle(IntPtr standardHandle);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool value)
    {
        if (!value) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static bool IsValidHandle(IntPtr handle)
    {
        return handle != IntPtr.Zero && handle != new IntPtr(-1);
    }

    public static string Quote(string value)
    {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char character in value)
        {
            if (character == '\\') { slashes++; continue; }
            result.Append('\\', character == '\"' ? slashes * 2 + 1 : slashes);
            result.Append(character);
            slashes = 0;
        }
        result.Append('\\', slashes * 2);
        result.Append('\"');
        return result.ToString();
    }

    static IntPtr[] StandardHandles()
    {
        IntPtr input = GetStdHandle(STD_INPUT_HANDLE);
        IntPtr output = GetStdHandle(STD_OUTPUT_HANDLE);
        IntPtr error = GetStdHandle(STD_ERROR_HANDLE);
        if (!IsValidHandle(input) || !IsValidHandle(output) || !IsValidHandle(error))
            throw new InvalidOperationException("Windows supervisor has invalid standard handles");
        Check(SetHandleInformation(input, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
        Check(SetHandleInformation(output, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
        Check(SetHandleInformation(error, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT));
        return new[] { input, output, error };
    }

    static IntPtr[] DistinctHandles(IntPtr[] standardHandles)
    {
        var handles = new List<IntPtr>();
        foreach (IntPtr handle in standardHandles)
            if (!handles.Contains(handle)) handles.Add(handle);
        return handles.ToArray();
    }

    static PROCESS_INFORMATION CreateInJob(IntPtr job, string command, string cwd)
    {
        IntPtr attributeList = IntPtr.Zero;
        IntPtr jobList = IntPtr.Zero;
        IntPtr handleList = IntPtr.Zero;
        bool initialized = false;
        try
        {
            IntPtr attributeBytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attributeBytes);
            if (attributeBytes == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            attributeList = Marshal.AllocHGlobal(attributeBytes);
            Check(InitializeProcThreadAttributeList(attributeList, 2, 0, ref attributeBytes));
            initialized = true;

            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            Check(UpdateProcThreadAttribute(attributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                jobList, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));

            IntPtr[] standardHandles = StandardHandles();
            IntPtr[] inheritedHandles = DistinctHandles(standardHandles);
            handleList = Marshal.AllocHGlobal(inheritedHandles.Length * IntPtr.Size);
            Marshal.Copy(inheritedHandles, 0, handleList, inheritedHandles.Length);
            Check(UpdateProcThreadAttribute(attributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                handleList, (IntPtr)(inheritedHandles.Length * IntPtr.Size), IntPtr.Zero, IntPtr.Zero));

            var startup = new STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            startup.StartupInfo.dwFlags = (int)STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = standardHandles[0];
            startup.StartupInfo.hStdOutput = standardHandles[1];
            startup.StartupInfo.hStdError = standardHandles[2];
            startup.lpAttributeList = attributeList;
            PROCESS_INFORMATION process;
            // A null application name makes CreateProcessW use normal PATH lookup.
            Check(CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
                true, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref startup, out process));
            return process;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributeList);
            if (attributeList != IntPtr.Zero) Marshal.FreeHGlobal(attributeList);
            if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
            if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
        }
    }

    static string JobState(IntPtr job)
    {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out accounting,
            Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero)) return "unknown";
        return accounting.ActiveProcesses == 0 ? "empty" : "live";
    }

    static void CloseProcessHandles(ref PROCESS_INFORMATION process)
    {
        if (process.hThread != IntPtr.Zero) { CloseHandle(process.hThread); process.hThread = IntPtr.Zero; }
        if (process.hProcess != IntPtr.Zero) { CloseHandle(process.hProcess); process.hProcess = IntPtr.Zero; }
    }

    static string WaitForEmptyAfterCancel(IntPtr job)
    {
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 2000)
        {
            string state = JobState(job);
            if (state == "empty" || state == "unknown") return state;
            Thread.Sleep(25);
        }
        return JobState(job) == "empty" ? "empty" : "unknown";
    }

    static bool WriteLiveReady(string path)
    {
        try
        {
            File.WriteAllText(path, "{\"State\":\"live\"}", new UTF8Encoding(false));
            return true;
        }
        catch { return false; }
    }

    static string WaitForLiveDecision(string cancelPath, string completePath)
    {
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 5000)
        {
            if (File.Exists(cancelPath)) return "cancel";
            if (File.Exists(completePath)) return "complete";
            Thread.Sleep(10);
        }
        return "unknown";
    }

    public static RigJobResult Run(string command, string cwd, string cancelPath,
        string readyPath, string completePath)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        try
        {
            try
            {
                process = CreateInJob(job, command, cwd);
            }
            catch (Exception error)
            {
                return new RigJobResult {
                    ExitCode = 1,
                    State = JobState(job),
                    SpawnError = error.Message
                };
            }
            while (true)
            {
                if (File.Exists(cancelPath))
                {
                    Check(TerminateJobObject(job, 1));
                    CloseProcessHandles(ref process);
                    return new RigJobResult { ExitCode = 1, State = WaitForEmptyAfterCancel(job) };
                }
                uint wait = WaitForSingleObject(process.hProcess, 25);
                if (wait == WAIT_OBJECT_0) break;
                if (wait != WAIT_TIMEOUT) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            uint exitCode;
            Check(GetExitCodeProcess(process.hProcess, out exitCode));
            CloseProcessHandles(ref process);
            var result = new RigJobResult { ExitCode = unchecked((int)exitCode), State = JobState(job) };
            if (result.State != "live" || !WriteLiveReady(readyPath)) return result;
            string decision = WaitForLiveDecision(cancelPath, completePath);
            if (decision == "cancel")
            {
                Check(TerminateJobObject(job, 1));
                result.State = WaitForEmptyAfterCancel(job);
            }
            else
            {
                // re-query rather than trust the pre-wait read above - see
                // test-launcher.test.ts: "on Windows removes its root when a
                // live descendant exits during an expired live-decision
                // wait, after a direct child that ran past 5 s"
                result.State = JobState(job);
            }
            return result;
        }
        finally
        {
            CloseProcessHandles(ref process);
            CloseHandle(job);
        }
    }
}
'@
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:RIG_TEST_WINDOWS_JOB_PAYLOAD)) | ConvertFrom-Json
$exe = [string]$payload.executable
$cwd = [string]$payload.cwd
$statusPath = [string]$payload.statusPath
$cancelPath = [string]$payload.cancelPath
$readyPath = [string]$payload.readyPath
$completePath = [string]$payload.completePath
Remove-Item Env:RIG_TEST_WINDOWS_JOB_PAYLOAD -ErrorAction SilentlyContinue
try {
  Add-Type -TypeDefinition $source -Language CSharp
  $parts = @($payload.args | ForEach-Object { [RigJob]::Quote([string]$_) })
  $command = ([RigJob]::Quote($exe)) + (($parts | ForEach-Object { ' ' + $_ }) -join '')
  $result = [RigJob]::Run($command, $cwd, $cancelPath, $readyPath, $completePath)
  if ($result.SpawnError) {
    [Console]::Error.WriteLine(('test-launcher: cannot spawn {0}: {1}' -f $exe, $result.SpawnError))
  }
  [IO.File]::WriteAllText($statusPath, ($result | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
  exit $(if ($result.State -eq 'empty') { 0 } else { 1 })
} catch {
  [Console]::Error.WriteLine(('test-launcher: cannot spawn {0}: {1}' -f $exe, $_.Exception.Message))
  exit 1
}
`;

function parseCommand(argv) {
  if (argv[0] !== '--' || argv.length < 2) {
    throw new Error('usage: test-launcher.mjs -- <command> [args…]');
  }
  return argv.slice(1);
}

/** A non-negative integer env var, required to be well-formed WHEN SET: an
 * empty or whitespace-only string, anything that is not a plain integer, or
 * a negative number, throws rather than being read as "unset" — so a
 * misconfigured override refuses the run instead of silently falling back to
 * a passing default. Returns `undefined` only when the variable is entirely
 * absent, which IS the "use the default" case. */
function requiredNonNegativeInt(name) {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new Error(`${name} is set but empty; refusing rather than disabling this check`);
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name}=${JSON.stringify(raw)} must be a non-negative integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name}=${JSON.stringify(raw)} is not a safe integer`);
  }
  return value;
}

/** A pid safe to pass to `process.kill`: a positive integer greater than 1,
 * so a malformed or missing value (0, a negative group id, NaN) is never
 * signalled. */
function isSafePid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

/** True unless `process.kill(target, 0)` (`target` a pid, or a negative pgid
 * to probe a whole process group) can PROVE `target` is gone: only an ESRCH
 * error means that. A successful signal (alive) and any other error (e.g.
 * EPERM — a live target this process cannot signal) both read as "not
 * provably dead", so staleness is never claimed on a guess. */
function canSignal(target) {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/** True unless the OS can prove `pid` on this host is gone (ESRCH). A
 * permission error (EPERM) — a live pid this process cannot signal — leaves
 * it unknown, which counts as "not provably dead" too. */
function isAlive(pid) {
  if (!isSafePid(pid)) return true;
  return canSignal(pid);
}

/** Whether the process GROUP `pgid` is dead: the only "yes" is
 * `process.kill(-pgid, 0)` throwing ESRCH. A missing or malformed `pgid`
 * (not itself a safe pid) is ambiguous, not proof of death, so it answers
 * "not dead" — reclaim then falls back to the launcher pid alone only when
 * the marker names no `childPgid` at all. */
function isGroupDead(pgid) {
  if (!isSafePid(pgid)) return false;
  return !canSignal(-pgid);
}

/** Is `entryStat`'s owner this process's own uid? True on Windows and
 * wherever `process.getuid` does not exist, where there is no uid to
 * compare. Not exercised by any test in this repository. */
function ownedByCurrentUser(entryStat) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return true;
  return entryStat.uid === process.getuid();
}

/** Reads and validates one `rig-test-run-*` entry's marker. Returns the
 * parsed marker only when every ownership fact is itself trustworthy —
 * never on a read error, an oversized file, invalid JSON, or a shape missing
 * what ownership needs. */
async function readOwnedMarker(entryPath) {
  const markerPath = path.join(entryPath, MARKER_FILE);
  let markerStat;
  try {
    markerStat = await lstat(markerPath);
  } catch {
    return null;
  }
  if (!markerStat.isFile() || markerStat.size > MARKER_MAX_BYTES) return null;
  let raw;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch {
    return null;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    marker &&
    marker.launcher === 'rig-test-launcher' &&
    typeof marker.hostname === 'string' &&
    isSafePid(marker.pid)
  ) {
    return marker;
  }
  return null;
}

/** Whether a root whose owning launcher is confirmed dead may ALSO be
 * reclaimed. Only a durable pre-spawn `empty` marker, or a POSIX `running`
 * marker with a provably dead recorded child group, has enough lifecycle
 * evidence. Every other marker remains ambiguous and is retained. */
function reclaimableAfterDeadLauncher(marker) {
  if (marker.lifecycle === 'empty' && marker.childPgid === undefined) return true;
  return (
    process.platform !== 'win32' &&
    marker.lifecycle === 'running' &&
    isSafePid(marker.childPgid) &&
    isGroupDead(marker.childPgid)
  );
}

/**
 * Removes every `rig-test-run-*` entry directly under `base` that this
 * launcher can PROVE is its own and stale: a real directory (never a
 * symlink — `lstat`, never followed), owned by this process's own uid
 * (POSIX), with a readable, well-formed marker naming this launcher, this
 * host, a pid the OS now reports dead, and — when recorded — a `childPgid`
 * the OS also reports dead. Every other shape is left untouched.
 */
async function reclaimStaleRoots(base) {
  const names = await readdir(base).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const entryPath = path.join(base, name);
    let entryStat;
    try {
      entryStat = await lstat(entryPath);
    } catch {
      continue;
    }
    if (!entryStat.isDirectory()) continue; // a symlink (or anything else) is never followed
    if (!ownedByCurrentUser(entryStat)) continue;
    const marker = await readOwnedMarker(entryPath);
    if (!marker) continue;
    if (marker.hostname !== hostname()) continue;
    if (isAlive(marker.pid)) continue;
    if (!reclaimableAfterDeadLauncher(marker)) continue;
    await rm(entryPath, { recursive: true, force: true }).catch(() => {});
  }
}

async function measureFreeBytes(base, fakeFreeBytes) {
  if (fakeFreeBytes !== undefined) return fakeFreeBytes;
  const info = await statfs(base);
  return info.bavail * info.bsize;
}

async function preflightFreeSpace(base, minFreeBytesOverride, fakeFreeBytes) {
  const required = minFreeBytesOverride ?? DEFAULT_MIN_FREE_BYTES;
  const free = await measureFreeBytes(base, fakeFreeBytes);
  if (free >= required) return;
  process.stderr.write(
    `test-launcher: ENOSPC — refusing to start on ${base}: ` +
      `${free} bytes free, ${required} bytes required\n`,
  );
  process.exitCode = 1;
  throw new ENOSPCRefusal();
}

class ENOSPCRefusal extends Error {}

/** Stops `pid`'s whole process tree, returning as soon as the tree is
 * confirmed gone rather than always waiting out the full grace period.
 * POSIX: `pid` is the leader of its own process group (the launcher spawns
 * it `detached`), so a signal to `-pid` reaches it and everything under it —
 * test/template/test-launcher.test.ts › "stops the child process tree and
 * removes the root when SIGTERM reaches the launcher, exiting 143" and ›
 * "after a failing child exits, a grandchild it left behind is stopped
 * before the root is removed. Windows uses the launch-scoped Job Object
 * supervisor instead. */
async function stopTree(pid) {
  if (!isSafePid(pid)) return;
  if (process.platform === 'win32') return false;
  if (isGroupDead(pid)) return true;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return isGroupDead(pid);
  }
  const deadline = Date.now() + GRACE_PERIOD_MS;
  while (Date.now() < deadline) {
    if (isGroupDead(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, GRACE_POLL_MS));
  }
  if (isGroupDead(pid)) return true;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    return isGroupDead(pid);
  }
  const killDeadline = Date.now() + GRACE_PERIOD_MS;
  while (Date.now() < killDeadline) {
    if (isGroupDead(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, GRACE_POLL_MS));
  }
  return isGroupDead(pid);
}

/** A bounded tail of stderr bytes: never holds more than
 * `DIAGNOSTICS_BOUND_BYTES`, dropping from the head as new data arrives. */
class TailBuffer {
  #bound;
  #buf = Buffer.alloc(0);

  constructor(bound) {
    this.#bound = bound;
  }

  push(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    if (this.#buf.length > this.#bound) {
      this.#buf = this.#buf.subarray(this.#buf.length - this.#bound);
    }
  }

  get length() {
    return this.#buf.length;
  }

  /** The raw bytes, not a decoded string — a truncation can land mid
   * multi-byte UTF-8 sequence, and re-encoding a decoded `toString()` back to
   * disk could grow past the bound by replacing the cut sequence. */
  get bytes() {
    return this.#buf;
  }
}

/** How many hex characters make up a run id: 6 random bytes, so
 * `rig-test-run-<id>` stays short even once nested under a volume whose own
 * path is already long — see test-launcher.test.ts › "keeps the root path
 * short: the run id is at most 12 characters". */
const RUN_ID_BYTES = 6;
/** Bounded retry count for a run-id name collision under `base`; a
 * collision this unlikely (2^48 space) is not expected to repeat, so this
 * only guards against ever looping unboundedly. */
const MAX_ROOT_CREATE_ATTEMPTS = 20;

/** Creates `<base>/rig-test-run-<id>/` with a plain (non-recursive) `mkdir`
 * so a name collision surfaces as `EEXIST` rather than silently succeeding
 * into a directory another run already owns, and retries only that error,
 * a bounded number of times. Returns the id and the created root's path. */
async function createRoot(base) {
  for (let attempt = 0; attempt < MAX_ROOT_CREATE_ATTEMPTS; attempt += 1) {
    const id = crypto.randomBytes(RUN_ID_BYTES).toString('hex');
    const root = path.join(base, `${RUN_PREFIX}${id}`);
    try {
      await mkdir(root, { mode: 0o700 });
      return { id, root };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(
    `could not create a unique rig-test-run-* root under ${base} after ${MAX_ROOT_CREATE_ATTEMPTS} attempts`,
  );
}

/** Writes `diagPath`'s bytes, but only through a real, non-symlinked
 * diagnostics directory: `lstat` the directory (never followed) and refuse —
 * with a stderr note, never touching the child's exit code or blocking root
 * removal — when it is a symlink or any other non-directory. A directory
 * that does not exist yet is created owner-only (`0o700`); the file itself
 * is written owner-only (`0o600`) and only when it does not already exist
 * (`flag: 'wx'`), so a planted file or symlink at the target path is never
 * opened for writing either. */
async function writeDiagnostics(diagDir, diagPath, bytes) {
  try {
    let dirStat = null;
    try {
      dirStat = await lstat(diagDir);
    } catch {
      dirStat = null;
    }
    if (dirStat === null) {
      await mkdir(diagDir, { recursive: true, mode: 0o700 });
    } else if (!dirStat.isDirectory()) {
      process.stderr.write(
        `test-launcher: refusing to write diagnostics through ${diagDir} (not a real directory)\n`,
      );
      return;
    }
    const contents = bytes.length > 0 ? bytes : Buffer.from('no stderr was captured\n', 'utf8');
    await writeFile(diagPath, contents, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    process.stderr.write(`test-launcher: failed to write diagnostics: ${err?.message || err}\n`);
  }
}

/** 128 + the OS's own signal number for `signal`, falling back to SIGHUP's
 * number (1) for a signal this platform's `os.constants.signals` does not
 * know — never a hand-maintained table that could silently drift from the
 * platform's own numbering. */
function exitCodeForSignal(signal) {
  return 128 + (osConstants.signals[signal] ?? 1);
}

function windowsPowerShellExecutable() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR;
  if (!systemRoot) throw new Error('cannot find the Windows system root for powershell.exe');
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function readWindowsJobResult(statusPath) {
  try {
    const status = JSON.parse(await readFile(statusPath, 'utf8'));
    if (
      !['empty', 'live', 'unknown'].includes(status?.State) ||
      !Number.isSafeInteger(status.ExitCode)
    ) {
      return null;
    }
    return status;
  } catch {
    return null;
  }
}

async function main() {
  const command = parseCommand(process.argv.slice(2));
  // Validated before any side effect (reclaim, preflight, spawn): a
  // misconfigured override must refuse the run, never fall back to a
  // passing default silently.
  const minFreeBytesOverride = requiredNonNegativeInt('RIG_TEST_MIN_FREE_BYTES');
  const fakeFreeBytes = requiredNonNegativeInt('RIG_TEST_FAKE_FREE_BYTES');
  const base = process.env.RIG_TEST_LAUNCHER_BASE || tmpdir();

  await mkdir(base, { recursive: true });
  await reclaimStaleRoots(base);
  await preflightFreeSpace(base, minFreeBytesOverride, fakeFreeBytes);

  const { id, root } = await createRoot(base);
  const tmp = path.join(root, 'tmp');
  await mkdir(tmp, { recursive: true, mode: 0o700 });

  // Written before the child is spawned, so the fixture's own startup read
  // of this file can never race it — see test-launcher.test.ts › "isolates
  // the child under a fresh rig-test-run-* root under the base, and exits 0
  // on success".
  const markerPath = path.join(root, MARKER_FILE);
  const baseMarker = {
    launcher: 'rig-test-launcher',
    pid: process.pid,
    hostname: hostname(),
    startedAt: new Date().toISOString(),
    lifecycle: 'empty',
  };
  await writeFile(markerPath, JSON.stringify(baseMarker));

  const diagDir = path.join(base, DIAGNOSTICS_DIR);
  const diagPath = path.join(diagDir, `${id}.log`);

  const [exe, ...args] = command;
  const launchingMarkerPath = `${markerPath}.${process.pid}.tmp`;
  writeFileSync(launchingMarkerPath, JSON.stringify({ ...baseMarker, lifecycle: 'launching' }));
  renameSync(launchingMarkerPath, markerPath);
  const windowsJob = process.platform === 'win32';
  const statusPath = path.join(root, `${WINDOWS_STATUS_PREFIX}${id}.json`);
  const cancelPath = path.join(root, `${WINDOWS_CANCEL_PREFIX}${id}`);
  const readyPath = path.join(root, `${WINDOWS_READY_PREFIX}${id}.json`);
  const completePath = path.join(root, `${WINDOWS_COMPLETE_PREFIX}${id}`);

  // RP-686 — every piece of state the SIGTERM/SIGINT/SIGHUP handlers need,
  // and the handlers themselves, are set up BEFORE `spawn()` is called, not
  // after. A signal's default action (kill the process, no handler runs)
  // applies until a JS listener for it exists, so registering the listeners
  // after `spawn()` — as this launcher used to — left exactly the gap
  // between creating the child and this registration where a signal killed
  // the launcher outright: no handler ran, the child's tree was never
  // stopped, and the root was never removed. See test-launcher.test.ts ›
  // "a SIGTERM that reaches the launcher while it is stalled between
  // spawning the child and registering its signal handlers still stops the
  // tree, removes the root, and exits 143", and the matching SIGINT/SIGHUP
  // cases. `child` starts `null` and is assigned only once `spawn()`
  // actually returns.
  const tail = new TailBuffer(DIAGNOSTICS_BOUND_BYTES);
  let child = null;
  let supervisorCompletion = null;
  let handlingSignal = false;
  let finished = false;
  // Memoised so every signal shares one in-flight stop request rather than
  // starting a second Job termination or process-tree stop.
  let stopTreePromise = null;
  async function stopWindowsJob() {
    try {
      await writeFile(cancelPath, 'cancel', { flag: 'wx' });
    } catch {
      return false;
    }
    const completion = await supervisorCompletion;
    const result = await readWindowsJobResult(statusPath);
    return completion.code === 0 && result?.State === 'empty';
  }
  function ensureTreeStopped() {
    stopTreePromise ??= windowsJob
      ? stopWindowsJob()
      : stopTree(child.pid).then((treeStopped) => treeStopped !== false);
    return stopTreePromise;
  }

  // Diagnostics are a record of what went WRONG, so they are written only
  // when the run itself was not a plain success: a nonzero exit, including
  // the 128+signal codes the SIGTERM/SIGINT/SIGHUP path below produces. A
  // successful run leaves no new file in the diagnostics directory, however
  // much the child wrote to stderr — see
  // test-launcher.test.ts › "writes diagnostics only for a failing or
  // interrupted run: a successful child that writes to stderr leaves no new
  // file in the diagnostics directory". A failing or interrupted run with
  // no captured stderr still leaves a file, a single fallback line
  // substituted for the empty tail rather than writing nothing — see
  // test-launcher.test.ts › "a failing child that writes nothing to stderr
  // still leaves a diagnostics file". This file's Limits still name the
  // cases where even that file is never written (a symlinked or
  // non-directory diagnostics path, a failing mkdir/writeFile).
  async function finish(code, treeStopped = true) {
    if (finished) return;
    finished = true;
    if (code !== 0) {
      await writeDiagnostics(diagDir, diagPath, tail.bytes);
    }
    if (treeStopped) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
    process.exit(code);
  }

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => {
      if (handlingSignal) return;
      handlingSignal = true;
      const exitCode = exitCodeForSignal(sig);
      if (child === null) {
        // The signal arrived before `spawn()` itself ran — not exercised by
        // any test in this repository. The honest choice is to never start
        // a child only to orphan it: there is no tree to stop, so the root
        // (which never held a child) is simply removed and the launcher
        // exits with the signal's own code.
        void finish(exitCode, true);
        return;
      }
      ensureTreeStopped()
        .then((treeStopped) => finish(exitCode, treeStopped))
        .catch(() => finish(exitCode, windowsJob ? false : true));
    });
  }

  if (handlingSignal) {
    // A signal already decided this run's fate while `main()` was still
    // inside an earlier `await`, before any child existed — `finish()`
    // above has already started (or finished) the shutdown. Returning here
    // without spawning is what keeps that signal from starting a child that
    // would otherwise be orphaned. Not exercised by any test in this
    // repository: with the handlers above registered immediately before
    // this check and no `await` between them, this launcher cannot
    // currently observe the window it guards.
    return;
  }

  child = windowsJob
    ? spawn(
        windowsPowerShellExecutable(),
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_JOB_SUPERVISOR],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            TMPDIR: tmp,
            TMP: tmp,
            TEMP: tmp,
            RIG_TEST_WINDOWS_JOB_PAYLOAD: Buffer.from(
              JSON.stringify({
                executable: exe,
                args,
                cwd: process.cwd(),
                statusPath,
                cancelPath,
                readyPath,
                completePath,
              }),
              'utf8',
            ).toString('base64'),
          },
          stdio: ['ignore', 'inherit', 'pipe'],
        },
      )
    : spawn(exe, args, {
        cwd: process.cwd(),
        env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
        stdio: ['ignore', 'inherit', 'pipe'],
        detached: true,
      });
  supervisorCompletion = windowsJob
    ? new Promise((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
        child.once('error', () => resolve({ code: null, signal: null }));
      })
    : null;

  // `childPgid` (POSIX only — the child is its own process-group leader
  // because it is spawned `detached`) is added once the child's pid is
  // known, by writing a sibling temp file and renaming it over the marker —
  // atomic on the SAME directory/filesystem, so a concurrent reader of
  // `markerPath` only ever sees a complete, valid marker, before or after.
  // See test-launcher.test.ts › "a later start retains a root whose
  // launcher is dead but whose child process group is still alive". A
  // failure here (e.g. ENOSPC) is reported and otherwise ignored, never
  // thrown out of `main()`: the child is already running, and a crash here
  // must not leave it an orphan with no marker at all, which the next
  // start's reclaim sweep could never prove dead-and-ownerless. The base
  // marker (no `childPgid`) is left in place instead, and reclaim then
  // falls back to the launcher pid alone for this root, same as any older
  // marker shape. Not exercised by any test in this repository.
  if (process.platform !== 'win32' && isSafePid(child.pid)) {
    try {
      const tmpMarkerPath = `${markerPath}.${process.pid}.tmp`;
      writeFileSync(
        tmpMarkerPath,
        JSON.stringify({ ...baseMarker, lifecycle: 'running', childPgid: child.pid }),
      );
      renameSync(tmpMarkerPath, markerPath);
    } catch (err) {
      process.stderr.write(
        `test-launcher: failed to record childPgid in the marker: ${err?.message || err}\n`,
      );
    }
  }

  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
    tail.push(chunk);
  });

  if (windowsJob) {
    void acknowledgeLiveWindowsJob({
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      readReady: async () => JSON.parse(await readFile(readyPath, 'utf8')),
      writeComplete: () => writeFile(completePath, 'complete', { flag: 'wx' }),
      stopped: () => handlingSignal || finished,
    });
  }

  // Starts stopping the rest of the child's process group as soon as the
  // CHILD process itself exits — on POSIX only; see this file's Limits for
  // why Windows does not — rather than only on 'close', which a grandchild
  // still holding the inherited stderr pipe open can delay well past the
  // child's own death; not independently exercised by any test in this
  // repository. `handlingSignal`/`finished` are deliberately NOT checked
  // here: an explicit-signal handler above may already be mid-flight, in
  // which case `ensureTreeStopped` just returns its existing promise.
  if (process.platform !== 'win32') {
    child.on('exit', () => {
      ensureTreeStopped();
    });
  }

  // A missing binary (ENOENT) fires 'error' here, and — measured on this
  // launcher's own platform — 'close' right behind it with a code that says
  // nothing about the real failure (`-2`, no signal); `finish`'s `finished`
  // guard makes whichever handler runs first the one that counts. Named on
  // stderr, root removed, exit 1 — see test-launcher.test.ts › "removes its
  // root when the child command cannot be spawned". A command that fails to
  // spawn synchronously instead of emitting 'error' (some Windows EINVAL
  // cases) is not covered by this handler; see this file's Limits.
  child.on('error', (err) => {
    if (handlingSignal || finished) return;
    process.stderr.write(`test-launcher: cannot spawn ${exe}: ${err?.message || err}\n`);
    finish(1);
  });

  // `ensureTreeStopped` here just awaits whatever the 'exit' listener (or an
  // explicit-signal handler) already started. A child killed by a signal
  // itself (not via this launcher's own handlers above — e.g. an OOM kill
  // of the wrapped command) reports that through `signal`, mapped the same
  // way the explicit-signal path above maps the launcher's own — see
  // test-launcher.test.ts › "a child killed by a signal makes the launcher
  // exit 128 plus that signal's number".
  const finishOrdinaryExit = async (code, signal) => {
    if (handlingSignal || finished) return;
    const exitCode = signal ? exitCodeForSignal(signal) : (code ?? 1);
    if (windowsJob) {
      const result = await readWindowsJobResult(statusPath);
      if (handlingSignal || finished) return;
      const jobIsEmpty = code === 0 && result?.State === 'empty';
      await finish(result?.ExitCode ?? (code === 0 ? 1 : exitCode), jobIsEmpty);
      return;
    }
    ensureTreeStopped()
      .then((treeStopped) => finish(exitCode, treeStopped))
      .catch(() => finish(exitCode));
  };

  // `exit`, unlike `close`, returns as soon as the supervisor exits even when
  // a retained descendant still owns the inherited stderr write-end.
  child.on(windowsJob ? 'exit' : 'close', (code, signal) => {
    void finishOrdinaryExit(code, signal);
  });
}

main().catch((err) => {
  if (err instanceof ENOSPCRefusal) {
    process.exit(process.exitCode ?? 1);
  }
  process.stderr.write(`test-launcher: ${err?.stack || err}\n`);
  process.exit(1);
});
