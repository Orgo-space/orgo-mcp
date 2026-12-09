/**
 * The website builder, as tools shaped like the job.
 *
 * Everything here is reachable through call_endpoint. The tools exist because
 * a model decides what it can do by reading the tool list, and because building
 * a site well is a loop (read, compose, look, fix) whose steps each need two or
 * three calls and a shape call_endpoint cannot give: a screenshot comes back as
 * images the model can see, a save comes back with what was not kept and what
 * the design check found, and publishing waits for the person.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { OrgoClient, OrgoResponse } from '../lib/client.js';
import type { Workspaces } from '../lib/workspaces.js';
import { textResult } from './shared.js';
import { DATA_NOTICE } from './invoke.js';
import { inWorkspace, workspaceArg } from './workspace-args.js';

const JSON_ACCEPT = 'application/json';

export function registerWebsiteTools(server: McpServer, workspaces: Workspaces) {
  const ws = workspaceArg(workspaces);

  server.registerTool(
    'website_guide',
    {
      title: 'How to build, redesign or migrate a website in Orgo',
      description:
        'Read this BEFORE creating or changing anything on the organisation\'s public website. Orgo tenants have a website builder: ' +
        'pages and news articles built from a fixed vocabulary of sections, with menus, design settings, media and documents. ' +
        'topic "build" (default) is the design and writing playbook for making or improving a site: the loop, design systems, page recipes, rhythm, words, photographs. ' +
        'topic "migrate" is the workflow for moving an existing site in from WordPress, Squarespace, Wix, WildApricot, Hivebrite or NationBuilder. ' +
        'includeSchema adds the index of section types; sections adds the full fields of the ones you will use. ' +
        'Both come from the running tenant, generated from the code that validates the writes.',
      inputSchema: {
        topic: z.enum(['build', 'migrate']).optional().default('build'),
        includeSchema: z
          .boolean()
          .optional()
          .default(false)
          .describe('Also return the index of section types with their intent and layouts (about 13k characters).'),
        sections: z
          .array(z.string())
          .optional()
          .describe('Section types to return in full (fields, allowed values, one valid example), e.g. ["hero","cards","cta"]. Ask for these before composing them.'),
        ...ws,
      },
    },
    async ({ topic, includeSchema, sections, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const guide = await client.call({ method: 'GET', path: '/api/v1/website-guide', query: { topic }, accept: 'text/markdown' });
        if (!guide.ok) return textResult(explainFailure(guide), true);

        const parts = [String(guide.body)];
        if (includeSchema) parts.push(await schemaPart(client, { view: 'index' }, 'The section index'));
        if (sections?.length) parts.push(await schemaPart(client, { type: sections.join(',') }, `Sections in full: ${sections.join(', ')}`));
        if (!includeSchema && !sections?.length) {
          parts.push('\n\n---\n\nBefore composing blocks, call website_guide with includeSchema: true, then with sections: [the types you will use].');
        }
        return textResult(parts.join(''));
      }),
  );

  server.registerTool(
    'website_overview',
    {
      title: 'See the whole website at a glance',
      description:
        'The site as it stands, in one call: every page (drafts included) with its status and its sections in order, the design settings, ' +
        'the menus, the photographs it already has, and the design check summary with its top findings. Start every website task here.',
      inputSchema: { ...ws },
    },
    async ({ workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const [pages, settings, menus, media, check] = await Promise.all([
          client.call({ method: 'GET', path: '/api/v1/website_pages', query: { pagination: false }, accept: JSON_ACCEPT }),
          client.call({ method: 'GET', path: '/api/v1/website-settings', accept: JSON_ACCEPT }),
          client.call({ method: 'GET', path: '/api/v1/website_menu_items', query: { pagination: false }, accept: JSON_ACCEPT }),
          client.call({ method: 'GET', path: '/api/v1/website-media', accept: JSON_ACCEPT }),
          client.call({ method: 'GET', path: '/api/v1/website-check', accept: JSON_ACCEPT }),
        ]);
        if (!pages.ok) return textResult(explainFailure(pages), true);

        const s = settings.ok ? (settings.body as Record<string, any>) : {};
        return compact({
          pages: list(pages.body).map((p) => ({
            slug: p.slug,
            title: p.title,
            status: p.status,
            ...(p.isHomepage ? { homepage: true } : {}),
            ...(p.parent?.slug ? { parent: p.parent.slug } : {}),
            sections: (p.blocks ?? []).map((b: any, i: number) => `${i}:${b.type}${b.variant ? '/' + b.variant : ''}${b.layout?.background && b.layout.background !== 'default' ? ' [' + b.layout.background + ']' : ''}`),
            seo: Boolean(p.seoDescription),
          })),
          design: s.settings ?? `unreadable (${settings.status})`,
          site: { appHost: s.appHost, websiteHost: s.websiteHost ?? s.websiteHostDefault, hostStatus: s.websiteHostStatus },
          menus: list(menus.body).map((m) => ({
            uuid: m.uuid,
            location: m.location,
            label: m.label,
            to: m.page?.slug ?? m.url ?? null,
            linkType: m.linkType,
            ...(m.parentUuid ? { parent: m.parentUuid } : {}),
            ...(m.style && m.style !== 'TEXT' ? { style: m.style } : {}),
          })),
          photographs: media.ok ? ((media.body as any).items ?? []).map((i: any) => ({ file: i.file, alt: i.alt, usedOn: i.usedOn })) : [],
          check: check.ok ? { summary: (check.body as any).summary, findings: ((check.body as any).findings ?? []).slice(0, 15) } : null,
          next: 'Ask website_guide (topic build, includeSchema) before composing, website_screenshot to see a page.',
        });
      }),
  );

  server.registerTool(
    'website_read_page',
    {
      title: 'Read one website page in full',
      description:
        'One page with every section and field as stored, plus its page settings: read it before changing a page, since website_save_page replaces the whole list of sections.',
      inputSchema: { slug: z.string(), ...ws },
    },
    async ({ slug, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await client.call({ method: 'GET', path: '/api/v1/website_pages', query: { pagination: false }, accept: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const pages = list(res.body);
        const page = pages.find((p) => p.slug === slug);
        if (!page) return textResult(`No page "${slug}". Pages: ${pages.map((p) => p.slug).join(', ')}.`, true);
        const { id: _id, tenant: _tenant, '@id': _iri, '@type': _type, ...rest } = page;
        return compact(rest);
      }),
  );

  server.registerTool(
    'website_save_page',
    {
      title: 'Create or replace a website page',
      description:
        'Saves one page by slug (PUT /api/v1/website-page/{slug}), creating it if it does not exist. Read an existing page first with website_read_page. ' +
        '"blocks" is the WHOLE list of sections: to change one section, send every section with that one changed. Any other field left out keeps its value. ' +
        'Fields: title, blocks, status (PUBLISHED: part of the site at the next publish, the default for a new page; DRAFT: hidden), seoTitle, seoDescription, ' +
        'socialTitle, socialDescription, ogImage, headerStyle, noIndex, canonicalUrl, access, publishAt, parent (a slug), isHomepage, position. ' +
        'Saving never puts anything on the internet; publishing does. The answer lists anything that was not kept (warnings) and the design check for the page: fix both, then look at it with website_screenshot.',
      inputSchema: {
        slug: z.string().describe('The page address, e.g. "about" or "get-involved". "home" for the homepage.'),
        page: z.record(z.unknown()).describe('The page: {title, blocks: [...], seoDescription, ...}.'),
        ...ws,
      },
    },
    async ({ slug, page, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client }) => {
        const res = await client.call({ method: 'PUT', path: `/api/v1/website-page/${encodeURIComponent(slug)}`, body: page, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const b = res.body as Record<string, any>;
        return compact({
          saved: { slug: b.page?.slug ?? b.slug ?? slug, status: b.page?.status ?? b.status, created: b.created },
          warnings: b.warnings ?? [],
          check: b.check,
          next: 'Fix every warning and check error, then website_screenshot this page on desktop and phone.',
        });
      }),
  );

  server.registerTool(
    'website_update_design',
    {
      title: 'Change the website design',
      description:
        'Changes design settings (PATCH /api/v1/website-settings): send only the keys you change, nested as they are read, e.g. ' +
        '{"theme": "cultural", "fonts": {"heading": "playfair", "body": "inter"}, "colors": {"primary": "#7a1f2b", "footerBg": "#1b1b1f"}, "header": {"overHero": true}}. ' +
        'Pass catalogue: true (and no settings) to get every setting with what it does and its allowed values, the design presets with what each sets, ' +
        'the palettes with their mood and the font pairs that work. Does not touch the live switch or the domain.',
      inputSchema: {
        settings: z.record(z.unknown()).optional().describe('The keys to change.'),
        catalogue: z.boolean().optional().describe('Return the settings catalogue instead of changing anything.'),
        ...ws,
      },
    },
    async ({ settings, catalogue, workspace }) =>
      inWorkspace(workspaces, workspace, !catalogue, async ({ client }) => {
        if (catalogue || !settings) {
          const res = await client.call({ method: 'GET', path: '/api/v1/website-settings/catalogue', accept: JSON_ACCEPT });
          return res.ok ? compact(res.body) : textResult(explainFailure(res), true);
        }
        const res = await client.call({ method: 'PATCH', path: '/api/v1/website-settings', body: settings, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const b = res.body as Record<string, any>;
        return compact({ design: b.settings, warnings: b.warnings ?? [], next: 'Screenshot the homepage to see the change.' });
      }),
  );

  server.registerTool(
    'website_screenshot',
    {
      title: 'Look at a website page',
      description:
        'Pictures of one page exactly as publishing would render it, drafts and unsaved-to-the-internet changes included, as images you can see, ' +
        'with where each section sits. Look after every change, on desktop and on phone, before telling the person anything is ready: ' +
        'judge the first screen, contrast, photographs, spacing, rhythm and anything empty or broken. ' +
        'section (a block position from 0) returns that section alone, sharper and cheaper; menuOpen shows the phone menu.',
      inputSchema: {
        page: z.string().optional().describe('Page slug; the homepage when omitted.'),
        device: z.enum(['desktop', 'phone']).optional().default('desktop'),
        section: z.number().int().min(0).optional(),
        menuOpen: z.boolean().optional(),
        ...ws,
      },
    },
    async ({ page, device, section, menuOpen, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await client.call({
          method: 'GET',
          path: '/api/v1/website-screenshot',
          query: { device, ...(page ? { page } : {}), ...(section !== undefined ? { section } : {}), ...(menuOpen ? { menu: 'open' } : {}) },
          accept: JSON_ACCEPT,
        });
        if (!res.ok) return textResult(explainFailure(res), true);
        const b = res.body as { page: string; device: string; images: { data: string; mimeType: string }[]; sections: unknown[]; pageHeight: number; truncated: boolean; menuOpened?: boolean };
        const summary = {
          page: b.page,
          device: b.device,
          pageHeight: b.pageHeight,
          sections: b.sections,
          ...(b.truncated ? { truncated: 'The page is longer than the pictures; ask for a section to see the rest.' } : {}),
          ...(b.menuOpened !== undefined ? { menuOpened: b.menuOpened } : {}),
        };
        return {
          content: [
            dataText(summary),
            ...b.images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType })),
          ],
        };
      }),
  );

  server.registerTool(
    'website_check',
    {
      title: 'Check the website for design and content problems',
      description:
        'The design check: missing homepage or menu, empty sections, missing pictures or descriptions, flat rhythm (same background four times), ' +
        'walls of text, broken page links, placeholder text, events or news sections with nothing to show, missing search descriptions. ' +
        'Each finding names the page, the section and the fix. Aim for zero errors and zero warnings.',
      inputSchema: { page: z.string().optional().describe('One page slug; the whole site when omitted.'), ...ws },
    },
    async ({ page, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await client.call({ method: 'GET', path: '/api/v1/website-check', query: page ? { page } : {}, accept: JSON_ACCEPT });
        return res.ok ? compact(res.body) : textResult(explainFailure(res), true);
      }),
  );

  server.registerTool(
    'website_find_photos',
    {
      title: 'Find stock photographs for the website',
      description:
        'Searches free stock photographs (Unsplash) for what a picture should show, in English. Each result has an id, a description, its size and the photographer credit; ' +
        'look at the previews with preview: true. Prefer the organisation\'s own photographs (website_overview lists them). Bring one in with website_add_photo.',
      inputSchema: {
        query: z.string().describe('What the picture should show: "volunteers sorting food donations", "theatre stage with warm lights".'),
        orientation: z.enum(['landscape', 'portrait', 'squarish']).optional().describe('landscape for heroes, banners and image-and-text; portrait for people.'),
        page: z.number().int().min(1).max(10).optional(),
        preview: z.boolean().optional().describe('Also return small previews as images (up to 6).'),
        ...ws,
      },
    },
    async ({ query, orientation, page, preview, workspace }) =>
      inWorkspace(workspaces, workspace, false, async ({ client }) => {
        const res = await client.call({ method: 'GET', path: '/api/v1/website-photos', query: { q: query, ...(orientation ? { orientation } : {}), ...(page ? { page } : {}) }, accept: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        const photos = ((res.body as any).photos ?? []) as { id: string; preview: string; [k: string]: unknown }[];
        const content: CallToolResult['content'] = [dataText(photos.map(({ preview: _p, ...rest }) => rest))];
        if (preview) {
          for (const p of photos.slice(0, 6)) {
            const img = await fetchImage(p.preview);
            if (img) content.push({ type: 'text', text: `id ${p.id}:` }, { type: 'image', ...img });
          }
        }
        return { content };
      }),
  );

  server.registerTool(
    'website_add_photo',
    {
      title: 'Bring a photograph into the website',
      description:
        'Stores a picture for the site and answers with the fileName to put in a block\'s image or backgroundImage (never the url). ' +
        'Give photoId (from website_find_photos; the answer includes a description to start the alt text from and the credit) or url (a picture on the web the organisation may use). ' +
        'Import each picture once and reuse its fileName. The answer shows the picture, so you can judge it before using it.',
      inputSchema: {
        photoId: z.string().optional(),
        url: z.string().url().optional(),
        ...ws,
      },
    },
    async ({ photoId, url, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client }) => {
        if (!photoId === !url) return textResult('Give exactly one of photoId or url.', true);
        const res = photoId
          ? await client.call({ method: 'POST', path: '/api/v1/website-photos/import', body: { id: photoId }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT })
          : await client.call({ method: 'POST', path: '/api/v1/website-media/import', body: { url }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        if (!res.ok) return textResult(explainFailure(res), true);
        // An agent that cannot see what it imported picks pictures blind (agent lab, 2026-12-03).
        const src = String((res.body as { src?: string }).src ?? '');
        const img = src ? ((await fetchImage(src.replace(/\.webp$/, '-480.webp'))) ?? (await fetchImage(src))) : null;
        return { content: [dataText(res.body), ...(img ? [{ type: 'image' as const, ...img }] : [])] };
      }),
  );

  server.registerTool(
    'website_history',
    {
      title: 'Save a restore point, or undo website changes',
      description:
        'action "list": the restore points (every import and restore makes one). "save": make one now, before a large change, with a label. ' +
        '"restore": put pages, articles, menus and design back to a restore point; exact: true also removes pages and articles created since (the default keeps them). ' +
        'A restore makes its own restore point first, so it can itself be undone. Ten points are kept, so the oldest goes. Needs the workspace administrator. Publishing is still separate.',
      inputSchema: {
        action: z.enum(['list', 'save', 'restore']),
        label: z.string().optional().describe('For save: what the point is before, e.g. "Before the redesign".'),
        snapshot: z.string().optional().describe('For restore: the uuid from list.'),
        exact: z.boolean().optional(),
        ...ws,
      },
    },
    async ({ action, label, snapshot, exact, workspace }) =>
      inWorkspace(workspaces, workspace, action !== 'list', async ({ client }) => {
        let res: OrgoResponse;
        if (action === 'list') {
          res = await client.call({ method: 'GET', path: '/api/v1/website-snapshots', accept: JSON_ACCEPT });
        } else if (action === 'save') {
          res = await client.call({ method: 'POST', path: '/api/v1/website-snapshots', body: { label: label ?? 'Restore point' }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        } else {
          if (!snapshot) return textResult('restore needs snapshot: a uuid from action "list".', true);
          res = await client.call({ method: 'POST', path: `/api/v1/website-restore/${encodeURIComponent(snapshot)}`, body: { exact: exact === true }, accept: JSON_ACCEPT, contentType: JSON_ACCEPT });
        }
        return res.ok ? compact(res.body) : textResult(explainFailure(res), true);
      }),
  );

  server.registerTool(
    'website_publish',
    {
      title: 'Publish the website (only when the person says so)',
      description:
        'Puts the saved pages on the internet: renders the site and, with goLive, switches it on at its address. This is the person\'s decision. ' +
        'Without confirm it changes nothing and says what would happen; show that to the person, and only after they say yes repeat with confirm: true. ' +
        'pages moves drafts to published first ("all", or a list of slugs).',
      inputSchema: {
        pages: z.union([z.literal('all'), z.array(z.string())]).optional(),
        goLive: z.boolean().optional().describe('true switches the site on, false takes it off the internet.'),
        confirm: z.boolean().optional().describe('Send only after the person said yes in this conversation.'),
        ...ws,
      },
    },
    async ({ pages, goLive, confirm, workspace }) =>
      inWorkspace(workspaces, workspace, true, async ({ client, name }) => {
        if (confirm !== true) {
          const what = [
            pages ? `publish ${pages === 'all' ? 'every draft page' : 'the pages ' + pages.join(', ')}` : null,
            'render the site so every published page shows its latest saved version',
            goLive === true ? 'switch the website on at its address' : goLive === false ? 'take the website off the internet' : null,
          ].filter(Boolean);
          return textResult(`Not published. This would ${what.join(', then ')} for ${name}. Show the person exactly this and ask; only after they say yes, repeat with confirm: true.`);
        }
        const res = await client.call({
          method: 'POST',
          path: '/api/v1/website-publish',
          body: { ...(pages ? { pages } : {}), ...(goLive !== undefined ? { goLive } : {}) },
          accept: JSON_ACCEPT,
          contentType: JSON_ACCEPT,
        });
        return res.ok ? compact(res.body) : textResult(explainFailure(res), true);
      }),
  );
}

async function schemaPart(client: OrgoClient, query: Record<string, string>, heading: string): Promise<string> {
  const res = await client.call({ method: 'GET', path: '/api/v1/website-schema', query, accept: JSON_ACCEPT });
  return res.ok
    ? `\n\n---\n\n# ${heading}\n\n\`\`\`json\n${JSON.stringify(res.body)}\n\`\`\``
    : `\n\n---\n\n${heading} could not be read: ${explainFailure(res)}`;
}

/** Compact JSON: these answers are read by a model, and indentation doubles their size. */
function compact(payload: unknown): CallToolResult {
  return { content: [dataText(payload)] };
}

