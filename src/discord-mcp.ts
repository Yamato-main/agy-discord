import type { McpServerStdio } from '@agentclientprotocol/sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Client, DMChannel } from 'discord.js';
import type { Config } from './config.ts';
import type { Origin } from './context.ts';
import type { State, DeliveryTool } from './state.ts';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChannelType, DiscordAPIError } from 'discord.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FileDisclosure, FileError, FILE_LIMIT, REQUEST_LIMIT } from './file-disclosure.ts';
import { guildTextChannels, isSnowflake } from './context.ts';
import { messageOptions } from './output.ts';

import { DISCORD_MCP_NAME } from './permissions.ts';
const dmArgs = z.strictObject({ text: z.string().trim().min(1).max(2000) });
const fileArgs = z.strictObject({ path: z.string().min(1).max(4096), channel_id: z.string().regex(/^\d{1,20}$/).optional() });
const eager = { 'antigravity/alwaysLoad': true };
const forwarder = fileURLToPath(new URL('./socket-forwarder.ts', import.meta.url));

export interface ToolTurn { readonly origin: Origin; readonly hasOwnerText: boolean }

type ToolError = FileError['code'] | 'missing_origin' | 'invalid_destination' | 'lookup_failed' | 'message_too_long' |
  'owner_text_required' | 'bridge_stopping' | 'bridge_busy' | 'delivery_rejected' | 'delivery_uncertain' | 'ledger_unavailable';
const descriptions: Record<ToolError, string> = {
  file_denied: 'This file is protected or is not a regular file with one link.',
  file_unavailable: 'The requested file could not be inspected.',
  file_changed: 'The file changed before dispatch. No file was sent.',
  outside_workspace: 'Files outside the workspace require owner approval for guild delivery. Approval is not available yet.',
  file_too_large: 'The file exceeds Discord upload limits.',
  missing_origin: 'Supply a channel or thread ID when there is no active turn.',
  invalid_destination: 'Use the fixed owner DM or a text channel or thread in the configured guild.',
  lookup_failed: 'Discord could not validate the destination.',
  message_too_long: 'The DM text and its origin banner together must fit in 2,000 UTF-16 units.',
  owner_text_required: 'The active turn contains no owner directive.',
  bridge_stopping: 'The bridge is shutting down.',
  bridge_busy: 'The bridge already has four Discord deliveries in progress.',
  delivery_rejected: 'Discord rejected the delivery. No retry was attempted.',
  delivery_uncertain: 'Delivery could not be confirmed. Check Discord before requesting it again.',
  ledger_unavailable: 'The delivery could not be recorded and was not sent.',
};

function result(body: Record<string, unknown>, isError = false): CallToolResult {
  return { ...(isError ? { isError } : {}), content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body };
}

function fail(code: ToolError) {
  return result({ ok: false, code, message: descriptions[code], ...(code === 'file_too_large' ?
    { file_limit_bytes: FILE_LIMIT, request_limit_bytes: REQUEST_LIMIT } : {}) }, true);
}

interface DiscordMcpOptions {
  config: Config;
  state: State;
  ownerDM: DMChannel;
  discord: Client;
  currentTurn: () => ToolTurn | undefined;
  trackProcesses: () => void;
  log: (text: string) => void;
}

