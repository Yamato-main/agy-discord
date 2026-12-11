import { once } from 'node:events';
import type { TestContext } from 'node:test';
import type { Client as DiscordClient, DMChannel } from 'discord.js';
import type { ToolTurn } from '../src/discord-mcp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, statSync, truncateSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ChannelType, DiscordAPIError } from 'discord.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDiscordMcp } from '../src/discord-mcp.ts';
import { FILE_LIMIT, REQUEST_LIMIT } from '../src/file-disclosure.ts';
import { State } from '../src/state.ts';
import { createPermissionPolicy } from '../src/permissions.ts';

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'agy-discord-mcp-test-'));
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  const config = { ownerId: '101', guildId: '700', workspace, stateDir: join(root, 'state'), agy: process.execPath, token: 'synthetic-secret-token' };
  const state = new State(config);
  const deliveries: { channel: string; body: { content?: string; files?: { attachment: Buffer; name: string }[]; allowedMentions?: import("discord.js").MessageMentionOptions } }[] = [];
  function channel(id: string, type: ChannelType, guildId?: string) {
    return { id, type, guildId, recipient: { id: '101' }, isSendable: () => true,
      async send(body: typeof deliveries[number]['body']) { deliveries.push({ channel: id, body }); return {id: String(1000 + deliveries.length)}; } };
  }
  const dm = channel('900', ChannelType.DM);
  const thread = channel('710', ChannelType.PublicThread, '700');
  const room = channel('711', ChannelType.GuildText, '700');
  const other = channel('712', ChannelType.GuildText, '701');
  let current: ToolTurn | undefined, beforeLookup: (() => void) | undefined;
  const logs: string[] = [];
  const mcp = await startDiscordMcp({ config, state,
    ownerDM: dm as unknown as DMChannel,
    discord: { channels: { async fetch(id: string) {
      beforeLookup?.();
      return [thread, room, other].find(row => row.id === id);
    } } } as unknown as DiscordClient,
    currentTurn: () => current, trackProcesses: () => {}, log: message => logs.push(message) });
  const client = new Client({ name: 'discord-mcp-fixture', version: '1' });
  const transport = new StdioClientTransport({ command: mcp.descriptor.command, args: mcp.descriptor.args, stderr: 'pipe' });
  t.after(async () => {
    try { await mcp.close(); await transport.close(); }
    finally { state.close(); rmSync(root, { recursive: true, force: true }); }
  });
  await client.connect(transport);
  async function call(name: string, args: Record<string, unknown>) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!JSON.stringify(reply).includes(config.token));
    return reply.structuredContent as {ok: boolean; code?: string; file_limit_bytes?: number; request_limit_bytes?: number} | undefined;
  }
  return { root, workspace, state, config, client, transport, mcp, deliveries, dm, logs, call,
    turn(id: string | undefined, hasOwnerText = true) {
      current = id ? { origin: Object.freeze({ channel_id: id, guild_id: id === '900' ? null : '700', message_id: '901' }), hasOwnerText } : undefined;
    }, onLookup(callback: () => void) { beforeLookup = callback; } };
}

