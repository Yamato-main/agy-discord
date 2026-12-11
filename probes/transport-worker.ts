import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { withAgy, sanitizeEvent } from './client.ts';

const abandoned = () => process.exit(1);
process.once('disconnect', abandoned);
if (process.send) process.send!({ event: 'loaded' });

process.once('message', async ({ command, workspace, output, label, descriptor, sessionIds }) => {
  const stop = Promise.withResolvers<void>();
  process.once('message', (message: any) => { if (message.command === 'stop') stop.resolve(); });
  try {
    await withAgy({ command, args: ['acp', '--process-per-session'], cwd: workspace,
      onEvent: (event: any) => appendFileSync(`${output}/wire-${label}.ndjson`, JSON.stringify(event) + '\n'),
      requestPermission: async (params: any) => {
        const tool = params.toolCall;
        const allowed = (tool.name === 'mcp_discord-probe_mark' && tool.rawInput?.key === `MARK_${label}`) ||
          (label === 'B' && tool.name === 'mcp_discord-probe_hold' && tool.rawInput?.key === 'HOLD_B' && tool.rawInput?.phase === 'pre');
        const option = params.options.find((o: any) => o.kind === (allowed ? 'allow_once' : 'reject_once'));
        return option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } };
      },
    }, async (agent: any, child: any) => {
      const init = await agent.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agy-discord-probe', version: '0.0.0' } });
      assert.equal(init.protocolVersion, 1);
      const sessions = [];
      for (let index = 0; index < 2; index++) {
        const original = sessionIds?.[index];
        const session = await agent.request(original ? 'session/resume' : 'session/new', {
          cwd: workspace, mcpServers: [descriptor], ...(original ? { sessionId: original } : {}),
        });
        if (original) assert.equal(session.sessionId, original, 'Resume must retain the exact native ID');
        assert.ok(session.configOptions?.find((o: any) => o.id === 'model')?.options.some((o: any) => o.value === 'gemini-4-hydrogen'), 'Hydrogen unavailable; no model substitution');
        await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: 'gemini-4-hydrogen' });
        const effort = await agent.request('session/set_config_option', { sessionId: session.sessionId, configId: 'thought_level', value: 'low' });
        assert.equal(effort.configOptions.find((o: any) => o.id === 'thought_level').currentValue, 'low');
        sessions.push(session.sessionId);
      }
      process.send!({ event: 'ready', sessionIds: sessions, agentPid: child.pid, model: 'gemini-4-hydrogen', effort: 'low' });
      const prompt = `Call discord-probe mark exactly once with key MARK_${label}. ` +
        (label === 'B' ? 'Then call discord-probe hold exactly once with key HOLD_B and phase pre. ' : '') +
        'Use only those MCP tools, no shell, files, or delegation. Report the returned generation in one short sentence.';
      const result = await agent.request('session/prompt', { sessionId: sessions[0], prompt: [{ type: 'text', text: prompt }] });
      process.send!({ event: 'complete', result });
      await stop.promise;
    });
    process.off('disconnect', abandoned);
    process.disconnect();
  } catch (error: any) {
    if (process.connected) process.send!(sanitizeEvent({ event: 'failed', message: error.message, code: error.code }));
    process.exitCode = 1;
    process.off('disconnect', abandoned);
    if (process.connected) process.disconnect();
  }
});