/** Page text, article bodies and photo descriptions were written by other people: the same notice call_endpoint puts beside its data. */
function dataText(data: unknown): { type: 'text'; text: string } {
  return { type: 'text', text: JSON.stringify({ notice: DATA_NOTICE, data }) };
}

function list(body: unknown): any[] {
  if (Array.isArray(body)) return body;
  const b = body as Record<string, unknown> | null;
  return (b?.['hydra:member'] ?? b?.member ?? []) as any[];
}

// The site's own media bucket (S3_URL in every Orgo environment) and Unsplash's previews. The URLs come from
// API answers, which carry text other people wrote, so any other host is skipped: the MCP box must not become a fetcher.
const IMAGE_HOSTS = new Set(['orgostatic.s3.eu-central-1.amazonaws.com', 'images.unsplash.com']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

async function fetchImage(url: string): Promise<{ data: string; mimeType: string } | null> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if (target.protocol !== 'https:' || target.port !== '' || !IMAGE_HOSTS.has(target.hostname)) return null;
  try {
    // A redirect could leave the allowed hosts, so it is not followed.
    const res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    const mimeType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (res.status !== 200 || !mimeType.startsWith('image/') || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return { data: Buffer.concat(chunks).toString('base64'), mimeType };
  } catch {
    return null;
  }
}

function explainFailure(res: OrgoResponse): string {
  const { status, body } = res;
  // The reason and the violations only: a debug-mode body carries a stack trace the model has no use for.
  const b = body as { detail?: string; violations?: unknown } | null;
  const detail = typeof body === 'string' ? body : b?.detail ? [b.detail, b.violations ? JSON.stringify(b.violations) : ''].join(' ').trim() : JSON.stringify(body);

  if (status === 401) {
    return 'Not authenticated (401). The website builder needs a communication manager or tenant admin: an OAuth session, a JWT, or a full-access Api-Token. A scoped Api-Token cannot reach it.';
  }
  if (status === 403) {
    return (
      'Refused (403). Either this account may not edit the website (communication manager or tenant admin; restore points need the workspace administrator), ' +
      'or the website module is switched off (Settings, Features, Website), or the credential is a scoped Api-Token. ' +
      `Server said: ${detail}`
    );
  }
  if (status === 404) {
    return `Not found (404). Server said: ${detail}`;
  }
  return `The website builder answered ${status}. ${detail}`;
}
