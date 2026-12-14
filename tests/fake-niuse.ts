import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

export interface NiuseRequest {
  method: string | undefined;
  path: string | undefined;
  authorization: string | undefined;
  contentType: string | undefined;
  body: Record<string, unknown>;
}

/**
 * Niuse の通知の入口（POST /notify）の偽物。届いたものを requests に残し、status で答える。
 * 本物の https://tegnike.com/muse/notify は呼ばない（マスターの iPhone に通知が飛ぶ）。
 */
export async function startFakeNiuse(status = 200) {
  const requests: NiuseRequest[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      requests.push({
        method: req.method,
        path: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body: JSON.parse(raw || '{}'),
      });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(status === 200 ? '{"item":1,"count":1,"push":true}' : '{"error":"fake"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/notify`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