test('private stdio MCP discovers only the two compact tools and records fixed-owner DMs during and after a turn', async t => {
  const f = await fixture(t);
  const path = f.mcp.descriptor.args[1]!;
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(f.mcp.descriptor.env, []);
  assert.ok(!JSON.stringify(f.mcp.descriptor).includes(f.config.token));
  const listed = await f.client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name).sort(), ['discord_dm_owner', 'discord_send_file']);
  assert.ok(listed.tools.every(tool => tool._meta?.['antigravity/alwaysLoad'] === true));
  f.turn('710');
  assert.equal((await f.call('discord_dm_owner', {text: 'thread update @everyone'}))?.ok, true);
  const forged = await f.client.callTool({ name: 'discord_dm_owner', arguments: { text: 'forged', channel_id: '710' } });
  assert.equal(forged.isError, true);
  f.turn(undefined);
  assert.equal((await f.call('discord_dm_owner', {text: 'background update'}))?.ok, true);
  assert.deepEqual(f.deliveries, [
    { channel: '900', body: {content: '[From #710]\nthread update @everyone', allowedMentions: { parse: [], repliedUser: false }} },
    { channel: '900', body: {content: 'background update', allowedMentions: { parse: [], repliedUser: false }} },
  ]);
  const rows = f.state.db.prepare('SELECT tool, channel_id, origin_message_id, discord_message_id, status FROM discord_deliveries ORDER BY id').all();
  assert.deepEqual(rows.map(row => Object.values(row)), [['discord_dm_owner', '900', '901', '1001', 'confirmed'],
    ['discord_dm_owner', '900', null, '1002', 'confirmed']]);
});

test('Discord MCP file sends pin the active room and enforce the disclosure boundary for every target', async t => {
  const f = await fixture(t);
  const file = join(f.workspace, 'report.txt'), outside = join(f.root, 'outside.txt');
  writeFileSync(file, 'workspace bytes'); writeFileSync(outside, 'owner-only bytes');
  assert.equal((await f.call('discord_send_file', {path: file}))?.code, 'missing_origin');
  assert.equal((await f.call('discord_send_file', {path: file, channel_id: '712'}))?.code, 'invalid_destination');
  f.turn('710');
  f.onLookup(() => f.turn('711'));
  assert.equal((await f.call('discord_send_file', {path: file}))?.ok, true);
  assert.equal(f.deliveries[0]?.channel, '710');
  assert.equal(f.deliveries[0]?.body.files?.[0]?.attachment.toString(), 'workspace bytes');
  assert.deepEqual(f.deliveries[0]?.body.allowedMentions, { parse: [], repliedUser: false });
  assert.equal((await f.call('discord_send_file', {path: outside}))?.code, 'outside_workspace');
  assert.equal((await f.call('discord_send_file', {path: outside, channel_id: '900'}))?.ok, true);
  const wal = join(f.config.stateDir, 'bridge.sqlite-wal');
  assert.equal((await f.call('discord_send_file', {path: wal, channel_id: '900'}))?.code, 'file_denied');
  f.onLookup(() => { renameSync(file, join(f.workspace, 'old.txt')); writeFileSync(file, 'substitute'); });
  assert.equal((await f.call('discord_send_file', {path: file}))?.code, 'file_changed');
  assert.equal(f.deliveries.length, 2);
  truncateSync(outside, FILE_LIMIT + 1);
  const oversized = await f.call('discord_send_file', {path: outside, channel_id: '900'});
  assert.equal(oversized?.code, 'file_too_large');
  assert.equal(oversized?.file_limit_bytes, FILE_LIMIT);
  assert.equal(oversized?.request_limit_bytes, REQUEST_LIMIT);
  assert.equal(f.deliveries.length, 2);
});

test('receipt failures and ambiguous Discord sends do not trigger another request', async t => {
  const f = await fixture(t);
  let sends = 0;
  f.dm.send = async () => { sends++; throw new Error('connection lost with synthetic-secret-token'); };
  const uncertain = await f.call('discord_dm_owner', {text: 'job done'});
  assert.equal(uncertain?.code, 'delivery_uncertain');
  assert.equal(sends, 1);
  assert.equal(f.state.db.prepare('SELECT status FROM discord_deliveries').get()?.status, 'uncertain');
  f.state.beginDelivery = () => { throw new Error('offline ledger'); };
  const refused = await f.call('discord_dm_owner', {text: 'job done'});
  assert.equal(refused?.code, 'ledger_unavailable');
  assert.equal(sends, 1);
});

