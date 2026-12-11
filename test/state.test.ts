import type { TestContext } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { State } from '../src/state.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'discord-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { stateDir: join(root, 'state'), workspace: root, ownerId: '101' };
}

test('session identity and input claims survive restart without replay', t => {
  const config = setup(t);
  let state = new State(config);
  assert.equal(state.sessionId, undefined);
  state.saveSession('native-original');
  assert.throws(() => state.saveSession('replacement'), /replace/);
  assert.equal(state.claim('901', '900'), true);
  assert.equal(state.claim('901', '900'), false);
  state.setStatus('901', 'submitted');
  state.claim('902', '900');
  state.close();
  state = new State(config);
  t.after(() => state.close());
  assert.equal(state.sessionId, 'native-original');
  assert.equal(state.claim('901', '900'), false);
  assert.equal(state.status('901'), 'uncertain');
  assert.equal(state.status('902'), 'interrupted');
  assert.equal(state.recovered, 2);
});

test('one application owns a ledger and its owner/workspace binding cannot drift', t => {
  const config = setup(t);
  const state = new State(config);
  state.bindBot('303');
  assert.throws(() => state.bindBot('404'), /bot/i);
  assert.throws(() => new State(config), /locked/);
  state.close();
  assert.throws(() => new State({ ...config, ownerId: '202' }), /binding/);
  const reopened = new State(config);
  reopened.close();
});

test('recovery warnings survive failed starts and wrong-bot attempts until acknowledged', t => {
  const config = setup(t);
  let state = new State(config); state.bindBot('303');
  state.claim('901', '900'); state.setStatus('901', 'submitted'); state.close();
  state = new State(config); assert.throws(() => state.bindBot('404'), /bot/); state.close();
  state = new State(config); state.bindBot('303');
  assert.equal(state.recovered, 1); state.acknowledgeRecovery(); state.close();
  state = new State(config); assert.equal(state.recovered, 0); state.close();
});
