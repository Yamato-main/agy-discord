import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPermissionPolicy, permissionResponse } from '../src/permissions.ts';

const request = (name: string, rawInput: unknown = {}): any => ({ toolCall: { name, rawInput } });
const options: any = [{ kind: 'allow_always', optionId: 'forever' },
  { kind: 'reject_once', optionId: 'no-this-time' }, { kind: 'allow_once', optionId: 'yes-this-time' }];

test('permission decisions select offered one-shot IDs and never persistent permission', () => {
  assert.deepEqual(permissionResponse(options, 'allow'), { outcome: { outcome: 'selected', optionId: 'yes-this-time' } });
  assert.deepEqual(permissionResponse(options, 'deny'), { outcome: { outcome: 'selected', optionId: 'no-this-time' } });
  for (const [offered, decision] of [[options.slice(0, 1), 'allow'], [options, 'ask'], [options, undefined],
    [[...options, { kind: 'reject_always', optionId: 'yes-this-time' }], 'allow']]) {
    assert.deepEqual(permissionResponse(offered as any, decision as any), { outcome: { outcome: 'cancelled' } });
  }
});

test('policy allows routine operations and in-turn completion DMs, but leaves gated Discord tools unavailable', () => {
  const policy = createPermissionPolicy({ workspace: '/synthetic/work', stateDir: '/synthetic/state' });
  assert.equal(policy(request('run_command', { CommandLine: 'python3 report.py' })), 'allow');
  assert.equal(policy(request('mcp_discord-probe_discord_dm_owner', { text: 'Finished.' })), 'allow');
  assert.equal(policy(request('mcp_discord-probe_discord_dm_owner', { text: 'Finished reviewing .env. ' + 'x'.repeat(1900) })), 'allow');
  for (const name of ['discord_kick_member', 'discord_add_emoji', 'discord_send_file']) {
    assert.equal(policy(request(`mcp_discord-probe_${name}`, {})), 'deny');
    assert.equal(policy(request('call_mcp_tool', { ServerName: 'discord-probe', ToolName: name, Arguments: {} })), 'deny');
  }
  for (const malformed of [{}, request('', {}), request('run_command', null), request('call_mcp_tool', {}),
    request('run_command', { CommandLine: 'x'.repeat(65536) })]) assert.equal(policy(malformed as any), 'deny');
});

test('direct credential and bridge-state references are denied before routine allowance, including aliases', t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state'), tokenFile = join(root, 'token');
  mkdirSync(stateDir); writeFileSync(tokenFile, 'synthetic');
  symlinkSync(stateDir, join(root, 'alias')); symlinkSync(tokenFile, join(root, 'token-alias'));
  writeFileSync(join(root, '.env.secret'), 'synthetic'); symlinkSync(join(root, '.env.secret'), join(root, 'env-alias'));
  const policy = createPermissionPolicy({ workspace: root, stateDir, tokenFile });
  for (const path of ['~/.ssh/id_ed25519', '$HOME/.aws/credentials', '/synthetic/.gnupg/key',
    '.env', 'nested/.env.production', join(stateDir, 'ledger.sqlite-wal'),
    join(root, 'alias/ledger.sqlite-shm'), tokenFile, join(root, 'token-alias'), join(root, 'env-alias')]) {
    assert.equal(policy(request('run_command', { CommandLine: `cat '${path}'` })), 'deny', path);
    assert.equal(policy(request('read_file', { path })), 'deny', path);
  }
  assert.equal(policy(request('read_file', { path: `${stateDir}-report.txt` })), 'allow');
  assert.equal(policy(request('read_file', { path: 'environment.txt' })), 'allow');
  assert.equal(policy(request('read_file', { path: '/synthetic/.gemini/settings.json' })), 'allow');
  assert.equal(policy(request('run_command', { CommandLine: 'echo synthetic', toolSummary: 'x'.repeat(500) })), 'allow');
});
