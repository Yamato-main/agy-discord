import type { TestContext } from 'node:test';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, GatewayIntentBits } from 'discord.js';
import { startApplication } from '../src/main.ts';

class DiscordFixture extends EventEmitter {
  declare user: {id: string; bot: boolean}; declare deliveries: any[]; declare channel: any; declare users: any; declare destroyed?: boolean;
  constructor() {
    super(); this.user = { id: '303', bot: true }; this.deliveries = [];
    this.channel = { type: 1, recipient: { id: '101' }, send: async (options: any) => {
      this.deliveries.push(options);
      return { edit: async (next: any) => { this.deliveries.push(next); } };
    } };
    this.users = { createDM: async () => this.channel };
  }
  async login() { this.emit('clientReady', this); }
  async destroy() { this.destroyed = true; }
  message(id: any, content: any) { return { id, channelId: '900', guildId: null, content,
    author: { id: '101', bot: false }, attachments: new Map(), channel: this.channel }; }
}

test('application allows routine owner callbacks and rejects protected paths across DM and guild turns', async t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-app-policy-'));
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  const client = new DiscordFixture();
  const app = await startApplication({ ownerId: '101', guildId: '700', workspace: root,
    stateDir: join(root, 'state'), agy, token: 'synthetic-token' }, { discord: client as unknown as Client, log: () => {} });
  try {
    await app.conversation.accept(client.message('901', 'PERMISSION'));
    const guild = client.message('902', '<@303> PROTECTED_PERMISSION');
    Object.assign(guild, { guildId: '700', mentions: { users: new Map([['303', {}]]) },
      channel: { ...client.channel, type: 0 } });
    await app.conversation.accept(guild);
    assert.equal(client.deliveries.filter((d: any) => d.content === 'Allowed once.').length, 1);
    assert.ok(client.deliveries.some((d: any) => d.content.includes('permission request was rejected')));
    assert.equal(app.state.sessionId, 'fixture-original-session');
    assert.equal(readFileSync(join(root, 'effects.ndjson'), 'utf8').trim().split('\n').length, 1);
  } finally { await app.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('real client requests Message Content only for configured guild routing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-intents-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let received;
  t.mock.method(Client.prototype, 'login', async function (this: Client) {
    received = this.options.intents;
    throw new Error('stop before network or native startup');
  });
  for (const guildId of [undefined, '700']) {
    await assert.rejects(startApplication({ ownerId: '101', guildId, workspace: root,
      stateDir: join(root, 'state'), agy: process.execPath, token: 'synthetic' }, { log: () => {} }));
    assert.equal(received!.has(GatewayIntentBits.DirectMessages), true);
    assert.equal(received!.has(GatewayIntentBits.GuildMessages), Boolean(guildId));
    assert.equal(received!.has(GatewayIntentBits.MessageContent), Boolean(guildId));
  }
});

test('disallowed guild intents explain the Message Content setup and clean up startup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-disallowed-intents-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = new DiscordFixture();
  client.login = async () => { throw new Error('Used disallowed intents'); };
  await assert.rejects(startApplication({ ownerId: '101', guildId: '700', workspace: root,
    stateDir: join(root, 'state'), agy: process.execPath, token: 'synthetic-secret' },
    { discord: client as unknown as Client, log: () => {} }), /Message Content Intent.*Developer Portal/);
  assert.equal(client.destroyed, true);
  assert.equal(existsSync(join(root, 'state', 'application.lock')), false);
});

