import type { TestContext } from 'node:test';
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
    return { async edit(next: any) { active++; maximum = Math.max(maximum, active); calls.push(['edit', next]); active--; } };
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
    const message = { content: options.content, async edit(next: any) { this.content = next.content; } };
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