export async function startDiscordMcp({ config, state, ownerDM, discord, currentTurn, trackProcesses, log }: DiscordMcpOptions) {
  if (!isSnowflake(ownerDM.id) || ownerDM.type !== ChannelType.DM || ownerDM.recipient?.id !== config.ownerId) {
    throw new Error('Invalid owner DM for Discord MCP.');
  }
  const files = new FileDisclosure(config);
  const pending = new Set<Promise<CallToolResult>>();
  let stopping = false;

  const destinationId = (channelId: string | undefined, turn: ToolTurn | undefined) => channelId ?? turn?.origin.channel_id;
  function authorize(name: DeliveryTool, args: unknown, turn = currentTurn()) {
    if (stopping || turn?.hasOwnerText === false) return false;
    if (name === 'discord_dm_owner') {
      const parsed = dmArgs.safeParse(args);
      return parsed.success && !(config.token && parsed.data.text.includes(config.token));
    }
    const parsed = fileArgs.safeParse(args);
    if (!parsed.success) return false;
    const id = destinationId(parsed.data.channel_id, turn);
    if (!id || (id !== ownerDM.id && !config.guildId)) return false;
    try { files.inspect(parsed.data.path, id !== ownerDM.id); return true; }
    catch { return false; }
  }

  function run(action: (turn: ToolTurn | undefined) => Promise<CallToolResult>) {
    if (stopping) return fail('bridge_stopping');
    if (pending.size >= 4) return fail('bridge_busy');
    const turn = currentTurn();
    if (turn?.hasOwnerText === false) return fail('owner_text_required');
    const task = action(turn).catch(() => fail('delivery_uncertain'));
    pending.add(task);
    void task.finally(() => pending.delete(task));
    return task;
  }

  async function deliver(tool: DeliveryTool, channelId: string, origin: Origin | undefined,
    send: () => Promise<{ id: string }>, signal: AbortSignal) {
    if (stopping || signal.aborted) return fail('bridge_stopping');
    let receipt: number | bigint;
    try { receipt = state.beginDelivery(tool, channelId, origin?.message_id); }
    catch { return fail('ledger_unavailable'); }
    let outcome: 'confirmed' | 'rejected' | 'uncertain';
    let code: ToolError | undefined, messageId: string | undefined;
    try {
      const sent = await send();
      if (!isSnowflake(sent.id)) throw new Error('Discord did not return a message ID.');
      messageId = sent.id;
      outcome = 'confirmed';
    } catch (error) {
      const rejected = error instanceof DiscordAPIError && [400, 401, 403, 404, 413].includes(error.status);
      outcome = rejected ? 'rejected' : 'uncertain';
      code = outcome === 'uncertain' ? 'delivery_uncertain' : tool === 'discord_send_file' &&
        error instanceof DiscordAPIError && (error.status === 413 || error.code === 40005) ? 'file_too_large' : 'delivery_rejected';
    }
    try { state.finishDelivery(receipt, outcome, messageId); }
    catch { log('Could not record the Discord delivery outcome.'); return fail('delivery_uncertain'); }
    return code ? fail(code) : result({ ok: true, channel_id: channelId, message_id: messageId });
  }

  function register() {
    const server = new McpServer({ name: 'agy-discord', version: '0.0.0' }, { maxToolInputElements: 12 });
    server.registerTool('discord_dm_owner', { description: 'Send a short update to the fixed owner DM.', inputSchema: dmArgs, _meta: eager },
      ({ text }, { signal }) => run(async turn => {
        if (config.token && text.includes(config.token)) return fail('delivery_rejected');
        const message = turn?.origin.guild_id ? `[From #${turn.origin.channel_id}]\n${text}` : text;
        if (message.length > 2000) return fail('message_too_long');
        return deliver('discord_dm_owner', ownerDM.id, turn?.origin, () => ownerDM.send(messageOptions(message)), signal);
      }));
    server.registerTool('discord_send_file', { description: 'Upload a file. Omit channel_id to use the active turn’s room. Guild uploads must be inside the workspace.',
      inputSchema: fileArgs, _meta: eager }, ({ path, channel_id }, { signal }) => run(async turn => {
      const id = destinationId(channel_id, turn);
      if (!id) return fail('missing_origin');
      const toGuild = id !== ownerDM.id;
      if (toGuild && !config.guildId) return fail('invalid_destination');
      try {
        const file = files.inspect(path, toGuild);
        let channel;
        try { channel = toGuild ? await discord.channels.fetch(id, { force: true, cache: false }) : ownerDM; }
        catch { return fail('lookup_failed'); }
        if (!channel?.isSendable() || channel.id !== id || (toGuild &&
            (!('guildId' in channel) || channel.guildId !== config.guildId || !guildTextChannels.includes(channel.type)))) {
          return fail('invalid_destination');
        }
        if (stopping || signal.aborted) return fail('bridge_stopping');
        const handle = await files.open(file);
        try {
          const bytes = await files.read(file, handle);
          files.recheck(file);
          const payload = { ...messageOptions(''), files: [{ attachment: bytes, name: file.name }] };
          return await deliver('discord_send_file', id, turn?.origin, () => channel.send(payload), signal);
        } finally { await handle.close(); }
      } catch (error) { return fail(error instanceof FileError ? error.code : 'file_unavailable'); }
    }));
    return server;
  }

  // A short private path fits the Unix socket address limit even on macOS.
  const directory = mkdtempSync(join(tmpdir(), 'agy-mcp-'));
  const path = join(directory, 's');
  const sockets = new Set<Socket>();
  const listener = createServer(socket => {
    socket.on('error', () => socket.destroy());
    if (stopping || sockets.size >= 4) { socket.destroy(); return; }
    try { trackProcesses(); } catch { socket.destroy(); return; }
    sockets.add(socket);
    const server = register();
    server.server.onerror = () => socket.destroy();
    socket.once('close', () => { sockets.delete(socket); void server.close().catch(() => {}); });
    void server.connect(new StdioServerTransport(socket, socket, { maxBufferSize: 65536 })).catch(() => socket.destroy());
  });
  try {
    chmodSync(directory, 0o700);
    listener.listen(path);
    await once(listener, 'listening');
    chmodSync(path, 0o600);
  } catch (error) {
    if (listener.listening) await new Promise<void>(resolve => { listener.close(() => resolve()); });
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  listener.on('error', () => log('Discord MCP listener failed.'));
  const descriptor: McpServerStdio = { name: DISCORD_MCP_NAME, command: process.execPath, args: [forwarder, path], env: [] };
  let closing: Promise<void> | undefined;
  function close() {
    stopping = true;
    return closing ??= (async () => {
      for (const socket of sockets) socket.destroy();
      try {
        await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        rmSync(directory, { recursive: true, force: true });
      } finally { await Promise.all([...pending]); }
    })();
  }
  return { descriptor, close, authorize };
}
