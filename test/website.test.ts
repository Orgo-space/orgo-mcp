import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';

/** An Orgo host that records website calls and answers the shapes the tools read. */
async function websiteTools() {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      calls.push({ method: req.method ?? '', path, body: raw ? JSON.parse(raw) : null });
      const answers: Record<string, [number, unknown]> = {
        '/api/v1/website-screenshot': [200, { page: 'home', device: 'phone', pageHeight: 900, truncated: false, sections: [], images: [{ mimeType: 'image/jpeg', data: 'anBlZw==' }] }],
        '/api/v1/website-page/about': [422, { detail: 'Block 2: unknown type.', trace: [{ file: '/srv/api/src/X.php' }] }],
        '/api/v1/website-publish': [200, { published: [], isActive: false }],
      };
      const [status, body] = answers[path] ?? [404, { detail: 'nope' }];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  http.unref();
  const port = (http.address() as { port: number }).port;
  const server = buildServer({ config: { tenantHost: `127.0.0.1:${port}`, protocol: 'http', baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 5000, auth: { kind: 'none' } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { calls, call: (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<{ content: any[]; isError?: boolean }> };
}

test('publishing waits for the person: nothing is sent until confirm', async () => {
  const { calls, call } = await websiteTools();

  const asked = await call('website_publish', { pages: 'all', goLive: true });
  assert.equal(calls.length, 0);
  assert.match(asked.content[0].text, /^Not published\. This would publish every draft page, .*switch the website on/);

  await call('website_publish', { pages: 'all', goLive: true, confirm: true });
  assert.deepEqual(calls.map((c) => [c.method, c.path, c.body]), [['POST', '/api/v1/website-publish', { pages: 'all', goLive: true }]]);
});

test('a screenshot comes back as images the model can see', async () => {
  const { call } = await websiteTools();

  const shot = await call('website_screenshot', { device: 'phone' });

  assert.deepEqual(shot.content[1], { type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' });
});

test('a refused save reads as the reason, without the debug trace', async () => {
  const { calls, call } = await websiteTools();

  const saved = await call('website_save_page', { slug: 'about', page: { title: 'About', blocks: [{ type: 'nope' }] } });

  assert.deepEqual(calls[0].body, { title: 'About', blocks: [{ type: 'nope' }] });
  assert.equal(saved.isError, true);
  assert.equal(saved.content[0].text, 'The website builder answered 422. Block 2: unknown type.');
});
