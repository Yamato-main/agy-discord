import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startSocketRecorder } from '../probes/socket-recorder.ts';

const forwarder=fileURLToPath(new URL('../probes/socket-forwarder.ts',import.meta.url));

test('token-free stdio forwarder reaches only its private recorder and exits on disconnect', async () => {
  const output=await mkdtemp(join(tmpdir(),'agy-receipts-'));
  const server=await startSocketRecorder({receiptPath:join(output,'receipts.ndjson'),generation:'S'});
  const client=new Client({name:'synthetic-test',version:'1'});
  const transport=new StdioClientTransport({command:process.execPath,args:[forwarder,server.socketPath],stderr:'pipe'});
  let old: any;
  try {
    assert.equal((await stat(server.directory)).mode & 0o777,0o700);
    assert.equal((await stat(server.socketPath)).mode & 0o777,0o600);
    await client.connect(transport);
    const result=await client.callTool({name:'mark',arguments:{key:'SOCKET_01'}});
    assert.equal((result.structuredContent as {generation: string}).generation,'S');
    const rows=(await readFile(join(output,'receipts.ndjson'),'utf8')).trim().split('\n').map(JSON.parse as (text: string) => any);
    assert.equal(rows.length,1);
    const disconnected=Promise.withResolvers<void>();client.onclose=()=>disconnected.resolve();
    await server.close();
    await disconnected.promise;
    let dials=0;
    old=createServer(socket=>{dials++;socket.destroy();});old.listen(server.socketPath);await once(old,'listening');
    await delay(50);
    assert.equal(dials,0);
    await client.close();
    await transport.close();
  } finally {
    await client.close();
    if(old)await new Promise(resolve=>old.close(resolve));
    await server.cleanup();
    await rm(output,{recursive:true,force:true});
  }
});
