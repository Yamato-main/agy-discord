import { closeSync, fsyncSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const SYNTHETIC_OWNER_ID = '101';
const KEY_SCHEMA = z.string().min(1).max(256);
const TEXT_SCHEMA = z.string().min(1).max(2000);

function toolJsonResult(payload: any, isError = false): import('@modelcontextprotocol/sdk/types.js').CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Create a synthetic MCP probe recorder server bound to an explicit receipt file
 * and generation label. Never touches Discord, network, or any other file.
 */
export function createRecorder({ receiptPath, generation }: {receiptPath?: string; generation?: string} = {}) {
  if (typeof receiptPath !== 'string' || receiptPath.length === 0) {
    throw new TypeError('receiptPath must be a non-empty string');
  }
  if (typeof generation !== 'string' || generation.length === 0) {
    throw new TypeError('generation must be a non-empty string');
  }

  let seq = 0;
  let closed = false;
  let parentEnsured = false;
  const heldByKey = new Map<string, Set<{finish(outcome: string): void}>>();
  const waitersByKey = new Map<string, Set<{reject(error: Error): void; resolve(): void}>>();

  function appendReceipt(kind: any, tool: any, fields: any) {
    if (!parentEnsured) {
      mkdirSync(path.dirname(receiptPath!), { recursive: true });
      parentEnsured = true;
    }
    const receipt = {
      seq: ++seq,
      ts: new Date().toISOString(),
      kind,
      tool,
      generation,
      ...fields,
    };
    const fd = openSync(receiptPath!, 'a');
    try {
      writeSync(fd, `${JSON.stringify(receipt)}\n`, null, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return receipt;
  }

  function resolveHeld(key: any, outcome: any) {
    const targets =
      key === undefined
        ? Array.from(heldByKey.values()).flatMap((set) => Array.from(set))
        : Array.from(heldByKey.get(key) ?? []);

    for (const entry of targets) {
      entry.finish(outcome);
    }
    return targets.length;
  }

  function rejectAllWaiters(error: any) {
    for (const waiters of waitersByKey.values()) {
      for (const waiter of Array.from(waiters)) {
        waiter.reject(error);
      }
    }
    waitersByKey.clear();
  }

  function notifyWaiters(key: any) {
    const waiters = waitersByKey.get(key);
    if (!waiters || waiters.size === 0) {
      return;
    }
    waitersByKey.delete(key);
    for (const waiter of waiters) {
      waiter.resolve();
    }
  }

  function waitForBarrier(key: any, signal: any) {
    if (closed || signal?.aborted) {
      return Promise.resolve('cancelled');
    }

    return new Promise((resolve) => {
      let settled = false;
      let set = heldByKey.get(key);
      if (!set) {
        set = new Set();
        heldByKey.set(key, set);
      }

      const entry = {
        finish(outcome: any) {
          if (settled) {
            return;
          }
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          const current = heldByKey.get(key);
          if (current) {
            current.delete(entry);
            if (current.size === 0) {
              heldByKey.delete(key);
            }
          }
          resolve(outcome);
        },
      };

      const onAbort = () => entry.finish('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });

      set.add(entry);
      notifyWaiters(key);
    });
  }

  const server = new McpServer(
    { name: 'agy-discord-probe-recorder', version: '1.0.0' },
    { capabilities: { tools: {} }, maxToolInputElements: 32 }
  ) as McpServer & {waitUntilHeld(key: string, options?: {timeoutMs?: number}): Promise<void>; release(key: string): number; cancel(key: string): number};

  server.registerTool(
    'mark',
    {
      description: 'Append a synthetic effect receipt for key and return generation.',
      inputSchema: z.strictObject({ key: KEY_SCHEMA }),
    },
    async ({ key }) => {
      const receipt = appendReceipt('effect', 'mark', { key });
      return toolJsonResult({
        ok: true,
        tool: 'mark',
        key,
        generation,
        seq: receipt.seq,
      });
    }
  );

  server.registerTool(
    'hold',
    {
      description: 'Hold execution at a pre-effect or post-effect barrier for local tests.',
      inputSchema: z.strictObject({
        key: KEY_SCHEMA,
        phase: z.enum(['pre', 'post']),
      }),
    },
    async ({ key, phase }, extra) => {
      appendReceipt('request', 'hold', { key, phase });
      let effect;
      if (phase === 'post') {
        effect = appendReceipt('effect', 'hold', { key, phase });
      }

      const outcome = await waitForBarrier(key, extra.signal);
      if (outcome !== 'released') {
        return toolJsonResult(
          { ok: false, tool: 'hold', key, phase, status: 'cancelled', generation },
          true
        );
      }

      if (phase === 'pre') {
        effect = appendReceipt('effect', 'hold', { key, phase });
      }

      return toolJsonResult({
        ok: true,
        tool: 'hold',
        key,
        phase,
        status: 'released',
        generation,
        seq: effect.seq,
      });
    }
  );

  server.registerTool(
    'discord_dm_owner',
    {
      description: 'Record a synthetic DM to the fixed synthetic owner destination 101.',
      inputSchema: z.strictObject({ text: TEXT_SCHEMA }),
    },
    async ({ text }) => {
      const receipt = appendReceipt('effect', 'discord_dm_owner', {
        destination: SYNTHETIC_OWNER_ID,
        text,
      });
      return toolJsonResult({
        ok: true,
        tool: 'discord_dm_owner',
        destination: SYNTHETIC_OWNER_ID,
        text,
        generation,
        seq: receipt.seq,
      });
    }
  );

  server.registerTool(
    'denied_effect',
    {
      description: 'Synthetic effect tool used to test permission denials.',
      inputSchema: z.strictObject({ key: KEY_SCHEMA }),
    },
    async ({ key }) => {
      const receipt = appendReceipt('effect', 'denied_effect', { key });
      return toolJsonResult({
        ok: true,
        tool: 'denied_effect',
        key,
        generation,
        seq: receipt.seq,
      });
    }
  );

  server.waitUntilHeld = (key: any, { timeoutMs = 5000 } = {}) => {
    if (typeof key !== 'string' || key.length === 0) {
      return Promise.reject(new TypeError('key must be a non-empty string'));
    }
    if ((heldByKey.get(key)?.size ?? 0) > 0) {
      return Promise.resolve();
    }
    if (closed) {
      return Promise.reject(new Error('Recorder is closed'));
    }

    return new Promise<void>((resolve, reject) => {
      let waiters = waitersByKey.get(key);
      if (!waiters) {
        waiters = new Set();
        waitersByKey.set(key, waiters);
      }

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        const current = waitersByKey.get(key);
        if (current) {
          current.delete(waiter);
          if (current.size === 0) {
            waitersByKey.delete(key);
          }
        }
      };

      const waiter = {
        resolve() {
          cleanup();
          resolve();
        },
        reject(err: any) {
          cleanup();
          reject(err);
        },
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              waiter.reject(new Error(`Timed out waiting for hold "${key}"`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();

      waiters.add(waiter);
    });
  };

  server.release = (key: any) => resolveHeld(key, 'released');
  server.cancel = (key: any) => resolveHeld(key, 'cancelled');

  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    rejectAllWaiters(new Error('Recorder transport closed before hold was reached'));
    resolveHeld(undefined, 'cancelled');
    previousOnClose?.();
  };

  const originalClose = server.close.bind(server);
  server.close = async () => {
    closed = true;
    rejectAllWaiters(new Error('Recorder closed before hold was reached'));
    resolveHeld(undefined, 'cancelled');
    await originalClose();
  };

  return server;
}

function parseCliArgs(argv: any) {
  let receiptPath;
  let generation;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--receipts' || arg.startsWith('--receipts=')) {
      const value = arg === '--receipts' ? argv[++i] : arg.slice('--receipts='.length);
      if (!value) {
        throw new Error('--receipts requires a non-empty absolute path');
      }
      receiptPath = value;
    } else if (arg === '--generation' || arg.startsWith('--generation=')) {
      const value = arg === '--generation' ? argv[++i] : arg.slice('--generation='.length);
      if (!value) {
        throw new Error('--generation requires a non-empty label');
      }
      generation = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!receiptPath) {
    throw new Error('Missing required --receipts PATH argument');
  }
  if (!path.isAbsolute(receiptPath)) {
    throw new Error('--receipts PATH must be an explicit absolute path');
  }
  if (!generation) {
    throw new Error('Missing required --generation LABEL argument');
  }

  return { receiptPath, generation };
}

async function runCli(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (error: any) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }

  const recorder = createRecorder(parsed);
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async () => {
    if (closing) {
      return;
    }
    closing = true;
    await recorder.close().catch(() => {});
  };

  process.stdin.once('end', shutdown);
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  await recorder.connect(transport);
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
