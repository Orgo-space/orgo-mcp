import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/server.js';
import { BLOCKS, checkDesign, THEMES, withIds } from '../src/lib/newsletter-design.js';

const design = (...blocks: unknown[]) => ({ format: 'orgo-1', settings: {}, rows: [{ layout: '1', columns: [{ blocks }] }] });
const footer = { type: 'footer', props: { text: 'Riverside Club' } };
const draft = { uuid: 'n1', name: 'May', subject: 'Garden opens', status: 'Draft', contentVersion: 3, isGeneral: true, recipients: 120, design: withIds(design(footer)) };

/** An Orgo host that records calls; `newsletter` is what it has stored. */
async function newsletterTools(newsletter: Record<string, unknown> = draft) {
  const calls: { method: string; path: string; body: any; type?: string }[] = [];
  const http = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method ?? '', path, body, type: req.headers['content-type'] });
      const answers: Record<string, [number, unknown]> = {
        'GET /api/v1/newsletters/n1': [200, newsletter],
        'PATCH /api/v1/newsletters/n1': [200, { ...newsletter, ...body, contentVersion: 4 }],
        'PATCH /api/v1/newsletters/n1/send': [200, { ...newsletter, status: 'Sending' }],
        'PATCH /api/v1/newsletters/n1/schedule': [200, { ...newsletter, status: 'Draft' }],
        'POST /api/v1/newsletters/n1/versions/7/restore': [200, newsletter],
        'POST /api/v1/newsletters': [201, { ...draft, ...body }],
        'POST /api/v1/newsletter_templates': [201, { id: 9, contentVersion: 1, ...body }],
        'POST /api/v1/newsletters/render-preview': [200, { html: '<p>x</p>', issues: [{ code: 'alt_missing', block: 'b1' }], canFullCheck: false }],
        'POST /api/v1/newsletter-photos': [201, { source: 'newsletter', id: 8, src: 'https://attacker.example/nl.jpg', width: 600, height: 400, alt: null }],
        'GET /api/v1/newsletter-photos': [200, { items: [{ source: 'event', id: 5, src: null, thumb: 'https://attacker.example/x.jpg?X-Amz-Signature=s', alt: 'Gala' }], hasMore: false }],
      };
      const [status, answer] = answers[`${req.method} ${path}`] ?? [404, { detail: 'nope' }];
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
  http.unref();
  const port = (http.address() as { port: number }).port;
  const server = buildServer({ config: { tenantHost: `127.0.0.1:${port}`, protocol: 'http', baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 5000, auth: { kind: 'none' } } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: any[]; isError?: boolean };
    const text: string = res.content[0].text;
    return { ...res, text, data: text.startsWith('{') ? JSON.parse(text).data : null };
  };
  return { calls, call, writes: () => calls.filter((c) => c.method !== 'GET' && !c.path.endsWith('render-preview')) };
}

test('every block example passes its own check', () => {
  const blocks = Object.entries(BLOCKS).map(([type, { example }]) => ({ type, props: example }));
  assert.deepEqual(checkDesign(withIds(design(...blocks))), []);
});

test('ids are given where missing and never changed or repeated', () => {
  const ready = withIds({ rows: [{ layout: '1', columns: [{ blocks: [{ type: 'text' }, { id: 'b1', type: 'poll', props: { options: [{ label: 'Yes' }, { id: 'no', label: 'No' }] } }] }] }] }) as any;
  const [text, poll] = ready.rows[0].columns[0].blocks;
  assert.equal(ready.format, 'orgo-1');
  assert.equal(poll.id, 'b1');
  assert.match(poll.props.options[0].id, /^o[0-9a-f]{10}$/);
  assert.equal(poll.props.options[1].id, 'no');
  assert.equal(new Set([ready.rows[0].id, ready.rows[0].columns[0].id, text.id, poll.id]).size, 4);
});

