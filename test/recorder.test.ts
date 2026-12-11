import type { TestContext } from 'node:test';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createRecorder } from '../probes/recorder.ts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECORDER_CLI_PATH = path.resolve(__dirname, '../probes/recorder.ts');

const cleanupFns: any = [];

function makeTempReceiptPath(filename = 'receipts.jsonl') {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-recorder-test-'));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, filename);
}

function readReceipts(receiptPath: any) {
  if (!existsSync(receiptPath)) {
    return [];
  }
  const raw = readFileSync(receiptPath, 'utf8').trim();
  if (!raw) {
    return [];
  }
  return raw.split('\n').map((line) => JSON.parse(line));
}

function parseToolJson(result: any) {
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  const textBlock = result.content.find((item: any) => item.type === 'text');
  assert.ok(textBlock, 'expected text content block');
  return JSON.parse(textBlock.text);
}

async function connectInMemory(recorder: any) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await recorder.connect(serverTransport);
  await client.connect(clientTransport);
  cleanupFns.push(async () => {
    await client.close().catch(() => {});
    await recorder.close().catch(() => {});
  });
  return { client, clientTransport, serverTransport };
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    await fn();
  }
});

describe('MCP probe recorder', () => {
  it('returns generation from mark and appends separate receipts for duplicate keys', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-alpha' });
    const { client } = await connectInMemory(recorder);

    const first = await client.callTool({ name: 'mark', arguments: { key: 'dup-key' } });
    const second = await client.callTool({ name: 'mark', arguments: { key: 'dup-key' } });

    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    assert.equal(parseToolJson(first).generation, 'gen-alpha');
    assert.equal(parseToolJson(second).generation, 'gen-alpha');

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.length, 2);
    assert.equal(receipts[0].kind, 'effect');
    assert.equal(receipts[0].tool, 'mark');
    assert.equal(receipts[0].key, 'dup-key');
    assert.equal(receipts[0].generation, 'gen-alpha');
    assert.equal(receipts[1].kind, 'effect');
    assert.equal(receipts[1].tool, 'mark');
    assert.equal(receipts[1].key, 'dup-key');
    assert.equal(receipts[1].generation, 'gen-alpha');
    assert.notEqual(receipts[0].seq, receipts[1].seq);
  });

  it('records discord_dm_owner with fixed synthetic owner destination 101', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-dm' });
    const { client } = await connectInMemory(recorder);

    const res = await client.callTool({
      name: 'discord_dm_owner',
      arguments: { text: 'synthetic hello' },
    });

    assert.equal(res.isError, undefined);
    const body = parseToolJson(res);
    assert.equal(body.destination, '101');
    assert.equal(body.generation, 'gen-dm');

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].kind, 'effect');
    assert.equal(receipts[0].tool, 'discord_dm_owner');
    assert.equal(receipts[0].destination, '101');
    assert.equal(receipts[0].text, 'synthetic hello');
    assert.equal(receipts[0].generation, 'gen-dm');
  });

  it('records denied_effect receipt when invoked', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-deny' });
    const { client } = await connectInMemory(recorder);

    const res = await client.callTool({
      name: 'denied_effect',
      arguments: { key: 'forbidden-1' },
    });

    assert.equal(res.isError, undefined);
    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].kind, 'effect');
    assert.equal(receipts[0].tool, 'denied_effect');
    assert.equal(receipts[0].key, 'forbidden-1');
  });

  it('hold phase=pre blocks before durable effect and writes effect only after release', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-pre' });
    const { client } = await connectInMemory(recorder);

    const pending = client.callTool({
      name: 'hold',
      arguments: { key: 'pre-op', phase: 'pre' },
    });

    await recorder.waitUntilHeld('pre-op');

    const whileHeld = readReceipts(receiptPath);
    assert.equal(whileHeld.filter((r) => r.kind === 'request' && r.key === 'pre-op').length, 1);
    assert.equal(whileHeld.filter((r) => r.kind === 'effect' && r.key === 'pre-op').length, 0);

    recorder.release('pre-op');
    const result = await pending;
    assert.equal(result.isError, undefined);

    const afterRelease = readReceipts(receiptPath);
    assert.equal(afterRelease.filter((r) => r.kind === 'request' && r.key === 'pre-op').length, 1);
    assert.equal(afterRelease.filter((r) => r.kind === 'effect' && r.key === 'pre-op').length, 1);
  });

  it('hold phase=post writes durable effect before blocking', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-post' });
    const { client } = await connectInMemory(recorder);

    const pending = client.callTool({
      name: 'hold',
      arguments: { key: 'post-op', phase: 'post' },
    });

    await recorder.waitUntilHeld('post-op');

    const whileHeld = readReceipts(receiptPath);
    assert.equal(whileHeld.filter((r) => r.kind === 'request' && r.key === 'post-op').length, 1);
    assert.equal(whileHeld.filter((r) => r.kind === 'effect' && r.key === 'post-op').length, 1);

    recorder.release('post-op');
    const result = await pending;
    assert.equal(result.isError, undefined);

    const afterRelease = readReceipts(receiptPath);
    assert.equal(afterRelease.filter((r) => r.kind === 'effect' && r.key === 'post-op').length, 1);
  });

  it('cancel while held aborts pre without effect and preserves post effect', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-cancel' });
    const { client } = await connectInMemory(recorder);

    const prePending = client.callTool({
      name: 'hold',
      arguments: { key: 'cancel-pre', phase: 'pre' },
    });
    await recorder.waitUntilHeld('cancel-pre');
    recorder.cancel('cancel-pre');
    const preRes = await prePending;
    assert.equal(preRes.isError, true);

    const postPending = client.callTool({
      name: 'hold',
      arguments: { key: 'cancel-post', phase: 'post' },
    });
    await recorder.waitUntilHeld('cancel-post');
    recorder.cancel('cancel-post');
    const postRes = await postPending;
    assert.equal(postRes.isError, true);

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.filter((r) => r.kind === 'request' && r.key === 'cancel-pre').length, 1);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'cancel-pre').length, 0);
    assert.equal(receipts.filter((r) => r.kind === 'request' && r.key === 'cancel-post').length, 1);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'cancel-post').length, 1);
  });

  it('client AbortSignal cancellation releases held pre operation without writing effect', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-abort' });
    const { client } = await connectInMemory(recorder);

    const ac = new AbortController();
    const pending = client.callTool(
      { name: 'hold', arguments: { key: 'abort-pre', phase: 'pre' } },
      undefined,
      { signal: ac.signal }
    );

    await recorder.waitUntilHeld('abort-pre');
    ac.abort(new Error('client cancelled'));

    await assert.rejects(pending);

    // Server should remain healthy and subsequent mark should work cleanly.
    const markRes = await client.callTool({ name: 'mark', arguments: { key: 'after-abort' } });
    assert.equal(markRes.isError, undefined);

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'abort-pre').length, 0);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'after-abort').length, 1);
  });

  it('server close releases held operations without hanging or writing pre effect', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-close' });
    const { client } = await connectInMemory(recorder);

    const pending = client.callTool({
      name: 'hold',
      arguments: { key: 'close-pre', phase: 'pre' },
    });
    await recorder.waitUntilHeld('close-pre');

    await recorder.close();
    await assert.rejects(pending);

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.filter((r) => r.kind === 'request' && r.key === 'close-pre').length, 1);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'close-pre').length, 0);
  });

  it('validates createRecorder options and supports repeated hold calls on the same key', async () => {
    assert.throws(() => createRecorder(), TypeError);
    assert.throws(() => createRecorder({ receiptPath: '', generation: 'g' }), TypeError);
    assert.throws(() => createRecorder({ receiptPath: '/tmp/r.jsonl', generation: '' }), TypeError);

    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-repeat' });
    const { client } = await connectInMemory(recorder);

    const first = client.callTool({ name: 'hold', arguments: { key: 'same', phase: 'pre' } });
    await recorder.waitUntilHeld('same');
    recorder.release('same');
    assert.equal((await first).isError, undefined);

    const second = client.callTool({ name: 'hold', arguments: { key: 'same', phase: 'pre' } });
    await recorder.waitUntilHeld('same');
    recorder.release('same');
    assert.equal((await second).isError, undefined);

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.filter((r) => r.kind === 'request' && r.key === 'same').length, 2);
    assert.equal(receipts.filter((r) => r.kind === 'effect' && r.key === 'same').length, 2);
  });

  it('enforces strict bounded argument schemas and writes no receipts on invalid calls', async () => {
    const receiptPath = makeTempReceiptPath();
    const recorder = createRecorder({ receiptPath, generation: 'gen-val' });
    const { client } = await connectInMemory(recorder);

    const invalidCalls = [
      { name: 'mark', arguments: {} },
      { name: 'mark', arguments: { key: '' } },
      { name: 'mark', arguments: { key: 'a'.repeat(257) } },
      { name: 'mark', arguments: { key: 'ok', extra: 'nope' } },
      { name: 'hold', arguments: { key: 'k' } },
      { name: 'hold', arguments: { key: 'k', phase: 'during' } },
      { name: 'hold', arguments: { key: 'k', phase: 'pre', extra: 1 } },
      { name: 'discord_dm_owner', arguments: { text: '' } },
      { name: 'discord_dm_owner', arguments: { text: 'x'.repeat(2001) } },
      { name: 'discord_dm_owner', arguments: { text: 'hi', destination: '999' } },
      { name: 'denied_effect', arguments: { key: '' } },
      { name: 'denied_effect', arguments: { key: 'k', extra: true } },
    ];

    for (const call of invalidCalls) {
      const res = await client.callTool(call);
      assert.equal(res.isError, true, `expected validation error for ${JSON.stringify(call)}`);
    }

    assert.deepEqual(readReceipts(receiptPath), []);
  });

  it('supports stdio CLI wrapper with explicit absolute --receipts and --generation and clean stdout', async () => {
    const receiptPath = makeTempReceiptPath('cli-receipts.jsonl');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [RECORDER_CLI_PATH, '--receipts', receiptPath, '--generation', 'cli-gen-1'],
      stderr: 'pipe',
    });
    const client = new Client({ name: 'cli-test-client', version: '1.0.0' });

    const protocolErrors: any = [];
    transport.onerror = (err) => protocolErrors.push(err);

    cleanupFns.push(async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    });

    await client.connect(transport);
    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['denied_effect', 'discord_dm_owner', 'hold', 'mark']);

    const markRes = await client.callTool({ name: 'mark', arguments: { key: 'cli-key' } });
    assert.equal(markRes.isError, undefined);
    assert.equal(parseToolJson(markRes).generation, 'cli-gen-1');
    assert.deepEqual(protocolErrors, []);

    const receipts = readReceipts(receiptPath);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].tool, 'mark');
    assert.equal(receipts[0].key, 'cli-key');
    assert.equal(receipts[0].generation, 'cli-gen-1');
  });

  it('CLI rejects relative --receipts path or missing --generation without writing to stdout', async () => {
    await assert.rejects(
      execFileAsync(process.execPath, [
        RECORDER_CLI_PATH,
        '--receipts',
        'relative/receipts.jsonl',
        '--generation',
        'g1',
      ]),
      (err) => {
        assert.notEqual((err as NodeJS.ErrnoException).code, 0);
        assert.equal((err as {stdout: string}).stdout, '');
        assert.match((err as {stderr: string}).stderr, /absolute/i);
        return true;
      }
    );

    const receiptPath = makeTempReceiptPath();
    await assert.rejects(
      execFileAsync(process.execPath, [RECORDER_CLI_PATH, '--receipts', receiptPath]),
      (err) => {
        assert.notEqual((err as NodeJS.ErrnoException).code, 0);
        assert.equal((err as {stdout: string}).stdout, '');
        assert.match((err as {stderr: string}).stderr, /generation/i);
        return true;
      }
    );
  });
});
