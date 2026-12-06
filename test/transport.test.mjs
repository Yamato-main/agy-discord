import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

test('transport helpers can be imported from a stdin script without running the CLI', () => {
  const result=spawnSync(process.execPath,['--input-type=module','-'],{encoding:'utf8',input:`await import(${JSON.stringify(pathToFileURL(script).href)});`});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'');
});

test('an abandoned test worker exits when its parent disconnects', {timeout:3000}, async () => {
  const child=fork(fileURLToPath(new URL('../probes/transport-worker.mjs',import.meta.url)),{stdio:['ignore','ignore','ignore','ipc']});
  const exited=once(child,'exit');
  await once(child,'spawn');
  let deadline;
  try {
    await Promise.race([once(child,'message'),new Promise((_,reject)=>{deadline=setTimeout(()=>reject(new Error('worker did not load')),1000);})]);
    child.disconnect();
    const [code]=await exited;
    assert.equal(code,1);
  } finally { clearTimeout(deadline); if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL'); }
});