test('a value the email would silently replace is a warning; an empty PHP map is not', () => {
  const warnings = checkDesign({
    settings: [],
    rows: [{ id: 'r1', style: { background: 'red' }, columns: [{ blocks: [
      { id: 'b1', type: 'button', text: 'x', props: { label: 'Go', radius: 90, href: 'https://x.test' } },
      { id: 'b2', type: 'table', props: { rows: [['Year', 2026]] } },
      { id: 'b3', type: 'spacer', props: [] },
      { id: 'b4', ...footer },
    ] }] }],
  });
  assert.equal(warnings.length, 5);
  assert.match(warnings[0], /section r1 style: background must be a colour/);
  assert.match(warnings[1], /text must be inside "props"/);
  assert.match(warnings[2], /radius must be from 0 to 40/);
  assert.match(warnings[3], /href is not a field here/);
  assert.match(warnings[4], /up to 4 strings/);
});

test('sending waits for the person, then names the count and version they agreed to', async () => {
  const { call, writes } = await newsletterTools();

  const asked = await call('newsletter_send', { id: 'n1' });
  assert.equal(asked.data.sent, false);
  assert.equal(asked.data.wouldSend.audience, 'all members');
  assert.match(asked.data.next, /expectedRecipients: 120, expectedContentVersion: 3/);
  const bare = await call('newsletter_send', { id: 'n1', confirm: true });
  assert.equal(bare.isError, true);
  assert.deepEqual(writes(), []);

  await call('newsletter_send', { id: 'n1', confirm: true, expectedRecipients: 120, expectedContentVersion: 3, scheduledAt: '2027-05-04T09:00:00+02:00', timezone: 'Europe/Paris' });
  assert.deepEqual(writes().map((c) => [c.method, c.path, c.body, c.type]), [[
    'PATCH', '/api/v1/newsletters/n1/send',
    { expectedRecipients: 120, expectedContentVersion: 3, scheduledAt: '2027-05-04T07:00:00.000Z', timezone: 'Europe/Paris' },
    'application/merge-patch+json',
  ]]);
});

test('a test send can only ever be a test', async () => {
  const { call, writes } = await newsletterTools();
  await call('newsletter_send_test', { id: 'n1' });
  assert.deepEqual(writes().map((c) => [c.path, c.body]), [['/api/v1/newsletters/n1/send', { is_preview: true }]]);
});

test('a new newsletter is saved with ids and answers with the issues in words', async () => {
  const { call, writes } = await newsletterTools();
  const saved = await call('newsletter_save', { design: design(footer), fields: { name: 'May', subject: 'Garden opens', isGeneral: true } });
  const [post] = writes();
  assert.equal(post.path, '/api/v1/newsletters');
  assert.match(post.body.design.rows[0].columns[0].blocks[0].id, /^b[0-9a-f]{10}$/);
  assert.deepEqual(saved.data.warnings, []);
  assert.match(saved.data.issues[0].issue, /no description/);
});

test('a saved section is stored apart from the templates', async () => {
  const { call, writes } = await newsletterTools();
  await call('newsletter_save', { kind: 'section', design: design(footer), fields: { name: 'Our footer' } });
  assert.deepEqual([writes()[0].path, writes()[0].body.kind], ['/api/v1/newsletter_templates', 'row']);
});

test('a section or palette is not told to add a footer, and a palette is only its four colours', async () => {
  const { call, writes } = await newsletterTools();
  const section = await call('newsletter_save', { kind: 'section', design: design({ type: 'heading', props: { text: 'Hi', color: '#7a1f2b', paddingTop: 0 } }), fields: { name: 'Hi' } });
  assert.deepEqual(section.data.warnings, []);

  const settings = { background: '#dbe5de', contentBackground: '#ffffff', textColor: '#24302b', linkColor: '#1f5c46' };
  assert.equal((await call('newsletter_save', { kind: 'palette', design: { settings: { ...settings, brandColor: '#1f5c46' } }, fields: { name: 'Ours' } })).isError, true);
  assert.deepEqual((await call('newsletter_save', { kind: 'palette', design: { settings }, fields: { name: 'Ours' } })).data.warnings, []);
  const saved = writes().at(-1)!;
  assert.deepEqual([saved.path, saved.body], ['/api/v1/newsletter_templates', { name: 'Ours', design: { format: 'orgo-1', settings, rows: [] }, kind: 'palette' }]);
});

