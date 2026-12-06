import { execFileSync } from 'node:child_process';
import { childEnvironment } from './client.mjs';

export function parseProcesses(text) {
  return text.trim().split('\n').filter(Boolean).map(line => {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 7 || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1])) {
      throw new Error('Unexpected process inventory; refuse to capture titles or incomplete identity');
    }
    return { pid: Number(fields[0]), ppid: Number(fields[1]), start: fields.slice(2).join(' ') };
  });
}

export function inventory() {
  return parseProcesses(execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], {
    encoding: 'utf8', env: { ...childEnvironment(), LC_ALL: 'C' },
  }));
}

export function descendants(rows, rootPid) {
  const owned = new Set([rootPid]);
  let changed;
  do {
    changed = false;
    for (const row of rows) if (owned.has(row.ppid) && !owned.has(row.pid)) {
      owned.add(row.pid); changed = true;
    }
  } while (changed);
  return rows.filter(row => owned.has(row.pid));
}

export function survivors(owned, current = inventory()) {
  return current.filter(row => owned.some(before => before.pid === row.pid && before.start === row.start));
}

export function connections(owned) {
  const alive = survivors(owned);
  if (!alive.length) return [];
  try {
    return execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', alive.map(row => row.pid).join(','), '-i', '-F', 'pfn'], {
      encoding: 'utf8', env: childEnvironment(), stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split('\n').filter(Boolean);
  } catch (error) {
    if (error.status === 1) return [];
    throw new Error('Could not inventory owned network handles');
  }
}
