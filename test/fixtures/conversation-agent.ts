import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const send = (value: any) => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id: any, result: any) => send({ jsonrpc: '2.0', id, result });
let pending: any, counter = 0, repeat = false, idlePermission = false;
const sessionId = 'fixture-original-session';
const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
const text = (value: any) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } } });
const permission = (prompt = '') => send({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: {
  sessionId: prompt.includes('WRONG_SESSION') ? 'foreign-session' : sessionId,
  toolCall: { toolCallId: 'fixture-call', title: 'Synthetic permission', name: 'run_command',
    rawInput: { CommandLine: prompt.includes('PROTECTED') ? 'cat .env.secret' : 'echo synthetic' }, kind: 'execute', status: 'pending' },
  options: [{ optionId: 'yes-once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no-once', name: 'Deny', kind: 'reject_once' }] } });
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method) appendFileSync('requests.ndjson', JSON.stringify({ method: m.method, params: m.params }) + '\n');
  if (m.method === 'initialize') reply(m.id, { protocolVersion: 1,
    ...(existsSync('png-capability') ? { agentInfo: { name: 'Antigravity ACP Server', version: readFileSync('png-capability', 'utf8') } } : {}),
    agentCapabilities: { sessionCapabilities: { resume: {} }, promptCapabilities: { image: existsSync('png-capability') } } });
  else if (m.method === 'session/new') reply(m.id, { sessionId });
  else if (m.method === 'session/resume') {
    if (m.params.sessionId !== sessionId) send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unavailable fixture session' } });
    else reply(m.id, { sessionId });
  } else if (m.method === 'session/set_mode') {
    pending = m.id; idlePermission = true; permission();
  } else if (m.method === 'session/prompt') {
    pending = m.id;
    const prompt = m.params.prompt.map((p: any) => p.text ?? '').join('\n');
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PRIVATE_THOUGHT' } } } });
    if (prompt.includes('PERMISSION') || (existsSync('png-capability') && prompt.endsWith('Owner message:\n'))) {
      repeat = prompt.includes('REPEAT'); permission(prompt);
      if (prompt.includes('CANCEL')) send({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'permission' } });
    } else if (prompt.includes('HANG')) return;
    else {
      if (prompt.includes('REMEMBER_CEDAR')) writeFileSync('fact.txt', 'CEDAR');
      const answer = prompt.includes('RECALL') && existsSync('fact.txt') ? readFileSync('fact.txt', 'utf8') :
        prompt.includes('ENVIRONMENT') ? String(process.env.DISCORD_TOKEN === undefined) : 'reply ' + ++counter;
      text(answer); reply(m.id, { stopReason: 'end_turn', _meta: { descendantPid: child.pid } });
    }
  } else if (m.id === 'permission') {
    const allowed = m.result?.outcome?.outcome === 'selected' && m.result.outcome.optionId === 'yes-once';
    if (allowed) appendFileSync('effects.ndjson', JSON.stringify({ effect: 'allowed-once' }) + '\n');
    text(allowed ? 'Allowed once.' : 'Denied and unblocked.');
    if (repeat) { repeat = false; permission(); }
    else { reply(pending, idlePermission ? {} : { stopReason: 'end_turn' }); idlePermission = false; }
  }
}).on('close', () => process.exit(0));
