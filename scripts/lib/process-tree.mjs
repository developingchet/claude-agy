import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fail } from './cli.mjs';

const SYS_ROOT = process.env.SystemRoot || 'C:\\Windows';
export const TASKKILL_EXE = path.join(SYS_ROOT, 'System32', 'taskkill.exe');
const TASKLIST_EXE = path.join(SYS_ROOT, 'System32', 'tasklist.exe');
const POWERSHELL_EXE = path.join(SYS_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const TOOLHELP_PS_SCRIPT = [
  'Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class AgyTh32 {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct PROCESSENTRY32 {',
  '    public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;',
  '    public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;',
  '    public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;',
  '  }',
  '  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint f, uint id);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32First(IntPtr h, ref PROCESSENTRY32 pe);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32Next(IntPtr h, ref PROCESSENTRY32 pe);',
  '  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);',
  '}',
  '"@',
  '$h = [AgyTh32]::CreateToolhelp32Snapshot(2, 0)',
  'if ($h -eq [IntPtr](-1)) { exit 1 }',
  'try {',
  '  $pe = New-Object AgyTh32+PROCESSENTRY32',
  '  $pe.dwSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($pe)',
  '  if ([AgyTh32]::Process32First($h, [ref]$pe)) {',
  '    do { [Console]::WriteLine("{0},{1},{2}", $pe.th32ProcessID, $pe.th32ParentProcessID, $pe.szExeFile) } while ([AgyTh32]::Process32Next($h, [ref]$pe))',
  '  }',
  '} finally { [void][AgyTh32]::CloseHandle($h) }',
].join('\n');
const TOOLHELP_ENCODED = Buffer.from(TOOLHELP_PS_SCRIPT, 'utf16le').toString('base64');

function collectDescendants(rootPid, procs, checkBirth) {
  const visited = new Set([rootPid]);
  const ordered = [];
  const visit = (parentPid, parentMs) => {
    for (const proc of procs) {
      const cid = Number(proc.pid);
      const ppid = Number(proc.ppid);
      if (!Number.isInteger(cid) || cid <= 0 || ppid !== parentPid || visited.has(cid)) continue;
      const childMs = proc.bornMs;
      if (checkBirth && !(Number.isFinite(parentMs) && Number.isFinite(childMs) && childMs >= parentMs)) continue;
      visited.add(cid);
      visit(cid, childMs);
      ordered.push(cid);
    }
  };
  if (checkBirth) {
    const rootProc = procs.find((p) => Number(p.pid) === rootPid);
    if (!rootProc || !Number.isFinite(rootProc.bornMs)) return null;
    visit(rootPid, rootProc.bornMs);
  } else {
    visit(rootPid, NaN);
  }
  return ordered;
}

function killSingleWinPid(id) {
  if (!Number.isInteger(id) || id <= 0) return;
  const tk = spawnSync(TASKKILL_EXE, ['/PID', String(id), '/F'], {
    shell: false, windowsHide: true, timeout: 3000,
  });
  if (tk.error || tk.status !== 0) {
    try { process.kill(id, 'SIGKILL'); } catch {}
  }
}

// How long a POSIX process group gets to end after SIGTERM.
const TERM_GRACE_MS = 500;
const GROUP_POLL_MS = 20;

export async function killProcessTree(child, platform = process.platform) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  // Once the child has exited its PID may already belong to another process,
  // so a late stop must not taskkill it or signal it by bare PID. On POSIX the
  // process group can still hold descendants; a live group keeps its ID
  // reserved, so signal the group only and ignore a missing one.
  if (child.exitCode != null || child.signalCode != null) {
    if (platform !== 'win32') {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    return;
  }
  if (platform === 'win32') {
    // Terminate the tree before the slower birth-stamp discovery. A fallback
    // stop must not wait on process enumeration while the agent can still act.
    const fast = spawnSync(TASKKILL_EXE, ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, timeout: 5000,
    });
    if (fast.status === 0) return;
    try { process.kill(pid, 'SIGKILL'); } catch {}

    /** @type {number[] | null} */
    let descendants = null;

    // Step A: CIM birth-stamp-verified descendant discovery
    const psCmd = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='Born';e={if($_.CreationDate){$_.CreationDate.ToString('o')}else{''}}} | ConvertTo-Json -Compress";
    const cim = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
      shell: false, windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
    });
    if (cim.status === 0 && cim.stdout?.trim()) {
      try {
        const parsed = JSON.parse(cim.stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const procs = list.map((p) => ({
          pid: Number(p.ProcessId),
          ppid: Number(p.ParentProcessId),
          bornMs: p.Born ? Date.parse(p.Born) : NaN,
        }));
        descendants = collectDescendants(pid, procs, true);
      } catch {
        descendants = null;
      }
    }

    // Step B: Fallback to pure Win32 Toolhelp32 snapshot (works in restricted tokens)
    if (descendants === null) {
      const th = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', TOOLHELP_ENCODED], {
        shell: false, windowsHide: true, encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024,
      });
      if (th.status === 0 && th.stdout?.trim()) {
        const procs = [];
        for (const line of th.stdout.split(/\r?\n/)) {
          const m = /^(\d+),(\d+)(?:,(.*))?$/.exec(line.trim());
          if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), bornMs: NaN });
        }
        if (procs.length > 0) descendants = collectDescendants(pid, procs, false);
      }
    }

    // Step C: Kill leaf-first descendants + root (taskkill with process.kill fallback)
    if (descendants !== null) {
      for (const id of descendants) killSingleWinPid(id);
      killSingleWinPid(pid);
    } else {
      const tk = spawnSync(TASKKILL_EXE, ['/PID', String(pid), '/T', '/F'], {
        shell: false, windowsHide: true, timeout: 5000,
      });
      if (tk.error || tk.status !== 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }

  // POSIX process-group kill with fallback to direct PID. The group outlives
  // its leader while a descendant that ignores SIGTERM is still in it.
  const childAlive = () => child.exitCode === null && child.signalCode === null;
  const groupAlive = () => {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };
  try {
    process.kill(-pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH') {
      try { process.kill(pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
    } else {
      try { child.kill('SIGTERM'); } catch {}
    }
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  while ((childAlive() || groupAlive()) && Date.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, GROUP_POLL_MS); });
  }
  if (childAlive() || groupAlive()) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (err) {
      if (!childAlive()) return;
      if (err?.code === 'ESRCH') {
        try { process.kill(pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    }
  }
}

// bwrap is the recorded child of a contained run (`run --contain bwrap`).
export const KILL_PID_ALLOWED_NAME_RE = /^(?:agy(?:\.exe)?|node(?:\.exe)?|nodejs|bwrap)$/i;

export function getProcessImageName(pid, platform = process.platform) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return getProcessImageNamesBatch([pid], platform).get(pid) ?? null;
}

// A cold PowerShell start can take more than a second on a busy host; with too
// short a limit the snapshot comes back empty and every PID is unverified. The
// limit stays well inside the Mod's 5 s cancel budget for one run.
const WIN_PROCESS_SNAPSHOT_TIMEOUT_MS = 3000;

// Allowed gap between a recorded start time and the one the OS reports: the
// wrapper records the time right after spawn(), and some sources round to the
// second. A process that reused the PID started after the original exited.
const PROCESS_START_TOLERANCE_MS = 3000;

function queryWinProcessSnapshot(pids) {
  const out = new Map();
  const ids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (!ids.length) return out;
  const query = `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { $s = ''; try { $s = $_.StartTime.ToUniversalTime().ToString('o') } catch {}; [Console]::WriteLine(('{0},{1},{2}' -f $_.Id,$_.ProcessName,$s)) }`;
  const result = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', query], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: WIN_PROCESS_SNAPSHOT_TIMEOUT_MS,
  });
  if (!result.error && result.stdout) {
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^(\d+),([^,]+),(.*)$/.exec(line.trim());
      if (match) {
        const startMs = match[3] ? Date.parse(match[3]) : NaN;
        out.set(Number(match[1]), { name: match[2], startMs });
      }
    }
  }
  return out;
}

