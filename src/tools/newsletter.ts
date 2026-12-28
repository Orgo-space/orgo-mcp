/**
 * Orgo's email editor, as tools shaped like the job (see website.ts, whose
 * pattern this follows): read, compose, check, test, and a send that waits for
 * the person.
 *
 * They work on newsletters and templates whose design is `orgo-1`. A design of
 * the old editor (Unlayer) is a different document with exported HTML beside
 * it, so these tools read around it and never write into it.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { OrgoClient, OrgoResponse } from '../lib/client.js';
import type { Workspaces } from '../lib/workspaces.js';
import { BLOCKS, checkDesign, describeBlocks, isOrgoDesign, PALETTE_KEYS, ROW_STYLE, SETTINGS, THEMES, withIds, type Json } from '../lib/newsletter-design.js';
import { ISSUES, NEWSLETTER_GUIDE } from '../lib/newsletter-guide.js';
import { compact, dataText, fetchImage, JSON_ACCEPT, list } from './answers.js';
import { textResult } from './shared.js';
import { inWorkspace, workspaceArg } from './workspace-args.js';

const BLOCK_TYPES = Object.keys(BLOCKS) as [string, ...string[]];

/** What a save may set besides the design. isPublic is left out: it puts the email on the web. */
const NEWSLETTER_FIELDS = [
  'name', 'subject', 'senderName', 'fromEmail', 'replyTo',
  'isGeneral', 'isContacts', 'sendToEverybody', 'unit', 'event', 'userList',
  'localCenter', 'includeSubCenters', 'isInformational', 'template',
];

const itemArgs = {
  kind: z
    .enum(['newsletter', 'template', 'section', 'palette'])
    .optional()
    .default('newsletter')
    .describe('newsletter; template (a whole email to start others from); section (one saved row to insert into emails); palette (four saved colours).'),
};

const confirmArg = z.boolean().optional().describe('Send only after the person said yes, in this conversation, to what the first attempt described.');

type Kind = 'newsletter' | 'template' | 'section' | 'palette';

/** The kinds of the API's newsletter templates. */
const TEMPLATE_KIND = { template: 'template', section: 'row', palette: 'palette' } as const;

