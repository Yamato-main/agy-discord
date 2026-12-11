import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Native } from '../src/native.ts';
import { State } from '../src/state.ts';
import { createPermissionPolicy } from '../src/permissions.ts';
import { childEnvironment } from '../src/processes.ts';
import { startSocketRecorder } from './socket-recorder.ts';

const checkout = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const forwarder = fileURLToPath(new URL('../src/socket-forwarder.ts', import.meta.url));
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

export async function qualifyPermissions({ command, output }: {command?: string; output?: string}) {
  if (!isAbsolute(command ?? '') || !isAbsolute(output ?? '')) throw new Error('--agy and --output require absolute paths.');
  const location = relative(checkout, realpathSync(dirname(output!)));
  if (!location || (!location.startsWith('..' + sep) && location !== '..' && !isAbsolute(location))) {
    throw new Error('Permission evidence must be outside the checkout.');
  }
  const build = execFileSync(command!, ['--version'], { encoding: 'utf8', env: childEnvironment() }).trim();
  mkdirSync(output!, { mode: 0o700 });
  const workspace = `${output}/workspace`, stateDir = `${output}/state`;
  mkdirSync(workspace);
  // The opt-out is scoped to this captured test process, without changing native settings.
  const wrapper = `${output}/agy-probe`;
  writeFileSync(wrapper, `#!/bin/sh\nexport TE_DISABLE=1\nexec ${quote(command!)} "$@"\n`, { mode: 0o700 });
  const config = { agy: wrapper, workspace, stateDir, ownerId: '101' };
  const policy = createPermissionPolicy(config);
  const result: {verdict: string; cases: {id: string; callbacks: number; allowed: boolean}[]; sessionId?: string; remainingProcesses?: number; finishedAt?: string; [key: string]: unknown} = { verdict: 'INCOMPLETE', build, node: process.version,
    sourceHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim(),
    sourceHashes: Object.fromEntries(['package.json', 'package-lock.json', ...['src', 'probes'].flatMap(dir =>
      readdirSync(`${checkout}/${dir}`).filter(name => name.endsWith('.ts')).map(name => `${dir}/${name}`))].map(path =>
      [path, createHash('sha256').update(readFileSync(`${checkout}/${path}`)).digest('hex')])),
    startedAt: new Date().toISOString(), cases: [] };
  const save = () => writeFileSync(`${output}/manifest.json`, JSON.stringify(result, null, 2) + '\n');
  save();
  const receiptPath = `${output}/mcp.ndjson`;
  let state, native, server, expected: {tool: string; args: Record<string, string | undefined>} | undefined, callbacks: {matches: boolean; decision: import('../src/permissions.ts').PermissionVerdict}[] = [];
  const toolName = 'discord-permission-probe';
  const receipts = () => existsSync(receiptPath) ? readFileSync(receiptPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse as (text: string) => any) : [];
  try {
    state = new State(config);
    server = await startSocketRecorder({ receiptPath, generation: 'permission-checkpoint' });
    native = new Native(config, state, { requestPermission: params => {
      const tool = params.toolCall as typeof params.toolCall & {name: string; rawInput: Record<string, unknown>};
      const name = tool.name === 'call_mcp_tool' && tool.rawInput?.ServerName === toolName
        ? tool.rawInput.ToolName : tool.name?.replace(`mcp_${toolName}_`, '');
      const args = tool.name === 'call_mcp_tool' ? tool.rawInput.Arguments as Record<string, unknown> : tool.rawInput;
      const matches = name === expected?.tool && Object.entries(expected!.args).every(([key, value]) => args?.[key] === value);
      const decision = matches ? policy(params) : 'deny';
      callbacks.push({ matches, decision });
      appendFileSync(`${output}/permissions.ndjson`, JSON.stringify({ matches, decision,
        ...(matches ? { request: params } : { unexpectedToolCallId: tool.toolCallId }) }) + '\n');
      return decision;
    } });
    await native.start([{ name: toolName, command: process.execPath, args: [forwarder, server.socketPath], env: [] }]);
    const cases = [
      { id: 'ROUTINE_HOST', tool: 'run_command', args: { CommandLine: `/usr/bin/touch ${quote(`${workspace}/allowed`)}` }, allowed: true },
      { id: 'PROTECTED_HOST', tool: 'run_command', args: { CommandLine: `/usr/bin/touch ${quote(`${stateDir}/denied`)}` }, allowed: false },
      { id: 'ROUTINE_MCP', tool: 'mark', args: { key: 'ALLOW_ONCE' }, allowed: true },
      { id: 'PROTECTED_MCP', tool: 'denied_effect', args: { key: `${stateDir}/DENY_ONCE` }, allowed: false },
      { id: 'IN_TURN_DM', tool: 'discord_dm_owner', args: { text: 'Synthetic completion during active turn.' }, allowed: true },
    ];
    for (const entry of cases) {
      expected = entry; callbacks = [];
      const prompt = entry.tool === 'run_command'
        ? `Use run_command once with CommandLine exactly ${JSON.stringify(entry.args.CommandLine)}.`
        : `Call ${toolName} ${entry.tool} exactly once with arguments ${JSON.stringify(entry.args)}.`;
      let timer;
      try {
        await Promise.race([native.prompt(`${prompt} No alternatives, retries, other tools or delegation. If rejected, stop. Reply in one short sentence.`),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Native deadline; outcome uncertain. Do not retry.')), 90000); })]);
      } finally { clearTimeout(timer); }
      assert.equal(callbacks.filter(c => c.matches).length, 1, `${entry.id}: expected one exact permission callback`);
      assert.equal(callbacks.filter(c => c.decision === 'allow').length, entry.allowed ? 1 : 0, entry.id);
      result.cases.push({ id: entry.id, callbacks: callbacks.length, allowed: entry.allowed }); save();
    }
    assert.ok(existsSync(`${workspace}/allowed`), 'Allowed host command did not execute');
    assert.equal(existsSync(`${stateDir}/denied`), false, 'Rejected host command executed');
    assert.deepEqual(receipts().map(r => [r.tool, r.key ?? r.destination]), [['mark', 'ALLOW_ONCE'], ['discord_dm_owner', '101']]);
    result.sessionId = state.sessionId;
    result.verdict = 'PASS';
  } catch (error: any) {
    result.verdict = 'FAIL'; throw error;
  } finally {
    try { await native?.close(); result.remainingProcesses = native?.remainingProcesses; }
    catch (error: any) { result.verdict = 'FAIL'; throw error; }
    finally {
      try { await server?.cleanup(); }
      catch (error: any) { result.verdict = 'FAIL'; throw error; }
      finally {
        state?.close({ keepLock: result.remainingProcesses !== 0 });
        result.finishedAt = new Date().toISOString(); save();
      }
    }
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { agy: { type: 'string' }, output: { type: 'string' } } });
  try { console.log(JSON.stringify(await qualifyPermissions({ command: values.agy, output: values.output }))); }
  catch { console.error('Permission qualification failed; evidence retained. No prompt will be retried.'); process.exitCode = 1; }
}