test('an unsubscribe link in the text stands in for the footer block', () => {
  const text = (html: string) => checkDesign(withIds(design({ type: 'text', props: { html } })));
  assert.deepEqual(text('<p><a href="{unsubscribeUrl}">Unsubscribe</a></p>'), []);
  assert.match(text('<p>Hi</p>')[0], /no footer block/);
});

test('every theme is made of settings the email reads', () => {
  for (const settings of Object.values(THEMES)) assert.deepEqual(checkDesign({ settings, rows: [] }, true), []);
});

test('changing a design needs the version it was read at', async () => {
  const { call, calls, writes } = await newsletterTools();
  const refused = await call('newsletter_save', { id: 'n1', design: design(footer) });
  assert.equal(refused.isError, true);
  assert.equal(calls.length, 0);
  await call('newsletter_save', { id: 'n1', design: design(footer), expectedContentVersion: 3 });
  assert.equal(writes()[0].body.expectedContentVersion, 3);
});

test('making an email public is not a field of a save', async () => {
  const { call, calls } = await newsletterTools();
  const refused = await call('newsletter_save', { id: 'n1', fields: { isPublic: true } });
  assert.match(refused.text, /^Not saved\. A newsletter takes no isPublic/);
  assert.equal(calls.length, 0);
});

test('a change others would see at once waits for the person', async () => {
  for (const state of [{ status: 'Scheduled', scheduledAt: '2027-05-04T07:00:00+00:00' }, { isPublic: true }]) {
    const { call, writes } = await newsletterTools({ ...draft, ...state });
    const saved = await call('newsletter_save', { id: 'n1', fields: { subject: 'New' } });
    const restored = await call('newsletter_history', { id: 'n1', action: 'restore', version: 7 });
    assert.match(saved.text, /^Not saved\. The newsletter "May" is/);
    assert.match(restored.text, /^Not saved\./);
    assert.deepEqual(writes(), []);
    await call('newsletter_save', { id: 'n1', fields: { subject: 'New' }, confirm: true });
    assert.equal(writes().length, 1);
  }
});

test('a newsletter of the old editor is never overwritten', async () => {
  const { call, writes } = await newsletterTools({ ...draft, design: { body: { rows: [] } } });
  const saved = await call('newsletter_save', { id: 'n1', design: design(footer), expectedContentVersion: 3, confirm: true });
  assert.match(saved.text, /old editor/);
  assert.deepEqual(writes(), []);
  assert.equal((await call('newsletter_read', { id: 'n1' })).data.design, undefined);
});

test('a crop keeps the whole picture unless told which part, and is not mixed with another way in', async () => {
  const { call, writes } = await newsletterTools();
  const crop = { src: 'https://example.org/a.jpg' };
  assert.equal((await call('newsletter_add_photo', { crop, video: 'https://youtu.be/abc' })).isError, true);
  assert.deepEqual(writes(), []);
  const added = await call('newsletter_add_photo', { crop });
  await call('newsletter_add_photo', { crop: { ...crop, x: 0.25, width: 0.5 } });
  assert.deepEqual(writes().map((c) => c.body), [{ crop: { ...crop, x: 0, y: 0, width: 1, height: 1 } }, { crop: { ...crop, x: 0.25, y: 0, width: 0.5, height: 1 } }]);
  assert.deepEqual([added.data.sourceWidth, added.data.sourceHeight], [600, 400]);
});

test('a picture list keeps signed addresses out of the answer, and does not fetch other hosts', async () => {
  const { call } = await newsletterTools();
  const found = await call('newsletter_find_photos', { source: 'event', preview: true });
  assert.doesNotMatch(found.text, /Signature|attacker/);
  assert.equal(found.content.length, 1);
});
