import type { TestContext } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FileDisclosure, FILE_LIMIT, REQUEST_LIMIT } from '../src/file-disclosure.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agy-file-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'work'), stateDir = join(root, 'state'), home = join(root, 'synthetic-home');
  for (const path of [workspace, stateDir, home]) mkdirSync(path);
  const tokenFile = join(root, 'token.txt'), configFile = join(root, 'bridge.conf');
  writeFileSync(tokenFile, 'synthetic secret');
  writeFileSync(configFile, 'synthetic configuration');
  return { root, workspace, stateDir, tokenFile, configFile, home,
    disclosure: new FileDisclosure({workspace, stateDir, tokenFile}, [configFile], home) };
}

test('file disclosure denies private paths, resolved aliases, hardlinks, and both lexical and resolved env names', t => {
  const f = fixture(t);
  const safe = join(f.workspace, 'notes.txt');
  writeFileSync(safe, 'safe');
  const env = join(f.workspace, 'nested', '.env.local');
  mkdirSync(resolve(env, '..')); writeFileSync(env, 'test fixture');
  const lexical = join(f.workspace, '.env-alias');
  symlinkSync(safe, lexical);
  const paths = [env, f.tokenFile, f.configFile];
  for (const name of ['bridge.sqlite', 'bridge.sqlite-wal', 'bridge.sqlite-shm', 'bridge.sqlite-journal']) {
    const path = join(f.stateDir, name); writeFileSync(path, 'fixture'); paths.push(path);
  }
  for (const folder of ['.ssh', '.gnupg', '.aws', '.gemini']) {
    mkdirSync(join(f.home, folder));
    const path = join(f.home, folder, 'mock-key'); writeFileSync(path, 'fixture'); paths.push(path);
    assert.throws(() => f.disclosure.inspect(`~/${folder}/mock-key`, false), { code: 'file_denied' });
  }
  // Test a real-home spelling without opening or reading any real credential file.
  assert.throws(() => new FileDisclosure(f).inspect(join(homedir(), '.ssh', 'unread-fixture'), false), { code: 'file_denied' });
  for (const [i, path] of paths.entries()) {
    const alias = join(f.workspace, `alias-${i}`); symlinkSync(path, alias);
    for (const toGuild of [true, false]) {
      assert.throws(() => f.disclosure.inspect(path, toGuild), { code: 'file_denied' });
      assert.throws(() => f.disclosure.inspect(alias, toGuild), { code: 'file_denied' });
    }
  }
  assert.throws(() => f.disclosure.inspect(lexical, false), { code: 'file_denied' });
  const hard = join(f.workspace, 'hardlink'); linkSync(env, hard);
  assert.throws(() => f.disclosure.inspect(hard, false), { code: 'file_denied' });
  assert.equal(f.disclosure.inspect('notes.txt', true).name, 'notes.txt');
});

test('an outside-workspace file may go to the owner DM, and limits are checked before reading bytes', async t => {
  const f = fixture(t);
  const sibling = join(f.root, 'work-sibling'); mkdirSync(sibling);
  const outside = join(sibling, 'notes.txt'); writeFileSync(outside, 'note');
  assert.throws(() => f.disclosure.inspect(outside, true), { code: 'outside_workspace' });
  assert.equal(f.disclosure.inspect(outside, false).name, 'notes.txt');
  truncateSync(outside, FILE_LIMIT + 1);
  assert.throws(() => f.disclosure.inspect(outside, false), { code: 'file_too_large' });
  truncateSync(outside, 33);
  assert.throws(() => f.disclosure.inspect(outside, false, 32), { code: 'file_too_large' });
  assert.equal(REQUEST_LIMIT, 25 * 1024 * 1024);
});

test('a substituted file is rejected before dispatch and a pinned open handle never reads its replacement', async t => {
  const f = fixture(t);
  const path = join(f.workspace, 'report.txt');
  const original = join(f.workspace, 'original.txt');
  writeFileSync(path, 'approved bytes');
  const inspected = f.disclosure.inspect(path, true);
  const opened = await f.disclosure.open(inspected);
  try {
    renameSync(path, original); writeFileSync(path, 'replacement');
    assert.throws(() => f.disclosure.recheck(inspected), { code: 'file_changed' });
    assert.equal((await opened.readFile()).toString(), 'approved bytes');
    await assert.rejects(f.disclosure.open(inspected), { code: 'file_changed' });
  } finally { await opened.close(); }
});
