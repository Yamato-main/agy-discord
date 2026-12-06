import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const script=fileURLToPath(new URL('../probes/transport.mjs',import.meta.url));
const repo=resolve(fileURLToPath(new URL('..',import.meta.url)));

test('transport CLI refuses output inside the checkout before starting Agy', () => {
  const output=resolve(repo,'unsafe-probe-output');
  assert.equal(existsSync(output),false);
  const result=spawnSync(process.execPath,[script,'--output',output,'--agy','/nonexistent/agy'],{encoding:'utf8'});
  assert.equal(result.status,1);
  assert.match(result.stderr,/outside the checkout/);
  assert.equal(existsSync(output),false);
});

test('transport CLI requires absolute paths and rejects unknown options', () => {
  for (const args of [['--output','relative','--agy','/nonexistent/agy'],['--unknown']]) {
    const result=spawnSync(process.execPath,[script,...args],{encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/absolute|Unknown option/);
  }
});