test('Discord requests with a definitive endpoint oversize response are rejected and never retried', async t => {
  const f = await fixture(t);
  let sends = 0;
  f.dm.send = async () => {
    sends++;
    throw new DiscordAPIError({code: 40005, message: 'Payload too large'}, 40005, 413, 'POST', 'http://localhost/', {});
  };
  writeFileSync(join(f.workspace, 'report.txt'), 'synthetic');
  assert.equal((await f.call('discord_send_file', {path: 'report.txt', channel_id: '900'}))?.code, 'file_too_large');
  assert.equal(sends, 1);
  assert.equal(f.state.db.prepare('SELECT status FROM discord_deliveries').get()?.status, 'rejected');
});

test('the approval reflex matches the owned server, validates file disclosure, and keeps moderation disabled', async t => {
  const f = await fixture(t);
  f.turn('710');
  writeFileSync(join(f.workspace, 'report.txt'), 'synthetic');
  const policy = createPermissionPolicy(f.config, f.mcp.authorize);
  const verdict = (name: string, rawInput: object) => policy({ toolCall: { name, rawInput } } as unknown as Parameters<typeof policy>[0]);
  assert.equal(verdict('mcp_discord_discord_send_file', {path:'report.txt', toolSummary:'upload file'}), 'allow');
  assert.equal(verdict('call_mcp_tool', {ServerName:'discord', ToolName:'discord_dm_owner', Arguments:{text:'update'}}), 'allow');
  assert.equal(verdict('mcp_other_discord_send_file', {path:'report.txt'}), 'deny');
  assert.equal(verdict('mcp_discord_discord_send_file', {path:'../state/bridge.sqlite'}), 'deny');
  assert.equal(verdict('mcp_discord_discord_dm_owner', {text:'update',channel_id:'710'}), 'deny');
  assert.equal(verdict('mcp_discord_discord_kick_member', {}), 'deny');
  f.turn(undefined);
  assert.equal(f.mcp.authorize('discord_send_file', {path:'report.txt'}), false);
  assert.equal(f.mcp.authorize('discord_send_file', {path:'report.txt',channel_id:'710'}), true);
});

test('the forwarded file tool sends the inspected bytes through Discord SDK multipart without mentions', async t => {
  const f = await fixture(t);
  const { createServer } = await import('node:http');
  const { Client } = await import('discord.js');
  const bytes = Buffer.from([0, 0x8f, 0xff, 1, 2, 3]);
  writeFileSync(join(f.workspace, 'report.bin'), bytes);
  const requests: { method?: string; route?: string; type?: string; body: Buffer }[] = [];
  const endpoint = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, route: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { id: '900', type: 1, recipients: [] } :
      { id: '991', channel_id: '900', type: 0, content: '', timestamp: new Date().toISOString(), attachments: [],
        author: { id: '303', username: 'fixture', discriminator: '0', bot: true } }));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const address = endpoint.address();
  assert.ok(address && typeof address !== 'string');
  const client = new Client({ intents: [], rest: { api: `http://127.0.0.1:${address.port}`, retries: 0 } });
  client.rest.setToken('synthetic-loopback-token');
  t.after(() => client.destroy());
  const dm = await client.channels.fetch('900');
  assert.ok(dm?.isSendable());
  f.dm.send = dm.send.bind(dm);
  assert.ok((await f.call('discord_send_file', { path: 'report.bin', channel_id: '900' }))?.ok);
  const uploads = requests.filter(req => req.method === 'POST');
  assert.equal(uploads.length, 1);
  const upload = uploads[0]!;
  assert.match(upload.route!, /\/channels\/900\/messages$/);
  assert.match(upload.type!, /^multipart\/form-data/);
  assert.ok(upload.body.includes(bytes));
  assert.match(upload.body.toString(), /filename="report.bin"/);
  assert.match(upload.body.toString(), /"allowed_mentions":\{"parse":\[\],"replied_user":false\}/);
  assert.equal(f.state.db.prepare('SELECT discord_message_id FROM discord_deliveries').get()?.discord_message_id, '991');
});
