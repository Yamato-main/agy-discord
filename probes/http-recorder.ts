import { createServer } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createRecorder } from './recorder.ts';

export async function startHttpRecorder(options: Parameters<typeof createRecorder>[0]) {
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const sessions = new Map();
  const recorders = new Set<ReturnType<typeof createRecorder>>();
  const counts = { total: 0, unauthorized: 0 };
  const server = createServer(async (req, res) => {
    counts.total++;
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      counts.unauthorized++;
      req.resume();
      res.writeHead(401).end();
      return;
    }
    if (req.url !== '/mcp' || req.headers.host !== `127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}` || req.headers.origin) {
      req.resume();
      res.writeHead(403).end();
      return;
    }
    try {
      let body;
      if (req.method === 'POST') {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 65536) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { res.writeHead(400).end(); return; }
      }
      const sessionId = req.headers['mcp-session-id'];
      let transport = sessions.get(sessionId);
      if (!transport && !sessionId && body?.method === 'initialize') {
        const recorder = createRecorder(options);
        recorders.add(recorder);
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          enableJsonResponse: true,
          onsessioninitialized: (id => sessions.set(id, transport)) as (id: string) => void,
        });
        await recorder.connect(transport);
      }
      if (!transport) { res.writeHead(404).end(); return; }
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
      else res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/mcp`, token, counts, recorders,
    async close() {
      await Promise.all([...recorders].map(recorder => recorder.close()));
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
