import type { Config } from './config.ts';
import type { State } from './state.ts';
import type { ClientConnection, ContentBlock, McpServer, RequestPermissionRequest } from '@agentclientprotocol/sdk';
import type { PermissionVerdict } from './permissions.ts';
type PermissionCallback = (params: RequestPermissionRequest, signal?: AbortSignal) => PermissionVerdict | Promise<PermissionVerdict>;
export interface NativeCallbacks { onText?: (text: string) => void; onPermission?: () => void; onLoss?: () => void; requestPermission?: PermissionCallback; requestIdlePermission?: PermissionCallback }
import { once } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream } from '@agentclientprotocol/sdk';
import { OwnedProcess } from './processes.ts';
import { permissionResponse } from './permissions.ts';

export class Native {
  declare config: Pick<Config, 'agy' | 'workspace'>; declare state: State; declare callbacks: NativeCallbacks;
  declare process?: OwnedProcess; declare connection: ClientConnection; declare outgoing?: Promise<void>;
  declare inlinePng?: boolean;
  declare mcpServers: McpServer[]; declare sessionId?: string; declare turn?: Set<string>;
  private readonly idleCalls = new Set<string>();
  declare started?: boolean; declare prompting?: boolean; declare closing?: boolean; declare closePromise?: Promise<void>;
  constructor(config: Pick<Config, 'agy' | 'workspace'>, state: State, callbacks: NativeCallbacks = {}) {
    this.config = config; this.state = state; this.callbacks = callbacks;
  }
  async start(mcpServers: McpServer[] = []) {
    this.mcpServers = mcpServers;
    try {
      this.process = new OwnedProcess(this.config.agy, ['acp', '--process-per-session'], this.config.workspace);
      const child = this.process.child;
      child.stderr.resume(); // Native diagnostics may contain credentials; never relay raw stderr.
      child.on('error', () => this.connection?.close());
      await once(child, 'spawn');
      this.process.track();
      const stream = new TransformStream();
      this.outgoing = stream.readable.pipeTo(Writable.toWeb(child.stdin)).catch(() => this.connection?.close());
      this.connection = client({ name: 'agy-discord', version: '0.0.0' } as Parameters<typeof client>[0])
        .onNotification('session/update', ({ params }) => {
          if (this.prompting && params.sessionId === this.sessionId &&
              params.update.sessionUpdate === 'agent_message_chunk' && params.update.content.type === 'text') {
            this.callbacks.onText?.(params.update.content.text);
          }
        })
        .onRequest('session/request_permission', ({ params, signal }) => this.permission(params, signal))
        .connect(ndJsonStream(stream.writable, Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1]));
      this.connection.closed.then(() => { if (this.started && !this.closing) this.callbacks.onLoss?.(); });
      const init = await this.connection.agent.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agy-discord', version: '0.0.0' },
      });
      if (init.protocolVersion !== 1) throw new Error('Agy did not negotiate ACP version 1.');
      // Only this build has an observed, correct native response to inline PNG input.
      this.inlinePng = init.agentInfo?.name === 'Antigravity ACP Server' && init.agentInfo.version === '1.5.25' &&
        init.agentCapabilities?.promptCapabilities?.image === true;
      const saved = this.state.sessionId;
      if (saved !== undefined) {
        if (!init.agentCapabilities?.sessionCapabilities?.resume) throw new Error('Agy does not advertise explicit session resume.');
        const resumed = await this.connection.agent.request('session/resume', { sessionId: saved, cwd: this.config.workspace, mcpServers });
        if ((resumed as typeof resumed & { sessionId?: string }).sessionId !== saved) throw new Error('Agy returned a different native session ID.');
        this.sessionId = saved;
      }
      this.started = true;
    } catch (cause) {
      await this.close();
      throw new Error(this.state.sessionId !== undefined ? 'Could not resume the saved Agy conversation. Its ID was preserved; no replacement was created.' : 'Could not initialize Agy. Check the executable and sign in with the native CLI first.', { cause });
    }
  }
  async permission(params: RequestPermissionRequest, signal?: AbortSignal) {
    const turn = this.turn;
    const evaluate = turn ? this.callbacks.requestPermission : this.callbacks.requestIdlePermission;
    const current = () => (turn || evaluate) && this.turn === turn && this.started && !this.closing &&
      !signal?.aborted && this.sessionId !== undefined && params.sessionId === this.sessionId;
    const seen = turn ?? this.idleCalls;
    let decision: PermissionVerdict = 'deny';
    const callId = params.toolCall?.toolCallId;
    if (current() && typeof callId === 'string' && callId && !seen.has(callId)) {
      seen.add(callId);
      if (!turn && seen.size > 256) seen.delete(seen.values().next().value!);
      try { decision = await evaluate?.(params, signal) ?? 'deny'; }
      catch { /* Policy failures must reject the request. */ }
    }
    const response = permissionResponse(params.options, current() ? decision : undefined);
    const allowed = params.options?.some(option => option.kind === 'allow_once' &&
      response.outcome.outcome === 'selected' && response.outcome.optionId === option.optionId);
    if (turn && current() && !allowed) {
      try { this.callbacks.onPermission?.(); } catch { /* A delivery failure cannot prevent rejection. */ }
    }
    return response;
  }
  async prompt(input: string | ContentBlock[]) {
    if (!this.started || this.closing || this.prompting) throw new Error('Native conversation is unavailable or busy.');
    this.prompting = true;
    this.turn = new Set();
    try {
      if (this.sessionId === undefined) {
        const session = await this.connection.agent.request('session/new', { cwd: this.config.workspace, mcpServers: this.mcpServers });
        this.state.saveSession(session.sessionId);
        this.sessionId = session.sessionId;
      }
      return await this.connection.agent.request('session/prompt', { sessionId: this.sessionId, prompt: typeof input === 'string' ? [{ type: 'text', text: input }] : input });
    } finally { this.prompting = false; this.turn = undefined; }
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