export function registerNewsletterTools(server: McpServer, workspaces: Workspaces) {
  const ws = workspaceArg(workspaces);

  server.registerTool(
    'newsletter_guide',
    {
      title: 'How to write a newsletter in Orgo',
      description:
        'Read this BEFORE writing or changing a newsletter, an email template or a saved section. Orgo has its own email editor: an email is a design, ' +
        'sections of blocks (heading, text, image, button, event, news, poll and more) that Orgo draws into HTML for every inbox. ' +
        'Returns the playbook, the design format, the themes and the list of blocks; blocks returns the full fields of the ones you will use.',
      inputSchema: {
        blocks: z.array(z.enum(BLOCK_TYPES)).optional().describe('Block types to return in full (fields, limits, one example), e.g. ["heading","text","button","footer"]. Ask for these before composing them.'),
      },
    },
    async ({ blocks }) => {
      if (blocks?.length) {
        return textResult(JSON.stringify({ settings: SETTINGS, rowStyle: ROW_STYLE, blocks: describeBlocks(blocks) }));
      }
      const index = BLOCK_TYPES.map((type) => `- ${type}: ${BLOCKS[type].use}`).join('\n');
      const themes = Object.entries(THEMES).map(([name, values]) => `- ${name}: ${JSON.stringify(values)}`).join('\n');
      return textResult(`${NEWSLETTER_GUIDE}\n## Themes\n\n${themes}\n\n## The blocks\n\n${index}\n\nBefore composing, call newsletter_guide with blocks: [the types you will use].`);
    },
  );

  server.registerTool(
    'newsletter_overview',
    {
      title: 'See the newsletters, templates and sender options',
      description:
        'What there is to work with, in one call: the latest newsletters with their status and audience, the templates, saved sections and saved palettes, ' +
        'the From addresses allowed, the chapters this account may send to, and the workspace\'s newsletter font. Start every newsletter task here.',
      inputSchema: {
        name: z.string().optional().describe('Only newsletters whose name contains this.'),
        page: z.number().int().min(1).optional(),
        ...ws,
      },
    },
    async ({ name, page, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const get = (path: string, query?: Record<string, string | number | boolean>) => client.call({ method: 'GET', path, query, accept: JSON_ACCEPT });
        const [newsletters, templates, sections, palettes, sender, reach, settings] = await Promise.all([
          get('/api/v1/newsletters', { 'order[dateCreated]': 'desc', itemsPerPage: 20, page: page ?? 1, ...(name ? { name } : {}) }),
          get('/api/v1/newsletter_templates', { itemsPerPage: 100 }),
          get('/api/v1/newsletter_templates', { itemsPerPage: 100, kind: 'row' }),
          get('/api/v1/newsletter_templates', { itemsPerPage: 100, kind: 'palette' }),
          get('/api/v1/newsletter-sender-options'),
          get('/api/v1/newsletter-reach'),
          get('/api/v1/workspace-settings/newsletter'),
        ]);
        if (!newsletters.ok) return textResult(explainFailure(newsletters), true);

        const template = (t: any) => ({ id: t.id, name: t.name, editor: editorOf(t), ...(t.tenant ? {} : { sharedByOrgo: true }) });
        return compact({
          newsletters: list(newsletters.body).map((n) => ({
            uuid: n.uuid,
            name: n.name,
            status: n.status,
            audience: audienceOf(n),
            recipients: n.recipients,
            ...(n.scheduledAt ? { scheduledAt: n.scheduledAt } : {}),
            ...(n.dateSent ? { dateSent: n.dateSent } : {}),
          })),
          templates: templates.ok ? list(templates.body).map(template) : unreadable(templates),
          // An older API ignores the filter and answers with the templates.
          sections: sections.ok ? list(sections.body).filter((t) => t.kind === 'row').map(template) : unreadable(sections),
          // One with "hides" only takes a palette of Orgo's own out of the editor's list.
          palettes: palettes.ok
            ? list(palettes.body)
                .filter((t) => t.kind === 'palette' && !t.design?.settings?.hides)
                .map((t) => ({ id: t.id, name: t.name, colors: Object.fromEntries(PALETTE_KEYS.map((key) => [key, t.design?.settings?.[key]])) }))
            : unreadable(palettes),
          sender: sender.ok ? sender.body : unreadable(sender),
          mayReach: reach.ok ? reach.body : unreadable(reach),
          // Only a workspace administrator may read the settings.
          ...(settings.ok ? { settings: newsletterSettings(settings.body) } : {}),
          next: 'Read a recent email with newsletter_read for its voice and look, then newsletter_guide before composing.',
        });
      }),
  );

  server.registerTool(
    'newsletter_read',
    {
      title: 'Read one newsletter, template, saved section or palette',
      description:
        'Its design as stored, its subject, sender, audience and status, and the contentVersion a save must name. ' +
        'Read before changing one, since newsletter_save replaces the whole design.',
      inputSchema: { ...itemArgs, id: z.string().describe('The newsletter uuid, or the id of the others.'), ...ws },
    },
    async ({ kind, id, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await readItem(client, kind, id);
        if (!res.ok) return textResult(explainFailure(res), true);
        const item = res.body as Json;
        const editor = editorOf(item);
        return compact({
          ...summaryOf(kind, item),
          editor,
          ...(editor === 'orgo' ? { design: item.design } : {}),
          ...(editor === 'old' ? { note: 'Made in the old editor or from plain HTML: its content cannot be read or changed with these tools. The person edits it in Orgo, or you write a new newsletter.' } : {}),
          ...(editor === 'empty' ? { note: 'It has no content yet.' } : {}),
        });
      }),
  );

  server.registerTool(
    'newsletter_save',
    {
      title: 'Create or change a newsletter, template, saved section or palette',
      description:
        'Without id it creates a draft; with id it changes that one. "design" is the WHOLE design: to change one block, send every section with that one changed and the ids kept, ' +
        'and name the expectedContentVersion newsletter_read gave you. Fields you leave out keep their value. Ids you leave out are given. ' +
        'Saving sends nothing. The answer lists values the email ignored (warnings) and what inboxes hold against it (issues): fix both.',
      inputSchema: {
        ...itemArgs,
        id: z.string().optional().describe('The newsletter uuid, or the id of the others. Leave out to create.'),
        design: z.record(z.unknown()).optional().describe('{format: "orgo-1", settings, rows: [...]}, see newsletter_guide. A section has exactly one row; a palette has no rows, only settings with background, contentBackground, textColor and linkColor.'),
        fields: z
          .record(z.unknown())
          .optional()
          .describe(
            'A template, section or palette: name. A newsletter: name (seen by the team), subject, senderName, fromEmail, replyTo, template (an IRI, to start from it when creating without a design), ' +
            'and exactly one audience: isGeneral (all members), isContacts, sendToEverybody (members and contacts), or the IRI of a unit, event or userList; to change it, clear the other (false or null). ' +
            'localCenter (an IRI) and includeSubCenters keep it to a chapter. isInformational: true also reaches people who unsubscribed, only for news they must get.',
          ),
        expectedContentVersion: z.number().int().optional().describe('The contentVersion the design was read at. Required to change a design.'),
        confirm: confirmArg,
        ...ws,
      },
    },
    async ({ kind, id, design, fields, expectedContentVersion, confirm, workspace }) => {
      const allowed = kind === 'newsletter' ? NEWSLETTER_FIELDS : ['name'];
      const unknown = Object.keys(fields ?? {}).filter((key) => !allowed.includes(key));
      if (unknown.length) return textResult(`Not saved. A ${kind} takes no ${unknown.join(', ')} here. Fields: ${allowed.join(', ')}. The design has its own argument, and sending, scheduling and making an email public are separate decisions of the person.`, true);
      if (!design && !fields) return textResult('Nothing to save: give a design, fields, or both.', true);
      if (design && design.format !== undefined && !isOrgoDesign(design)) return textResult('Not saved. The design format must be "orgo-1", see newsletter_guide.', true);
      if (kind === 'palette' && design) {
        const settings = (design.settings ?? {}) as Json;
        const isPalette = PALETTE_KEYS.every((key) => /^#[0-9a-f]{6}$/i.test(String(settings[key]))) && Object.keys(settings).length === PALETTE_KEYS.length;
        if (!isPalette || (design.rows as unknown[] | undefined)?.length) return textResult(`Not saved. A palette is {"settings": {...}} with exactly ${PALETTE_KEYS.join(', ')}, each like #1a2b3c, and no rows.`, true);
        design = { ...design, rows: [] };
      }
      if (design && !Array.isArray(design.rows)) return textResult('Not saved. The design needs "rows", a list of sections, see newsletter_guide.', true);
      if (kind === 'section' && design && (design.rows as unknown[]).length !== 1) return textResult('Not saved. A saved section is a design with exactly one row.', true);
      if (id && design && expectedContentVersion === undefined) return textResult('Not saved. Give expectedContentVersion: the contentVersion newsletter_read answered with the design you changed.', true);

      return inWorkspace(workspaces, workspace, true, async ({ client }) => {
        if (id) {
          const stored = await readItem(client, kind, id);
          if (!stored.ok) return textResult(explainFailure(stored), true);
          const item = stored.body as Json;
          if (design && editorOf(item) === 'old') return textResult('Not saved. This one was made in the old editor, and a design from here would replace all of it. Create a new one instead, or let the person edit it in Orgo.', true);
          const waits = confirm ? null : visibleEffect(item);
          if (waits) return textResult(waits, true);
        }

        const ready = design ? withIds(design) : undefined;
        const body = {
          ...fields,
          ...(ready ? { design: ready } : {}),
          ...(id && ready ? { expectedContentVersion } : {}),
          ...(!id && kind !== 'newsletter' ? { kind: TEMPLATE_KIND[kind] } : {}),
        };
        const res = id
          ? await client.call({ method: 'PATCH', path: itemPath(kind, id), body, accept: JSON_ACCEPT })
          : await client.call({ method: 'POST', path: collectionPath(kind), body, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);

        const saved = res.body as Json;
        const isPart = kind === 'section' || kind === 'palette';
        const content = isOrgoDesign(saved.design) ? saved.design : null;
        return compact({
          saved: summaryOf(kind, saved),
          warnings: ready ? checkDesign(ready, isPart) : [],
          ...(content && !isPart ? await check(client, content, String(saved.subject ?? '')) : {}),
          next: kind === 'newsletter' ? 'Fix the warnings and issues, then offer the person newsletter_send_test.' : 'Fix the warnings and issues.',
        });
      });
    },
  );

  server.registerTool(
    'newsletter_check',
    {
      title: 'Check a newsletter for problems',
      description:
        'Draws the email as it would be sent and lists what to improve: missing addresses or picture descriptions, subject problems, too many pictures, too large for Gmail. ' +
        'Give the id of a saved one, or a design that is not saved yet; it changes nothing. ' +
        'full: true also asks a private mail checker for the spam score and the links and pictures that do not open; run it once, before the test send. It fetches every link in the email.',
      inputSchema: {
        ...itemArgs,
        id: z.string().optional(),
        design: z.record(z.unknown()).optional(),
        subject: z.string().optional().describe('With design: the subject to check.'),
        full: z.boolean().optional(),
        ...ws,
      },
    },
    async ({ kind, id, design, subject, full, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        if (!id === !design) return textResult('Give exactly one of id or design.', true);
        let content = design ? withIds(design) : null;
        let line = subject ?? '';
        if (id) {
          const res = await readItem(client, kind, id);
          if (!res.ok) return textResult(explainFailure(res), true);
          const item = res.body as Json;
          if (!isOrgoDesign(item.design)) return textResult("Only a design of Orgo's own editor can be checked; this one has none.", true);
          content = item.design;
          line = subject ?? String(item.subject ?? '');
        }
        const result = { warnings: checkDesign(content!, kind === 'section' || kind === 'palette'), ...(await check(client, content!, line)) };
        if (!full) return compact(result);
        const report = await client.call({ method: 'POST', path: '/api/v1/newsletters/full-check', body: { design: content, subject: line }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        return compact({ ...result, full: report.ok ? report.body : explainFailure(report) });
      }),
  );

  server.registerTool(
    'newsletter_find_photos',
    {
      title: 'Find pictures for a newsletter',
      description:
        'The pictures the organisation already has, newest first, 30 a page: newsletter (used in emails before), website, event (event covers) or file (pictures in Files this account may open). ' +
        'Look at them with preview: true. Bring one in with newsletter_add_photo by its source and id.',
      inputSchema: {
        source: z.enum(['newsletter', 'website', 'event', 'file']).optional().default('newsletter'),
        page: z.number().int().min(1).optional(),
        preview: z.boolean().optional().describe('Also return the first pictures as images (up to 6).'),
        ...ws,
      },
    },
    async ({ source, page, preview, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await client.call({ method: 'GET', path: '/api/v1/newsletter-photos', query: { source, page: page ?? 1 }, accept: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const { items = [], hasMore } = res.body as { items?: { id: number; thumb?: string | null; [k: string]: unknown }[]; hasMore?: boolean };
        // The thumb of an event cover or a file is a signed address: for looking here, never for an email.
        const content: CallToolResult['content'] = [dataText({ photos: items.map(({ thumb: _thumb, src: _src, ...rest }) => rest), hasMore })];
        if (preview) {
          const images = await Promise.all(items.slice(0, 6).map((item) => (item.thumb ? fetchImage(item.thumb) : null)));
          images.forEach((img, i) => img && content.push({ type: 'text', text: `id ${items[i].id}:` }, { type: 'image', ...img }));
        }
        return { content };
      }),
  );

  server.registerTool(
    'newsletter_add_photo',
    {
      title: 'Bring a picture into a newsletter',
      description:
        'Makes the copy of a picture that every inbox can show and answers with its src, width and height: put them in a block as src (cover on a video), sourceWidth and sourceHeight. ' +
        'Give one of: source and id from newsletter_find_photos; video, the address of a YouTube or Vimeo video, for its cover; or crop, for a part of a picture already in the email, ' +
        'or a whole picture from the web that the organisation may use. ' +
        'The copy is public. The answer shows the picture, so you can judge it and write its alt. A picture on their computer is uploaded by the person in Orgo.',
      inputSchema: {
        source: z.enum(['newsletter', 'website', 'event', 'file']).optional(),
        id: z.number().int().optional(),
        alt: z.string().max(255).optional().describe('With source and id: what the picture shows, kept with it for next time.'),
        shape: z.enum(['original', 'wide', 'landscape', 'square']).optional().describe('With source and id: cut it to 2:1, 3:2 or 1:1.'),
        video: z.string().url().optional(),
        crop: z
          .object({
            src: z.string().url().describe('The https address of the picture.'),
            x: z.number().min(0).max(1).default(0),
            y: z.number().min(0).max(1).default(0),
            width: z.number().gt(0).max(1).default(1),
            height: z.number().gt(0).max(1).default(1),
          })
          .optional()
          .describe('The part to keep, as fractions of the picture from its top left corner; the whole picture when only src is given.'),
        ...ws,
      },
    },
    async ({ source, id, alt, shape, video, crop, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client }) => {
        const isPick = source !== undefined && id !== undefined;
        if ([isPick, video !== undefined, crop !== undefined].filter(Boolean).length !== 1) return textResult('Give exactly one of: source and id, video, or crop.', true);
        const body = video !== undefined ? { video } : crop !== undefined ? { crop } : { source, id, ...(alt ? { alt } : {}), ...(shape ? { shape } : {}) };
        const res = await client.call({ method: 'POST', path: '/api/v1/newsletter-photos', body, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const { src, width, height, alt: kept } = res.body as { src: string; width: number; height: number; alt: string | null };
        const img = await fetchImage(src);
        return { content: [dataText({ src, sourceWidth: width, sourceHeight: height, alt: kept }), ...(img ? [{ type: 'image' as const, ...img }] : [])] };
      }),
  );

  server.registerTool(
    'newsletter_history',
    {
      title: 'List earlier versions, or put one back',
      description:
        'action "list": what a newsletter, template, section or palette held before, newest first, with who wrote it (at most 50, kept by every save). ' +
        '"restore": put a version back. What it replaces stays in the list, so a restore can be undone.',
      inputSchema: {
        ...itemArgs,
        id: z.string(),
        action: z.enum(['list', 'restore']),
        version: z.number().int().optional().describe('For restore: the id of a version from list.'),
        confirm: confirmArg,
        ...ws,
      },
    },
    async ({ kind, id, action, version, confirm, workspace }) =>
      inWorkspace(workspaces, workspace, action === 'restore', async ({ client }) => {
        const path = `${itemPath(kind, id)}/versions`;
        if (action === 'list') {
          const res = await client.call({ method: 'GET', path, accept: JSON_ACCEPT });
          return res.ok ? compact(res.body) : textResult(explainFailure(res), true);
        }
        if (version === undefined) return textResult('restore needs version: an id from action "list".', true);
        const stored = await readItem(client, kind, id);
        if (!stored.ok) return textResult(explainFailure(stored), true);
        const waits = confirm ? null : visibleEffect(stored.body as Json);
        if (waits) return textResult(waits, true);
        const res = await client.call({ method: 'POST', path: `${path}/${version}/restore`, accept: JSON_ACCEPT });
        return res.ok ? compact({ restored: summaryOf(kind, res.body as Json) }) : textResult(explainFailure(res), true);
      }),
  );

  server.registerTool(
    'newsletter_send_test',
    {
      title: 'Send a test to yourself',
      description:
        "Emails the saved newsletter or template to the signed-in account's own address only, with its own name filled in. It reaches nobody else and does not count in the statistics. " +
        'Do this before a send, and let the person look at it on a phone and a computer.',
      inputSchema: { kind: z.enum(['newsletter', 'template']).optional().default('newsletter'), id: z.string(), ...ws },
    },
    async ({ kind, id, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client }) => {
        const path = kind === 'newsletter' ? `${itemPath(kind, id)}/send` : `/api/v1/newsletter_template/${encodeURIComponent(id)}/send`;
        const res = await client.call({ method: 'PATCH', path, body: { is_preview: true }, accept: JSON_ACCEPT });
        return textResult(res.ok ? "A test is on its way to the signed-in account's own address. Ask the person to look at it before anything is sent." : explainFailure(res), !res.ok);
      }),
  );

  server.registerTool(
    'newsletter_send',
    {
      title: 'Send or schedule a newsletter (only when the person says so)',
      description:
        "Emails the newsletter to its whole audience, now or at a time, and cannot be undone. This is the person's decision. " +
        'Without confirm it sends nothing and says who would get what; show that to the person, and only after they say yes repeat with confirm: true and the two numbers it names. ' +
        'It is refused when the audience or the content changed since. unschedule returns a scheduled one to draft.',
      inputSchema: {
        id: z.string().describe('The newsletter uuid.'),
        scheduledAt: z
          .string()
          .datetime({ offset: true })
          .optional()
          .describe('When to send, with its offset, e.g. 2026-05-04T09:00:00+02:00: on :00, :15, :30 or :45, at least 2 minutes ahead. Leave out to send now.'),
        timezone: z.string().optional().describe("The IANA zone the person means, e.g. Europe/Bucharest; the workspace's when left out."),
        unschedule: z.boolean().optional(),
        expectedRecipients: z.number().int().optional().describe('The recipient count the person agreed to.'),
        expectedContentVersion: z.number().int().optional().describe('The contentVersion the person agreed to.'),
        confirm: confirmArg,
        ...ws,
      },
    },
    async ({ id, scheduledAt, timezone, unschedule, expectedRecipients, expectedContentVersion, confirm, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client, name }) => {
        const path = itemPath('newsletter', id);
        if (unschedule) {
          if (scheduledAt) return textResult('Give scheduledAt or unschedule, not both.', true);
          const res = await client.call({ method: 'PATCH', path: `${path}/schedule`, body: { scheduledAt: null }, accept: JSON_ACCEPT });
          return res.ok ? compact({ unscheduled: summaryOf('newsletter', res.body as Json) }) : textResult(explainFailure(res), true);
        }

        if (confirm !== true) {
          const stored = await readItem(client, 'newsletter', id);
          if (!stored.ok) return textResult(explainFailure(stored), true);
          const n = stored.body as Json;
          if (n.status !== 'Draft' && n.status !== 'Scheduled') return textResult(`Not sent. This newsletter is ${n.status}.`, true);
          return compact({
            sent: false,
            wouldSend: {
              workspace: name,
              name: n.name,
              subject: n.subject,
              from: [n.senderName, n.fromEmail].filter(Boolean).join(', ') || "the workspace's default sender",
              audience: audienceOf(n),
              recipients: n.recipients,
              when: scheduledAt ? `${scheduledAt}${timezone ? ` (${timezone})` : ''}` : 'now',
              ...(n.status === 'Scheduled' ? { alreadyScheduledFor: n.scheduledAt } : {}),
            },
            next:
              'Nothing was sent, and sending cannot be undone. Show the person exactly this and ask. Only after they say yes, repeat with ' +
              `confirm: true, expectedRecipients: ${n.recipients}, expectedContentVersion: ${n.contentVersion}.`,
          });
        }

        if (expectedRecipients === undefined || expectedContentVersion === undefined) {
          return textResult('Not sent. confirm needs expectedRecipients and expectedContentVersion, the numbers the person agreed to: call without confirm first.', true);
        }
        const res = await client.call({
          method: 'PATCH',
          path: `${path}/send`,
          // The API stores the time as UTC whatever offset it is written with.
          body: { expectedRecipients, expectedContentVersion, ...(scheduledAt ? { scheduledAt: new Date(scheduledAt).toISOString(), ...(timezone ? { timezone } : {}) } : {}) },
          accept: JSON_ACCEPT,
        });
        return res.ok ? compact({ [scheduledAt ? 'scheduled' : 'sending']: summaryOf('newsletter', res.body as Json) }) : textResult(explainFailure(res), true);
      }),
  );

  server.registerTool(
    'newsletter_results',
    {
      title: 'See how a sent newsletter did',
      description:
        'How many people it was delivered to, opened, clicked, bounced or unsubscribed, the clicks per link, and the answers to its polls. ' +
        'The counts are people, not percentages. Many email apps open every message by themselves, so opens read high; clicks and answers are the better sign.',
      inputSchema: { id: z.string().describe('The newsletter uuid.'), ...ws },
    },
    async ({ id, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const [res, polls] = await Promise.all([
          readItem(client, 'newsletter', id),
          client.call({ method: 'GET', path: `${itemPath('newsletter', id)}/polls`, accept: JSON_ACCEPT }),
        ]);
        if (!res.ok) return textResult(explainFailure(res), true);
        const n = res.body as Json;
        return compact({
          ...summaryOf('newsletter', n),
          counts: Object.fromEntries(Object.entries(n).filter(([key]) => key.startsWith('rate'))),
          clicks: n.clicks ?? [],
          polls: polls.ok ? (polls.body as Json).polls : unreadable(polls),
        });
      }),
  );
}

function collectionPath(kind: Kind): string {
  return kind === 'newsletter' ? '/api/v1/newsletters' : '/api/v1/newsletter_templates';
}

function itemPath(kind: Kind, id: string): string {
  return `${collectionPath(kind)}/${encodeURIComponent(id)}`;
}

function readItem(client: OrgoClient, kind: Kind, id: string): Promise<OrgoResponse> {
  return client.call({ method: 'GET', path: itemPath(kind, id), accept: JSON_ACCEPT });
}

/** The server's own check, in words. A failure is reported beside the save, which did happen. */
async function check(client: OrgoClient, design: Json, subject: string): Promise<Json> {
  const res = await client.call({ method: 'POST', path: '/api/v1/newsletters/render-preview', body: { design, subject }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
  if (!res.ok) return { issues: `Not checked. ${explainFailure(res)}` };
  const { html, issues, canFullCheck } = res.body as { html: string; issues: { code: string; block: string | null }[]; canFullCheck: boolean };
  return {
    issues: issues.map(({ code, block }) => ({ ...(block ? { at: block } : {}), issue: ISSUES[code] ?? code })),
    sizeKb: Math.ceil(Buffer.byteLength(html) / 1024),
    canFullCheck,
  };
}

/** "orgo" (these tools), "old" (Unlayer, or HTML with no design), "empty" (nothing yet). */
function editorOf(item: Json): 'orgo' | 'old' | 'empty' {
  if (isOrgoDesign(item.design)) return 'orgo';
  const design = item.design as object | null | undefined;
  return (design && Object.keys(design).length > 0) || item.htmlRaw || item.htmlInline || item.html ? 'old' : 'empty';
}

/** Why a change to this newsletter is seen by others at once, or null. */
function visibleEffect(item: Json): string | null {
  const effects = [
    item.status === 'Scheduled' ? `is scheduled for ${item.scheduledAt}, and the change goes out with it` : null,
    item.isPublic ? 'is public, and its web page changes at once' : null,
  ].filter(Boolean);
  return effects.length ? `Not saved. The newsletter "${item.name}" ${effects.join('; it ')}. Tell the person exactly this and ask; only after they say yes, repeat with confirm: true.` : null;
}

function audienceOf(n: Json): string {
  const named = (value: unknown) => (value && typeof value === 'object' ? ((value as Json).name ?? (value as Json).id) : value);
  const audience = n.parentNewsletter
    ? 'people who did not open the newsletter it follows up'
    : n.isGeneral
      ? 'all members'
      : n.unit
        ? `group ${named(n.unit)}`
        : n.isContacts
          ? 'contacts'
          : n.event
            ? `attendees of ${named(n.event)}`
            : n.sendToEverybody
              ? 'members and contacts'
              : n.userList
                ? `list ${named(n.userList)}`
                : 'none chosen yet';
  const chapter = n.localCenter ? `, in ${named(n.localCenter)}${n.includeSubCenters ? ' and its sub-chapters' : ''}` : '';
  return `${audience}${chapter}${n.isInformational ? ', unsubscribed people included (informational)' : ''}`;
}

function summaryOf(kind: Kind, item: Json): Json {
  if (kind !== 'newsletter') return { kind, id: item.id, name: item.name, contentVersion: item.contentVersion };
  return {
    kind,
    uuid: item.uuid,
    name: item.name,
    subject: item.subject,
    status: item.status,
    contentVersion: item.contentVersion,
    audience: audienceOf(item),
    recipients: item.recipients,
    senderName: item.senderName,
    fromEmail: item.fromEmail,
    replyTo: item.replyTo,
    ...(item.isPublic ? { isPublic: true } : {}),
    ...(item.scheduledAt ? { scheduledAt: item.scheduledAt, timezone: item.timezone } : {}),
    ...(item.dateSent ? { dateSent: item.dateSent } : {}),
  };
}

function newsletterSettings(body: unknown): unknown {
  const values = ((body as Json).values ?? {}) as Json;
  return { font: values.font ?? null, newEditorIsDefault: values.builderV2 ?? null };
}

function unreadable(res: OrgoResponse): string {
  return `unreadable (${res.status})`;
}

function explainFailure(res: OrgoResponse): string {
  const { status, body } = res;
  // The reason and the violations only: a debug-mode body carries a stack trace the model has no use for.
  const b = body as { detail?: string; violations?: unknown } | null;
  const detail = typeof body === 'string' ? body.slice(0, 500) : b?.detail ? [b.detail, b.violations ? JSON.stringify(b.violations) : ''].join(' ').trim() : JSON.stringify(body);

  switch (status) {
    case 401:
      return 'Not authenticated (401). Newsletters need an account that manages communications.';
    case 403:
      return `Refused (403). This account may not do that: newsletters need communications rights over the workspace or the chapter, and an HTML block a workspace administrator. Server said: ${detail}`;
    case 404:
    case 405:
      return `Not found (${status}). No such newsletter, template, version or picture in this workspace, or its Orgo does not have the new email editor yet. Server said: ${detail}`;
    case 409:
      return `Refused (409): it changed since you read it. ${detail} Read it again and show the person what is different before you repeat anything.`;
    case 429:
      return 'Too many calls (429). Wait a minute, then try again.';
    default:
      return `The newsletter API answered ${status}. ${detail}`;
  }
}
