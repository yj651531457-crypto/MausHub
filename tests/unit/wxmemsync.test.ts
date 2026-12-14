import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WxMemSyncClient } from '@maushub/wxmemsync';

describe('WxMemSyncClient CSRF & POST protocol', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('fetches CSRF token, calls POST /api/sync & /api/search, and retries once on 403 token rotation', async () => {
    let currentToken = 'tok-initial-1';
    let lastSearchBody: Record<string, unknown> | null = null;
    let syncCalls = 0;

    const srv = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<script>const TOKEN = "${currentToken}";</script>`);
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const provided = req.headers['x-csrf-token'];
        if (provided !== currentToken) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid CSRF token' }));
          return;
        }
        const bodyRaw = Buffer.concat(chunks).toString('utf8');
        const body = bodyRaw ? (JSON.parse(bodyRaw) as Record<string, unknown>) : {};
        if (req.method === 'POST' && req.url === '/api/sync') {
          syncCalls += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.method === 'POST' && req.url === '/api/search') {
          lastSearchBody = body;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: [{ text: '命中测试' }] }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    servers.push(srv);
    const addr = srv.address() as { port: number };
    const client = new WxMemSyncClient(`http://127.0.0.1:${addr.port}`);

    // 1. triggerSync fetches CSRF token and succeeds
    const syncRes = (await client.triggerSync()) as { ok: boolean };
    expect(syncRes.ok).toBe(true);
    expect(syncCalls).toBe(1);

    // 2. search uses POST /api/search with JSON body
    const searchRes = (await client.search('测试')) as { results: Array<{ text: string }> };
    expect(lastSearchBody).toEqual({ query: '测试', tier: 'all', limit: 20 });
    expect(searchRes.results[0]?.text).toBe('命中测试');

    // 3. Token rotates -> 403 triggers auto-refresh & retry
    currentToken = 'tok-rotated-2';
    const retryRes = (await client.triggerSync()) as { ok: boolean };
    expect(retryRes.ok).toBe(true);
    expect(syncCalls).toBe(2);
  });
});
