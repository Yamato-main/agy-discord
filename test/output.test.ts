import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitText, TextStream } from '../src/output.ts';

test('Discord splitting preserves plain text and surrogate pairs', () => {
  const text = ('A😀 some text\n').repeat(700);
  const chunks = splitText(text);
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 2000);
    assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk));
  }
});

test('split code fences close and reopen with the same language', () => {
  const chunks = splitText('```javascript\n' + 'const x = 1;\n'.repeat(600) + '```');
  assert.ok(chunks.length > 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 2000);
    assert.ok(chunk.startsWith('```javascript\n'));
    assert.ok(chunk.endsWith('```'));
  }
});

test('stream sends promptly, coalesces edits and flushes the final text without mentions', async () => {
  const calls: any = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let active = 0, maximum = 0;
  const channel = { async send(options: any) {
    active++; maximum = Math.max(maximum, active); calls.push(['send', options]);
    await held; active--;
    return { async edit(next: any) { active++; maximum = Math.max(maximum, active); calls.push(['edit', next]); active--; }, async delete() {} };
  } };
  const stream = new TextStream(channel);
  stream.append('first');
  assert.equal(calls.length, 1);
  stream.append(' second'); stream.append(' final <@101> @everyone');
  release!(); await stream.finish();
  assert.equal(maximum, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls.at(-1)[1].content, 'first second final <@101> @everyone');
  for (const [, options] of calls) assert.deepEqual(options.allowedMentions, { parse: [], repliedUser: false });
});

test('an ambiguous Discord send is surfaced without retrying it', async () => {
  let attempts = 0;
  const stream = new TextStream({ async send() { attempts++; throw new Error('connection lost'); } });
  stream.append('visible');
  await assert.rejects(stream.finish(), /connection lost/);
  assert.equal(attempts, 1);
});

test('a closing fence arriving later cannot leave stale duplicate split messages', async () => {
  const messages: any = [];
  const stream = new TextStream({ async send(options) {
    const message = { content: options.content, async edit(next: any) { this.content = next.content; }, async delete() {} };
    messages.push(message); return message;
  } });
  stream.append('```js\n' + 'a'.repeat(1990) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  stream.append('```'); await stream.finish();
  assert.equal(messages.map((m: any) => m.content).join('').match(/a/g).length, 1990);
  assert.ok(messages.every((m: any) => m.content.length <= 2000));
});

test('oversized fence delimiters and language headers still produce bounded Unicode-safe messages', () => {
  for (const [markerLength, languageLength] of [[1900, 0], [900, 0], [3, 1800]]) {
    const marker = '`'.repeat(markerLength!);
    const chunks = splitText(marker + 'x'.repeat(languageLength!) + '\n' + '😀'.repeat(2100) + '\n' + marker);
    assert.ok(chunks.every(c => c.length <= 2000));
    assert.ok(chunks.every(c => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(c)));
  }
});

test('four chunks stay as messages and a fifth becomes one preview with the exact Markdown attachment', async () => {
  const posts = new Map<number, Parameters<import('../src/output.ts').ReplyChannel['send']>[0]>();
  let nextId = 0;
  const channel: import('../src/output.ts').ReplyChannel = { async send(options) {
    assert.deepEqual(options.allowedMentions, { parse: [], repliedUser: false });
    const id = ++nextId;
    posts.set(id, options);
    return { async edit(next) {
      assert.deepEqual(next.allowedMentions, { parse: [], repliedUser: false }); posts.set(id, next);
    }, async delete() { posts.delete(id); } };
  } };
  const exactFour = 'a'.repeat(8000);
  const short = new TextStream(channel);
  short.append(exactFour);
  await short.finish();
  assert.equal(posts.size, 4);
  assert.ok([...posts.values()].every(post => !('files' in post)));

  posts.clear();
  const long = new TextStream(channel);
  const initial = '```js\n' + '😀 text\n'.repeat(750);
  long.append(initial);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(posts.size >= 3);
  const tail = 'longer\n'.repeat(500) + '```\n@everyone <@101>';
  long.append(tail);
  await long.finish();
  assert.equal(posts.size, 1);
  const preview = [...posts.values()][0]!;
  assert.match(preview.content, /Full reply attached/);
  assert.ok(preview.content.length < 2000);
  assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(preview.content));
  assert.equal(preview.files?.[0]?.name, 'reply.md');
  assert.equal(preview.files?.[0]?.attachment.toString('utf8'), initial + tail);
});

test('an uncertain Markdown upload is never retried and visible chunks are retained', async () => {
  let uploads = 0, deletions = 0;
  const stream = new TextStream({ async send() {
    return { async edit(options) {
      if (options.files) { uploads++; throw new Error('upload outcome unknown'); }
    }, async delete() { deletions++; } };
  } });
  stream.append('word '.repeat(1900));
  await assert.rejects(stream.finish(), /upload outcome unknown/);
  await assert.rejects(stream.finish(), /upload outcome unknown/);
  assert.equal(uploads, 1);
  assert.equal(deletions, 0);
});

test('Discord SDK sends the Markdown bytes and disabled mentions in the multipart edit', async t => {
  const { createServer } = await import('node:http');
  const { Client } = await import('discord.js');
  const channelId = '123456789012345601';
  const requests: { method: string | undefined; type: string | undefined; body: string }[] = [];
  let nextId = 123456789012345700n;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, type: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') });
    if (req.method === 'DELETE') { res.writeHead(204).end(); return; }
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') { res.end(JSON.stringify({ id: channelId, type: 1, recipients: [] })); return; }
    res.end(JSON.stringify({ id: req.method === 'POST' ? String(nextId++) : req.url?.split('/').at(-1),
      channel_id: channelId, type: 0, content: '', timestamp: new Date().toISOString(), attachments: [],
      author: { id: '123456789012345602', username: 'fixture', discriminator: '0', bot: true } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const client = new Client({ intents: [], rest: { api: `http://127.0.0.1:${addr.port}`, retries: 0 } });
  client.rest.setToken('synthetic');
  Object.assign(client, { user: { id: '123456789012345602' } });
  t.after(() => client.destroy());
  const channel = await client.channels.fetch(channelId);
  assert.ok(channel?.isSendable());
  const stream = new TextStream(channel);
  const reply = 'Fixture content @everyone 😀\n'.repeat(400);
  stream.append(reply);
  await stream.finish();
  const upload = requests.find(row => row.method === 'PATCH' && row.type?.startsWith('multipart/form-data'));
  assert.ok(upload);
  assert.ok(upload.body.includes(reply));
  assert.match(upload.body, /filename="reply\.md"/);
  assert.match(upload.body, /"allowed_mentions":\{"parse":\[\],"replied_user":false\}/);
  assert.equal(requests.filter(row => row.method === 'DELETE').length, 3);
});
