import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRecorder } from './recorder.ts';

export async function startSocketRecorder(options: Parameters<typeof createRecorder>[0]) {
  const directory = mkdtempSync(join(tmpdir(), 'agy-mcp-'));
  chmodSync(directory, 0o700);
  const socketPath = join(directory, 's');
  const sockets = new Set<import('node:net').Socket>(), recorders = new Set<ReturnType<typeof createRecorder>>();
  const server = createServer(socket => {
    sockets.add(socket);
    const recorder = createRecorder(options);
    recorders.add(recorder);
    socket.once('close', () => { sockets.delete(socket); void recorder.close(); });
    void recorder.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy());
  });
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    chmodSync(socketPath, 0o600);
  } catch (error: any) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  let closing;
  const close = () => closing ??= (async () => {
    await Promise.all([...recorders].map(recorder => recorder.close()));
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  })();
  return { socketPath, directory, recorders, close,
    async cleanup() { await close(); rmSync(directory, { recursive: true, force: true }); },
  };
}