test('application wiring streams owner DMs and resumes one conversation across an orderly restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-app-'));
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  const config = { ownerId: '101', workspace: root, stateDir: join(root, 'state'), agy, token: 'synthetic' };
  let client = new DiscordFixture(), app;
  try {
    app = await startApplication(config, { discord: client as unknown as Client, log: () => {} });
    const first = client.message('901', 'REMEMBER_CEDAR');
    client.emit('messageCreate', first); client.emit('messageCreate', first);
    const unauthorized = client.message('902', 'unauthorized'); unauthorized.author.id = '202';
    client.emit('messageCreate', unauthorized);
    await app.conversation.idle();
    assert.equal(app.state.status('901'), 'completed');
    assert.equal(app.state.status('902'), undefined);
    const saved = app.state.sessionId;
    await app.stop(); assert.equal(client.destroyed, true);
    client = new DiscordFixture();
    app = await startApplication(config, { discord: client as unknown as Client, log: () => {} });
    assert.equal(app.state.sessionId, saved);
    client.emit('messageCreate', client.message('903', 'RECALL'));
    await app.conversation.idle();
    assert.ok(client.deliveries.some((d: any) => d.content === 'CEDAR'));
    const prompts = readFileSync(join(root, 'requests.ndjson'), 'utf8').trim().split('\n').map(JSON.parse as (text: string) => any).filter(r => r.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.ok(client.deliveries.every((d: any) => d.allowedMentions.parse.length === 0));
  } finally { await (app as Awaited<ReturnType<typeof startApplication>> | undefined)?.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('Discord startup failure cleans up its ledger and does not log the token', async () => {
  const root = mkdtempSync(join(tmpdir(), 'discord-app-failure-'));
  const client = new DiscordFixture(), logs: any = [];
  client.login = async () => { throw new Error('synthetic-secret-do-not-log'); };
  client.destroy = async () => { client.destroyed = true; throw new Error('SDK teardown failure'); };
  try {
    await assert.rejects(startApplication({ ownerId: '101', workspace: root, stateDir: join(root, 'state'), agy: process.execPath, token: 'synthetic-secret-do-not-log' },
      { discord: client as unknown as Client, log: text => logs.push(text) }));
    assert.equal(client.destroyed, true);
    assert.equal(existsSync(join(root, 'state', 'application.lock')), false);
    assert.ok(!logs.join('').includes('synthetic-secret-do-not-log'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const failedSend of [1, 2]) test(`startup requires owner DM delivery at step ${failedSend}`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'discord-unreachable-owner-'));
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  const client = new DiscordFixture(), logs: any = [];
  let sends = 0, app;
  client.channel.send = async () => {
    if (++sends === failedSend) throw new Error('synthetic-sdk-secret');
    return {};
  };
  try {
    await assert.rejects(async () => {
      app = await startApplication({ ownerId: '101', workspace: root, stateDir: join(root, 'state'), agy, token: 'synthetic' },
        { discord: client as unknown as Client, log: text => logs.push(text) });
    }, /Startup failed during owner DM (setup|ready notice)/);
    assert.equal(client.destroyed, true);
    assert.equal(existsSync(join(root, 'state', 'application.lock')), false);
    if (failedSend === 1) assert.equal(existsSync(join(root, 'requests.ndjson')), false);
    assert.ok(!logs.includes('Ready for owner DMs.'));
    assert.ok(!logs.join('').includes('synthetic-sdk-secret'));
  } finally { await (app as Awaited<ReturnType<typeof startApplication>> | undefined)?.stop(); rmSync(root, { recursive: true, force: true }); }
});

test('shutdown during owner DM setup cannot start a native process afterward', async () => {
  const root = mkdtempSync(join(tmpdir(), 'discord-startup-stop-'));
  const client = new DiscordFixture(); let release;
  client.users.createDM = () => new Promise(resolve => { release = resolve; });
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  const starting = startApplication({ ownerId: '101', workspace: root, stateDir: join(root, 'state'), agy, token: 'synthetic' }, { discord: client as unknown as Client, log: () => {} });
  const rejected = assert.rejects(starting, /Startup/);
  await new Promise(resolve => setImmediate(resolve));
  process.emit('SIGTERM'); await new Promise(resolve => setImmediate(resolve));
  release!(client.channel); await rejected;
  assert.equal(existsSync(join(root, 'requests.ndjson')), false);
  assert.equal(existsSync(join(root, 'state', 'application.lock')), false);
  rmSync(root, { recursive: true, force: true });
});

test('owner attachment turns send staged paths and qualified PNG blocks through ACP across DM and guild routes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'discord-app-media-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agy = join(root, 'agy.ts');
  writeFileSync(agy, `#!${process.execPath}\nimport ${JSON.stringify(new URL('./fixtures/conversation-agent.ts', import.meta.url).href)};\n`, { mode: 0o700 });
  writeFileSync(join(root, 'png-capability'), '1.5.25');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==', 'base64');
  const fetch = t.mock.method(globalThis, 'fetch', async (url: URL) => new Response(url.pathname.endsWith('.png') ? png : 'synthetic'));
  const client = new DiscordFixture();
  const app = await startApplication({ ownerId: '101', guildId: '700', workspace: root, stateDir: join(root, 'state'),
    agy, token: 'synthetic' }, { discord: client as unknown as Client, log: () => {} });
  const attachment = (id: string, name: string) => new Map([[id, { id, name, size: 1, url: `https://cdn.discordapp.com/attachments/900/${id}/${name}`,
    contentType: name.endsWith('.png') ? 'image/png' : 'application/pdf' }]]);
  try {
    const dm = { ...client.message('901', ''), attachments: attachment('501', 'owner.png') };
    await app.conversation.accept(dm);
    const prior = { ...client.message('899', 'participant file'), guildId: '700', author: { id: '202', bot: false }, attachments: attachment('502', 'paper.pdf') };
    const target = { ...client.message('900', 'bot reply'), guildId: '700', author: { id: '303', bot: true } };
    const channel = { ...client.channel, type: 11, messages: { cache: new Map([['900', target]]),
      async fetch() { return new Map([['899', prior], ['900', target]]); } } };
    await app.conversation.accept({ ...client.message('902', '<@303> show the file'), guildId: '700', channel,
      mentions: { users: new Set(['303']) } });
    await app.conversation.accept({ ...client.message('903', 'summarize'), guildId: '700', channel, type: 19,
      reference: { messageId: '900', channelId: '900', guildId: '700' } });
    const prompts = readFileSync(join(root, 'requests.ndjson'), 'utf8').trim().split('\n')
      .map(line => JSON.parse(line)).filter(row => row.method === 'session/prompt');
    assert.equal(prompts.length, 3);
    assert.equal(prompts[0].params.prompt[2].type, 'image');
    assert.equal(prompts[0].params.prompt[2].data, png.toString('base64'));
    assert.match(prompts[0].params.prompt[1].text, /Quoted attachment.*"message_id":"901".*"sender_id":"101"/);
    for (const row of prompts.slice(1)) {
      assert.equal(row.params.prompt.length, 1);
      assert.match(row.params.prompt[0].text, /899_502_PARTICIPANT_.*paper\.pdf/);
    }
    assert.match(prompts[0].params.prompt[0].text, /no directive/);
    assert.equal(existsSync(join(root, 'effects.ndjson')), false, 'an attachment-only turn must not grant tool permission');
    assert.equal(fetch.mock.callCount(), 3);
    assert.equal(app.state.sessionId, 'fixture-original-session');
  } finally { await app.stop(); }
});
