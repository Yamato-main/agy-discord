import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.ts';

test('configuration validates local paths and reads an owner-only token file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'discord-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'synthetic-token\n', { mode: 0o600 });
  const env = { DISCORD_OWNER_ID: '101', AGY_WORKSPACE: dir, AGY_EXECUTABLE: process.execPath,
    DISCORD_TOKEN_FILE: tokenFile, AGY_DISCORD_STATE_DIR: join(dir, 'state') };
  const config = loadConfig(env);
  assert.equal(config.token, 'synthetic-token');
  assert.equal(config.tokenFile, realpathSync(tokenFile));
  assert.equal(config.ownerId, '101');
  assert.equal(config.workspace, realpathSync(dir));
  for (const change of [{ DISCORD_OWNER_ID: 'someone' }, { AGY_WORKSPACE: 'relative' },
    { AGY_EXECUTABLE: dir }, { AGY_DISCORD_STATE_DIR: '.' }, { DISCORD_TOKEN: 'do-not-log-this' }]) {
    assert.throws(() => loadConfig({ ...env, ...change }), error => !(error as Error).message.includes('do-not-log-this'));
  }
});

test('missing credentials name local configuration variables without exposing values', () => {
  assert.throws(() => loadConfig({}), /DISCORD_OWNER_ID/);
  assert.throws(() => loadConfig({ DISCORD_OWNER_ID: '101', AGY_WORKSPACE: tmpdir(), AGY_EXECUTABLE: process.execPath }), /DISCORD_TOKEN/);
});
