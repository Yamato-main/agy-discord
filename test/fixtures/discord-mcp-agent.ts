import type { McpServerStdio } from '@agentclientprotocol/sdk';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const sessionId = 'discord-mcp-fixture-session';
const send = (value: object) => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id: number | string, result: object) => send({ jsonrpc: '2.0', id, result });
let mcp: Client;
let next = 0;
const decisions = new Map<string, (value: boolean) => void>();

async function attach(descriptor: McpServerStdio) {
  mcp = new Client({ name: 'fixture-agy-mcp', version: '1' });
  const transport = new StdioClientTransport({ command: descriptor.command, args: descriptor.args, stderr: 'pipe' });
  await mcp.connect(transport);
  appendFileSync('mcp-fixture.ndjson', JSON.stringify({ descriptor, pid: transport.pid, tokenPresent: Boolean(process.env.DISCORD_TOKEN),
    tools: (await mcp.listTools()).tools.map(tool => tool.name) }) + '\n');
}

async function effect(name: string, args: Record<string, string>) {
  const id = `permission-${++next}`;
  const permission = Promise.withResolvers<boolean>();
  decisions.set(id, permission.resolve);
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId,
    toolCall: { toolCallId: id, name: `mcp_discord_${name}`, title: name, kind: 'other', status: 'pending', rawInput: args },
    options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny once', kind: 'reject_once' }] } });
  if (!await permission.promise) throw new Error('Fixture permission denied');
  const outcome = await mcp.callTool({ name, arguments: args });
  if (outcome.isError) throw new Error('Fixture MCP effect failed');
}

const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const message = JSON.parse(line);
  const approval = decisions.get(message.id);
  if (approval) { decisions.delete(message.id); approval(message.result?.outcome?.optionId === 'allow'); return; }
  void (async () => {
    switch (message.method) {
      case 'initialize':
        reply(message.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
        break;
      case 'session/new':
      case 'session/resume':
        await attach(message.params.mcpServers[0]);
        reply(message.id, { sessionId });
        break;
      case 'session/prompt':
        await effect('discord_send_file', { path: 'report.txt' });
        await effect('discord_dm_owner', { text: 'thread job finished' });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture done' } } } });
        reply(message.id, { stopReason: 'end_turn' });
        break;
      case 'session/set_mode':
        // Test trigger only. No inbound owner turn is opened by this RPC.
        await effect('discord_dm_owner', { text: 'idle update' });
        reply(message.id, {});
        break;
    }
  })().catch(() => send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'Fixture effect failed' } }));
});
lines.on('close', () => { void mcp?.close().finally(() => process.exit(0)); });
