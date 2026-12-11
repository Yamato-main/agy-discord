import { fork, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { once } from 'node:events';
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, realpathSync, statSync, chmodSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { childEnvironment, sanitizeEvent } from './client.ts';
import { inventory, descendants, survivors, connections } from './processes.ts';
import { startHttpRecorder } from './http-recorder.ts';
import { startSocketRecorder } from './socket-recorder.ts';

const checkout = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const workerPath = fileURLToPath(new URL('./transport-worker.ts', import.meta.url));
const forwarderPath = fileURLToPath(new URL('../src/socket-forwarder.ts', import.meta.url));

function launchWorker(config: any) {
  const child = fork(workerPath, { env: childEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const state = new Map(), pending = new Map();
  child.stderr!.on('data', chunk => appendFileSync(`${config.output}/worker-errors.ndjson`, JSON.stringify({ label: config.label, bytes: chunk.length }) + '\n'));
  child.on('message', (message: any) => {
    state.set(message.event, message);
    if (message.event === 'failed') for (const waiter of pending.values()) waiter.reject(new Error(message.message));
    else pending.get(message.event)?.resolve(message);
  });
  const exited = once(child, 'exit');
  child.on('exit', (code, signal) => {
    state.set('exit', { code, signal });
    for (const waiter of pending.values()) waiter.reject(new Error(`Probe worker exited: ${code ?? signal}`));
  });
  const owned = descendants(inventory(), child.pid);
  child.send(config);
  return { child, exited, config, owned, state,
    wait(event: any) {
      if (state.has('failed')) return Promise.reject(new Error(state.get('failed').message));
      if (state.has(event)) return Promise.resolve(state.get(event));
      if (state.has('exit')) return Promise.reject(new Error('Probe worker already exited'));
      const waiter = Promise.withResolvers<void>();
      const timer = setTimeout(() => waiter.reject(new Error(`Deadline waiting for ${config.label}/${event}`)), 90_000);
      pending.set(event, waiter);
      return waiter.promise.finally(() => { clearTimeout(timer); pending.delete(event); });
    },
  };
}

export async function sentinel(port: any, onDial: (info?: any) => void = () => {}) {
  let dials = 0;
  const server = createServer((req, res) => { req.resume(); res.writeHead(410).end(); });
  server.on('connection', socket => {
    dials++;
    let clients: ReturnType<typeof inventory> = [];
    try {
      const handles = execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${socket.remotePort}`, '-F', 'p'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const pids = new Set([...handles.matchAll(/^p(\d+)$/gm)].map(match => Number(match[1])));
      clients = inventory().filter((row: any) => pids.has(row.pid));
    } catch {}
    onDial({ port, peerPort: socket.remotePort, clients });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return { get dials() { return dials; }, async close() {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(resolve as (error?: Error) => void));
  } };
}

export async function socketSentinel(path: any, onDial: (info?: any) => void = () => {}) {
  let dials = 0;
  const server = createSocketServer(socket => { dials++; onDial(); socket.destroy(); });
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  return { get dials() { return dials; }, async close() { await new Promise<void>(resolve => server.close(resolve as (error?: Error) => void)); } };
}

export async function qualifyTransport({ output, command, transport = 'stdio' }: any) {
  if (!output || !command || !isAbsolute(output) || !isAbsolute(command)) throw new Error('--output and --agy require absolute paths');
  if (!['http', 'stdio'].includes(transport)) throw new Error('--transport must be http or stdio');
  const parent = realpathSync(dirname(output));
  const inside = relative(checkout, parent);
  if (!inside || (!inside.startsWith('..' + sep) && inside !== '..' && !isAbsolute(inside))) throw new Error('Probe output must be outside the checkout');
  if (process.platform !== 'darwin') throw new Error('This lifecycle qualification requires macOS');
  const version = execFileSync(command, ['--version'], { encoding: 'utf8', env: childEnvironment() }).trim();
  const sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8', env: childEnvironment() }).trim();
  mkdirSync(output);
  mkdirSync(`${output}/workspace`);
  const record = (value: any) => appendFileSync(`${output}/processes.ndjson`, JSON.stringify({ time: new Date().toISOString(), ...value }) + '\n');
  const result: {verdict: string; checks: string[]; error?: string; staleDials?: number[]; [key: string]: unknown} = { verdict: 'INCOMPLETE', transport, sourceHead, build: version, node: process.version, platform: process.platform, model: 'gemini-4-hydrogen', effort: 'low', checks: [] };
  writeFileSync(`${output}/manifest.json`, JSON.stringify(result, null, 2) + '\n');
  const endpoints: any = [], sentinels: any = [], workers: any = [];
  const receiptPath = `${output}/mcp.ndjson`;
  const snapshot = (worker: any, phase: any) => {
    const rows = survivors(worker.owned);
    record({ generation: worker.config.label, phase, rows, handles: connections(rows) });
    return rows;
  };
  const observeExit = async (worker: any) => {
    const start = performance.now();
    let remaining!: ReturnType<typeof inventory>;
    for (const ms of [0, 1000, 5000, 10000]) {
      await delay(Math.max(0, ms - (performance.now() - start)));
      remaining = snapshot(worker, `${ms / 1000}s`);
    }
    assert.equal(remaining.length, 0, 'Old owned workers survived the teardown grace');
  };
  const start = async (label: any, sessionIds?: any, oldToken?: any) => {
    const server: any = await (transport === 'http' ? startHttpRecorder : startSocketRecorder)({ receiptPath, generation: label });
    endpoints.push(server);
    if (transport === 'http') {
      assert.equal((await fetch(server.url, { method: 'POST', body: '{}' })).status, 401);
      if (oldToken) assert.equal((await fetch(server.url, { method: 'POST', headers: { Authorization: `Bearer ${oldToken}` }, body: '{}' })).status, 401);
    } else {
      assert.equal(statSync(server.directory).mode & 0o777, 0o700);
      assert.equal(statSync(server.socketPath).mode & 0o777, 0o600);
    }
    const worker = launchWorker({ command, output, workspace: `${output}/workspace`, label, sessionIds,
      descriptor: transport === 'http'
        ? { type: 'http', name: 'discord-probe', url: server.url, headers: [{ name: 'Authorization', value: `Bearer ${server.token}` }] }
        : { name: 'discord-probe', command: process.execPath, args: [forwarderPath, server.socketPath], env: [] },
    });
    workers.push(worker);
    const ready = await worker.wait('ready');
    worker.owned = descendants(inventory(), worker.child.pid);
    assert.ok(worker.owned.some((row: any) => row.pid === ready.agentPid), 'ACP parent not in owned process tree');
    assert.ok(worker.owned.filter((row: any) => row.ppid === ready.agentPid).length >= 2, 'Expected two per-session workers');
    record({ generation: label, phase: 'ready', rows: worker.owned, handles: connections(worker.owned), sessionIds: ready.sessionIds });
    return { worker, server, sessionIds: ready.sessionIds };
  };
  const retireEndpoint = async (server: any, generation: any) => {
    await server.close();
    const reportDial = (info: any) => record({ generation, phase: 'stale_dial', ...info });
    const old = transport === 'http'
      ? await sentinel(Number(new URL(server.url).port), reportDial)
      : await socketSentinel(server.socketPath, reportDial);
    sentinels.push(old);
  };
  try {
    const a = await start('A');
    await a.worker.wait('complete');
    a.worker.owned = descendants(inventory(), a.worker.child.pid);
    a.worker.child.send({ command: 'stop' });
    await observeExit(a.worker);
    const [codeA] = await a.worker.exited;
    assert.equal(codeA, 0);
    const wireA = readFileSync(`${output}/wire-A.ndjson`, 'utf8');
    assert.ok(!wireA.includes('termination_required'), 'Orderly stop required a forced signal');
    result.checks.push('two-session orderly shutdown');
    await retireEndpoint(a.server, 'A');

    const b = await start('B', a.sessionIds, a.server.token);
    const held = await Promise.any([...b.server.recorders].map(async recorder => {
      await recorder.waitUntilHeld('HOLD_B', { timeoutMs: 60_000 });
      return recorder;
    }));
    b.worker.owned = descendants(inventory(), b.worker.child.pid);
    record({ generation: 'B', phase: 'before_sigkill', rows: b.worker.owned, handles: connections(b.worker.owned) });
    const killedAt = performance.now();
    b.worker.child.kill('SIGKILL');
    const teardown = observeExit(b.worker).then(() => null, error => error);
    await retireEndpoint(b.server, 'B');
    const restartRequestedMs = performance.now() - killedAt;
    const c = await start('C', a.sessionIds, b.server.token);
    await c.worker.wait('complete');
    const teardownError = await teardown;
    if (teardownError) throw teardownError;
    held.cancel('HOLD_B');
    c.worker.owned = descendants(inventory(), c.worker.child.pid);
    c.worker.child.send({ command: 'stop' });
    await observeExit(c.worker);
    const [codeC] = await c.worker.exited;
    assert.equal(codeC, 0);
    assert.ok(!readFileSync(`${output}/wire-C.ndjson`, 'utf8').includes('termination_required'));
    result.checks.push('two-session SIGKILL and immediate restart', 'same session IDs through A → B → C',
      transport === 'http' ? 'missing authorization and outdated credentials rejected' : 'private IPC directory 0700 and socket 0600');
    const rows = readFileSync(receiptPath, 'utf8').trim().split('\n').map(JSON.parse as (text: string) => any);
    Object.assign(result, { sessionIds: a.sessionIds, restartRequestedMs, staleDials: sentinels.map((old: any) => old.dials), receipts: rows });
    assert.deepEqual(rows.filter(r => r.kind === 'effect').map(r => [r.key, r.generation]), [['MARK_A', 'A'], ['MARK_B', 'B'], ['MARK_C', 'C']]);
    assert.equal(rows.filter(r => r.kind === 'request' && r.key === 'HOLD_B').length, 1);
    assert.ok(sentinels.every((old: any) => old.dials === 0), 'A stale MCP endpoint was dialled');
    result.checks.push('no connections to retired MCP endpoints', 'one mark per generation, no interrupted hold effect');
    result.verdict = 'PASS';
  } catch (error: any) {
    Object.assign(result, { verdict: 'FAIL', error: error.message });
    throw error;
  } finally {
    for (const worker of workers) {
      const current = inventory();
      const root = worker.owned.find((row: any) => row.pid === worker.child.pid);
      if (root && survivors([root], current).length) worker.owned.push(...descendants(current, root.pid));
      const remaining = survivors(worker.owned, current);
      if (remaining.length) {
        record({ generation: worker.config.label, phase: 'operator_cleanup_required', rows: remaining });
        result.verdict = 'FAIL';
        result.error ??= 'Operator cleanup was required';
        for (const row of remaining) if (survivors([row]).length) { try { process.kill(row.pid, 'SIGTERM'); } catch {} }
        await delay(1000);
        for (const row of survivors(remaining)) { try { process.kill(row.pid, 'SIGKILL'); } catch {} }
      }
    }
    for (const server of endpoints) await server.close().catch(() => {});
    for (const old of sentinels) await old.close();
    for (const server of endpoints) if (server.cleanup) await server.cleanup();
    result.staleDials = sentinels.map((old: any) => old.dials);
    writeFileSync(`${output}/results.json`, JSON.stringify(sanitizeEvent(result), null, 2) + '\n');
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { output: { type: 'string' }, agy: { type: 'string' }, transport: { type: 'string', default: 'stdio' } } });
    const result = await qualifyTransport({ output: values.output, command: values.agy, transport: values.transport });
    console.log(JSON.stringify({ verdict: result.verdict, checks: result.checks, output: values.output }, null, 2));
    if (result.verdict !== 'PASS') process.exitCode = 1;
  } catch (error: any) {
    console.error(sanitizeEvent(error.message));
    process.exitCode = 1;
  }
}
