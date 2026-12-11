import type { ChildProcessWithoutNullStreams } from 'node:child_process';
export interface ProcessIdentity { pid: number; ppid: number; group: number; start: string }
import { spawn, execFileSync } from 'node:child_process';

export function childEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    ['HOME', 'PATH', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG'].includes(key) || key.startsWith('LC_')));
}

export function processInventory() {
  const text = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart='], {
    encoding: 'utf8', env: { ...childEnvironment(), LC_ALL: 'C' },
  });
  return text.trim().split('\n').filter(Boolean).map(line => {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 8 || !parts.slice(0, 3).every(p => /^\d+$/.test(p))) throw new Error('Cannot verify process ownership.');
    return { pid: Number(parts[0]), ppid: Number(parts[1]), group: Number(parts[2]), start: parts.slice(3).join(' ') };
  });
}
const identity = (row: ProcessIdentity) => row.pid + ':' + row.start;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export class OwnedProcess {
  declare baseline: Set<string>; declare owned: Map<string, ProcessIdentity>; declare child: ChildProcessWithoutNullStreams;
  declare timer: ReturnType<typeof setInterval>; declare exited?: boolean; declare launchIdentity?: string;
  declare trackingError?: unknown; declare remainingProcesses?: number;
  constructor(command: string, args: string[], cwd: string) {
    if (process.platform === 'win32') throw new Error('Process ownership currently requires macOS or Linux.');
    this.baseline = new Set(processInventory().map(identity));
    this.owned = new Map();
    this.child = spawn(command, args, { cwd, detached: true, env: childEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.once('exit', () => { this.exited = true; });
    this.child.stdin.on('error', () => {});
    this.timer = setInterval(() => {
      try { this.track(); } catch (error) { this.trackingError = error; }
    }, 250);
    this.timer.unref();
  }
  track() {
    const rows = processInventory();
    const current = new Map(rows.map(row => [identity(row), row]));
    if (!this.launchIdentity && !this.exited) {
      const launch = rows.find(row => row.pid === this.child.pid && row.group === this.child.pid);
      if (launch && !this.baseline.has(identity(launch))) {
        this.launchIdentity = identity(launch); this.owned.set(this.launchIdentity, launch);
      }
    }
    const parents = new Set([...this.owned.keys()].filter(key => current.has(key)).map(key => current.get(key)!.pid));
    const groupAnchored = [...this.owned.keys()].some(key => current.get(key)?.group === this.child.pid);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) if (!this.baseline.has(identity(row)) && ((groupAnchored && row.group === this.child.pid) || parents.has(row.ppid))) {
        if (!parents.has(row.pid)) { parents.add(row.pid); changed = true; }
        this.owned.set(identity(row), row);
      }
    }
    return rows.filter(row => this.owned.has(identity(row)));
  }
  async waitForCleanup(ms: number) {
    const end = Date.now() + ms;
    do {
      if (!this.track().length) return true;
      await wait(50);
    } while (Date.now() < end);
    return false;
  }
  async close() {
    clearInterval(this.timer);
    if (!this.child.pid) return;
    this.child.stdin.end();
    if (!await this.waitForCleanup(1500)) {
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        for (const row of this.track().reverse()) {
          // Recheck PID and start time immediately before signaling an owned process.
          if (processInventory().some(now => identity(now) === identity(row))) {
            try { process.kill(row.pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
          }
        }
        if (await this.waitForCleanup(1000)) break;
      }
    }
    this.remainingProcesses = this.track().length;
    if (this.remainingProcesses || this.trackingError) throw new Error('Could not verify cleanup of all owned Agy processes.');
  }
}
