import type { TestContext } from 'node:test';
import test from 'node:test';
import assert from 'node:assert/strict';
import { childEnvironment, sanitizeEvent, withAgy } from '../probes/client.ts';

test('child environment excludes service credentials and preserves locale', () => {
  assert.deepEqual(childEnvironment({ HOME: '/synthetic', PATH: '/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C', DISCORD_TOKEN: 'private', ANTIGRAVITY_LS_ADDRESS: 'private' }),
    { HOME: '/synthetic', PATH: '/bin', LANG: 'en_US.UTF-8', LC_ALL: 'C' });
});

test('wire evidence drops thoughts and redacts descriptor headers and nested secrets', () => {
  assert.equal(sanitizeEvent({ params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'private thinking' } } } }), null);
  const clean = sanitizeEvent({ headers: [{ name: 'Authorization', value: 'Bearer abc' }], token: 'abc', nested: { apiKey: 'abc' }, text: 'Bearer xyz' });
  assert.ok(!JSON.stringify(clean).includes('abc'));
  assert.ok(!JSON.stringify(clean).includes('xyz'));
  const apiKey = 'AIza' + 'a'.repeat(35);
  assert.ok(!JSON.stringify(sanitizeEvent({text:'launcher header ' + apiKey})).includes(apiKey));
});

test('client keeps receiving updates after end_turn and defaults to cancelling permission', async () => {
  const fakeAgent = `
    const readline = require('node:readline');
    const send = (v) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...v})+'\\n');
    const update = (text) => send({method:'session/update',params:{sessionId:'test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);
      if(m.method==='initialize') send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
      if(m.method==='session/prompt') {
        send({id:m.id,result:{stopReason:'end_turn'}});
        setTimeout(()=>{update('LATE');send({id:'permission',method:'session/request_permission',params:{sessionId:'test',toolCall:{toolCallId:'tool',title:'Synthetic action'},options:[{optionId:'allow',name:'Allow',kind:'allow_once'}]}});},20);
      }
      if(m.id==='permission' && m.result) update(m.result.outcome.outcome);
    });
  `;
  const updates: any = [];
  const cancelled = Promise.withResolvers<void>();
  await withAgy({ command: process.execPath, args: ['-e', fakeAgent], cwd: process.cwd(), onUpdate: (p: any) => {
    updates.push(p.update.content.text);
    if (p.update.content.text === 'cancelled') cancelled.resolve();
  } }, async (agent: any) => {
    await agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const result = await agent.request('session/prompt', { sessionId: 'test', prompt: [{type:'text', text:'synthetic'}] });
    assert.equal(result.stopReason, 'end_turn');
    await cancelled.promise;
    assert.deepEqual(updates, ['LATE', 'cancelled']);
  });
});

test('a missing executable rejects cleanly', async () => {
  await assert.rejects(withAgy({command:'/nonexistent/agy-probe',cwd:process.cwd()}, async () => {}), {code:'ENOENT'});
});

test('a deadline closes a stalled probe without retrying its request', async () => {
  const outgoing: any = [];
  await assert.rejects(withAgy({command:process.execPath,args:['-e','process.stdin.resume()'],cwd:process.cwd(),timeoutMs:100,
    onEvent:(e: any)=>{if(e.direction==='out')outgoing.push(e);}}, async (agent: any) => {
    await agent.request('initialize',{protocolVersion:1,clientCapabilities:{}});
  }), /outcome uncertain/);
  assert.equal(outgoing.filter((e: any)=>e.method==='initialize').length,1);
});

test('stderr redaction survives credentials split between writes', async () => {
  const secret = 'AIza' + 'b'.repeat(35);
  const events: any = [];
  const received = Promise.withResolvers<void>();
  const script = `process.stdin.resume(); process.stderr.write(${JSON.stringify(secret.slice(0,12))}); setTimeout(()=>process.stderr.write(${JSON.stringify(secret.slice(12)+'\n')}),20);`;
  await withAgy({command:process.execPath,args:['-e',script],cwd:process.cwd(),onEvent:(e: any)=>{
    events.push(e);
    if (events.filter((e: any)=>e.direction==='stderr').map((e: any)=>e.text).join('').includes('\n')) received.resolve();
  }}, async () => { await received.promise; });
  assert.ok(!events.filter((e: any)=>e.direction==='stderr').map((e: any)=>e.text).join('').includes(secret));
});
