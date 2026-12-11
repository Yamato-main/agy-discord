import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ClientContext, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from '@agentclientprotocol/sdk';
interface AgyOptions { command?: string; args?: string[]; cwd: string; onEvent?: (event: Record<string, any>) => void; onUpdate?: (update: SessionNotification) => void; requestPermission?: (params: RequestPermissionRequest, requestId: string | number | null) => Promise<RequestPermissionResponse>; timeoutMs?: number }
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream } from '@agentclientprotocol/sdk';
import { childEnvironment } from '../src/processes.ts';
export { childEnvironment };

export function sanitizeEvent(value: any): any {
  if (value?.params?.update?.sessionUpdate === 'agent_thought_chunk') return null;
  if (typeof value === 'string') return value
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{35}/g, '[REDACTED]');
  if (Array.isArray(value)) return value.map(sanitizeEvent);
  if (!value || typeof value !== 'object') return value;
  if (/authorization|cookie|api.?key/i.test(value.name ?? '')) return { name: value.name, value: '[REDACTED]' };
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, /authorization|token|password|secret|credential|cookie|api.?key/i.test(key) ? '[REDACTED]' : sanitizeEvent(item)]));
}

export async function withAgy<T>({ command = 'agy', args = ['acp'], cwd,
  onEvent = () => {}, onUpdate = () => {}, requestPermission = async () => ({ outcome: { outcome: 'cancelled' } }),
  timeoutMs = 180_000 }: AgyOptions, run: (agent: ClientContext, child: ChildProcessWithoutNullStreams) => Promise<T>) {
  const started = performance.now();
  const record = (direction: any, message: any) => {
    const safe = sanitizeEvent(message);
    if (safe !== null) onEvent({ time: new Date().toISOString(), monotonicMs: performance.now() - started, direction, ...safe });
  };
  const tap = (direction: any) => {
    let pending = '';
    const decoder = new TextDecoder();
    return new TransformStream({ transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      let index;
      while ((index = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, index);
        pending = pending.slice(index + 1);
        if (line.trim()) {
          try { record(direction, JSON.parse(line)); }
          catch { record(direction, { event: 'non_json_line', bytes: Buffer.byteLength(line) }); }
        }
      }
      controller.enqueue(chunk);
    } });
  };
  const child = spawn(command, args, { cwd, env: childEnvironment(), stdio: ['pipe', 'pipe', 'pipe'] });
  let stderrLine = '', oversized = false;
  const flushStderr = () => {
    if (oversized) record('stderr', { text: '[oversized stderr line omitted]\n' });
    else if (stderrLine) record('stderr', { text: stderrLine });
    stderrLine = ''; oversized = false;
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', text => {
    for (const part of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      if (!oversized) {
        if (stderrLine.length + part.length > 65536) { stderrLine = ''; oversized = true; }
        else stderrLine += part;
      }
      if (part.endsWith('\n')) flushStderr();
    }
  });
  child.stderr.on('end', flushStderr);
  await once(child, 'spawn');
  const exited = once(child, 'exit');
  const closed = once(child, 'close');
  record('process', { event: 'spawn', pid: child.pid, command, args, cwd });
  const outputTap = tap('out');
  const outgoing = outputTap.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => {});
  const stream = ndJsonStream(outputTap.writable, (Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>).pipeThrough(tap('in')));
  const connection = client({ name: 'agy-discord-probe', version: '0.0.0' } as Parameters<typeof client>[0])
    .onNotification('session/update', ctx => onUpdate(ctx.params))
    .onRequest('session/request_permission', ctx => requestPermission(ctx.params, ctx.requestId))
    .connect(stream);
  let timer;
  try {
    return await Promise.race([
      run(connection.agent, child),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Probe deadline exceeded; outcome uncertain')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    connection.close();
    child.stdin.end();
    let grace;
    await Promise.race([exited, new Promise(resolve => { grace = setTimeout(resolve, 10_000); })]);
    clearTimeout(grace);
    if (child.exitCode === null && child.signalCode === null) {
      record('process', { event: 'termination_required', pid: child.pid });
      child.kill('SIGTERM');
      let force;
      await Promise.race([exited, new Promise(resolve => { force = setTimeout(resolve, 2000); })]);
      clearTimeout(force);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    await closed;
    await outgoing;
    record('process', { event: 'exit', pid: child.pid, exitCode: child.exitCode, signal: child.signalCode });
  }
}
