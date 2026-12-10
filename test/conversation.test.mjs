import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { State } from '../src/state.mjs';
import { Conversation } from '../src/conversation.mjs';

function fixture(t, prompt) {
  const root = mkdtempSync(join(tmpdir(), 'discord-conversation-'));
  const state = new State({ stateDir: join(root, 'state'), workspace: root, ownerId: '101' });
  t.after(() => { state.close(); rmSync(root, { recursive: true, force: true }); });
  const calls = [], deliveries = [];
  let active = 0, max = 0, conversation;
  const native = { async prompt(text) { active++; max = Math.max(max, active); calls.push(text);
    try { return await prompt?.(text, conversation); } finally { active--; } } };
  conversation = new Conversation({ ownerId: '101', state, native, onFatal: () => {} });
  const message = (id = '901', channelId = '900') => ({ id, guildId: null, channelId,
    author: { id: '101', bot: false }, content: 'hello', attachments: new Map(),
    channel: { type: 1, async send(options) { deliveries.push({ channelId, ...options });
      return { async edit(next) { deliveries.push({ channelId, ...next }); } }; } } });
  return { conversation, state, calls, deliveries, message, max: () => max };
}

test('only owner one-to-one DMs dispatch; guilds, bots, webhooks and other users do not', async t => {
  const f = fixture(t, async (_, c) => c.onText('visible'));
  const variants = [m => { m.author.id = '202'; }, m => { m.author.bot = true; },
    m => { m.guildId = '700'; }, m => { m.channel.type = 3; }, m => { m.webhookId = '303'; }];
  for (const change of variants) { const m = f.message(); change(m); await f.conversation.accept(m); }
  assert.equal(f.calls.length, 0); assert.equal(f.deliveries.length, 0);
  await f.conversation.accept(f.message());
  assert.equal(f.calls.length, 1); assert.equal(f.state.status('901'), 'completed');
});

test('inputs serialize, duplicates are claimed before dispatch and output stays in its original DM', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = fixture(t, async (_, c) => { c.onText('first'); await held; c.onText(' final'); });
  const first = f.conversation.accept(f.message('901', '900'));
  const queuedMessage = f.message('902', '910');
  const second = f.conversation.accept(queuedMessage);
  queuedMessage.channelId = '700'; queuedMessage.content = 'MUTATED';
  queuedMessage.channel = { type: 0, async send() { throw new Error('Retargeted'); } };
  const duplicate = f.conversation.accept(f.message('901', '910'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.length, 1);
  release(); await Promise.all([first, second, duplicate]);
  assert.equal(f.calls.length, 2); assert.equal(f.max(), 1);
  assert.ok(!f.calls.some(text => text.includes('MUTATED')));
  assert.deepEqual(f.deliveries.map(d => d.channelId), ['900', '900', '910', '910']);
});

test('permission denial is reported and leaves the next queued input usable', async t => {
  const f = fixture(t, async (_, c) => { c.onPermission(); c.onText('result'); });
  await f.conversation.accept(f.message('901'));
  await f.conversation.accept(f.message('902'));
  assert.equal(f.calls.length, 2);
  assert.ok(f.deliveries.some(d => d.content.includes('permission') && d.content.includes('could not proceed')));
});

test('uncertain submissions are never retried and queued input is interrupted', async t => {
  const f = fixture(t, async () => { throw new Error('uncertain write'); });
  const first = f.conversation.accept(f.message('901'));
  const second = f.conversation.accept(f.message('902'));
  await Promise.all([first, second]);
  await f.conversation.accept(f.message('901'));
  assert.equal(f.calls.length, 1);
  assert.equal(f.state.status('901'), 'uncertain');
  assert.equal(f.state.status('902'), 'interrupted');
});

test('a failed durable claim stops admission before any native submission', async t => {
  const f = fixture(t); let failed = 0; f.conversation.onFatal = () => failed++;
  f.state.claim = () => { throw new Error('disk full'); };
  await f.conversation.accept(f.message());
  assert.equal(failed, 1); assert.equal(f.calls.length, 0);
});

 test('server dispatch requires owner, configured guild and explicit bot mention; replies stay in channel', async t => {
  const f = fixture(t, async (_, c) => c.onText('server reply'));
  Object.assign(f.conversation, { guildId: '700', botId: '303' });
  const server = () => ({ ...f.message(), guildId: '700', content: '<@303> hello',
    mentions: { users: new Set(['303']) }, channel: { ...f.message().channel, type: 0 } });
  for (const change of [m => { m.author.id = '202'; }, m => { m.guildId = '701'; },
    m => { m.content = 'hello'; }, m => { m.webhookId = '808'; }, m => { m.author.bot = true; }]) {
    const m = server(); change(m); await f.conversation.accept(m);
  }
  assert.equal(f.calls.length, 0);
  await f.conversation.accept(server());
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /shared Discord server/);
  assert.match(f.calls[0], /"guild_id":"700"/);
  assert.equal(f.deliveries[0].channelId, '900');
  assert.deepEqual(f.deliveries[0].allowedMentions.parse, []);
});
