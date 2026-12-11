import type { TestContext } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, lstatSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Staging } from '../src/attachments.ts';

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-staging-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function item(id: number, name = 'file.txt') {
  return { channelId: '900', messageId: '901', senderId: '101', role: 'OWNER' as const,
    attachment: { id: String(id), name, size: 1, contentType: 'text/plain',
      url: `https://cdn.discordapp.com/attachments/900/${id}/file.txt?signature=synthetic` } };
}

test('six-file cap skips and reports each excess attachment without requesting it', async t => {
  let calls = 0;
  const staging = new Staging(workspace(t), async () => { calls++; return new Response('test'); });
  const result = await staging.stage(Array.from({ length: 8 }, (_, i) => item(i + 1)), false);
  t.after(result.release);
  assert.equal(calls, 6);
  assert.deepEqual(result.records.map(row => row.status), [...Array(6).fill('staged'), 'file_limit', 'file_limit']);
});

test('actual streamed bytes exhaust the turn budget despite a false content length and partial files are removed', async t => {
  let calls = 0;
  const staging = new Staging(workspace(t), async () => {
    calls++;
    const chunk = new Uint8Array(1024 * 1024);
    let remaining = 33;
    return new Response(new ReadableStream({ pull(controller) {
      if (remaining--) controller.enqueue(chunk);
      else controller.close();
    } }), { headers: { 'content-length': '1' } });
  });
  const result = await staging.stage([item(1), item(2)], false);
  t.after(result.release);
  assert.equal(calls, 1);
  assert.deepEqual(result.records.map(row => row.status), ['byte_limit', 'byte_limit']);
  assert.deepEqual(readdirSync(staging.directory), []);
});

test('staging sanitizes traversal names, rejects out-of-scope URLs and refuses a symlink staging root', async t => {
  const root = workspace(t), outside = workspace(t);
  const staging = new Staging(root, async (url, options) => {
    assert.match(String(url), /^https:\/\/cdn\.discordapp\.com\/attachments\/900\/1\//);
    assert.equal(options?.redirect, 'error');
    return new Response('bytes');
  });
  const invalid = item(2);
  invalid.attachment.url = 'https://cdn.discordapp.com/attachments/800/2/file.txt';
  const attackerHost = item(3);
  attackerHost.attachment.url = 'https://cdn.discordapp.com.evil.invalid/attachments/900/3/file.txt';
  const result = await staging.stage([item(1, '../..\\odd file.txt'), invalid, attackerHost], false);
  t.after(result.release);
  const file = result.records[0]!;
  assert.ok(file.status === 'staged');
  assert.match(basename(file.path), /^900_901_1_OWNER_[a-f0-9-]+_odd_file\.txt$/);
  assert.equal(await realpath(file.path), file.path);
  assert.equal(readFileSync(file.path, 'utf8'), 'bytes');
  assert.equal(statSync(file.path).mode & 0o777, 0o600);
  assert.deepEqual(result.records.slice(1).map(row => row.status), ['invalid_url', 'invalid_url']);
  rmSync(staging.directory, { recursive: true });
  symlinkSync(outside, staging.directory);
  assert.throws(() => new Staging(root), /staging directory/i);
  assert.throws(() => staging.sweep(), /staging directory/i);
  assert.deepEqual(readdirSync(outside), []);
});

test('sweep removes stale released files and preserves active leases and symlink targets', async t => {
  const staging = new Staging(workspace(t), async () => new Response('bytes'));
  const result = await staging.stage([item(1)], false);
  const file = result.records[0]!;
  assert.ok(file.status === 'staged');
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(file.path, old, old);
  staging.sweep();
  assert.equal(readFileSync(file.path, 'utf8'), 'bytes');
  result.release();
  const foreign = join(workspace(t), 'leave-alone');
  writeFileSync(foreign, 'foreign bytes');
  utimesSync(foreign, old, old);
  const alias = join(staging.directory, basename(file.path).replace('_1_OWNER_', '_2_OWNER_'));
  symlinkSync(foreign, alias);
  staging.sweep();
  assert.deepEqual(readdirSync(staging.directory), [basename(alias)]);
  assert.ok(lstatSync(alias).isSymbolicLink());
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign bytes');
});

test('PNG staging is retained when inline is unavailable or the file fails PNG checks', async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const staging = new Staging(workspace(t), async url => new Response(String(url).includes('/1/') ? png : 'invalid image'));
  const first = item(1, 'one.png'), second = item(2, 'two.png');
  first.attachment.contentType = second.attachment.contentType = 'image/png';
  const withoutCapability = await staging.stage([first], false);
  const invalidImage = await staging.stage([second], true);
  try {
    assert.deepEqual(withoutCapability.blocks, []);
    assert.deepEqual(invalidImage.blocks, []);
    for (const result of [withoutCapability, invalidImage]) assert.equal(result.records[0]?.status, 'staged');
  } finally { withoutCapability.release(); invalidImage.release(); }
});

test('a staging directory replaced during download cannot receive or redirect the file bytes', async t => {
  const root = workspace(t), outside = workspace(t);
  const response = Promise.withResolvers<Response>();
  const staging = new Staging(root, () => response.promise);
  const pending = staging.stage([item(1)], false);
  const moved = join(root, 'moved-staging');
  renameSync(staging.directory, moved);
  symlinkSync(outside, staging.directory);
  response.resolve(new Response('must not be stored'));
  const result = await pending;
  t.after(result.release);
  assert.equal(result.records[0]?.status, 'staging_failed');
  assert.deepEqual(readdirSync(outside), []);
  assert.equal(statSync(join(moved, readdirSync(moved)[0]!)).size, 0);
});
