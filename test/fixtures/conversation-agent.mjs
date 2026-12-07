import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
let pending, counter = 0;
const sessionId = 'fixture-original-session';
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
const text = value => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } } });
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method) appendFileSync('requests.ndjson', JSON.stringify({ method: m.method, params: m.params }) + '\n');
  if (m.method === 'initialize') reply(m.id, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  else if (m.method === 'session/new') reply(m.id, { sessionId });
  else if (m.method === 'session/resume') {
    if (m.params.sessionId !== sessionId) send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unavailable fixture session' } });
    else reply(m.id, { sessionId });
  } else if (m.method === 'session/prompt') {
    pending = m.id;
    const prompt = m.params.prompt.map(p => p.text ?? '').join('\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THOUGHT' } } } });
    if (prompt.includes('PERMISSION')) {
      send({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: { sessionId,
        toolCall: { toolCallId: 'fixture-call', title: 'Synthetic permission', kind: 'execute', status: 'pending' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
    } else if (prompt.includes('HANG')) return;
    else {
      if (prompt.includes('REMEMBER_CEDAR')) writeFileSync('fact.txt', 'CEDAR');
      const answer = prompt.includes('RECALL') && existsSync('fact.txt') ? readFileSync('fact.txt', 'utf8') :
        prompt.includes('ENVIRONMENT') ? String(process.env.DISCORD_TOKEN === undefined) : 'reply ' + ++counter;
      text(answer); reply(m.id, { stopReason: 'end_turn', _meta: { descendantPid: child.pid } });
    }
  } else if (m.id === 'permission') {
    text(m.result?.outcome?.outcome === 'cancelled' ? 'Denied and unblocked.' : 'UNSAFE APPROVAL');
    reply(pending, { stopReason: 'end_turn' });
  }
}).on('close', () => process.exit(0));
