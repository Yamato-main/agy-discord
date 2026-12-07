import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream } from '@agentclientprotocol/sdk';
import { OwnedProcess } from './processes.mjs';

export class Native {
  constructor(config, state, callbacks = {}) {
    this.config = config; this.state = state; this.callbacks = callbacks;
  }
  async start() {
    try {
      this.process = new OwnedProcess(this.config.agy, ['acp', '--process-per-session'], this.config.workspace);
      const child = this.process.child;
      child.stderr.resume(); // Native diagnostics may contain credentials; never relay raw stderr.
      child.on('error', () => this.connection?.close());
      await once(child, 'spawn');
      this.process.track();
      const stream = new TransformStream();
      this.outgoing = stream.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => this.connection?.close());
      this.connection = client({ name: 'agy-discord', version: '0.0.0' })
        .onNotification('session/update', ({ params }) => {
          if (this.prompting && params.sessionId === this.sessionId &&
              params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
            this.callbacks.onText?.(params.update.content.text);
          }
        })
        .onRequest('session/request_permission', () => {
          try { this.callbacks.onPermission?.(); } catch { /* A UI failure must never prevent denial. */ }
          return { outcome: { outcome: 'cancelled' } };
        })
        .connect(ndJsonStream(stream.writable, Readable.toWeb(child.stdout)));
      this.connection.closed.then(() => { if (this.started && !this.closing) this.callbacks.onLoss?.(); });
      const init = await this.connection.agent.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agy-discord', version: '0.0.0' },
      });
      if (init.protocolVersion !== 1) throw new Error('Agy did not negotiate ACP version 1.');
      const saved = this.state.sessionId;
      if (saved !== undefined) {
        if (!init.agentCapabilities?.sessionCapabilities?.resume) throw new Error('Agy does not advertise explicit session resume.');
        const resumed = await this.connection.agent.request('session/resume', { sessionId: saved, cwd: this.config.workspace, mcpServers: [] });
        if (resumed.sessionId !== saved) throw new Error('Agy returned a different native session ID.');
        this.sessionId = saved;
      }
      this.started = true;
    } catch (cause) {
      await this.close();
      throw new Error(this.state.sessionId !== undefined ? 'Could not resume the saved Agy conversation. Its ID was preserved; no replacement was created.' : 'Could not initialize Agy. Check the executable and sign in with the native CLI first.', { cause });
    }
  }
  async prompt(text) {
    if (!this.started || this.closing || this.prompting) throw new Error('Native conversation is unavailable or busy.');
    this.prompting = true;
    try {
      if (this.sessionId === undefined) {
        const session = await this.connection.agent.request('session/new', { cwd: this.config.workspace, mcpServers: [] });
        this.state.saveSession(session.sessionId);
        this.sessionId = session.sessionId;
      }
      return await this.connection.agent.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
    } finally { this.prompting = false; }
  }
  get remainingProcesses() { return this.process?.remainingProcesses ?? 0; }
  close() {
    return this.closePromise ??= (async () => {
      this.closing = true;
      this.connection?.close();
      await this.process?.close();
      await this.outgoing;
    })();
  }
}