// `ps -o etime` is portable across Linux and macOS: [[dd-]hh:]mm:ss.
function parseElapsedTime(raw) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(raw || '').trim());
  if (!m) return NaN;
  const [, d = '0', h = '0', min, s] = m;
  return (((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

export function getProcessStartTimes(pids, platform = process.platform) {
  const out = new Map();
  const ids = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (!ids.length) return out;
  if (platform === 'win32') {
    for (const [pid, info] of queryWinProcessSnapshot(ids)) {
      if (Number.isFinite(info.startMs)) out.set(pid, info.startMs);
    }
    return out;
  }
  const now = Date.now();
  const psRes = spawnSync('ps', ['-p', ids.join(','), '-o', 'pid=,etime='], {
    shell: false, encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024,
  });
  if (psRes.status === 0 && psRes.stdout) {
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
      if (!match) continue;
      const elapsed = parseElapsedTime(match[2]);
      if (Number.isFinite(elapsed)) out.set(Number(match[1]), now - elapsed);
    }
  }
  return out;
}

// Returns null when the start time matches, otherwise the skip reason.
export function checkRecordedStart(pid, recordedMs, startTimes) {
  if (!Number.isFinite(recordedMs)) return null;
  const actual = startTimes.get(pid);
  if (!Number.isFinite(actual)) return 'start-time-unverified';
  return Math.abs(actual - recordedMs) <= PROCESS_START_TOLERANCE_MS ? null : 'pid-reused';
}

// Accepts epoch milliseconds or an ISO-8601 timestamp.
export function parseStartedAt(raw, label) {
  const text = String(raw ?? '').trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  if (!text || !Number.isSafeInteger(ms) || ms <= 0) fail(`Invalid ${label}: ${raw}`);
  return ms;
}

// One snapshot for the whole batch: spawning PowerShell per PID cannot finish
// inside the Mod's session.end budget.
/**
 * @param {number[]} pids
 * @param {string} [platform]
 * @param {{ snapshotOnly?: boolean, startTimes?: Map<number, number> | null }} [options]
 * @returns {Map<number, string>}
 */
export function getProcessImageNamesBatch(pids, platform = process.platform, { snapshotOnly = false, startTimes = null } = {}) {
  const names = new Map();
  if (pids.length === 0) return names;
  if (platform !== 'win32') {
    const validPids = pids.filter((p) => Number.isSafeInteger(p) && p > 1);
    if (validPids.length === 0) return names;
    // Node sets its /proc comm name to "MainThread", so read the executable
    // link where the platform provides it and fall back to ps elsewhere.
    for (const pid of validPids) {
      try {
        const exe = fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
        const base = path.posix.basename(exe);
        if (base) names.set(pid, base);
      } catch {}
    }
    const remaining = validPids.filter((pid) => !names.has(pid));
    if (remaining.length === 0) return names;
    const psRes = spawnSync('ps', ['-p', remaining.join(','), '-o', 'pid=,comm='], {
      shell: false, encoding: 'utf8', timeout: 3000, maxBuffer: 512 * 1024,
    });
    if (psRes.status === 0 && psRes.stdout?.trim()) {
      for (const line of psRes.stdout.split(/\r?\n/)) {
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        if (match) {
          const pid = Number(match[1]);
          const comm = match[2].trim();
          if (comm) names.set(pid, path.posix.basename(comm));
        }
      }
    }
    return names;
  }
  // tasklist enumerates the whole host and can exceed the session-end budget.
  // Query just the recorded IDs in one built-in PowerShell invocation.
  if (snapshotOnly) {
    for (const [pid, info] of queryWinProcessSnapshot(pids)) {
      names.set(pid, info.name);
      if (startTimes && Number.isFinite(info.startMs)) startTimes.set(pid, info.startMs);
    }
    return names;
  }
  // tasklist is a single fast snapshot; PowerShell CIM stays as a fallback for
  // interactive callers. A successful snapshot is complete: PIDs it omits have
  // exited, so there is nothing to wait for.
  const list = spawnSync(TASKLIST_EXE, ['/FO', 'CSV', '/NH'], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 600, maxBuffer: 4 * 1024 * 1024,
  });
  if (list.status === 0 && list.stdout?.trim()) {
    const wanted = new Set(pids);
    for (const line of list.stdout.split(/\r?\n/)) {
      const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
      if (match && wanted.has(Number(match[2]))) names.set(Number(match[2]), match[1]);
    }
    return names;
  }

  const filter = pids.map((pid) => `ProcessId=${pid}`).join(' or ');
  const psCmd = `Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction SilentlyContinue | ForEach-Object { [Console]::WriteLine("$($_.ProcessId),$($_.Name)") }`;
  const cim = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 1024 * 1024,
  });
  if (cim.status === 0 && cim.stdout?.trim()) {
    for (const line of cim.stdout.split(/\r?\n/)) {
      const match = /^(\d+),(.*)$/.exec(line.trim());
      if (match) names.set(Number(match[1]), match[2].trim() || null);
    }
  }
  if (pids.every((pid) => names.get(pid))) return names;

  const th = spawnSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-EncodedCommand', TOOLHELP_ENCODED], {
    shell: false, windowsHide: true, encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024,
  });
  if (th.status === 0 && th.stdout?.trim()) {
    for (const line of th.stdout.split(/\r?\n/)) {
      const match = /^(\d+),(\d+),(.*)$/.exec(line.trim());
      if (match) {
        const pid = Number(match[1]);
        if (pids.includes(pid) && !names.get(pid)) names.set(pid, match[3].trim() || null);
      }
    }
  }
  return names;
}
