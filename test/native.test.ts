import type { TestContext } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Native } from '../src/native.ts';
import { State } from '../src/state.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'discord-native-'));
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  const config = { agy, workspace: root, stateDir: join(root, 'state'), ownerId: '101' };
  const state = new State(config);
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, config, state };
}

test('warm ACP sends only visible text, rejects permission and strips service credentials', async t => {
  const f = fixture(t), output: any = [];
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
  const f = fixture(t), output: any = [];
  let native = new Native(f.config, f.state, { onText: text => output.push(text) });
  await native.start(); await native.prompt('REMEMBER_CEDAR'); await native.close();
  native = new Native(f.config, f.state, { onText: text => output.push(text) });
  try { await native.start(); await native.prompt('RECALL'); }
  finally { await native.close(); }
  assert.equal(output.at(-1), 'CEDAR');
  const methods = readFileSync(join(f.root, 'requests.ndjson'), 'utf8').trim().split('\n').map(JSON.parse as (text: string) => any).map(e => e.method);
  assert.equal(methods.filter(m => m === 'session/new').length, 1);
  assert.equal(methods.filter(m => m === 'session/resume').length, 1);
});

test('ACP application decisions select one-shot options and report only rejections', async t => {
  const f = fixture(t), output: any = [], requests: any = [];
  let denied = 0;
  const native = new Native(f.config, f.state, {
    onText: text => output.push(text), onPermission: () => denied++,
    requestPermission: params => { requests.push(params); return requests.length === 1 ? 'allow' : 'deny'; },
  });
  try { await native.start(); await native.prompt('PERMISSION'); await native.prompt('PERMISSION'); }
  finally { await native.close(); }
  assert.equal(requests.length, 2);
  assert.equal(requests[0].toolCall.rawInput.CommandLine, 'echo synthetic');
  assert.deepEqual(output, ['Allowed once.', 'Denied and unblocked.']);
  assert.equal(denied, 1);
  assert.equal(readFileSync(join(f.root, 'effects.ndjson'), 'utf8').trim().split('\n').length, 1);
  assert.equal(native.remainingProcesses, 0);
});

test('a failed application permission callback rejects without wedging the native turn', async t => {
  const f = fixture(t), output: any = [];
  const native = new Native(f.config, f.state, { onText: text => output.push(text),
    requestPermission: () => { throw new Error('synthetic policy failure'); } });
  try { await native.start(); await native.prompt('PERMISSION'); await native.prompt('after denial'); }
  finally { await native.close(); }
  assert.deepEqual(output, ['Denied and unblocked.', 'reply 1']);
});

test('foreign-session permissions never reach application policy', async t => {
  const f = fixture(t), output: any = [];
  let evaluated = 0;
  const native = new Native(f.config, f.state, { onText: text => output.push(text),
    requestPermission: () => { evaluated++; return 'allow'; } });
  try { await native.start(); await native.prompt('WRONG_SESSION_PERMISSION'); }
  finally { await native.close(); }
  assert.equal(evaluated, 0);
  assert.deepEqual(output, ['Denied and unblocked.']);
});

test('shutdown invalidates an in-flight application permission decision', async t => {
  const f = fixture(t), entered = Promise.withResolvers<void>(), decision = Promise.withResolvers<import('../src/permissions.ts').PermissionVerdict>();
  const native = new Native(f.config, f.state, { requestPermission: () => {
    entered.resolve(); return decision.promise;
  } });
  await native.start();
  const prompt = assert.rejects(native.prompt('PERMISSION'));
  await entered.promise;
  const closing = native.close();
  decision.resolve('allow');
  await closing; await prompt;
  assert.equal(native.remainingProcesses, 0);
  assert.throws(() => readFileSync(join(f.root, 'effects.ndjson')), { code: 'ENOENT' });
});

test('repeated tool-call permissions cannot authorize a second effect', async t => {
  const f = fixture(t);
  let evaluated = 0;
  const native = new Native(f.config, f.state, { requestPermission: () => { evaluated++; return 'allow'; } });
  try { await native.start(); await native.prompt('REPEAT_PERMISSION'); }
  finally { await native.close(); }
  assert.equal(evaluated, 1);
  assert.equal(readFileSync(join(f.root, 'effects.ndjson'), 'utf8').trim().split('\n').length, 1);
});

test('a cancelled permission callback cannot accept a late allow decision', async t => {
  const f = fixture(t);
  const native = new Native(f.config, f.state, { requestPermission: (_, signal) => new Promise(resolve => {
    if (signal!.aborted) resolve('allow');
    else signal!.addEventListener('abort', () => resolve('allow'), { once: true });
  }) });
  try { await native.start(); await native.prompt('CANCEL_PERMISSION'); }
  finally { await native.close(); }
  assert.throws(() => readFileSync(join(f.root, 'effects.ndjson')), { code: 'ENOENT' });
});

test('permissions after end_turn stay rejected without invoking application policy', async t => {
  const f = fixture(t);
  let evaluated = 0;
  const native = new Native(f.config, f.state, { requestPermission: () => { evaluated++; return 'allow'; } });
  try {
    await native.start(); await native.prompt('warm up');
    await native.connection.agent.request('session/set_mode', { sessionId: native.sessionId, modeId: 'default' });
  } finally { await native.close(); }
  assert.equal(evaluated, 0);
  assert.throws(() => readFileSync(join(f.root, 'effects.ndjson')), { code: 'ENOENT' });
});

test('a resume error preserves the saved ID and never falls back to session/new', async t => {
  const f = fixture(t); f.state.saveSession('unavailable');
  const native = new Native(f.config, f.state);
  await assert.rejects(native.start(), /resume/i);
  await native.close();
  const rows = readFileSync(join(f.root, 'requests.ndjson'), 'utf8').trim().split('\n').map(JSON.parse as (text: string) => any);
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
