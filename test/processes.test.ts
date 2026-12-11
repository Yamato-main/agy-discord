import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProcesses, descendants, survivors } from '../probes/processes.ts';

test('process identity contains only PID, parent, and start time', () => {
  const rows = parseProcesses('  10 1 Mon Dec  7 01:00:00 2026\n 11 10 Mon Dec 7 01:00:01 2026\n 12 11 Mon Dec 7 01:00:02 2026\n 99 1 Mon Dec 7 01:00:03 2026\n');
  const owned = descendants(rows,10);
  assert.deepEqual(owned.map((r: any)=>r.pid),[10,11,12]);
  assert.deepEqual(Object.keys(owned[0]!),['pid','ppid','start']);
  assert.deepEqual(survivors(owned,[{...rows[1]!,ppid:1},{...rows[2]!,start:'different start'},rows[3]!]).map((r: any)=>r.pid),[11]);
});

test('inventory parser refuses process titles or incomplete identity', () => {
  assert.throws(()=>parseProcesses('10 1 Mon Dec 7 01:00:00 2026 secret-title'),/inventory/);
  assert.throws(()=>parseProcesses('10 1'),/inventory/);
});
