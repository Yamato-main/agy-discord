import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Native } from '../src/native.mjs';
import { State } from '../src/state.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'discord-native-'));
  const agy = join(root, 'agy.mjs');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.mjs', import.meta.url).href)};\n`, { mode: 0o700 });
  const config = { agy, workspace: root, stateDir: join(root, 'state'), ownerId: '101' };
  const state = new State(config);
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, config, state };
}

test('warm ACP sends only visible text, rejects permission and strips service credentials', async t => {
  const f = fixture(t), output = [];
  let denied = 0;
  const original = process.env.DISCORD_TOKEN; process.env.DISCORD_TOKEN = 'synthetic-secret';
  const native = new Native(f.config, f.state, { onText: text => output.push(text), onPermission: () => denied++ });
  try {
    await native.start();
    assert.equal(f.state.sessionId, undefined);
    await native.prompt('ENVIRONMENT');
    await native.prompt('PERMISSION');
    assert.deepEqual(output, ['true', 'Denied and unblocked.']);
    assert.equal(denied, 1);
    assert.equal(f.state.sessionId, 'fixture-original-session');
  } finally {
    await native.close();
    if (original === undefined) delete process.env.DISCORD_TOKEN; else process.env.DISCORD_TOKEN = original;
  }
  assert.equal(native.remainingProcesses, 0);
});

test('restart explicitly resumes the saved native ID and recalls a prior fact', async t => {
  const f = fixture(t), output = [];
  let native = new Native(f.config, f.state, { onText: text => output.push(text) });
  await native.start(); await native.prompt('REMEMBER_CEDAR'); await native.close();
  native = new Native(f.config, f.state, { onText: text => output.push(text) });
  try { await native.start(); await native.prompt('RECALL'); }
  finally { await native.close(); }
  assert.equal(output.at(-1), 'CEDAR');
  const methods = readFileSync(join(f.root, 'requests.ndjson'), 'utf8').trim().split('\n').map(JSON.parse).map(e => e.method);
  assert.equal(methods.filter(m => m === 'session/new').length, 1);
  assert.equal(methods.filter(m => m === 'session/resume').length, 1);
});

test('a resume error preserves the saved ID and never falls back to session/new', async t => {
  const f = fixture(t); f.state.saveSession('unavailable');
  const native = new Native(f.config, f.state);
  await assert.rejects(native.start(), /resume/i);
  await native.close();
  const rows = readFileSync(join(f.root, 'requests.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(!rows.some(e => e.method === 'session/new'));
  assert.equal(f.state.sessionId, 'unavailable');
});

test('shutdown settles a pending prompt and removes an inherited process group', async t => {
  const f = fixture(t), native = new Native(f.config, f.state);
  await native.start();
  const prompt = native.prompt('HANG');
  const rejected = assert.rejects(prompt);
  await new Promise(resolve => setTimeout(resolve, 50));
  await native.close(); await rejected;
  assert.equal(native.remainingProcesses, 0);
});
