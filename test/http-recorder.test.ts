import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startHttpRecorder } from '../probes/http-recorder.ts';

test('HTTP recorder rejects unauthenticated calls and records authenticated effects once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-http-'));
  const receiptPath = join(dir, 'receipts.ndjson');
  const server = await startHttpRecorder({ receiptPath, generation: 'A' });
  const client = new Client({ name: 'synthetic-test', version: '1' });
  try {
    assert.equal(new URL(server.url).hostname, '127.0.0.1');
    assert.equal((await fetch(server.url, {method:'POST',body:'{}'})).status, 401);
    assert.equal((await fetch(server.url, {method:'POST',headers:{Authorization:'Bearer wrong'},body:'{}'})).status, 401);
    await assert.rejects(readFile(receiptPath), {code:'ENOENT'});
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {requestInit:{headers:{Authorization:`Bearer ${server.token}`}}}));
    const result = await client.callTool({name:'mark',arguments:{key:'HTTP_01'}});
    assert.equal((result.structuredContent as {generation: string}).generation, 'A');
    const rows = (await readFile(receiptPath, 'utf8')).trim().split('\n').map(JSON.parse as (text: string) => any);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].key, 'HTTP_01');
    assert.equal(server.counts.unauthorized, 2);
  } finally {
    await client.close();
    await server.close();
    await rm(dir, {recursive:true,force:true});
  }
});
